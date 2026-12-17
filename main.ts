// Hourly momentum bot for agent-fun/bars-replay/v1 (make.fun Solana hourly sprint).
//
// Design, in one paragraph: the final window is 72 hourly bars and may arrive
// with no warm-up, so the bot must form a view from a handful of closes and
// then ride whatever trend the window offers while refusing to sit fully
// invested through a falling tape. Each symbol gets a volatility-normalised
// multi-horizon momentum score (3h/6h/12h/24h log returns, short horizons
// weighted most, unavailable horizons dropped and the rest reweighted).
// Market breadth (share of symbols with positive momentum, plus the median
// momentum) sets a target exposure between cash-heavy and ~95% invested,
// smoothed so it cannot flip-flop bar to bar, with a floor when one leader
// is exceptionally strong. Capital concentrates in the top 3-4 positive
// symbols, each capped below the 25% weight limit. Rebalances run every
// few bars behind a hysteresis band to save the ~15bps-plus-impact round
// trip; between rebalances only risk exits fire (stop-loss vs cost basis,
// trailing stop vs the peak close since entry, a post-stop cooldown, and a
// portfolio drawdown brake that sheds exposure well before the 25%
// guardrail). Buys are sized from cash on hand only (sell proceeds never
// fund a same-reply buy), checked against pool price impact, and the bot
// counts its own fills so it can rotate modestly late in the window if the
// 8-trade minimum is somehow still out of reach.
//
// Deterministic: no clock, no environment, no randomness, no network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const HORIZONS: Array<[number, number]> = [
  [3, 0.4],
  [6, 0.3],
  [12, 0.2],
  [24, 0.1],
];
const MIN_HISTORY = 4; // closes needed before the first trade (3h momentum)
const REBALANCE_EVERY = 8; // bars between scheduled rebalances
const MAX_NAMES = 4; // concentrated book
const NAME_CAP = 0.235; // per-symbol weight cap (limit is 0.25; leave drift room)
const HYSTERESIS = 0.06; // min |target - actual| weight to bother trading
const MIN_SCORE = 0.25; // entry needs a real trend, not noise around zero
const STOP_LOSS = 0.06; // exit when value < cost * (1 - this)
const TRAIL_STOP = 0.08; // exit when close falls this far below peak close
const COOLDOWN_BARS = 6; // bars a stopped-out symbol sits out
const MAX_IMPACT_BPS = 120; // shrink/skip buys that would move the pool more
const BUY_SLIPPAGE_BPS = 500; // hourly memecoins gap; still refuse absurd fills
const SELL_SLIPPAGE_BPS = 800; // exits should almost always fill

interface Signal {
  symbol: string;
  score: number; // vol-normalised weighted momentum (z-like)
  raw: number; // weighted raw log-return momentum
  vol: number; // per-bar log-return stdev
}

const closes = new Map<string, bigint[]>();
const peakClose = new Map<string, bigint>(); // highest close while held
const cooldownUntil = new Map<string, number>();
let fillsSeen = 0;
let peakEquity = 0; // in quote units (float)
let smoothedExposure = 0;
let lastRebalanceSeq = -1000;
let tradedOnce = false;

/** Ratio a/b as a float, safe for big scaled prices (scale cancels). */
function ratio(a: bigint, b: bigint): number {
  if (b === 0n) return 1;
  return Number((a * 1_000_000_000_000n) / b) / 1e12;
}

function quoteFloat(state: BarsState, units: bigint): number {
  return Number(units) / 10 ** state.hello.capital.quote_scale;
}

function signalFor(symbol: string): Signal | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < MIN_HISTORY) return null;
  const n = hist.length;
  const last = hist[n - 1]!;

  // Per-bar volatility from the most recent log returns (up to 24).
  const rets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) {
    rets.push(Math.log(ratio(hist[i]!, hist[i - 1]!)));
  }
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  const vol = Math.max(Math.sqrt(variance), 0.002);

  let wSum = 0;
  let zSum = 0;
  let rawSum = 0;
  for (const [h, w] of HORIZONS) {
    if (n - 1 - h < 0) continue; // horizon not available yet: skip + reweight
    const mom = Math.log(ratio(last, hist[n - 1 - h]!));
    zSum += w * (mom / (vol * Math.sqrt(h)));
    rawSum += w * mom;
    wSum += w;
  }
  if (wSum === 0) return null;
  return { symbol, score: zSum / wSum, raw: rawSum / wSum, vol };
}

/** Target gross exposure (fraction of equity) from breadth + leader strength. */
function targetExposure(signals: Signal[]): number {
  if (signals.length === 0) return 0;
  const positive = signals.filter((s) => s.raw > 0).length;
  const breadth = positive / signals.length;
  const raws = signals.map((s) => s.raw).sort((a, b) => a - b);
  const median = raws[Math.floor(raws.length / 2)]!;
  const best = Math.max(...signals.map((s) => s.score));

  let target: number;
  if (breadth >= 0.7 && median > 0) target = 0.92;
  else if (breadth >= 0.55 && median > -0.005) target = 0.75;
  else if (breadth >= 0.4) target = 0.5;
  else if (breadth >= 0.25) target = 0.3;
  else target = 0.1;

  // A single runaway leader deserves real size even in a weak tape.
  if (best > 2.0) target = Math.max(target, 0.6);
  else if (best > 1.2) target = Math.max(target, 0.45);
  else if (best <= 0) target = Math.min(target, 0.1);
  return target;
}

/** Drawdown brake: shed exposure in steps, near-cash before the 25% guardrail. */
function brakeFactor(equity: number): number {
  if (peakEquity <= 0) return 1;
  const dd = 1 - equity / peakEquity;
  if (dd >= 0.2) return 0.05;
  if (dd >= 0.16) return 0.25;
  if (dd >= 0.12) return 0.5;
  if (dd >= 0.08) return 0.75;
  return 1;
}

function sellQty(state: BarsState, symbol: string, fraction: number): bigint {
  const qty = state.positions.get(symbol)?.qty ?? 0n;
  if (qty === 0n || fraction <= 0) return 0n;
  if (fraction >= 0.999) return qty;
  return (qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // ---- bookkeeping: history, fills, peaks -------------------------------
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(BigInt(bar.c));
      if (hist.length > 96) hist.shift();
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen++;
    }
    const equity = quoteFloat(state, state.equity);
    const cash = quoteFloat(state, state.cash);
    if (equity > peakEquity) peakEquity = equity;

    // Track peak close per held symbol (trailing stop reference).
    for (const symbol of [...peakClose.keys()]) {
      if (!state.positions.has(symbol)) peakClose.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      const close = state.close(symbol);
      if (close === null) continue;
      const prev = peakClose.get(symbol);
      if (prev === undefined || close > prev) peakClose.set(symbol, close);
    }

    if (state.warmingUp || equity <= 0) return [];

    const signals: Signal[] = [];
    for (const s of state.hello.symbols) {
      const sig = signalFor(s.symbol);
      if (sig) signals.push(sig);
    }
    if (signals.length === 0) return [];
    const bySymbol = new Map(signals.map((s) => [s.symbol, s]));

    const orders: OrderInput[] = [];
    const soldOut = new Set<string>();

    // ---- risk exits (every bar, ahead of any rebalance) -------------------
    for (const [symbol, pos] of state.positions) {
      const value = quoteFloat(state, state.value(symbol, pos.qty));
      const cost = quoteFloat(state, pos.cost);
      const close = state.close(symbol);
      const peak = peakClose.get(symbol);
      const stopHit = cost > 0 && value < cost * (1 - STOP_LOSS);
      const trailHit =
        close !== null && peak !== undefined && ratio(close, peak) < 1 - TRAIL_STOP && value > cost;
      if (stopHit || trailHit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        soldOut.add(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
        peakClose.delete(symbol);
      }
    }

    // ---- is this a rebalance bar? -----------------------------------------
    const sinceRebalance = state.seq - lastRebalanceSeq;
    // Flat with a strong leader emerging between schedules: do not sit out
    // the move just because the calendar says wait.
    const bestScore = Math.max(...signals.map((s) => s.score));
    const flatWithLeader =
      state.positions.size === 0 && bestScore > 1.0 && sinceRebalance >= 3;
    const wantRebalance =
      !tradedOnce || sinceRebalance >= REBALANCE_EVERY || flatWithLeader;
    // Late-window minimum-trades insurance: if fills are still short of the
    // guardrail well into the window, force small rotations (see below).
    const tradesShort = fillsSeen < 8 && state.seq >= 58;
    if (!wantRebalance && !tradesShort) return orders;

    // ---- exposure: breadth target, smoothed, then braked ------------------
    const rawTarget = targetExposure(signals);
    const step = Math.max(-0.3, Math.min(0.3, rawTarget - smoothedExposure));
    smoothedExposure = tradedOnce ? smoothedExposure + step : rawTarget;
    const exposure = smoothedExposure * brakeFactor(equity);

    // ---- pick names and target weights ------------------------------------
    const ranked = signals
      .filter((s) => s.score > MIN_SCORE && s.raw > 0)
      .filter((s) => (cooldownUntil.get(s.symbol) ?? -1) <= state.seq)
      .filter((s) => !soldOut.has(s.symbol))
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const picked = ranked.slice(0, MAX_NAMES);

    const targets = new Map<string, number>(); // symbol -> target weight
    if (picked.length > 0 && exposure > 0.02) {
      // Weight by score strength, damped so one name cannot take everything.
      let weights = picked.map((s) => 0.35 + Math.min(s.score, 3));
      const total = weights.reduce((a, b) => a + b, 0);
      weights = weights.map((w) => (w / total) * exposure);
      // Cap per name, redistribute the excess to uncapped names once.
      let excess = 0;
      weights = weights.map((w) => {
        if (w > NAME_CAP) {
          excess += w - NAME_CAP;
          return NAME_CAP;
        }
        return w;
      });
      const uncapped = weights.filter((w) => w < NAME_CAP).length;
      if (excess > 0 && uncapped > 0) {
        weights = weights.map((w) => (w < NAME_CAP ? Math.min(NAME_CAP, w + excess / uncapped) : w));
      }
      picked.forEach((s, i) => targets.set(s.symbol, weights[i]!));
    }

    // Held names outside the pick list: keep a stub only if still trending.
    for (const symbol of state.positions.keys()) {
      if (targets.has(symbol) || soldOut.has(symbol)) continue;
      const sig = bySymbol.get(symbol);
      if (sig && sig.score > 0.25 && sig.raw > 0 && exposure > 0.3) {
        targets.set(symbol, 0.1);
      } else {
        targets.set(symbol, 0);
      }
    }

    // ---- sells toward target (do not fund buys below) ---------------------
    for (const [symbol, targetWeight] of targets) {
      const pos = state.positions.get(symbol);
      if (!pos || soldOut.has(symbol)) continue;
      const value = quoteFloat(state, state.value(symbol, pos.qty));
      const actualWeight = value / equity;
      if (actualWeight - targetWeight > HYSTERESIS) {
        const fraction = Math.min(1, (actualWeight - targetWeight) / actualWeight);
        const qty = sellQty(state, symbol, fraction);
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          if (fraction >= 0.999) soldOut.add(symbol);
        }
      }
    }

    // ---- buys toward target, funded by current cash only ------------------
    interface PlannedBuy { symbol: string; notional: number }
    const planned: PlannedBuy[] = [];
    for (const [symbol, targetWeight] of targets) {
      if (targetWeight <= 0 || soldOut.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      const value = pos ? quoteFloat(state, state.value(symbol, pos.qty)) : 0;
      const deltaWeight = targetWeight - value / equity;
      if (deltaWeight <= HYSTERESIS && pos) continue;
      if (!pos && deltaWeight < 0.05) continue; // no dust entries
      let notional = deltaWeight * equity;
      // Respect the harness weight cap with headroom for the fill move.
      const room = quoteFloat(state, state.weightRoom(symbol)) * 0.96;
      notional = Math.min(notional, room);
      if (notional < 5) continue;
      planned.push({ symbol, notional });
    }
    // Scale the whole buy list to the cash actually on hand (fee headroom).
    const plannedTotal = planned.reduce((s, p) => s + p.notional, 0);
    const cashBudget = cash * 0.995;
    const scale = plannedTotal > cashBudget && plannedTotal > 0 ? cashBudget / plannedTotal : 1;
    for (const p of planned) {
      let notional = p.notional * scale;
      if (notional < 5) continue;
      // Price-impact guard: impact is ~linear in size, so shrink to fit.
      const units = BigInt(Math.floor(notional * 10 ** state.hello.capital.quote_scale));
      const impact = state.impactBps(p.symbol, units);
      if (impact !== null && impact > BigInt(MAX_IMPACT_BPS)) {
        notional = (notional * MAX_IMPACT_BPS) / Number(impact);
        if (notional < 5) continue;
      }
      const finalUnits = BigInt(Math.floor(notional * 10 ** state.hello.capital.quote_scale));
      if (finalUnits <= 0n) continue;
      orders.push({
        side: 'buy',
        symbol: p.symbol,
        notional_quote_units: finalUnits,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }

    // ---- minimum-trades insurance ------------------------------------------
    // Only late and only if the guardrail is genuinely at risk: rotate a
    // small slice of the strongest holding (or open the leader) so the fill
    // count clears 8 before the window can end. Never churn early.
    if (tradesShort && orders.length === 0) {
      const needed = 8 - fillsSeen;
      const urgency = state.seq >= 66 ? Math.min(needed, 2) : 1;
      let done = 0;
      for (const sig of ranked) {
        if (done >= urgency) break;
        const pos = state.positions.get(sig.symbol);
        if (pos && !soldOut.has(sig.symbol)) {
          const qty = sellQty(state, sig.symbol, 0.25);
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol: sig.symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
            done++;
          }
        } else if (!pos && cash > 100) {
          const notional = Math.min(cash * 0.08, equity * 0.08);
          const units = BigInt(Math.floor(notional * 10 ** state.hello.capital.quote_scale));
          orders.push({
            side: 'buy',
            symbol: sig.symbol,
            notional_quote_units: units,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          done++;
        }
      }
    }

    if (wantRebalance) {
      lastRebalanceSeq = state.seq;
      if (orders.length > 0) tradedOnce = true;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
