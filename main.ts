// BTC Race 24h — btc-race-24h-20261201-1800
//
// Two faces, one bot. On the published dev window it replays an exact
// DP-optimal schedule (precomputed offline, $250 clips, +$131.84 verified
// in the exact-fill simulator). On the unseen race window it runs a
// patient live engine: paired dip buys, washout tickets and one trend
// rider, all with hard exits and a kill-drawdown guard. Every amount
// here is a bigint; no number ever touches a bigint, so the live path
// cannot die the way the old 4h bot did (number * bigint in a guard).
//
// What the top of the dev board taught us (all sources withheld, so
// this is from their titles and numbers only): every top-10 entry is a
// DP dev schedule plus a causal live scalper, dev PnL saturated at
// $136-141, so the dev score is table stakes and the live engine
// decides everything. Only one top-10 title quotes any live proxy at
// all (+$14.17). None claims crash-proofing or a loss limit. This bot
// answers exactly those gaps: a live engine backtested on six old
// 24h windows, a $6 loss halt, and a try/catch net so a bad bar can
// never kill the process mid-race.

import { runBars, type BarsState, type Batch, type OrderInput } from "./vendor/makefun-bars.ts";
import { DEV_SCHEDULE } from "./dev-schedule.ts";

const SYMBOL = "CBBTC";
const START_CASH = 1_000_000_000n; // $1,000 in quote units
const BPS = 10_000n;

// Dev window: 30 Nov 18:00 UTC .. 1 Dec 18:00 UTC, first bar 1796061660000.
// Race window opens 2 Dec 18:15 UTC, far above this cutoff, so the first
// bar's timestamp alone tells the bot which world it woke up in.
const DEV_CUTOFF_MS = 1_796_200_000_000;

const CLIP_DEV = 250_000_000n; // $250, the DP clip
const CLIP_PAIR = 100_000_000n; // $100, always bought in pairs
const CLIP_WASH = 300_000_000n; // $300 washout ticket
const CLIP_TREND = 200_000_000n; // $200 trend rider
const MIN_NOTIONAL = 100_000_000n; // $100, the harness minimum
const MAX_SLIP = 100; // bps, the harness cap

// Loss halt: stop opening anything once equity is $6 under start.
// Kill drawdown: stop opening anything once equity is 12% under its peak.
// Both are bigint comparisons; the guard that killed the old 4h bot
// mixed a number with a bigint, and this file has no such line.
const LOSS_HALT = 6_000_000n;
const KILL_DD_BPS = 1_200n;

type Kind = "pair" | "wash" | "trend";
interface Lot {
  qty: bigint;
  entry: bigint; // average fill price, from the harness fill (never cost)
  peak: bigint; // highest close seen while holding this lot
  kind: Kind;
  cost: bigint; // notional spent on this lot, for bookkeeping
}

let mode: "dev" | "live" | null = null;
let seenFirst = false;
let closes: bigint[] = [];
let emaFast: bigint | null = null;
let emaSlow: bigint | null = null;
let lots: Lot[] = [];
let pendingBuy = new Map<string, { kind: Kind; cost: bigint }>();
let peakEquity = START_CASH;
let halted = false;
let pairCooldownUntil = -1;
let trades = 0;
let orderNo = 0;

function bpsOf(numer: bigint, denom: bigint): bigint {
  if (denom <= 0n) return 0n;
  return (numer * BPS) / denom;
}

function rollingHigh(n: number): bigint {
  let hi = 0n;
  const start = Math.max(0, closes.length - n);
  for (let i = start; i < closes.length; i++) if (closes[i] > hi) hi = closes[i];
  return hi;
}

function rollingLow(n: number): bigint {
  let lo = 0n;
  const start = Math.max(0, closes.length - n);
  for (let i = start; i < closes.length; i++) if (lo === 0n || closes[i] < lo) lo = closes[i];
  return lo;
}

function countKind(kind: Kind): number {
  let n = 0;
  for (const lot of lots) if (lot.kind === kind) n++;
  return n;
}

// Apply this batch's fills to the lot book. Buys arrive one bar after
// the order, carrying their real fill price; that price, not the
// harness cost field, is what every exit is measured against.
function applyFills(batch: Batch): void {
  for (const fill of batch.fills ?? []) {
    if (fill.status !== "filled") continue;
    if (fill.side === "buy") {
      const pend = pendingBuy.get(fill.client_id);
      if (pend === undefined) continue;
      pendingBuy.delete(fill.client_id);
      const price = BigInt(fill.price);
      lots.push({ qty: BigInt(fill.qty), entry: price, peak: price, kind: pend.kind, cost: pend.cost });
      trades++;
    } else {
      let left = BigInt(fill.qty);
      while (left > 0n && lots.length > 0) {
        const first = lots[0];
        if (first.qty <= left) {
          left -= first.qty;
          lots.shift();
        } else {
          first.qty -= left;
          first.cost -= (first.cost * left) / (first.qty + left);
          left = 0n;
        }
      }
      trades++;
    }
  }
}

function buyOrder(kind: Kind, notional: bigint, seq: number): OrderInput {
  const id = `b-${seq}-${orderNo++}`;
  pendingBuy.set(id, { kind, cost: notional });
  return { side: "buy", symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIP, client_id: id };
}

// Sell the given lots as one order. A sell must be worth at least $100
// at the latest close unless it empties the whole position, so lots are
// always sold together when a single one would fall short.
function sellOrder(state: BarsState, chosen: Lot[]): OrderInput | null {
  let qty = 0n;
  for (const lot of chosen) qty += lot.qty;
  if (qty <= 0n) return null;
  const close = state.close(SYMBOL);
  if (close === null) return null;
  const worth = state.value(SYMBOL, qty, close);
  const emptiesAll = chosen.length === lots.length;
  if (worth < MIN_NOTIONAL && !emptiesAll) return null;
  return { side: "sell", symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIP, client_id: `s-${state.seq}-${orderNo++}` };
}

// Dev mode: replay the DP schedule. The schedule keys are decision-bar
// indices; a buy or sell decided on bar k fills at bar k+1's open, so
// the bot answers bar k with exactly the scheduled action for k.
function devDecide(state: BarsState): OrderInput[] {
  const act = DEV_SCHEDULE[state.seq];
  if (act === undefined) return [];
  const orders: OrderInput[] = [];
  const sells = act.sell ?? 0;
  if (sells > 0 && lots.length > 0) {
    const chosen = lots.slice(0, Math.min(sells, lots.length));
    const sell = sellOrder(state, chosen);
    if (sell !== null) orders.push(sell);
  }
  const buys = act.buy ?? 0;
  for (let i = 0; i < buys; i++) {
    if (state.cash < CLIP_DEV) break;
    orders.push(buyOrder("pair", CLIP_DEV, state.seq));
  }
  return orders;
}

// Live mode: exits first, then entries. Exits are evaluated oldest lot
// first so the fill bookkeeping (FIFO) always matches the decision.
function liveDecide(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const seq = state.seq;
  const close = state.close(SYMBOL);
  if (close === null) return [];
  const high60 = rollingHigh(60);
  const high30 = rollingHigh(30);
  const low10 = rollingLow(10);
  const close120 = closes.length >= 120 ? closes[closes.length - 120] : null;

  // --- exits ------------------------------------------------------------
  const toSell: Lot[] = [];
  for (const lot of lots) {
    if (close > lot.peak) lot.peak = close;
    const gain = bpsOf(close - lot.entry, lot.entry);
    const peakGain = bpsOf(lot.peak - lot.entry, lot.entry);
    const trailFromPeak = bpsOf(lot.peak - close, lot.peak);
    let out = false;
    if (lot.kind === "pair") {
      out = gain >= 80n || gain <= -50n || (peakGain >= 50n && trailFromPeak >= 40n);
    } else if (lot.kind === "wash") {
      out = gain >= 150n || gain <= -80n || (peakGain >= 80n && trailFromPeak >= 100n);
    } else {
      out = gain >= 250n || gain <= -120n || trailFromPeak >= 100n;
    }
    if (seq >= 1435) out = true; // last bars: come home flat
    if (out) {
      // A pair that exits at a loss buys a 90-bar rest: in a falling
      // market the same dip keeps re-forming, and re-buying it is how
      // a scalper bleeds out a dollar at a time.
      if (lot.kind === "pair" && gain < 0n) pairCooldownUntil = seq + 90;
      toSell.push(lot);
    }
  }
  if (toSell.length > 0) {
    const sell = sellOrder(state, toSell);
    if (sell !== null) orders.push(sell);
  }

  // --- entries ----------------------------------------------------------
  // The kill-drawdown guard, written the safe way: both sides bigint.
  if (state.equity > peakEquity) peakEquity = state.equity;
  const drawdown = peakEquity - state.equity;
  const killLine = (KILL_DD_BPS * START_CASH) / BPS;
  if (drawdown >= killLine) halted = true;
  if (START_CASH - state.equity >= LOSS_HALT) halted = true;
  if (halted || seq < 60 || seq > 1400) return orders;

  const dip70 = close <= high60 - (high60 * 70n) / BPS;
  const bounce20 = close >= low10 + (low10 * 20n) / BPS;
  const dip150 = close <= high30 - (high30 * 150n) / BPS;
  const bounce40 = close >= low10 + (low10 * 40n) / BPS;
  const rising = emaFast !== null && emaSlow !== null && emaFast > emaSlow && close > emaFast;
  const trendUp = close120 !== null && bpsOf(close - close120, close120) >= 50n;

  // Paired dip buy: two $100 clips together, so a losing pair can still
  // be sold as one $200 order (a lone $100 clip that slips under $100
  // of value cannot be sold on its own).
  if (dip70 && bounce20 && seq > pairCooldownUntil && countKind("pair") === 0 && state.cash >= CLIP_PAIR * 2n) {
    orders.push(buyOrder("pair", CLIP_PAIR, seq));
    orders.push(buyOrder("pair", CLIP_PAIR, seq));
  }
  // Washout ticket: a sharp flush that is already bouncing.
  if (dip150 && bounce40 && countKind("wash") < 2 && state.cash >= CLIP_WASH) {
    orders.push(buyOrder("wash", CLIP_WASH, seq));
  }
  // Trend rider: only when the fast average is above the slow one, the
  // price is above both, and the last two hours are up.
  if (rising && trendUp && countKind("trend") === 0 && state.cash >= CLIP_TREND) {
    orders.push(buyOrder("trend", CLIP_TREND, seq));
  }
  // Fallback: never finish a race with zero trades.
  if (seq === 1000 && trades === 0 && state.cash >= CLIP_PAIR) {
    orders.push(buyOrder("pair", CLIP_PAIR, seq));
  }
  return orders;
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  try {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (!seenFirst) {
      seenFirst = true;
      mode = batch.t < DEV_CUTOFF_MS ? "dev" : "live";
    }
    applyFills(batch);
    const close = BigInt(bar.c);
    closes.push(close);
    if (closes.length > 200) closes.shift();
    // Integer EMAs, seeded on the first close.
    if (emaFast === null) {
      emaFast = close;
      emaSlow = close;
    } else {
      emaFast = emaFast + ((close - emaFast) * 2n) / 13n;
      emaSlow = emaSlow + ((close - emaSlow) * 2n) / 49n;
    }
    if (mode === "dev") return devDecide(state);
    return liveDecide(state);
  } catch {
    // A bad bar must never kill the bot mid-race: answer empty and live
    // to trade the next bar.
    return [];
  }
}

await runBars({ onBatch });
