// Stocks Race 24h — causal wave-rider bot (bars-replay/v1, Node 22).
//
// Strategy (see src/strategy.ts for the rules and their backtest numbers):
// two tiers over EMA12/EMA48 trend + 30-bar momentum, trailing-stop and
// hard-stop exits staged in two slices, 10-bar re-entry cooldown.
// Deterministic: float64 arithmetic only, no clock, no randomness, no
// network, no files outside the repository.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { createBot, type BotInput, type PositionView } from './src/strategy.ts';

const MAX_SLIPPAGE_BPS = 200;
const QUOTE_SCALE = 6; // micro-USDC per USDC

const bot = createBot();

function toUsdc(raw: string, scale: number): number {
  return Number(raw) / 10 ** scale;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const closes = new Map<string, number>();
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      closes.set(bar.symbol, toUsdc(bar.c, meta.price_scale));
    }
    const positions = new Map<string, PositionView>();
    for (const [symbol, p] of state.positions) {
      const meta = state.symbols.get(symbol);
      if (meta === undefined) continue;
      positions.set(symbol, {
        qty: toUsdc(p.qty, meta.qty_scale),
        cost: toUsdc(p.cost, QUOTE_SCALE),
      });
    }
    const input: BotInput = {
      seq: state.seq,
      symbols: [...state.symbols.keys()],
      closes,
      cash: toUsdc(state.account.cash_quote_units, QUOTE_SCALE),
      equity: toUsdc(state.account.equity_quote_units, QUOTE_SCALE),
      positions,
      warmingUp: state.warmingUp,
    };
    const decisions = bot.decide(input);
    const orders: OrderInput[] = [];
    for (const d of decisions) {
      if (d.side === 'buy') {
        const meta = state.symbols.get(d.symbol);
        if (meta === undefined) continue;
        let micro = BigInt(Math.floor(d.notionalUsdc * 10 ** QUOTE_SCALE));
        const room = state.weightRoom(d.symbol);
        if (micro > room) micro = room;
        if (micro < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        orders.push({
          side: 'buy',
          symbol: d.symbol,
          notional_quote_units: micro,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        console.error(
          `[bar ${state.seq}] BUY ${d.symbol} $${(Number(micro) / 1e6).toFixed(2)} (cash $${input.cash.toFixed(2)}, equity $${input.equity.toFixed(2)})`,
        );
      } else {
        const meta = state.symbols.get(d.symbol);
        const held = state.positions.get(d.symbol);
        if (meta === undefined || held === undefined) continue;
        const heldRaw = BigInt(held.qty);
        // When the strategy sells the whole remaining position, send the
        // exact raw quantity the harness reports instead of converting the
        // float back: the float round-trip can leave one raw unit of dust
        // behind, which would keep a ghost position open.
        const isFullSell = d.qtyTokens >= toUsdc(held.qty, meta.qty_scale) * (1 - 1e-12);
        let raw = isFullSell
          ? heldRaw
          : BigInt(Math.round(d.qtyTokens * 10 ** meta.qty_scale));
        if (raw > heldRaw) raw = heldRaw;
        if (raw <= 0n) continue;
        orders.push({
          side: 'sell',
          symbol: d.symbol,
          qty: raw,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        console.error(
          `[bar ${state.seq}] SELL ${d.symbol} ${d.qtyTokens.toFixed(4)} tokens (of ${toUsdc(held.qty, meta.qty_scale).toFixed(4)}${isFullSell ? ', full position' : ''})`,
        );
      }
    }
    return orders;
  },
  onDone(state: BarsState) {
    console.error(
      `[done] final cash $${toUsdc(state.account.cash_quote_units, QUOTE_SCALE).toFixed(2)}, equity $${toUsdc(state.account.equity_quote_units, QUOTE_SCALE).toFixed(2)}`,
    );
  },
});
