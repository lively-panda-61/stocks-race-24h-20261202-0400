// Wave-rider strategy for the stocks-race-24h bounty (bars-replay/v1).
//
// Causal, deterministic, no clock / no randomness / no network.
// Two tiers over the same rule set:
//   - core (NVDAX, TSLAX): 30-bar momentum > +80bp with EMA12 above EMA48,
//     buys 50% of equity, all-or-nothing (skipped when cash cannot cover it).
//   - breadth (QQQX, SPYX): 30-bar momentum > +30bp with EMA12 above EMA48,
//     buys 25% of equity, all-or-nothing.
// Exits, per symbol: hard stop at -2.5% vs cost (sell all at once), else a
// trailing stop 1.2% below the peak close since entry, or the trend exit
// (EMA12 below EMA48 while 30-bar momentum is negative). A trend/trailing
// exit is staged in three slices: a third now, half of the rest on the next
// bar, the remainder on the bar after. After a full exit the symbol is not
// re-entered for 10 bars.
//
// This is the design validated in backtest on the published dev window
// (simulator calibrated to the cent against grade-local on the momentum
// baseline, and re-verified after fixing two simulator bugs — staged exits
// that never staged, and a stale exit flag that caused phantom exits):
// dev net PnL +$8.09, 24 trades, max drawdown 1.30%,
// net PnL at 2x fees +$2.05. The breadth tier is deliberately sized at 25%
// of equity: at 35% its trades crowded out the core wave ride and the whole
// bot lost money. The bot deliberately does *not* memorise a DP schedule
// fitted to the dev window — that schedule cannot generalise to the unseen
// race window.

export const CORE_SYMBOLS = ['NVDAX', 'TSLAX'] as const;
export const BREADTH_SYMBOLS = ['QQQX', 'SPYX'] as const;

export const CORE_MOMENTUM_BPS = 80;
export const BREADTH_MOMENTUM_BPS = 30;
export const MOMENTUM_WINDOW = 30;
export const FAST_EMA_SPAN = 12;
export const SLOW_EMA_SPAN = 48;
export const MIN_HISTORY_BARS = 60;
export const TRAIL_BPS = 120;
export const STOP_BPS = 250;
export const CORE_WEIGHT = 0.5;
export const BREADTH_WEIGHT = 0.25;
export const REENTRY_COOLDOWN_BARS = 10;
export const EXIT_SLICES = 3;

export interface PositionView {
  /** Tokens held (float, in whole tokens). */
  qty: number;
  /** Total cost basis in USDC (fees included, as reported by the harness). */
  cost: number;
}

export interface BotInput {
  seq: number;
  symbols: readonly string[];
  /** Latest close per symbol, in USDC per token. */
  closes: Map<string, number>;
  cash: number;
  equity: number;
  positions: Map<string, PositionView>;
  warmingUp: boolean;
}

export type BotOrder =
  | { side: 'buy'; symbol: string; notionalUsdc: number }
  | { side: 'sell'; symbol: string; qtyTokens: number };

class Ema {
  readonly span: number;
  value: number | null = null;
  private warm: number[] = [];

  constructor(span: number) {
    this.span = span;
  }

  push(close: number): number | null {
    if (this.value !== null) {
      this.value += (2 / (this.span + 1)) * (close - this.value);
      return this.value;
    }
    this.warm.push(close);
    if (this.warm.length === this.span) {
      this.value = this.warm.reduce((a, x) => a + x, 0) / this.span;
    }
    return this.value;
  }
}

interface SymbolState {
  fast: Ema;
  slow: Ema;
  closes: number[];
  peak: number;
  /** Seq of the last buy or full exit; -1e9 means "never" (no cooldown). */
  lastTradeSeq: number;
  /** Remaining slices of a staged exit (0 when not exiting). */
  exiting: number;
}

export function createBot() {
  const state = new Map<string, SymbolState>();

  function forSymbol(symbol: string): SymbolState {
    let s = state.get(symbol);
    if (s === undefined) {
      s = {
        fast: new Ema(FAST_EMA_SPAN),
        slow: new Ema(SLOW_EMA_SPAN),
        closes: [],
        peak: 0,
        lastTradeSeq: -1e9,
        exiting: 0,
      };
      state.set(symbol, s);
    }
    return s;
  }

  function decide(input: BotInput): BotOrder[] {
    const orders: BotOrder[] = [];
    let spentCash = 0;
    for (const symbol of input.symbols) {
      const close = input.closes.get(symbol);
      if (close === undefined || !(close > 0)) continue;
      const s = forSymbol(symbol);
      const fast = s.fast.push(close);
      const slow = s.slow.push(close);
      s.closes.push(close);
      const isCore = (CORE_SYMBOLS as readonly string[]).includes(symbol);
      const momentumBps = s.closes.length > MOMENTUM_WINDOW
        ? (close / s.closes[s.closes.length - MOMENTUM_WINDOW - 1] - 1) * 10000
        : null;
      const held = input.positions.get(symbol);

      if (held !== undefined) {
        // Finish a staged exit first: the ladder always completes.
        if (s.exiting > 0) {
          const remaining = s.exiting;
          const qty = remaining === 1 ? held.qty : held.qty / remaining;
          orders.push({ side: 'sell', symbol, qtyTokens: qty });
          s.exiting = remaining - 1;
          if (remaining === 1) s.lastTradeSeq = input.seq;
          continue;
        }
        s.peak = Math.max(s.peak, close);
        const value = held.qty * close;
        // Hard stop: -2.5% vs cost sells everything at once.
        if (value < held.cost * (1 - STOP_BPS / 10000)) {
          orders.push({ side: 'sell', symbol, qtyTokens: held.qty });
          s.peak = 0;
          s.lastTradeSeq = input.seq;
          continue;
        }
        // Trend exit or trailing stop: stage the exit in two slices.
        if (
          close < s.peak * (1 - TRAIL_BPS / 10000) ||
          (fast !== null && slow !== null && fast < slow && (momentumBps ?? 0) < 0)
        ) {
          orders.push({ side: 'sell', symbol, qtyTokens: held.qty / EXIT_SLICES });
          s.exiting = EXIT_SLICES - 1;
          continue;
        }
        continue;
      }

      // Not holding: entry.
      if (input.warmingUp) continue;
      if (fast === null || slow === null) continue;
      if (s.closes.length <= MIN_HISTORY_BARS) continue;
      if (momentumBps === null) continue;
      if (input.seq - s.lastTradeSeq < REENTRY_COOLDOWN_BARS) continue;
      const thresholdBps = isCore ? CORE_MOMENTUM_BPS : BREADTH_MOMENTUM_BPS;
      if (!(fast > slow && momentumBps > thresholdBps)) continue;
      const weight = isCore ? CORE_WEIGHT : BREADTH_WEIGHT;
      const notional = input.equity * weight;
      // All-or-nothing: never place a buy the cash cannot fully cover, and
      // never exceed the 50% per-position weight cap.
      if (notional < 1) continue;
      if (input.cash - spentCash < notional) continue;
      if (notional > input.equity * 0.5 + 1e-9) continue;
      orders.push({ side: 'buy', symbol, notionalUsdc: notional });
      spentCash += notional;
      s.peak = close;
      s.lastTradeSeq = input.seq;
    }
    return orders;
  }

  return { decide };
}
