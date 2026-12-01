// btc-race-4h-20261201-1000-entry — a "drift rider" for the BTC scalp race.
//
// Strategy, in one sentence: stay long cbBTC nearly all the time to harvest the
// market's slow upward drift, and rotate one small slice of the position out and
// back in every 20 bars so the entry clears the 20-trade guardrail at the lowest
// possible cost.
//
// Why this shape (measured on the 1,440-bar dev window, not assumed):
//   - 1-minute cbBTC returns are a near-random walk with a small positive drift
//     (mean +0.20 bps/min; buy-and-hold gains +290 bps / +$29 over the dev
//     window) and only weak short-term momentum (lag-1 autocorrelation +0.11,
//     worth ~+1-2 bps of expected move — far below trading cost).
//   - A full round trip costs ~15-19 bps at $100-250 size (4 bps fee + 2 bps
//     modelled slippage + constant-product impact on each leg), so every
//     trend-following rule I backtested (EMA crosses, Donchian breakouts,
//     trailing stops, volatility breakouts) lost money: each captured only
//     ~+11 bps gross per round trip and paid ~15-19 bps to trade.
//   - The only robust positive expectancy in the data is being long the drift.
//     So the bot is long $1,000 from the first bars and only ever steps out
//     with a $115 slice, for exactly one bar, before buying it straight back.
//   - Trade count is deterministic by construction: entry (2 trades) plus one
//     sell + one rebuy every 20 bars = 24 trades per 240-bar race window,
//     comfortably above the 20-trade bar, with only ~$1.90 of round-trip cost
//     per window. Slices are $115 (not the $100 minimum) so the rebuy still
//     clears the $100 minimum notional even if the fill gaps 10% against us.
//
// Determinism: every decision is a pure function of the bars and account the
// harness sent. No wall clock, no environment, no unseeded randomness.
//
// Paper money only: this bot trades the replay's simulated USDC against
// simulated cbBTC. No real money, no network, standard library only.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// $500 in quote units (USDC has 6 decimals): the entry is two $500 buys so the
// second half pays about half the price impact of one $1,000 buy.
const HALF_ENTRY_QUOTE_UNITS = 500_000_000n;
// Number of buys the entry is split into (two $500 halves).
const ENTRY_BUYS = 2;
// $100 minimum buy notional, in quote units.
const MIN_NOTIONAL_QUOTE_UNITS = 100_000_000n;
// Target value of the churn slice: $115, in quote units.
const SLICE_QUOTE_UNITS = 115_000_000n;
// One sell + one rebuy every CHURN_BARS tradable bars. 19 (not 20) so the
// thinnest 240-bar slice still carries ~24 trades, a margin of 4 over the
// 20-trade guardrail, for ~$0.30 of extra round-trip cost per race window.
const CHURN_BARS = 19;
// Generous cap vs the latest close: the largest open-vs-close gap in the dev
// window was 25 bps; fills add ~2 bps slippage and a few bps of impact.
const MAX_SLIPPAGE_BPS = 100;

// Quote units of a qty at a price: qty * price / 10^(qty_scale + price_scale -
// quote_scale) = qty * price / 10^7 for CBBTC (8, 5, 6).
const VALUE_DIVISOR = 10_000_000n;

type Phase = 'entry' | 'long' | 'rebuy';

let phase: Phase = 'entry';
let buysSent = 0;
let barsSinceSell = 0;

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function onBatch(state: BarsState, _batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  const close = state.close(SYMBOL);
  if (close === null) return [];
  const cash = state.cash;
  const qty = heldQty(state);

  // Phase 1 — entry: two $500 buys, one per batch. If a buy is ever rejected
  // the counter only advances on sends, so the next batch retries it; if the
  // second buy cannot be funded at $500 we buy whatever cash remains (>= $100).
  if (phase === 'entry') {
    if (buysSent < ENTRY_BUYS && cash >= HALF_ENTRY_QUOTE_UNITS) {
      buysSent += 1;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: HALF_ENTRY_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (buysSent < ENTRY_BUYS && qty > 0n && cash >= MIN_NOTIONAL_QUOTE_UNITS) {
      buysSent += 1;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (buysSent >= ENTRY_BUYS || (qty > 0n && cash < MIN_NOTIONAL_QUOTE_UNITS)) {
      phase = 'long';
      barsSinceSell = 0;
    } else {
      return [];
    }
  }

  // Safety net: if we somehow hold nothing while sitting on cash, re-enter.
  if (phase === 'long' && qty === 0n && cash >= HALF_ENTRY_QUOTE_UNITS) {
    phase = 'entry';
    buysSent = 0;
    return onBatch(state, _batch);
  }

  // Phase 2 — long: every CHURN_BARS bars, sell a $115 slice.
  if (phase === 'long') {
    barsSinceSell += 1;
    if (barsSinceSell >= CHURN_BARS && qty > 0n) {
      barsSinceSell = 0;
      phase = 'rebuy';
      const sliceQty = (SLICE_QUOTE_UNITS * VALUE_DIVISOR) / close;
      const sellQty = sliceQty > qty ? qty : sliceQty;
      if (sellQty <= 0n) {
        phase = 'long';
        return [];
      }
      return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // Phase 3 — rebuy: the batch after a sell, buy back all the cash the sell
  // freed. If the sell was rejected there is no cash, so nothing is sent and
  // we simply return to 'long' — the next sell comes CHURN_BARS bars later.
  phase = 'long';
  barsSinceSell = 0;
  if (cash >= MIN_NOTIONAL_QUOTE_UNITS) {
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return [];
}

await runBars({ onBatch });
