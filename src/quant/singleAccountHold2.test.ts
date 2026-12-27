import test from 'node:test';
import assert from 'node:assert/strict';
import {
  simulateMergedSingleAccount,
  V10_ENSEMBLE_STK_MIN_HOLD_BARS,
  V10_ENSEMBLE_BOND_CASH_ETF_MIN_HOLD_BARS,
  BOND_CASH_ETF_SECTORS,
  CHINEXT_20PCT_EFFECTIVE_DATE,
  getHistoricalLimitPct,
  type MergedSingleAccountTradeEvent,
} from './backtestEngine';
import { STRATEGY_V10_CONFIG } from './constants';
import {
  scaleHeldPositionsForPrincipal,
  scaleOrdersForPrincipal,
} from './livePrincipalSizing';
import {
  createEmptyLiveArchive,
  upsertArchiveFromBacktest,
} from './liveHistoryStore';
import type { BacktestResult, ExecutionOrder } from './types';

function makePriceMap(rows: Record<string, number[]>) {
  return (id: string, i: number) => rows[id]?.[i] ?? 0;
}

test('V10_ENSEMBLE_STK_MIN_HOLD_BARS is locked to 2 and blocks stock SELL & REDUCE on bar+1 only', () => {
  assert.equal(V10_ENSEMBLE_STK_MIN_HOLD_BARS, 2);

  // Stock bought on bar 1 (target 50%), tried to REDUCE on bar 2 (target 10%), then SELL on bar 3 (target 0%).
  const events: MergedSingleAccountTradeEvent[] = [];
  const res = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'],
    targetWeightsByBar: [
      {},
      { 'stk:000001': 0.5 },
      { 'stk:000001': 0.1 }, // i - entry = 1 < 2 -> MUST BE BLOCKED
      { 'stk:000001': 0.0 }, // i - entry = 2 >= 2 -> MUST BE ALLOWED
    ],
    principalRmb: 100_000,
    principalMode: 'compounded',
    stkMinHoldBars: V10_ENSEMBLE_STK_MIN_HOLD_BARS,
    stkDriftBand: 0.01,
    stkMinTradeRmb: 100,
    isStockId: (id) => id.startsWith('stk:'),
    isTradable: () => true,
    getOpenPx: makePriceMap({ 'stk:000001': [10, 10, 10, 10] }),
    getClosePx: makePriceMap({ 'stk:000001': [10, 10, 10, 10] }),
    onTrade: (ev) => events.push(ev),
  });

  assert.equal(res.holdSkips, 1);
  assert.deepEqual(
    events.map((e) => [e.barIdx, e.side, e.shares]),
    [
      [1, 'BUY', 5000],
      [3, 'SELL', 5000],
    ]
  );

  // Also verify REDUCE specifically is blocked on bar 2 and allowed on bar 3.
  const reduceEvents: MergedSingleAccountTradeEvent[] = [];
  const reduceRes = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'],
    targetWeightsByBar: [
      {},
      { 'stk:000001': 0.6 },
      { 'stk:000001': 0.2 }, // REDUCE blocked
      { 'stk:000001': 0.2 }, // REDUCE allowed
    ],
    principalRmb: 100_000,
    principalMode: 'compounded',
    stkMinHoldBars: V10_ENSEMBLE_STK_MIN_HOLD_BARS,
    stkDriftBand: 0.01,
    stkMinTradeRmb: 100,
    isStockId: (id) => id.startsWith('stk:'),
    isTradable: () => true,
    getOpenPx: makePriceMap({ 'stk:000001': [10, 10, 10, 10] }),
    getClosePx: makePriceMap({ 'stk:000001': [10, 10, 10, 10] }),
    onTrade: (ev) => reduceEvents.push(ev),
  });

  assert.equal(reduceRes.holdSkips, 1);
  assert.deepEqual(
    reduceEvents.map((e) => [e.barIdx, e.side, e.shares]),
    [
      [1, 'BUY', 6000],
      [3, 'REDUCE', 4000],
    ]
  );
  assert.equal(reduceRes.heldShares['stk:000001'], 2000);
});

test('ETFs are unrestricted by stkMinHoldBars and can sell on bar+1', () => {
  const events: MergedSingleAccountTradeEvent[] = [];
  const res = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07'],
    targetWeightsByBar: [{}, { 'etf:510300': 0.5 }, { 'etf:510300': 0 }],
    principalRmb: 100_000,
    principalMode: 'compounded',
    stkMinHoldBars: V10_ENSEMBLE_STK_MIN_HOLD_BARS,
    isStockId: (id) => id.startsWith('stk:'),
    isTradable: () => true,
    getOpenPx: makePriceMap({ 'etf:510300': [4, 4, 4] }),
    getClosePx: makePriceMap({ 'etf:510300': [4, 4, 4] }),
    onTrade: (ev) => events.push(ev),
  });

  assert.equal(res.holdSkips, 0);
  assert.deepEqual(
    events.map((e) => [e.barIdx, e.side]),
    [
      [1, 'BUY'],
      [2, 'SELL'],
    ]
  );
});

test('partial ADD on an existing stock preserves original entryBarIdx and entryDate', () => {
  const events: MergedSingleAccountTradeEvent[] = [];
  const res = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'],
    targetWeightsByBar: [
      {},
      { 'stk:000002': 0.3 }, // BUY bar 1 (2026-01-06)
      { 'stk:000002': 0.6 }, // ADD bar 2 (must NOT reset entryBarIdx=1)
      { 'stk:000002': 0.0 }, // SELL bar 3 (3 - 1 = 2 >= 2 -> allowed!)
    ],
    principalRmb: 100_000,
    principalMode: 'compounded',
    stkMinHoldBars: 2,
    stkDriftBand: 0.01,
    stkMinTradeRmb: 100,
    isStockId: (id) => id.startsWith('stk:'),
    isTradable: () => true,
    getOpenPx: makePriceMap({ 'stk:000002': [10, 10, 10, 10] }),
    getClosePx: makePriceMap({ 'stk:000002': [10, 10, 10, 10] }),
    onTrade: (ev) => events.push(ev),
  });

  assert.equal(res.holdSkips, 0);
  assert.equal(events.length, 3);
  assert.equal(events[0].side, 'BUY');
  assert.equal(events[1].side, 'ADD');
  assert.equal(events[1].entryBarIdx, 1);
  assert.equal(events[1].entryDate, '2026-01-06');
  assert.equal(events[2].side, 'SELL');
  assert.equal(events[2].entryBarIdx, 1);
  assert.equal(events[2].entryDate, '2026-01-06');
});

test('strict zero leverage including fees, 100-share lots, and maxHoldings <= 10', () => {
  // Price 100.00 -> 1 lot = 10,000 RMB. Principal = 100,000 RMB.
  // 10 lots would cost 100,000 + fee > 100,000, so ledger MUST cap below 100,000 and keep finalCash >= 0.
  const basket: Record<string, number> = {};
  const prices: Record<string, number[]> = {};
  for (let k = 1; k <= 12; k++) {
    const id = `stk:6000${String(k).padStart(2, '0')}`;
    basket[id] = 1 / 12;
    prices[id] = [100, 100, 100];
  }

  const res = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07'],
    targetWeightsByBar: [{}, basket, basket],
    principalRmb: 100_000,
    principalMode: 'compounded',
    maxHoldings: 10,
    stockCommRate: 0.00025,
    stockMinCommRmb: 5,
    isStockId: (id) => id.startsWith('stk:'),
    isTradable: () => true,
    getOpenPx: makePriceMap(prices),
    getClosePx: makePriceMap(prices),
  });

  const heldEntries = Object.entries(res.heldShares);
  assert.ok(heldEntries.length <= 10, `expected <= 10 holdings, got ${heldEntries.length}`);
  for (const [, qty] of heldEntries) {
    assert.ok(qty >= 100 && qty % 100 === 0);
  }
  assert.ok(res.finalCash >= 0, `cash went negative: ${res.finalCash}`);

  const lastW = res.activeWeightsByBar[res.activeWeightsByBar.length - 1];
  const sumW = Object.values(lastW).reduce((a, b) => a + b, 0);
  assert.ok(
    Math.abs(sumW + res.finalCashWeight - 1) < 1e-6,
    `weights + cashWeight mismatch: ${sumW} + ${res.finalCashWeight}`
  );
});

test('halt, limit-up buy block, and limit-down sell block skip trades cleanly', () => {
  const events: MergedSingleAccountTradeEvent[] = [];
  const res = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'],
    targetWeightsByBar: [
      {},
      { 'stk:A': 0.5, 'stk:B': 0.5 }, // bar 1: A tradable, B halted
      { 'stk:A': 0.5, 'stk:B': 0.5 }, // bar 2: B limit-up buy blocked
      { 'stk:A': 0.0, 'stk:B': 0.5 }, // bar 3: A limit-down sell blocked (hold=2 met!)
      { 'stk:A': 0.0, 'stk:B': 0.5 }, // bar 4: A sell allowed, B buy allowed
    ],
    principalRmb: 100_000,
    principalMode: 'compounded',
    stkMinHoldBars: 2,
    isStockId: () => true,
    isTradable: (id, i) => !(id === 'stk:B' && i === 1),
    isBuyBlocked: (id, i) => id === 'stk:B' && i === 2,
    isSellBlocked: (id, i) => id === 'stk:A' && i === 3,
    getOpenPx: makePriceMap({
      'stk:A': [10, 10, 11, 10, 10],
      'stk:B': [20, 20, 22, 22, 22],
    }),
    getClosePx: makePriceMap({
      'stk:A': [10, 11, 10, 9, 9.5],
      'stk:B': [20, 22, 22, 22, 23],
    }),
    onTrade: (ev) => events.push(ev),
  });

  assert.deepEqual(
    events.map((e) => [e.barIdx, e.id, e.side]),
    [
      [1, 'stk:A', 'BUY'],
      [3, 'stk:B', 'BUY'],
      [4, 'stk:A', 'SELL'],
    ]
  );
  assert.ok(res.finalCash >= 0);
});

test('compounding equity identity holds exactly across multiple bars', () => {
  const openMap: Record<string, number[]> = { 'stk:000333': [50, 50, 55, 60, 58] };
  const closeMap: Record<string, number[]> = { 'stk:000333': [50, 55, 60, 58, 62] };

  const compRes = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'],
    targetWeightsByBar: [
      {},
      { 'stk:000333': 0.8 },
      { 'stk:000333': 0.8 },
      { 'stk:000333': 0.4 },
      { 'stk:000333': 0.4 },
    ],
    principalRmb: 100_000,
    principalMode: 'compounded',
    stkMinHoldBars: 2,
    stkDriftBand: 0.01,
    stkMinTradeRmb: 100,
    isStockId: () => true,
    isTradable: () => true,
    getOpenPx: makePriceMap(openMap),
    getClosePx: makePriceMap(closeMap),
  });

  const lastIdx = 4;
  const heldMv = Object.entries(compRes.heldShares).reduce(
    (sum, [id, qty]) => sum + qty * closeMap[id][lastIdx],
    0
  );
  const expectedFinalEq = compRes.finalCash + heldMv;
  const navFinalEq = compRes.nav[lastIdx] * 100_000;
  assert.ok(
    Math.abs(navFinalEq - expectedFinalEq) < 1e-4,
    `navFinalEq=${navFinalEq} != expectedFinalEq=${expectedFinalEq}`
  );
  assert.ok(compRes.finalCash >= 0);

  // Also ensure fixed mode executes cleanly without negative cash or non-lot holdings.
  const fixedRes = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07'],
    targetWeightsByBar: [{}, { 'stk:000333': 0.8 }, { 'stk:000333': 0.8 }],
    principalRmb: 100_000,
    principalMode: 'fixed',
    stkMinHoldBars: 2,
    isStockId: () => true,
    isTradable: () => true,
    getOpenPx: makePriceMap(openMap),
    getClosePx: makePriceMap(closeMap),
  });
  assert.ok(fixedRes.finalCash >= 0);
  const fixedShares = fixedRes.heldShares['stk:000333'] ?? 0;
  assert.ok(fixedShares >= 100 && fixedShares % 100 === 0);
});

test('livePrincipalSizing keeps allocated lots + estimated fees strictly within principal', () => {
  // 10 items at price 100.00 each, weight 10% each -> 10 lots would cost 100,000 before fees (overshoot with fees!).
  const items = Array.from({ length: 10 }, (_, idx) => ({
    id: `stk:0000${idx}`,
    code: `0000${idx}`,
    name: `股${idx}`,
    sector: '科技',
    assetType: 'stock' as const,
    shares: 100,
    weightPct: 10,
    closingWeightPct: 10,
    currentPrice: 100,
    avgCostPrice: 100,
    marketValueRmb: 10_000,
    dailyReturnPct: 0,
    contributionPct: 0,
    unrealizedPnlRmb: 0,
    unrealizedPnlPct: 0,
    entryDate: '2026-01-05',
    holdingDays: 2,
    isTZero: false,
    isHedge: false,
    intradayLocked: false,
    boughtTodayAtOpen: false,
    stopLossPrice: 90,
  }));

  const held = scaleHeldPositionsForPrincipal(items, 100_000);
  const estHeldFees = held.positions.reduce(
    (s, p) => s + Math.max(5, p.marketValueRmb * 0.00025),
    0
  );
  assert.ok(
    held.totalMarketValueRmb + estHeldFees <= 100_000,
    `overshot budget: mv=${held.totalMarketValueRmb} fees=${estHeldFees}`
  );
  assert.ok(held.positions.length === 9, `expected 9 lots after fee reserve, got ${held.positions.length}`);

  const orders: ExecutionOrder[] = items.map((p) => ({
    id: p.id,
    code: p.code,
    name: p.name,
    sector: p.sector,
    assetType: 'stock',
    action: 'BUY',
    prevWeight: 0,
    targetWeight: 10,
    deltaWeight: 10,
    refPrice: 100,
    shares: 100,
    estimatedAmount: 10_000,
    execTime: '09:30:00',
    execWindow: '09:30 开盘集合竞价',
    stopLossPrice: 90,
    takeProfitPrice: 120,
    mlScore: 80,
    reason: 'test',
  }));
  const scaledOrders = scaleOrdersForPrincipal(orders, 100_000);
  const orderMv = scaledOrders.reduce((s, o) => s + o.estimatedAmount, 0);
  const estOrderFees = scaledOrders.reduce(
    (s, o) => s + Math.max(5, o.estimatedAmount * 0.00025),
    0
  );
  assert.ok(
    orderMv + estOrderFees <= 100_000,
    `orders overshot budget: mv=${orderMv} fees=${estOrderFees}`
  );
});

test('upsertArchiveFromBacktest uses compounded equity formula consistently on latest date', () => {
  const mockResult = {
    config: { initialCapital: 100_000, useV10Alpha: true },
    trades: [],
    dailyReview: { date: '2026-01-07' },
    todayOverview: {
      date: '2026-01-07',
      dailyReturnPct: 5.0,
      cashExposurePct: 10,
      equityExposurePct: 80,
      hedgeExposurePct: 10,
      heldPositions: [],
    },
    series: [
      {
        date: '2026-01-05',
        strategyNav: 2.0,
        csi300Nav: 1.0,
        weeklyReturn: 0,
        drawdown: 0,
        equityExposure: 0.8,
        hedgeExposure: 0.1,
      },
      {
        date: '2026-01-06',
        strategyNav: 2.2,
        csi300Nav: 1.02,
        weeklyReturn: 0.1,
        drawdown: 0,
        equityExposure: 0.8,
        hedgeExposure: 0.1,
      },
      {
        date: '2026-01-07',
        strategyNav: 2.31,
        csi300Nav: 1.03,
        weeklyReturn: 0.05,
        drawdown: 0,
        equityExposure: 0.8,
        hedgeExposure: 0.1,
      },
    ],
  } as unknown as BacktestResult;

  const upd = upsertArchiveFromBacktest(createEmptyLiveArchive(100_000), {
    result: mockResult,
    sinceDate: '2026-01-05',
    recordedAtCst: '2026-01-07 15:05:00',
  });

  const snaps = upd.archive.dailySnapshots;
  assert.equal(snaps.length, 3);
  assert.equal(snaps[0].equityRmb, 100_000);
  assert.equal(snaps[1].equityRmb, 110_000);
  assert.equal(snaps[2].equityRmb, 115_500);
  assert.equal(snaps[2].cumReturnPct, 15.5);
});

test('V10_ENSEMBLE_BOND_CASH_ETF_MIN_HOLD_BARS locks bond/cash ETFs for 3 bars while gold & equity ETFs stay free', () => {
  assert.equal(V10_ENSEMBLE_BOND_CASH_ETF_MIN_HOLD_BARS, 3);
  assert.ok(BOND_CASH_ETF_SECTORS.has('现金/短融货基'));
  assert.ok(BOND_CASH_ETF_SECTORS.has('利率/信用债券'));
  assert.ok(!BOND_CASH_ETF_SECTORS.has('黄金/贵金属避险'));

  const etfSectorById: Record<string, string> = {
    'etf:511010': '利率/信用债券',
    'etf:518880': '黄金/贵金属避险',
    'etf:510300': '沪深300宽基',
  };
  const isEtfHoldLockedId = (id: string) => BOND_CASH_ETF_SECTORS.has(etfSectorById[id] ?? '');

  // Buy bond ETF, gold ETF, and equity ETF on bar 1.
  // Try SELL/REDUCE all on bar 2 (i-entry=1 < 3) and bond ETF again on bar 3 (i-entry=2 < 3),
  // then sell bond ETF on bar 4 (i-entry=3 >= 3 -> ALLOWED).
  const events: MergedSingleAccountTradeEvent[] = [];
  const res = simulateMergedSingleAccount({
    dates: ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'],
    targetWeightsByBar: [
      {},
      { 'etf:511010': 0.4, 'etf:518880': 0.3, 'etf:510300': 0.2 },
      { 'etf:511010': 0.1, 'etf:518880': 0.0, 'etf:510300': 0.0 }, // bar 2: bond REDUCE blocked; gold & equity SELL allowed
      { 'etf:511010': 0.0, 'etf:518880': 0.0, 'etf:510300': 0.0 }, // bar 3: bond SELL blocked
      { 'etf:511010': 0.0, 'etf:518880': 0.0, 'etf:510300': 0.0 }, // bar 4: bond SELL allowed
    ],
    principalRmb: 100_000,
    principalMode: 'compounded',
    stkMinHoldBars: V10_ENSEMBLE_STK_MIN_HOLD_BARS,
    etfMinHoldBars: V10_ENSEMBLE_BOND_CASH_ETF_MIN_HOLD_BARS,
    isEtfHoldLockedId,
    etfDriftBand: 0.01,
    etfMinTradeRmb: 0,
    isStockId: (id) => id.startsWith('stk:'),
    isTradable: () => true,
    getOpenPx: makePriceMap({
      'etf:511010': [100, 100, 100, 100, 100],
      'etf:518880': [5, 5, 5, 5, 5],
      'etf:510300': [4, 4, 4, 4, 4],
    }),
    getClosePx: makePriceMap({
      'etf:511010': [100, 100, 100, 100, 100],
      'etf:518880': [5, 5, 5, 5, 5],
      'etf:510300': [4, 4, 4, 4, 4],
    }),
    onTrade: (ev) => events.push(ev),
  });

  assert.equal(res.etfHoldSkips, 2);
  assert.equal(res.holdSkips, 0);
  assert.deepEqual(
    events.map((e) => [e.barIdx, e.id, e.side]),
    [
      [1, 'etf:511010', 'BUY'],
      [1, 'etf:518880', 'BUY'],
      [1, 'etf:510300', 'BUY'],
      [2, 'etf:518880', 'SELL'],
      [2, 'etf:510300', 'SELL'],
      [4, 'etf:511010', 'SELL'],
    ]
  );
  assert.equal(Object.keys(res.heldShares).length, 0);
});

test('STRATEGY_V10_CONFIG enforces realistic +5bps fallback slippage and getHistoricalLimitPct matches A-share history', () => {
  assert.equal(STRATEGY_V10_CONFIG.slippageRate, 0.0005);
  assert.equal(CHINEXT_20PCT_EFFECTIVE_DATE, '2020-08-24');

  // ST stocks: 5% limit regardless of board/date
  assert.equal(
    getHistoricalLimitPct({ barDate: '2025-05-01', isStock: true, board: 'MAIN', name: '*ST示例' }),
    0.048
  );
  assert.equal(
    getHistoricalLimitPct({ barDate: '2025-05-01', isStock: true, board: 'CHINEXT', name: 'ST示例' }),
    0.048
  );

  // ChiNext: 10% before 2020-08-24, 20% on/after 2020-08-24
  assert.equal(
    getHistoricalLimitPct({ barDate: '2020-08-21', isStock: true, board: 'CHINEXT', name: '东方财富' }),
    0.095
  );
  assert.equal(
    getHistoricalLimitPct({ barDate: '2020-08-24', isStock: true, board: 'CHINEXT', name: '东方财富' }),
    0.195
  );

  // STAR & Main board
  assert.equal(
    getHistoricalLimitPct({ barDate: '2019-07-22', isStock: true, board: 'STAR', name: '科创示例' }),
    0.195
  );
  assert.equal(
    getHistoricalLimitPct({ barDate: '2025-05-01', isStock: true, board: 'MAIN', name: '平安银行' }),
    0.095
  );

  // ETFs: 20% for 科创/创业/双创/北证, 10% otherwise
  assert.equal(
    getHistoricalLimitPct({ barDate: '2025-05-01', isStock: false, name: '科创50ETF' }),
    0.195
  );
  assert.equal(
    getHistoricalLimitPct({ barDate: '2025-05-01', isStock: false, name: '双创50ETF' }),
    0.195
  );
  assert.equal(
    getHistoricalLimitPct({ barDate: '2025-05-01', isStock: false, name: '创业板ETF' }),
    0.195
  );
  assert.equal(
    getHistoricalLimitPct({ barDate: '2025-05-01', isStock: false, name: '沪深300ETF' }),
    0.095
  );
  assert.equal(
    getHistoricalLimitPct({ barDate: '2025-05-01', isStock: false, name: '国债ETF国泰' }),
    0.095
  );
});


