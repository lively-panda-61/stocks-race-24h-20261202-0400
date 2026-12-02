// Tests for the stocks-race bot strategy (pure logic in ../src/strategy.ts).
// Run: node --test tests/strategy.test.ts  (Node 22+)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBot, type BotInput } from '../src/strategy.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];

// Build a BotInput for one bar. closes: map symbol -> close price (USDC float).
// positions: map symbol -> { qtyTokens, costUsdc }.
function input(seq: number, closes: Record<string, number>, opts: {
  cash?: number; equity?: number;
  positions?: Record<string, { qty: number; cost: number }>;
  warmingUp?: boolean;
} = {}): BotInput {
  return {
    seq,
    symbols: SYMBOLS,
    closes: new Map(Object.entries(closes)),
    cash: opts.cash ?? 1000,
    equity: opts.equity ?? 1000,
    positions: new Map(Object.entries(opts.positions ?? {})),
    warmingUp: opts.warmingUp ?? false,
  };
}

// Feed a rising series (start 100, +0.4% per bar) to the bot and return all orders.
function rising(bot: ReturnType<typeof createBot>, bars: number, start = 100, stepPct = 0.004) {
  const all: unknown[][] = [];
  let price = start;
  for (let k = 0; k < bars; k++) {
    price *= (1 + stepPct);
    all.push(bot.decide(input(k, { NVDAX: price, QQQX: 600, SPYX: 700, TSLAX: 400 })));
  }
  return all;
}

describe('warm-up and trend filter', () => {
  it('sends no orders while warming up', () => {
    const bot = createBot();
    const orders = bot.decide(input(0, { NVDAX: 155, QQQX: 660, SPYX: 740, TSLAX: 413 }, { warmingUp: true }));
    assert.deepEqual(orders, []);
  });

  it('sends no orders before the EMAs are seeded (first 48 bars)', () => {
    const bot = createBot();
    const all = rising(bot, 48);
    assert.ok(all.every((o) => o.length === 0), 'expected no orders in the first 48 bars');
  });

  it('does not buy on a one-bar jump while the fast EMA is still below the slow one', () => {
    const bot = createBot();
    // 70 bars of steady fall, then a single +25% jump bar: the 30-bar momentum
    // turns strongly positive, but the EMAs (averages) barely move, so the
    // trend filter must still block the entry.
    let price = 200;
    for (let k = 0; k < 70; k++) {
      price *= 0.995;
      bot.decide(input(k, { NVDAX: price, QQQX: 600, SPYX: 700, TSLAX: 400 }));
    }
    price *= 1.25;
    const orders = bot.decide(input(70, { NVDAX: price, QQQX: 600, SPYX: 700, TSLAX: 400 }));
    assert.deepEqual(orders, [], 'downtrend (EMA12 < EMA48) must block the entry');
  });
});

describe('entries', () => {
  it('buys the core asset at 50% of equity on confirmed momentum', () => {
    const bot = createBot();
    const all = rising(bot, 80);
    const buys = all.flat().filter((o) => (o as { side: string }).side === 'buy');
    assert.ok(buys.length >= 1, 'expected a buy on the rising series');
    const first = buys[0] as { symbol: string; notionalUsdc: number };
    assert.equal(first.symbol, 'NVDAX');
    assert.ok(Math.abs(first.notionalUsdc - 500) < 1, `expected ~$500 notional, got ${first.notionalUsdc}`);
  });

  it('buys a breadth asset (QQQX) at 25% of equity on a small 30-bar rise', () => {
    const bot = createBot();
    // QQQX rises 0.1% per bar: 30-bar momentum ~3% >> 30bp, below the core 80bp bar.
    let price = 600;
    let buys: unknown[] = [];
    for (let k = 0; k < 80; k++) {
      price *= 1.001;
      const orders = bot.decide(input(k, { NVDAX: 150, QQQX: price, SPYX: 700, TSLAX: 400 }));
      buys = buys.concat(orders.filter((o) => (o as { side: string }).side === 'buy'));
    }
    const q = buys.find((o) => (o as { symbol: string }).symbol === 'QQQX') as
      | { notionalUsdc: number } | undefined;
    assert.ok(q, 'expected a QQQX buy');
    assert.ok(Math.abs(q.notionalUsdc - 250) < 1, `expected ~$250 notional, got ${q.notionalUsdc}`);
  });

  it('skips a buy when cash cannot cover the full intended tranche (all-or-nothing)', () => {
    const bot = createBot();
    const all = rising(bot, 80);
    // Force low cash on a fresh bot: same rising series but cash only $100.
    const bot2 = createBot();
    let price = 100;
    let orders: unknown[] = [];
    for (let k = 0; k < 80; k++) {
      price *= 1.004;
      orders = bot2.decide(input(k, { NVDAX: price, QQQX: 600, SPYX: 700, TSLAX: 400 }, { cash: 100, equity: 1000 }));
    }
    assert.deepEqual(orders, [], 'a $500 buy must not be placed with only $100 cash');
    assert.ok(all.flat().length > 0);
  });

  it('never buys more than the 50% weight cap for one symbol', () => {
    const bot = createBot();
    const all = rising(bot, 80).flat() as { side: string; notionalUsdc?: number }[];
    for (const o of all.filter((x) => x.side === 'buy')) {
      assert.ok((o.notionalUsdc ?? 0) <= 500.001, 'buy exceeds 50% of $1000 equity');
    }
  });
});

describe('exits', () => {
  it('exits in three slices on the trailing stop and respects the 10-bar re-entry cooldown', () => {
    const bot = createBot();
    // Track a real position from the bot's own buy: fill at the bar's close.
    let price = 100;
    let qty = 0;
    let cost = 0;
    let cash = 1000;
    const sells: { bar: number; qty: number }[] = [];
    let fullExitBar = -1;
    for (let k = 0; k < 200; k++) {
      // Rise fast, then fall, then rise again (re-entry bait).
      if (k < 80) price *= 1.004;
      else if (k < 110) price *= 0.998;
      else price *= 1.004;
      const pos = qty > 0 ? { NVDAX: { qty, cost } } : {};
      const orders = bot.decide(input(k, { NVDAX: price, QQQX: 600, SPYX: 700, TSLAX: 400 }, {
        positions: pos, cash, equity: cash + qty * price,
      }));
      for (const o of orders as { side: string; symbol: string; notionalUsdc?: number; qtyTokens?: number }[]) {
        if (o.side === 'buy' && o.symbol === 'NVDAX') {
          const n = o.notionalUsdc ?? 0;
          qty += n / price;
          cost += n;
          cash -= n;
        } else if (o.side === 'sell' && o.symbol === 'NVDAX') {
          const q = Math.min(o.qtyTokens ?? 0, qty);
          sells.push({ bar: k, qty: q });
          cash += q * price;
          cost *= (qty - q) / qty;
          qty -= q;
          if (qty <= 1e-9) { qty = 0; cost = 0; fullExitBar = k; }
        }
      }
      if (fullExitBar >= 0) {
        // After a full exit, no re-buy within 10 bars.
        const rebuys = orders.filter((o) => (o as { side: string }).side === 'buy');
        assert.ok(rebuys.length === 0 || k - fullExitBar >= 10, 're-entry inside the cooldown');
      }
    }
    assert.ok(sells.length >= 3, `expected a staged (3-slice) exit, got ${JSON.stringify(sells)}`);
    assert.ok(fullExitBar >= 0, 'expected the position to be fully exited');
    // The three slices land on consecutive bars.
    assert.equal(sells[1].bar - sells[0].bar, 1, 'exit slices must be on consecutive bars');
    assert.equal(sells[2].bar - sells[1].bar, 1, 'exit slices must be on consecutive bars');
  });

  it('sells everything at once on the hard stop (-2.5% vs cost)', () => {
    const bot = createBot();
    let price = 100;
    for (let k = 0; k < 80; k++) {
      price *= 1.004;
      bot.decide(input(k, { NVDAX: price, QQQX: 600, SPYX: 700, TSLAX: 400 }));
    }
    // Position bought near 130; crash the price 3% below cost in one bar.
    const orders = bot.decide(input(80, { NVDAX: 100, QQQX: 600, SPYX: 700, TSLAX: 400 }, {
      positions: { NVDAX: { qty: 3.8, cost: 500 } }, cash: 500, equity: 880,
    }));
    const sells = orders.filter((o) => (o as { side: string }).side === 'sell') as { qtyTokens: number }[];
    assert.equal(sells.length, 1, 'hard stop must sell in a single order');
    assert.equal(sells[0].qtyTokens, 3.8, 'hard stop must sell the whole position');
  });
});

describe('determinism', () => {
  it('returns identical orders for identical inputs', () => {
    const run = () => {
      const bot = createBot();
      const out: unknown[] = [];
      let price = 100;
      for (let k = 0; k < 120; k++) {
        price *= k < 80 ? 1.004 : 0.998;
        const held = k >= 60;
        out.push(bot.decide(input(k, { NVDAX: price, QQQX: 600, SPYX: 700, TSLAX: 400 }, {
          positions: held ? { NVDAX: { qty: 3, cost: 465 } } : {}, cash: held ? 535 : 1000,
        })));
      }
      return JSON.stringify(out);
    };
    assert.equal(run(), run());
  });
});
