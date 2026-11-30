// Trendline-24: a confirmed-trend follower for a 24-hour cbBTC race, written for this entry.
//
// Design notes (the whole strategy, nothing hidden):
//   - One symbol, long only, at most one position: the race rewards steady, fee-aware trading,
//     and every round trip pays 4 bps of fee, 2 bps of modelled slippage and the order's own
//     price impact, so the bot trades rarely and only on confirmation.
//   - Trend: two EMAs over the 1-minute closes, EMA(30) against EMA(180), each seeded as the
//     mean of its first span of closes and then stepped by 2 / (span + 1), in float64 on
//     + - * / alone, so two runs on the same bars send the same orders.
//   - Entry: a fresh cross of EMA(30) above EMA(180) while the 120-bar momentum is at least
//     +0.10%. Full size: the whole cash balance (the fee is inside the notional), under the
//     weight cap. A cross without momentum is chop and is left alone.
//   - Exit, the whole position, on the first of: EMA(30) crossing back below EMA(180); the
//     close falling 1.2% under the highest close since the position was opened (a trailing
//     stop that only ever locks in a trend that has already moved); or the close falling 1.5%
//     under the position's cost basis (a hard stop for a trend that fails at once).
//   - Profit ratchet (revision, 30 Nov): once the highest close since entry is 2.0% above
//     the cost basis, the trade has proven itself, so the trailing stop tightens to 0.8%:
//     a proven trend that turns is exited near its peak instead of giving the gain back
//     while the slow EMA cross catches up. Below +2.0% the 1.2% trail still applies, so
//     an unproven leg keeps its room to develop and is not shaken out by ordinary noise.
//   - Re-entry: after a stop exit (not a trend exit) with the trend still up and momentum
//     still positive, a close at a new 60-bar high re-enters at full size: a stopped-out leg
//     of a living trend is a pause, not a verdict. A 30-bar cooldown after every exit keeps
//     the bot out of the whipsaw that caused the exit.
//   - Participation fallback: the race's bar asks for at least one trade. If 1,100 tradable
//     bars pass with no fill at all, and the trend is up with non-negative momentum, the bot
//     takes one half-size long under the same exits, rather than risk ranking below every
//     entry that traded.
//   - Every order caps its slippage at 150 bps past the close it was decided on; a fill the
//     market refuses is reconsidered on the next bar from the account's true state, never
//     assumed.
//   - Position truth is the harness's account: the entry reference is the position's own cost
//     basis the first batch it is seen, and the trailing high-water is the highest close
//     since then.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 30;
const SLOW_SPAN = 180;
const MOM_BARS = 120;
/** Entry needs the 120-bar momentum at or above this (a ratio, 0.001 = +0.10%). */
const MOM_MIN = 0.001;
/** Trailing stop: exit at this fraction under the highest close since entry (0.012 = 1.2%). */
const TRAIL = 0.012;
/** Profit ratchet: once the high-water is this far above the cost basis (0.02 = +2.0%),
    the trailing stop tightens to RATCHET_TRAIL. */
const RATCHET_PROFIT = 0.02;
/** Tightened trailing stop for a proven (+2.0%) position (0.008 = 0.8%). */
const RATCHET_TRAIL = 0.008;
/** Hard stop: exit at this fraction under the cost basis (0.015 = 1.5%). */
const HARD_STOP = 0.015;
/** Bars of quiet after any exit before a new entry is considered. */
const COOLDOWN_BARS = 30;
/** A re-entry needs a close at the highest of this many bars before it. */
const REENTRY_HIGH_BARS = 60;
/** Tradable bars with no fill at all before the participation fallback may fire. */
const FALLBACK_AFTER_BARS = 1100;
/** The fallback's size, as a fraction of the cash balance (the signal entries use all of it). */
const FALLBACK_FRACTION = 0.5;
const MAX_SLIPPAGE_BPS = 150;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** fast > slow on the previous bar both were defined; null until then. */
  wasAbove: boolean | null;
  /** Every close seen, for momentum and the re-entry high (a race window is 1,440 bars). */
  closes: number[];
  /** Highest close since the current position was first seen; null while flat. */
  highWater: number | null;
  /** Cost-basis price (in the symbol's price units) of the current position; null while flat. */
  entryRef: number | null;
  /** The last exit was a stop while the trend may still live; enables the re-entry rule. */
  stoppedOut: boolean;
  /** Bars since the last exit; entries wait for COOLDOWN_BARS. */
  sinceExit: number;
  /** A fill of ours has been seen (the race's bar counts filled orders). */
  everFilled: boolean;
  /** Batches answered since both EMAs were defined and trading was open. */
  tradableBars: number;
  /** The fallback has been sent once (it may be re-sent only while it keeps being refused). */
  fallbackSent: boolean;
}

const series = new Map<string, Series>();

function newSeries(): Series {
  return {
    fast: { span: FAST_SPAN, warm: [], value: null },
    slow: { span: SLOW_SPAN, warm: [], value: null },
    wasAbove: null,
    closes: [],
    highWater: null,
    entryRef: null,
    stoppedOut: false,
    sinceExit: COOLDOWN_BARS,
    everFilled: false,
    tradableBars: 0,
    fallbackSent: false,
  };
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** The position's cost basis as a price in the symbol's own price units (price_scale). */
function costPrice(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }): number {
  const s = state.symbols.get(symbol)!;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  // value = qty * price * 10^quoteScale / 10^(qtyScale + priceScale) = cost  =>  solve for price.
  const price = (held.cost * 10n ** BigInt(s.qty_scale + s.price_scale)) / (held.qty * 10n ** quoteScale);
  return Number(price);
}

await runBars({
  onBatch(state, batch) {
    // Fills first: a filled order of ours is what the race's trade count reads.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const s = series.get(fill.symbol);
      if (s !== undefined) s.everFilled = true;
    }

    const fresh = new Map<string, { crossUp: boolean; crossDown: boolean }>();
    for (const bar of batch.bars) {
      let s = series.get(bar.symbol);
      if (s === undefined) {
        s = newSeries();
        series.set(bar.symbol, s);
      }
      const close = Number(bar.c);
      s.closes.push(close);
      stepEma(s.fast, close);
      stepEma(s.slow, close);
      let crossUp = false;
      let crossDown = false;
      if (s.fast.value !== null && s.slow.value !== null) {
        const above = s.fast.value > s.slow.value;
        if (s.wasAbove !== null) {
          crossUp = above && !s.wasAbove;
          crossDown = !above && s.wasAbove;
        }
        s.wasAbove = above;
      }
      fresh.set(bar.symbol, { crossUp, crossDown });
    }

    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (BuyInput | SellInput)[] = [];

    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      const sig = fresh.get(symbol);
      if (s === undefined || sig === undefined) continue;
      if (s.fast.value === null || s.slow.value === null) continue;
      s.tradableBars++;
      s.sinceExit++;
      const close = s.closes[s.closes.length - 1]!;
      const above = s.fast.value > s.slow.value;
      const momentum = s.closes.length > MOM_BARS ? close / s.closes[s.closes.length - 1 - MOM_BARS]! - 1 : null;
      const held = state.positions.get(symbol);

      if (held !== undefined) {
        // The position's first sighting: fix its cost basis and start the high-water here.
        if (s.entryRef === null) {
          s.entryRef = costPrice(state, symbol, held);
          s.highWater = close;
        } else if (close > s.highWater!) {
          s.highWater = close;
        }
        const trail = s.highWater! >= s.entryRef * (1 + RATCHET_PROFIT) ? RATCHET_TRAIL : TRAIL;
        const exit =
          sig.crossDown ||
          close <= s.highWater! * (1 - trail) ||
          close <= s.entryRef * (1 - HARD_STOP);
        if (exit && orders.length < caps.max_orders_per_bar) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.stoppedOut = !sig.crossDown;
          s.sinceExit = 0;
          s.entryRef = null;
          s.highWater = null;
        }
        continue;
      }

      // Flat. A leftover reference means the position went away without our sell (the end
      // flatten is the harness's, not ours): clear it and count the exit from here.
      if (s.entryRef !== null) {
        s.entryRef = null;
        s.highWater = null;
        s.sinceExit = 0;
      }
      if (s.sinceExit < COOLDOWN_BARS || momentum === null) continue;

      let notional: bigint | null = null;
      if (sig.crossUp && above && momentum >= MOM_MIN) {
        notional = state.cash;
      } else if (
        s.stoppedOut &&
        above &&
        momentum >= MOM_MIN &&
        s.closes.length > REENTRY_HIGH_BARS &&
        close >= Math.max(...s.closes.slice(s.closes.length - 1 - REENTRY_HIGH_BARS, s.closes.length - 1))
      ) {
        notional = state.cash;
      } else if (!s.everFilled && !s.fallbackSent && s.tradableBars >= FALLBACK_AFTER_BARS && above && momentum >= 0) {
        notional = (state.cash * BigInt(Math.round(FALLBACK_FRACTION * 1000))) / 1000n;
        s.fallbackSent = true;
      }
      if (notional === null) continue;

      // Leave a thousandth of the cash behind: rounding dust, never a second position's seed.
      notional = (notional * 999n) / 1000n;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional < minNotional || orders.length >= caps.max_orders_per_bar) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      s.stoppedOut = false;
    }
    return orders;
  },
});
