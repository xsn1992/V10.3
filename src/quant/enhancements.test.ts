import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSlippageBps,
  computeSlippageSummary,
  validateBrokerFillInput,
} from './slippageAudit';
import { applyLiquidityParticipationCap } from './livePrincipalSizing';
import {
  auditCandidatesWithPit,
  evaluatePitRedLines,
  PitAnnualRecord,
} from './pitRiskFilter';
import { evaluateDataStaleness } from './dataStaleness';
import { upsertArchiveFromBacktest } from './liveHistoryStore';
import {
  V10_ENSEMBLE_BOND_CASH_ETF_MIN_HOLD_BARS,
  V10_ENSEMBLE_STK_MIN_HOLD_BARS,
  V10_ULT8_SLEEVES,
} from './backtestEngine';
import { STRATEGY_V10_CONFIG } from './constants';
import { BacktestResult, V9LiveHistoryArchive } from './types';

function mkPitRec(overrides: Partial<PitAnnualRecord> & { fy: number; effDate: string }): PitAnnualRecord {
  return {
    periodEnd: `${overrides.fy}-12-31`,
    rev: 1000,
    cost: 700,
    opProfit: 150,
    netProfit: 100,
    equity: 800,
    assets: 1500,
    debt: 700,
    cash: 300,
    ar: 120,
    ocf: 180,
    capex: 50,
    ...overrides,
  };
}

test('slippageAudit: computes signed adverse bps, validation, median/P90, and status vs +5bps', () => {
  assert.equal(computeSlippageBps('BUY', 10.01, 10.0), 10);
  assert.equal(computeSlippageBps('BUY', 9.995, 10.0), -5);
  assert.equal(computeSlippageBps('SELL', 9.99, 10.0), 10);
  assert.equal(computeSlippageBps('REDUCE', 10.005, 10.0), -5);

  const bad = validateBrokerFillInput(
    { tradeDate: '2026-12-25', code: 'ABC', side: 'BUY', fillShares: 100, fillPrice: 10, refPrice: 10 },
    '2026-12-25 15:05:00'
  );
  assert.equal(bad.ok, false);

  const ok = validateBrokerFillInput(
    {
      tradeDate: '2026-12-25',
      code: '600519',
      side: 'BUY',
      fillShares: 100,
      fillPrice: 10.004,
      refPrice: 10.0,
      feeRmb: 5,
    },
    '2026-12-25 15:05:00'
  );
  assert.equal(ok.ok, true);

  const summaryOk = computeSlippageSummary(
    [
      { id: 'f1', tradeDate: '2026-12-25', code: '600519', side: 'BUY', fillShares: 1000, fillPrice: 10.003, refPrice: 10.0, recordedAt: '' },
      { id: 'f2', tradeDate: '2026-12-25', code: '510300', side: 'SELL', fillShares: 2000, fillPrice: 3.998, refPrice: 4.0, recordedAt: '' },
    ],
    5
  );
  assert.equal(summaryOk.fillCount, 2);
  assert.equal(summaryOk.status, 'within_model');
  assert.equal(summaryOk.medianBps, 4);
  assert.ok(summaryOk.totalExcessCostVsModelRmb < 0);

  const summaryHigh = computeSlippageSummary(
    [
      { id: 'f3', tradeDate: '2026-12-25', code: '000001', side: 'BUY', fillShares: 1000, fillPrice: 10.015, refPrice: 10.0, recordedAt: '' },
      { id: 'f4', tradeDate: '2026-12-25', code: '000002', side: 'SELL', fillShares: 1000, fillPrice: 9.98, refPrice: 10.0, recordedAt: '' },
    ],
    5
  );
  assert.equal(summaryHigh.status, 'exceeds_model');
  assert.ok(summaryHigh.medianBps > 15);
});

test('applyLiquidityParticipationCap: rounds down to 100-share lots and passes through when turnover missing', () => {
  const passthrough = applyLiquidityParticipationCap({ shares: 500, price: 20 });
  assert.equal(passthrough.capped, false);
  assert.equal(passthrough.cappedShares, 500);

  // 2% of 2,000,000 = 40,000 RMB => at price 20, max 2,000 shares
  const capped = applyLiquidityParticipationCap({
    shares: 3500,
    price: 20,
    avg20dTurnoverRmb: 2_000_000,
    maxParticipationPct: 0.02,
  });
  assert.equal(capped.capped, true);
  assert.equal(capped.cappedShares, 2000);
  assert.equal(capped.skippedForIlliquidity, false);

  const illiquid = applyLiquidityParticipationCap({
    shares: 500,
    price: 50,
    avg20dTurnoverRmb: 100_000,
    maxParticipationPct: 0.02,
  });
  assert.equal(illiquid.cappedShares, 0);
  assert.equal(illiquid.skippedForIlliquidity, true);
});

test('pitRiskFilter: enforces strict effDate <= asOfDate zero-lookahead and flags only red lines', () => {
  const records: PitAnnualRecord[] = [
    mkPitRec({ fy: 2023, effDate: '2024-04-20', netProfit: -50 }),
    mkPitRec({ fy: 2024, effDate: '2025-04-25', netProfit: -80 }),
    // Future filing that MUST NOT leak on 2025-04-01
    mkPitRec({ fy: 2025, effDate: '2026-04-28', equity: -10, debt: 1400, assets: 1000 }),
  ];

  // Before FY2024 report is filed (2025-04-01), only FY2023 is visible => single loss year => PASS
  const beforeFiling = evaluatePitRedLines('000001', records, '2025-04-01');
  assert.equal(beforeFiling.status, 'pass');
  assert.equal(beforeFiling.latestFy, 2023);

  // After FY2024 is filed (2025-05-01), 2 consecutive loss years => REJECT (FY2025 still hidden!)
  const afterFy24 = evaluatePitRedLines('000001', records, '2025-05-01');
  assert.equal(afterFy24.status, 'reject');
  assert.equal(afterFy24.latestFy, 2024);
  assert.deepEqual(afterFy24.triggeredRules, ['CONSECUTIVE_NET_LOSS']);

  // After FY2025 is filed (2026-05-01), negative equity + extreme leverage trigger too
  const afterFy25 = evaluatePitRedLines('000001', records, '2026-05-01');
  assert.equal(afterFy25.status, 'reject');
  assert.ok(afterFy25.triggeredRules.includes('NEGATIVE_EQUITY'));
  assert.ok(afterFy25.triggeredRules.includes('EXTREME_LEVERAGE'));

  // Missing stock => graceful unknown (never silently excluded)
  const unknown = evaluatePitRedLines('600519', undefined, '2026-05-01');
  assert.equal(unknown.status, 'unknown');

  // Batch ignores ETFs cleanly
  const batch = auditCandidatesWithPit({
    codes: ['510300.SH', '000001.SZ', '600519.SH'],
    dataset: {
      generatedAt: '2026-05-01T00:00:00Z',
      source: 'test',
      stockCount: 1,
      byCode: { '000001': records },
    },
    asOfDate: '2026-05-01',
  });
  assert.equal(batch.checkedCount, 2);
  assert.equal(batch.rejectCount, 1);
  assert.equal(batch.unknownCount, 1);
});

test('dataStaleness: triggers alert after 16:30 CST on weekday and handles Monday/holidays cleanly', () => {
  // Monday 17:00 CST (09:00 UTC) with Friday data => ALERT
  const monLate = new Date('2026-12-28T09:00:00Z');
  const rAlert = evaluateDataStaleness({ latestMarketDate: '2026-12-25', now: monLate });
  assert.equal(rAlert.severity, 'alert');
  assert.equal(rAlert.expectedLatestDate, '2026-12-28');

  // Monday 14:00 CST (06:00 UTC) with Friday data => OK
  const monMid = new Date('2026-12-28T06:00:00Z');
  const rOk = evaluateDataStaleness({ latestMarketDate: '2026-12-25', now: monMid });
  assert.equal(rOk.severity, 'ok');

  // Monday 17:00 CST on statutory holiday with Friday data => OK
  const rHol = evaluateDataStaleness({
    latestMarketDate: '2026-12-25',
    now: monLate,
    isMarketHoliday: true,
  });
  assert.equal(rHol.severity, 'ok');
});

test('liveHistoryStore preserves brokerFills across archive upserts', () => {
  const prev: V9LiveHistoryArchive = {
    strategyVersion: 'v10',
    strategyLabel: 'v10',
    initialCapital: 100_000,
    updatedAt: '2026-12-25 15:00:00',
    trades: [],
    dailySnapshots: [],
    runLogs: [],
    brokerFills: [
      {
        id: 'fill-keep1',
        tradeDate: '2026-12-25',
        code: '600519',
        side: 'BUY',
        fillShares: 100,
        fillPrice: 1500.5,
        refPrice: 1500,
        recordedAt: '2026-12-25 15:05:00',
      },
    ],
  };
  const fakeRes = {
    config: STRATEGY_V10_CONFIG,
    trades: [],
    series: [
      {
        date: '2026-12-25',
        strategyNav: 1.0,
        csi300Nav: 1.0,
        weeklyReturn: 0,
        drawdown: 0,
        equityExposure: 0,
        hedgeExposure: 0,
      },
    ],
    dailyReview: { date: '2026-12-25' },
    todayOverview: {
      heldPositions: [],
      dailyReturnPct: 0,
      cashExposurePct: 100,
      equityExposurePct: 0,
      hedgeExposurePct: 0,
    },
  } as unknown as BacktestResult;

  const { archive } = upsertArchiveFromBacktest(prev, {
    result: fakeRes,
    recordedAtCst: '2026-12-25 16:00:00',
  });
  assert.equal(archive.brokerFills?.length, 1);
  assert.equal(archive.brokerFills?.[0].id, 'fill-keep1');
});

test('Anti-overfitting guardrail: Option A eh3 parameters remain locked', () => {
  assert.equal(V10_ULT8_SLEEVES.length, 8);
  assert.equal(V10_ENSEMBLE_STK_MIN_HOLD_BARS, 2);
  assert.equal(V10_ENSEMBLE_BOND_CASH_ETF_MIN_HOLD_BARS, 3);
  assert.equal(STRATEGY_V10_CONFIG.slippageRate, 0.0005);
});
