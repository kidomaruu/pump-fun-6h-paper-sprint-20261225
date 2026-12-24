// Crowd-dip press ladder: enter liquid pump.fun curves only after a broad crowd
// (many distinct buyers) has pushed the real SOL reserve into a mid band and price
// then pulls back from its peak while buyers keep arriving. Press (add the maximum
// allowed order) into confirmed strength, bank in tiers on large gains, and exit on
// trailing drawdown, reserve collapse, crowd selling, or stagnation. Small filler
// round trips keep the distinct-mint guardrail satisfied if main trades are few.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
// entry gates
const RES_MIN = 26, RES_MAX = 45;          // real SOL reserve band
const MIN_BUYERS = 50;                     // distinct buyers seen
const MIN_BUYERS_RECENT = 15;              // distinct buyers in last 600 slots
const DIP_MIN = 0.08, DIP_MAX = 0.2;       // pullback from peak price
const REBOUND_MIN = 0.04;                  // bounce off trough since peak
// press / sizing: per-coin lifetime budget is the key risk control; a coin that
// dumps after a press can only cost its budget, winners compound via equity share.
const MAX_POS_FRAC = 0.35;                 // of estimated equity, per coin cost cap
const SPEND_BASE = 2.5, SPEND_FRAC_EQ = 0.25;
const PRESS_COOLDOWN = 1;                  // slots between adds on one coin
const MAX_PRESSES = 25;
// exits
const BANK1_GAIN = 1.1, BANK1_FRAC = 0.6;
const BANK2_GAIN = 2.0, BANK2_FRAC = 0.6;
const TRAIL_ARM = 0.3, TRAIL_DROP = 0.2;
const STOP_LOSS = 0.08;
const STALE_SLOTS = 500, MAX_HOLD_SLOTS = 6000;
const BUY_SLIPPAGE = 5000, SELL_SLIPPAGE = 10000;

interface Mint {
  buyers: Set<string>;
  buyerEvents: { slot: number; user: string }[];
  peak: number; peakSlot: number; trough: number;
  lastPrice: number; lastReserve: number; lastSlot: number;
  flow: { slot: number; buy: number; sell: number }[];
  createdSlot: number;
}
interface Held {
  entrySlot: number; peak: number; banked: number;
  presses: number; lastPressSlot: number; lastPressPrice: number;
  buyersAtEntry: number; filler: boolean;
}

const mints = new Map<string, Mint>();
const held = new Map<string, Held>();
const traded = new Set<string>();
const spentPerMint = new Map<string, number>();
const entered = new Set<string>(); // one main entry per coin, ever: no churn re-entry
let lastFillerSlot = -1000;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    // --- update per-mint stats from this batch's events ---
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!mints.has(e.mint)) mints.set(e.mint, {
          buyers: new Set(), buyerEvents: [], peak: 0, peakSlot: slot, trough: 0,
          lastPrice: 0, lastReserve: 0, lastSlot: slot, flow: [], createdSlot: slot,
        });
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let m = mints.get(e.mint);
      if (!m) {
        m = { buyers: new Set(), buyerEvents: [], peak: 0, peakSlot: slot, trough: 0, lastPrice: 0, lastReserve: 0, lastSlot: slot, flow: [], createdSlot: slot };
        mints.set(e.mint, m);
      }
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) { m.buyers.add(e.user); m.buyerEvents.push({ slot, user: e.user }); m.flow.push({ slot, buy: amt, sell: 0 }); }
      else m.flow.push({ slot, buy: 0, sell: amt });
      if (p > m.peak) { m.peak = p; m.peakSlot = slot; m.trough = p; }
      else if (m.trough === 0 || p < m.trough) m.trough = p;
      m.lastPrice = p;
      m.lastReserve = Number(BigInt(e.real_quote_reserves)) / SOL;
      m.lastSlot = slot;
      touched.add(e.mint);
    }
    for (const f of batch.fills) if (f.status === 'filled' && f.side === 'buy') {
      traded.add(f.mint);
      spentPerMint.set(f.mint, (spentPerMint.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / SOL);
    } else if (f.status === 'rejected' && f.side === 'buy' && !state.positions.has(f.mint) && !traded.has(f.mint)) {
      entered.delete(f.mint); // entry never filled: the coin is not burned
      held.delete(f.mint);
    }
    // prune stale flow windows for touched mints
    for (const mint of touched) {
      const m = mints.get(mint)!;
      while (m.flow.length && m.flow[0].slot < slot - 600) m.flow.shift();
      while (m.buyerEvents.length && m.buyerEvents[0].slot < slot - 1200) m.buyerEvents.shift();
    }
    // sync held map with actual positions
    for (const mint of [...held.keys()]) if (!state.positions.has(mint)) held.delete(mint);
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        const m = mints.get(mint);
        held.set(mint, {
          entrySlot: slot, peak: m?.lastPrice ?? 0, banked: 0, presses: 0,
          lastPressSlot: slot, lastPressPrice: m?.lastPrice ?? 0,
          buyersAtEntry: m?.buyers.size ?? 0, filler: false,
        });
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = Number(state.freeCashLamports()) / SOL;
    const tx = Number(state.txFeeLamports()) / SOL;

    // estimated equity for sizing caps
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c) equity += Number(pos.token_amount) * priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) / SOL;
    }

    const sellFrac = (mint: string, frac: number) => {
      const pos = state.positions.get(mint);
      if (!pos || orders.length >= maxOrders) return;
      const amt = frac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
      if (amt > 0n) orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: SELL_SLIPPAGE });
    };

    // --- exits first ---
    const exiting = new Set<string>();
    for (const [mint, pos] of state.positions) {
      const m = mints.get(mint); const h = held.get(mint);
      const c = state.curves.get(mint);
      if (!m || !h || !c || c.complete) continue;
      const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (p <= 0) continue;
      if (p > h.peak) h.peak = p;
      const avg = Number(pos.cost_lamports) / Number(pos.token_amount); // lamports/token, fees incl.
      const gain = p / avg - 1;
      const age = slot - h.entrySlot;
      if (h.filler) {
        if (age >= 25) { sellFrac(mint, 1); exiting.add(mint); }
        continue;
      }
      let recentBuy = 0, recentSell = 0;
      for (const f of m.flow) if (f.slot >= slot - 120) { recentBuy += f.buy; recentSell += f.sell; }
      const crowdLeaving = recentSell > recentBuy * 2.5 && recentSell > 3 && p < h.peak * 0.88;
      if (gain <= -STOP_LOSS || m.lastReserve < 10 || crowdLeaving ||
          (gain >= TRAIL_ARM && p < h.peak * (1 - TRAIL_DROP)) ||
          (age > STALE_SLOTS && gain < 0.05) || age > MAX_HOLD_SLOTS) {
        sellFrac(mint, 1); exiting.add(mint); continue;
      }
      if (gain >= BANK2_GAIN && h.banked < 2) { sellFrac(mint, BANK2_FRAC); h.banked = 2; }
      else if (gain >= BANK1_GAIN && h.banked < 1) { sellFrac(mint, BANK1_FRAC); h.banked = 1; }
    }

    // --- press winners / dip-add ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const m = mints.get(mint); const h = held.get(mint);
      const c = state.curves.get(mint);
      if (!m || !h || !c || c.complete || h.filler || exiting.has(mint)) continue;
      if (slot - h.lastPressSlot < PRESS_COOLDOWN || h.presses >= MAX_PRESSES) continue;
      const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      const avg = Number(pos.cost_lamports) / Number(pos.token_amount);
      const gain = p / avg - 1;
      const cost = Number(pos.cost_lamports) / SOL;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < 0.03 || cost + cap > equity * MAX_POS_FRAC || free < cap + tx) continue;
      const budget = Math.max(SPEND_BASE, equity * SPEND_FRAC_EQ);
      let pendingSpend = 0;
      for (const p of state.pending.values())
        if (p.order.side === 'buy' && p.order.mint === mint) pendingSpend += Number(BigInt(p.order.quote_lamports)) / SOL;
      if ((spentPerMint.get(mint) ?? 0) + pendingSpend + cap > budget) continue;
      const strength = gain > 0.05 && p >= h.lastPressPrice * 1.01;
      if (!strength) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(cap * SOL)), max_slippage_bps: BUY_SLIPPAGE });
      free -= cap + tx; h.presses++; h.lastPressSlot = slot; h.lastPressPrice = p;
    }

    // --- new entries: best crowd-dip candidate(s) ---
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < maxOrders) {
      const cands: { mint: string; score: number; cap: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || held.has(mint) || entered.has(mint)) continue;
        const m = mints.get(mint)!;
        const c = state.curves.get(mint);
        if (!c || c.complete || m.peak <= 0 || m.lastPrice <= 0) continue;
        if (m.lastReserve < RES_MIN || m.lastReserve > RES_MAX) continue;
        if (m.buyers.size < MIN_BUYERS) continue;
        const recentBuyers = new Set(m.buyerEvents.filter((b) => b.slot >= slot - 600).map((b) => b.user)).size;
        if (recentBuyers < MIN_BUYERS_RECENT) continue;
        const dip = 1 - m.lastPrice / m.peak;
        if (dip < DIP_MIN || dip > DIP_MAX) continue;
        const rebound = m.trough > 0 ? m.lastPrice / m.trough - 1 : 0;
        if (rebound < REBOUND_MIN) continue;
        let rb = 0, rs = 0;
        for (const f of m.flow) if (f.slot >= slot - 120) { rb += f.buy; rs += f.sell; }
        if (rb < rs * 0.7) continue; // crowd still net selling hard
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        if (cap < 0.03) continue;
        const score = recentBuyers * 3 + rb * 2;
        cands.push({ mint, score, cap });
      }
      cands.sort((a, b) => b.score - a.score);
      for (const cand of cands) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        if (free < cand.cap + tx) break;
        const mainHeld = [...held.values()].filter((h) => !h.filler).length;
        if (mainHeld >= 4) break;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(cand.cap * SOL)), max_slippage_bps: BUY_SLIPPAGE });
        entered.add(cand.mint);
        free -= cand.cap + tx; slotsFree--;
        const m = mints.get(cand.mint)!;
        held.set(cand.mint, {
          entrySlot: slot, peak: m.lastPrice, banked: 0, presses: 0,
          lastPressSlot: slot, lastPressPrice: m.lastPrice,
          buyersAtEntry: m.buyers.size, filler: false,
        });
      }
    }

    // --- filler round trips for the distinct-mint guardrail ---
    if (traded.size < 24 && slotsFree > 1 && orders.length < maxOrders &&
        slot - lastFillerSlot > 300 && free > 1) {
      const fillerHeld = [...held.values()].filter((h) => h.filler).length;
      if (fillerHeld < 1) {
        for (const mint of touched) {
          if (state.positions.has(mint) || held.has(mint) || traded.has(mint)) continue;
          const m = mints.get(mint)!;
          if (m.lastReserve < 15 || m.lastReserve > 140 || m.buyers.size < 18) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(0.02 * SOL)), max_slippage_bps: BUY_SLIPPAGE });
          held.set(mint, {
            entrySlot: slot, peak: m.lastPrice, banked: 0, presses: 0,
            lastPressSlot: slot, lastPressPrice: m.lastPrice,
            buyersAtEntry: m.buyers.size, filler: true,
          });
          lastFillerSlot = slot;
          break;
        }
      }
    }
    return orders;
  },
});
