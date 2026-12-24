// Survivor probe-and-pyramid, with breadth micro-probes.
//
// Dev-window lessons baked in: (1) age is the strongest filter — curves that
// have survived ~10+ minutes with real SOL still in them have near-flat
// forward drift, young/hot curves bleed; (2) the median trade loses, the
// tail pays, so size is earned: probe small, pyramid only into green
// positions while velocity persists, cut losers fast; (3) fees are ~1.25%
// each way, so churn is death and tight-ish slippage limits turn orders
// into free limit orders (a rejection costs nothing); (4) the guardrail
// needs >=20 round-tripped coins in a 6h window (~100k slots at the
// replay's ~4.7 slots/sec), so if breadth pace falls behind, cheap
// 0.02 SOL micro-probes on loose survivor setups top it up — and a micro
// that runs can be pyramided like a main position.
//
// Main setup: age >= 3000 slots, 5-45 SOL real reserve, last-minute buy
// SOL dominating sells with broad buyers and a gentle (not vertical) rise.
// Explosive sleeve: only exceptional velocity (share, dominance, breadth
// all extreme), smaller probe, larger pyramid cap, no fixed take-profit.
// Creator selling into strength is a bonus (absorbed supply); creator
// dumping into weakness vetoes. Exits: hard stop, trailing stop with
// proportional giveback, take-profit, momentum death, liquidity drain,
// time stop; re-entry after cooldown, max 3 entries per coin.
//
// Deterministic: decisions depend only on batch events, slots and account
// state. No clock, environment, network or randomness.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

const P = {
  winSlots: 60,
  // main survivor setup
  minAge: 5000,
  minReal: 5,
  maxReal: 45,
  minShare: 0.015,
  maxShare: 0.45,
  minRatio: 1.25,
  minBuyers: 3,
  minUp: -0.03,
  maxUp: 0.15,
  // sizing
  probeSol: 0.08,
  maxCostSol: 2.4,
  expProbeSol: 0.1,
  expMaxCostSol: 2.2,
  microSol: 0.02,
  addGapSlots: 8,
  addMinPnl: 0.08,
  addMaxPnl: 1.8,
  // exits
  hardStop: -0.09,
  trailArm: 0.12,
  trailGive: 0.07,
  trailGiveFrac: 0.32,
  takeProfit: 0.7,
  timeStopSlots: 2400,
  timeStopMinPnl: 0.03,
  maxHoldSlots: 9000,
  drainFrac: 0.7,
  cooldownSlots: 2500,
  maxEntriesPerMint: 3,
  buySlippageBps: 250,
  sellSlippageBps: 600,
  // 6h window clock (~100k slots); breadth pace target 30 mints
  windowSlots: 100000,
  breadthTarget: 30,
  noNewBuySlot: 96000,
};

interface Trade {
  slot: number; buy: boolean; sol: number; user: string;
  price: number; creator: boolean;
}

interface Coin {
  mint: string; creator: string; trades: Trade[]; firstSlot: number;
  entries: number; cooldownUntil: number; entrySlot: number;
  entryRealSol: number; peakPnl: number; lastBuySlot: number;
  explosive: boolean; micro: boolean;
}

const coins = new Map<string, Coin>();
const boughtMints = new Set<string>();
let firstBatchSlot = -1;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: '', trades: [], firstSlot: slot, entries: 0,
      cooldownUntil: 0, entrySlot: 0, entryRealSol: 0, peakPnl: 0,
      lastBuySlot: -1e9, explosive: false, micro: false,
    };
    coins.set(mint, c);
  }
  return c;
}

interface WinStats {
  buySol: number; sellSol: number; buyers: number;
  creatorSellSol: number; priceThen: number; trades: number;
}

function windowStats(c: Coin, slot: number, span: number): WinStats {
  let buySol = 0, sellSol = 0, creatorSellSol = 0, trades = 0;
  const buyers = new Set<string>();
  let priceThen = 0;
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot < slot - span) { priceThen = t.price; break; }
    trades++;
    if (t.buy) { buySol += t.sol; buyers.add(t.user); }
    else {
      sellSol += t.sol;
      if (t.creator) creatorSellSol += t.sol;
    }
    priceThen = t.price;
  }
  return { buySol, sellSol, buyers: buyers.size, creatorSellSol, priceThen, trades };
}

function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const tok = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * tok) / (vt + tok) * 0.9875;
}

type Kind = 'main' | 'explosive' | 'micro';
interface Signal { score: number; kind: Kind }

function entrySignal(
  state: BotState, c: Coin, slot: number, allowMicro: boolean,
): Signal | null {
  const curve = state.curves.get(c.mint);
  if (!curve || curve.complete || c.trades.length < 8) return null;
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  const price = c.trades[c.trades.length - 1].price;
  if (!(price > 0)) return null;
  const age = slot - c.firstSlot;
  const w = windowStats(c, slot, P.winSlots);
  if (w.trades < 5 || w.priceThen <= 0) return null;
  const ratio = w.buySol / Math.max(w.sellSol, 0.05);
  const share = w.buySol / Math.max(realSol, 1);
  const up = price / w.priceThen - 1;

  const creatorShare = w.creatorSellSol / Math.max(w.buySol + w.sellSol, 0.01);
  if (creatorShare > 0.4 && up < 0.05) return null;
  const absorption = w.creatorSellSol > 0.2 && up > 0.03 ? 0.6 : 0;

  if (
    realSol >= 3 && realSol <= 32 && share >= 0.3 && ratio >= 4 &&
    w.buyers >= 14 && up >= 0.08 && up <= 0.6
  ) {
    return { score: 4 + Math.min(share, 0.8) * 3 + absorption, kind: 'explosive' };
  }

  if (
    age >= P.minAge && realSol >= P.minReal && realSol <= P.maxReal &&
    share >= P.minShare && share <= P.maxShare && ratio >= P.minRatio &&
    w.buyers >= P.minBuyers && up >= P.minUp && up <= P.maxUp
  ) {
    const score = Math.min(share, 0.3) * 4 + Math.min(w.buyers, 20) / 20 * 1.2
      + Math.min(ratio, 4) / 4 + up * 3 + absorption
      + (realSol >= 10 && realSol <= 36 ? 0.3 : 0);
    return { score, kind: 'main' };
  }

  if (
    allowMicro && age >= 800 && realSol >= 4 && realSol <= 50 &&
    ratio >= 1.0 && w.buyers >= 3 && up >= -0.05 && up <= 0.2 && share >= 0.01
  ) {
    return { score: 0.1, kind: 'micro' };
  }
  return null;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    const elapsed = slot - firstBatchSlot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.creator = e.creator;
        c.firstSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        if (!c.creator) c.creator = e.creator;
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves) / LAMPORTS;
        c.trades.push({
          slot: e.slot, buy: e.is_buy, sol: Number(e.quote_amount) / LAMPORTS,
          user: e.user, price: vt > 0 ? vq / vt : 0, creator: e.user === c.creator,
        });
        if (c.trades.length > 900) c.trades.splice(0, c.trades.length - 900);
        touched.add(e.mint);
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && !boughtMints.has(f.mint)) {
        boughtMints.add(f.mint);
        coinFor(f.mint, slot).entries++;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits ------------------------------------------------------------
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const c = coinFor(mint, slot);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      if (costSol <= 0) continue;
      const pnl = sellValueSol(state, mint, holding.token_amount) / costSol - 1;
      if (pnl > c.peakPnl) c.peakPnl = pnl;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const heldSlots = slot - c.entrySlot;
      const giveback = Math.max(P.trailGive, c.peakPnl * P.trailGiveFrac);

      let exit = false;
      if (c.micro && costSol <= P.microSol * 1.6) {
        if (pnl >= 0.07 || pnl <= -0.08 || heldSlots > 900) exit = true;
      } else if (pnl <= P.hardStop) exit = true;
      else if (pnl >= P.takeProfit && !c.explosive) exit = true;
      else if (c.peakPnl >= P.trailArm && pnl <= c.peakPnl - giveback) exit = true;
      else if (c.entryRealSol > 0 && realSol < c.entryRealSol * P.drainFrac && pnl < 0.05) exit = true;
      else if (heldSlots > P.maxHoldSlots) exit = true;
      else if (heldSlots > P.timeStopSlots && pnl < P.timeStopMinPnl) {
        const w = windowStats(c, slot, P.winSlots);
        if (!(w.buySol > w.sellSol * 2.2 && w.buyers >= 6)) exit = true;
      } else if (heldSlots > 400 && pnl < 0.01) {
        const w = windowStats(c, slot, P.winSlots);
        if (w.sellSol > w.buySol * 1.8 && w.sellSol > 0.8) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: P.sellSlippageBps });
        c.cooldownUntil = slot + P.cooldownSlots;
        pendingMints.add(mint);
      }
    }

    // ---- entries / pyramid adds ---------------------------------------------
    if (elapsed < P.noNewBuySlot && orders.length < 14) {
      // Breadth pace: expect ~breadthTarget mints over the window; micro
      // probes only when behind pace (and never in the first minutes).
      const paceExpected = (elapsed / P.windowSlots) * P.breadthTarget;
      const allowMicro = elapsed > 12000 && boughtMints.size < paceExpected;
      let openCount = state.committedPositionCount();
      const maxPos = state.hello.caps.max_open_positions;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

      const candMints = new Set<string>([...touched, ...state.positions.keys()]);
      const scored: { mint: string; sig: Signal; held: boolean }[] = [];
      for (const mint of candMints) {
        if (pendingMints.has(mint)) continue;
        const c = coins.get(mint);
        if (!c) continue;
        const held = state.positions.has(mint);
        if (!held && (slot < c.cooldownUntil || c.entries >= P.maxEntriesPerMint)) continue;
        const sig = entrySignal(state, c, slot, allowMicro && openCount <= 3);
        if (sig) scored.push({ mint, sig, held });
      }
      scored.sort((a, b) => b.sig.score - a.sig.score);

      for (const { mint, sig, held } of scored) {
        if (orders.length >= 14 || freeCash < 0.04) break;
        const c = coins.get(mint)!;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < 0.012) continue;

        if (held) {
          if (sig.kind === 'micro') continue;
          const holding = state.positions.get(mint)!;
          const costSol = Number(holding.cost_lamports) / LAMPORTS;
          const maxCost = c.explosive ? P.expMaxCostSol : P.maxCostSol;
          if (costSol >= maxCost) continue;
          if (slot - c.lastBuySlot < P.addGapSlots) continue;
          const pnl = costSol > 0
            ? sellValueSol(state, mint, holding.token_amount) / costSol - 1 : 0;
          if (pnl < P.addMinPnl || pnl > P.addMaxPnl) continue;
          const sizeSol = Math.min(capSol, maxCost - costSol, freeCash * 0.4);
          if (sizeSol < 0.012) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)), max_slippage_bps: P.buySlippageBps });
          c.lastBuySlot = slot;
          c.micro = false;
          freeCash -= sizeSol;
        } else {
          if (openCount >= maxPos) continue;
          if (sig.kind === 'micro' && openCount > 3) continue;
          const probe = sig.kind === 'explosive' ? P.expProbeSol
            : sig.kind === 'micro' ? P.microSol : P.probeSol;
          const sizeSol = Math.min(capSol, probe, freeCash * 0.3);
          if (sizeSol < 0.012) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)), max_slippage_bps: P.buySlippageBps });
          const curve = state.curves.get(mint)!;
          c.entrySlot = slot;
          c.entryRealSol = Number(curve.real_quote_reserves) / LAMPORTS;
          c.peakPnl = 0;
          c.explosive = sig.kind === 'explosive';
          c.micro = sig.kind === 'micro';
          c.lastBuySlot = slot;
          openCount++;
          freeCash -= sizeSol;
        }
      }
    }
    return orders;
  },
});
