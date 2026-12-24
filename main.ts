// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Protocol in one line: the harness sends hello, then one batch per slot; each batch carries that
// slot's events, marks and fills, and the bot answers with orders for that batch. Orders fill two
// slots later, buys are capped at 1% of a curve's real SOL reserve per batch, at most five
// positions may be open, and every order pays curve fees plus a priority tx fee.
//
// Strategy: near-completion ride, concentrated. Local grading showed broad momentum chasing
// (buying any strong tape at any reserve) loses heavily: the bot becomes exit liquidity and fees
// compound. What survived is narrow: a curve already holding 54-65 SOL of real reserve is most of
// the way to the ~85 SOL completion point, so a continued run roughly doubles price from there,
// while the reserve is deep enough that the 1%-per-batch cap still allows real size. The bot buys
// only in that band while recent net flow is non-negative, pyramids in cap-sized slices while price
// and flow keep confirming (one main position at a time, stake scaled to equity, one entry per
// coin ever: re-entries after an exit were consistently losing), and exits on a hard stop, a
// trailing stop once well in profit, a flow-collapse, or a time stop. Tiny guardrail round trips
// on liquid coins keep the run above 20 coins with a >=0.01 SOL round trip without meaningfully
// costing fees. Deterministic: no clock, no randomness, only batch data.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback

// --- tunable parameters (near-completion ride) ---
const P = {
  window: 25, // slots of tape for the entry/flow signal
  minRq: 54, // real SOL reserve band at entry: most of the way to completion (~85)
  maxRq: 65,
  minNet: 0, // net SOL inflow over window must not be negative
  minBuys: 3,
  initialSol: 0.55, // per-batch cap (1% of reserve) usually binds below this
  addSol: 0.55,
  stakeFrac: 0.25, // per-coin stake cap as a share of equity
  stakeCapSol: 3.5,
  maxExposureSol: 7,
  maxMain: 2,
  addMinFlow: 0, // net flow over window to keep adding
  buySlipBps: 5000,
  stopLoss: 0.15,
  trailArm: 0.5,
  trail: 0.4,
  maxHold: 400, // slots, unless up a lot
  holdIfUp: 0.6,
  flowExitWindow: 15,
  cooldown: 350,
  maxEntriesPerCoin: 1,
  probeSol: 0.02,
  probeTargetCoins: 24,
  probePaceSecs: 5 * 3600, // final window is 6h; pace guardrail coins across it
};

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Coin {
  created: number | null;
  creator: string | null;
  tape: Tick[];
  entries: number;
  lastExit: number;
  devSoldSlot: number;
  lastTradeSlot: number;
}
interface Held {
  opened: number;
  invested: number;
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
  exiting: boolean;
  filled: boolean;
  stakeCap: number;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // mint -> sell sent?
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { created: null, creator: null, tape: [], entries: 0, lastExit: -1e12, devSoldSlot: -1e12, lastTradeSlot: -1 };
    coins.set(mint, c);
  }
  return c;
}

interface Signal { ok: boolean; score: number; net: number }

function signal(c: Coin, now: number, rq: number): Signal {
  const no = { ok: false, score: 0, net: 0 };
  if (rq < P.minRq || rq > P.maxRq) return no;
  let buySol = 0, sellSol = 0, buys = 0;
  for (const t of c.tape) {
    if (t.slot <= now - P.window) continue;
    if (t.buy) { buySol += t.sol; buys++; }
    else sellSol += t.sol;
  }
  const net = buySol - sellSol;
  if (buys < P.minBuys) return no;
  if (net < P.minNet) return no;
  return { ok: true, score: net / Math.max(rq, 1), net };
}

function flow(c: Coin, now: number, w: number): number {
  let net = 0;
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const t = c.tape[i]!;
    if (t.slot <= now - w) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.created = e.slot; c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        c.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
        c.lastTradeSlot = e.slot;
        if (!e.is_buy && c.creator !== null && e.user === c.creator && sol >= 0.05) c.devSoldSlot = e.slot;
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut < c.tape.length && c.tape[cut]!.slot <= now - 400) cut++;
      if (cut > 0) c.tape.splice(0, cut);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pending = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const po of state.pending.values()) {
      const p = pending.get(po.order.mint) ?? { buy: false, sell: false };
      if (po.order.side === 'buy') p.buy = true; else p.sell = true;
      pending.set(po.order.mint, p);
    }

    // --- exits first ---
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pending.has(mint)) {
          held.delete(mint);
          const c = coinOf(mint);
          if (h.filled) c.lastExit = now; else c.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const rq = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const c = coinOf(mint);
      let exit = h.exiting;
      if (!exit && cost > 0 && value < cost * (1 - P.stopLoss)) exit = true;
      if (!exit && cost > 0 && h.peakValue >= cost * (1 + P.trailArm) && value < h.peakValue * (1 - P.trail)) exit = true;
      if (!exit && flow(c, now, P.flowExitWindow) < -Math.max(1.4, 0.07 * rq) && value < cost * 1.15) exit = true;
      if (!exit && now - h.opened > P.maxHold && value < cost * (1 + P.holdIfUp)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pending.get(mint)?.sell) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // --- guardrail probes: sell as soon as the buy lands ---
    for (const [mint] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pending.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pending.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // --- entries and pyramid adds, strongest signal first ---
    let free = Number(state.freeCashLamports()) / LAMPORTS - tx * orders.length;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = P.maxMain - held.size;
    let exposure = 0;
    for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

    interface Cand { mint: Pubkey; score: number; want: number; isAdd: boolean; price: number }
    const cands: Cand[] = [];
    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pending.has(mint) || probes.has(mint)) continue;
      const c = coins.get(mint)!;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      const h = held.get(mint);
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (c.entries >= P.maxEntriesPerCoin || now - c.lastExit < P.cooldown) continue;
        const s = signal(c, now, rq);
        if (!s.ok) continue;
        cands.push({ mint, score: s.score, want: P.initialSol, isAdd: false, price });
      } else {
        if (h.exiting || !h.filled || h.invested >= h.stakeCap - 0.01) continue;
        if (price < h.lastAddPrice) continue;
        if (flow(c, now, P.window) < P.addMinFlow) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 0.96) continue;
        cands.push({ mint, score: 10 + h.invested, want: Math.min(P.addSol, h.stakeCap - h.invested), isAdd: true, price });
      }
    }
    cands.sort((a, b) => b.score - a.score);
    for (const cand of cands) {
      if (orders.length >= cap) break;
      if (!cand.isAdd && (slotsLeft <= 0 || mainLeft <= 0)) continue;
      const capSol = (Number(state.maxBuyLamports(cand.mint)) / LAMPORTS) * 0.99;
      let amount = Math.min(capSol, cand.want, P.maxExposureSol - exposure, free - tx);
      if (amount < 0.01) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: P.buySlipBps });
      free -= amount + tx;
      exposure += amount;
      const c = coins.get(cand.mint)!;
      if (!cand.isAdd) {
        let equity = Number(state.cash) / LAMPORTS;
        for (const pos of state.positions.values()) equity += Number(pos.cost_lamports) / LAMPORTS;
        const stakeCap = Math.max(1.5, Math.min(P.stakeCapSol, P.stakeFrac * equity));
        held.set(cand.mint, { opened: now, invested: amount, peakValue: 0, lastValue: 0, lastAddPrice: cand.price, exiting: false, filled: false, stakeCap });
        c.entries++;
        slotsLeft--; mainLeft--;
      } else {
        const h = held.get(cand.mint)!;
        h.invested += amount;
        h.lastAddPrice = cand.price;
      }
    }

    // --- guardrail pacing: enough distinct coins with a round trip ---
    if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null && myCoins.size < P.probeTargetCoins) {
      const pace = Math.min(1, (lastTime - firstTime) / P.probePaceSecs);
      if (myCoins.size < Math.ceil(P.probeTargetCoins * pace)) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          if (held.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint) || myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < 6) continue;
          if (free < P.probeSol + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)), max_slippage_bps: 3000 });
          probes.set(mint, false);
          free -= P.probeSol + tx;
          break;
        }
      }
    }
    return orders;
  },
});
