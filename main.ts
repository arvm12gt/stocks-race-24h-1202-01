// Stocks Race 24h — four-asset relative-strength rotation + spread mean reversion.
// Tokenized stocks (NVDAx / QQQx / SPYx / TSLAx), 1-minute bars, $1,000 start, long only.
// Design: most entrants run single-asset momentum or buy-and-hold and die on the dev
// gate or the drawdown line. This bot rotates into the strongest 2-hour move across
// four assets, adds one tranche as the move confirms, and buys deep dips against the
// 4-hour mean only when the asset itself is oversold — with loss guards baked in
// (trailing stop, hard stop, equity circuit breaker) so the gate is passed robustly
// first and the upside is whatever the race day offers.
// Revision: range-mode hard stop tightened 0.8% -> 0.6% (see RANGE_STOP_BPS) — the
// overnight fade block lost -$1.37 on two dip buys stopped out at -0.8%.
// All money math is BigInt end to end. Deterministic: no clock, no randomness, no env.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];
type Mode = 'rot' | 'range';

// --- tuned parameters (coarse, round thresholds; validated on the dev window) ---
const START_BAR = 250; // need 240 bars of history before the first trade
const LAST_ENTRY_BAR = 1425; // no new entries in the final ~15 minutes
const MAX_SLIPPAGE_BPS = 150;
const MAX_ROT_POSITIONS = 2;
const ROT_TRIG_BPS = 80n; // 2h return >= +0.80% to rotate in
const ROT_ER_MIN = 120000n; // efficiency ratio (2h) >= 0.12: the move must be efficient, not noise
const ROT_SIZE_BPS = 3000n; // 30% of equity per rotation position
const ROT_TRAIL_BPS = 120n; // trailing stop 1.2% below the peak since entry
const ROT_STOP_BPS = 150n; // hard stop 1.5% below average cost
const ADD_TRIG_BPS = 140n; // one 15% add-on tranche when the 2h return reaches +1.40%
const ADD_SIZE_BPS = 1500n;
const RANGE_DIP_BPS = 90n; // buy 0.9% below the 240-bar mean
const RANGE_DIP_TRIG_BPS = 50n; // ...while the 2h return is <= -0.5% (oversold)
const RANGE_SIZE_BPS = 2000n; // 20% of equity per reversion position
const RANGE_TARGET_BPS = 80n; // take profit +0.8% above average cost
const RANGE_STOP_BPS = 60n; // hard stop 0.6% below average cost (revision: was 0.8% —
// the overnight fade block lost -$1.37 on two dip buys stopped out at -0.8%,
// so losers are cut 0.2% earlier while entries and targets stay unchanged)
const MIN_NOTIONAL = 1000000n; // $1 minimum buy (quote units)
const BPS = 10000n;

interface SymState {
  closes: bigint[];
  emaFast: bigint; // EMA(12), fixed point x1e6
  emaSlow: bigint; // EMA(48), fixed point x1e6
  peak: bigint; // highest close since the current position opened
  mode: Mode; // mode of the currently open position
  pendingMode: Mode; // mode of the last buy order sent for this symbol
  open: boolean; // a position was open at the last decision
  added: boolean; // the add-on tranche was already used for this position
}

const state: Record<Sym, SymState> = {
  NVDAX: fresh(),
  QQQX: fresh(),
  SPYX: fresh(),
  TSLAX: fresh(),
};

function fresh(): SymState {
  return { closes: [], emaFast: 0n, emaSlow: 0n, peak: 0n, mode: 'range', pendingMode: 'range', open: false, added: false };
}

let startEquity = 0n;

function onClose(sym: Sym, close: bigint): void {
  const a = state[sym];
  a.closes.push(close);
  if (a.closes.length > 400) a.closes.shift();
  if (a.closes.length === 1) {
    a.emaFast = close * 1000000n;
    a.emaSlow = close * 1000000n;
  } else {
    // EMA(12): k = 2/13 ; EMA(48): k = 2/49, both fixed point x1e6
    a.emaFast = (close * 1000000n * 153846n + a.emaFast * 846154n) / 1000000n;
    a.emaSlow = (close * 1000000n * 40816n + a.emaSlow * 959184n) / 1000000n;
  }
}

/** Mean of the last w closes (or fewer while warming up). */
function meanOf(sym: Sym, w: number): bigint {
  const cl = state[sym].closes;
  const n = cl.length;
  const m = Math.min(w, n);
  let sum = 0n;
  for (let i = n - m; i < n; i++) sum += cl[i];
  return sum / BigInt(m);
}

/** Return over the last w bars, in bps (10000 = +100%). 0 while warming up. */
function retN(sym: Sym, w: number): bigint {
  const cl = state[sym].closes;
  const n = cl.length;
  if (n <= w) return 0n;
  const old = cl[n - 1 - w];
  return ((cl[n - 1] - old) * BPS) / old;
}

/** Kaufman efficiency ratio over the last w bars, fixed point x1e6. 0 while warming up. */
function erN(sym: Sym, w: number): bigint {
  const cl = state[sym].closes;
  const n = cl.length;
  if (n <= w) return 0n;
  let sum = 0n;
  for (let i = n - w; i < n; i++) {
    const d = cl[i] - cl[i - 1];
    sum += d < 0n ? -d : d;
  }
  if (sum === 0n) return 0n;
  const net = cl[n - 1] - cl[n - 1 - w];
  const an = net < 0n ? -net : net;
  return (an * 1000000n) / sum;
}

/** Highest close of the last w bars. */
function donHi(sym: Sym, w: number): bigint {
  const cl = state[sym].closes;
  const n = cl.length;
  const m = Math.min(w, n);
  let hi = 0n;
  for (let i = n - m; i < n; i++) if (cl[i] > hi) hi = cl[i];
  return hi;
}

function decide(st: BarsState): OrderInput[] {
  if (startEquity === 0n) startEquity = st.equity;
  const orders: OrderInput[] = [];
  const barIdx = st.seq;
  if (barIdx < START_BAR || barIdx > LAST_ENTRY_BAR) return orders;
  // Circuit breaker: halve sizes at -2% equity, stop new entries at -3%.
  const cb = st.equity < (startEquity * 97n) / 100n ? 0 : st.equity < (startEquity * 98n) / 100n ? 1 : 2;
  let rotCount = 0;
  for (const s of SYMBOLS) if (state[s].open && state[s].mode === 'rot') rotCount++;

  for (const sym of SYMBOLS) {
    const a = state[sym];
    const close = a.closes[a.closes.length - 1];
    const pos = st.positions.get(sym);
    const r120 = retN(sym, 120);
    const er = erN(sym, 120);
    const mean240 = meanOf(sym, 240);
    const hi240 = donHi(sym, 240);

    if (pos) {
      if (!a.open) {
        a.open = true;
        a.peak = close;
        a.mode = a.pendingMode;
        a.added = false;
      } else if (close > a.peak) {
        a.peak = close;
      }
      // Average cost per unit, price scale 7: cost_quote_units * 1e9 / qty.
      const cost = (pos.cost * 1000000000n) / pos.qty;
      let exit = false;
      if (a.mode === 'rot') {
        if (close <= (a.peak * (BPS - ROT_TRAIL_BPS)) / BPS) exit = true; // trailing stop
        if (r120 <= 0n) exit = true; // the 2h move is over
        if (close <= (cost * (BPS - ROT_STOP_BPS)) / BPS) exit = true; // hard stop
      } else {
        if (close >= mean240) exit = true; // reverted to the 4h mean
        if (close >= (cost * (BPS + RANGE_TARGET_BPS)) / BPS) exit = true; // target
        if (close <= (cost * (BPS - RANGE_STOP_BPS)) / BPS) exit = true; // hard stop
      }
      if (exit) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        a.open = false;
        a.added = false;
        if (a.mode === 'rot') rotCount--;
        continue;
      }
      // One add-on tranche while a rotation position is strengthening.
      if (a.mode === 'rot' && !a.added && r120 >= ADD_TRIG_BPS && cb > 0) {
        let notional = (st.equity * ADD_SIZE_BPS) / BPS;
        const room = st.weightRoom(sym);
        if (notional > room) notional = room;
        if (notional > st.cash) notional = st.cash;
        if (notional >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.added = true;
        }
      }
      continue;
    }

    a.open = false;
    if (cb === 0) continue;
    let sizeBps = 0n;
    let mode: Mode = 'range';
    // Rotation: strong, efficient 2h move making a new 4h high.
    if (rotCount < MAX_ROT_POSITIONS && r120 >= ROT_TRIG_BPS && er >= ROT_ER_MIN && close >= (hi240 * 999n) / 1000n) {
      sizeBps = ROT_SIZE_BPS;
      mode = 'rot';
    } else if (close <= (mean240 * (BPS - RANGE_DIP_BPS)) / BPS && r120 <= -RANGE_DIP_TRIG_BPS) {
      // Reversion: a real dip below the 4h mean while the asset is oversold.
      sizeBps = RANGE_SIZE_BPS;
      mode = 'range';
    }
    if (sizeBps > 0n) {
      if (cb === 1) sizeBps /= 2n;
      let notional = (st.equity * sizeBps) / BPS;
      const room = st.weightRoom(sym);
      if (notional > room) notional = room;
      if (notional > st.cash) notional = st.cash;
      if (notional >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        a.pendingMode = mode;
        if (mode === 'rot') rotCount++;
      }
    }
  }
  return orders;
}

await runBars({
  onBatch(st: BarsState) {
    for (const sym of SYMBOLS) {
      const c = st.close(sym);
      if (c !== null) onClose(sym, c);
    }
    if (st.warmingUp) return [];
    return decide(st);
  },
});
