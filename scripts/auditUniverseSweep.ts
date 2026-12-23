import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { getRealMarketDataset, getRealStockDataset, RealStockDataset } from '../src/quant/marketData';
import { STRATEGY_V10_CONFIG } from '../src/quant/constants';
import {
  DEFAULT_V10_TUNING,
  DEFAULT_V10_STEADY_TUNING,
  PREV_V10_TUNING,
  PREV_V10_STEADY_TUNING,
  evalCoreSimulationMetrics,
  V6TuningParams,
} from '../src/quant/backtestEngine';
import { EquityPoint } from '../src/quant/types';

type Mode = 'audit' | 'sweep' | 'merge';

interface SweepCandidate {
  id: string;
  group:
    | 'baseline'
    | 'lin_strong'
    | 'multi_win'
    | 'rank_lin'
    | 'rank_hinge'
    | 'single_eq'
    | 'ensemble'
    | 'hybrid';
  description: string;
  baseTuning?: 'default' | 'prev' | 'steady' | 'steady_prev';
  universeMode?: 'both' | 'base_only' | 'extra_only';
  tuning: Partial<V6TuningParams>;
}

interface SegmentStats {
  cagr: number;
  maxDd: number;
  days: number;
}

interface RunMetrics {
  cagr: number;
  maxDrawdown: number;
  annualVol: number;
  sharpe: number;
  calmar: number;
  isCagr: number;
  isMaxDd: number;
  oosCagr: number;
  oosMaxDd: number;
  y2026: number;
  y2026Dd: number;
  posYears: number;
  totalYears: number;
  yearly: string;
  elapsedSec: number;
}

interface CandidateResult {
  id: string;
  group: SweepCandidate['group'];
  description: string;
  tuning: Partial<V6TuningParams>;
  combined: RunMetrics | null;
  extra800: RunMetrics | null;
  base462: RunMetrics | null;
  combinedNav?: number[];
  extra800Nav?: number[];
  ensembleMeta?: {
    members: string[];
    weights: number[];
    rebal: 'annual' | 'bh';
    bhCombinedCagr?: number;
    bhCombinedDd?: number;
    bhExtraCagr?: number;
    bhExtraDd?: number;
    worstMemberC1262Dd?: number;
    worstMemberE800Dd?: number;
    avgMemberC1262Cagr?: number;
    avgMemberE800Cagr?: number;
  };
}

interface UniverseSummary {
  label: string;
  total: number;
  aliveLast: number;
  aliveDec26: number;
  pre2026End: number;
  pre2025End: number;
  stCount: number;
  pre2016: number;
  post2020: number;
  boards: Record<string, number>;
  ewCagr: number | null;
  ewMaxDd: number | null;
  ewMult: number | null;
  inactiveSamples: string[];
}

interface AuditMetaReport {
  generatedAt: string;
  dateStart: string;
  dateEnd: string;
  totalDates: number;
  dateMismatchCount: number;
  csi300Cagr: number;
  csi1000Cagr: number;
  universes: UniverseSummary[];
}

const OUT_DIR = path.resolve(process.cwd(), 'audit-results');
const BASE_SPLIT_COUNT = 462;

function getArg(name: string, fallback = ''): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function sliceStockDataset(sds: RealStockDataset, start: number, end: number): RealStockDataset {
  const stocks = sds.stocks.slice(start, end).map((m, i) => ({ ...m, idx: i }));
  return {
    ...sds,
    stocks,
    adjCloseMat: sds.adjCloseMat.slice(start, end),
    openMat: sds.openMat.slice(start, end),
    highMat: sds.highMat.slice(start, end),
    lowMat: sds.lowMat.slice(start, end),
    amtWanMat: sds.amtWanMat.slice(start, end),
    retMat: sds.retMat.slice(start, end),
  };
}

function calcSegmentStats(series: EquityPoint[], tradingDaysPerYear: number): SegmentStats {
  if (series.length < 2) {
    return { cagr: 0, maxDd: 0, days: series.length };
  }
  const e0 = series[0].strategyNav;
  const e1 = series[series.length - 1].strategyNav;
  const yrs = (series.length - 1) / tradingDaysPerYear;
  const cagr = e0 > 0 && e1 > 0 && yrs > 0 ? Math.pow(e1 / e0, 1 / yrs) - 1 : 0;
  let peak = e0;
  let maxDd = 0;
  for (const pt of series) {
    const v = pt.strategyNav;
    if (v > peak) peak = v;
    if (peak > 0) {
      const dd = (peak - v) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return { cagr, maxDd, days: series.length };
}

function computeEwStats(
  sds: RealStockDataset,
  startIdx: number,
  endIdx: number,
  evalStartBar: number,
  tradingDaysPerYear: number
): { ewCagr: number; ewMaxDd: number; ewMult: number } {
  const T = sds.dates.length;
  let eq = 1;
  let peak = 1;
  let maxDd = 0;
  let days = 0;
  for (let t = evalStartBar + 1; t < T; t++) {
    let sum = 0;
    let cnt = 0;
    for (let j = startIdx; j < endIdx; j++) {
      const meta = sds.stocks[j];
      if (t <= meta.firstBarIdx || t > meta.lastBarIdx) continue;
      if (sds.amtWanMat[j][t] <= 0) continue;
      const c0 = sds.adjCloseMat[j][t - 1];
      const c1 = sds.adjCloseMat[j][t];
      if (c0 > 0 && c1 > 0) {
        const r = c1 / c0 - 1;
        if (r > -0.5 && r < 1.0) {
          sum += r;
          cnt++;
        }
      }
    }
    if (cnt >= 10) {
      eq *= 1 + sum / cnt;
      if (eq > peak) peak = eq;
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
      days++;
    }
  }
  const yrs = days / tradingDaysPerYear;
  return {
    ewCagr: yrs > 0 ? Math.pow(eq, 1 / yrs) - 1 : 0,
    ewMaxDd: maxDd,
    ewMult: eq,
  };
}

function buildSweepCandidates(): SweepCandidate[] {
  const hk75Base: Partial<V6TuningParams> = {
    satSmMax20W: 0.0,
    satSmMax20RankW: 1.0,
    satSmMax20RankKnee: 0.75,
  };
  const reluBase = (w: number): Partial<V6TuningParams> => ({
    satSmMax20W: 0.0,
    satSmMax20RankW: w,
    satSmMax20RankKnee: 0.75,
    satSmMax20RankMode: 1,
  });

  return [
    // 1. Live baselines (2 singles)
    {
      id: 'v10_new_default',
      group: 'baseline',
      baseTuning: 'default',
      description: 'Live V10.1 Growth linear (offCore=0.50, topN=7, hold=10, amt=2000)',
      universeMode: 'both',
      tuning: {},
    },
    {
      id: 'v10_steady_new',
      group: 'baseline',
      baseTuning: 'steady',
      description: 'Live V10.2 Steady (eq=0.80, pure hinge k=0.75, w=1.0)',
      universeMode: 'both',
      tuning: {},
    },

    // 2. Family A: V10.1 Linear satDirectOffCore plateau (5 new + v10_new_default = 6)
    { id: 'lin_off58', group: 'lin_offcore', description: 'V10.1 linear offCore=0.58', tuning: { satDirectOffCore: 0.58 } },
    { id: 'lin_off65', group: 'lin_offcore', description: 'V10.1 linear offCore=0.65', tuning: { satDirectOffCore: 0.65 } },
    { id: 'lin_off72', group: 'lin_offcore', description: 'V10.1 linear offCore=0.72', tuning: { satDirectOffCore: 0.72 } },
    { id: 'lin_off80', group: 'lin_offcore', description: 'V10.1 linear offCore=0.80', tuning: { satDirectOffCore: 0.80 } },
    { id: 'lin_off90', group: 'lin_offcore', description: 'V10.1 linear offCore=0.90', tuning: { satDirectOffCore: 0.90 } },

    // 3. Family B: Quad hinge k=0.75 w=1.0 satDirectOffCore plateau (6 singles)
    { id: 'h75_off50', group: 'hk75_offcore', description: 'Quad hinge k=0.75 w=1.0 offCore=0.50', tuning: { ...hk75Base, satDirectOffCore: 0.50 } },
    { id: 'h75_off58', group: 'hk75_offcore', description: 'Quad hinge k=0.75 w=1.0 offCore=0.58', tuning: { ...hk75Base, satDirectOffCore: 0.58 } },
    { id: 'h75_off65', group: 'hk75_offcore', description: 'ULT6 member: Quad hinge k=0.75 w=1.0 offCore=0.65', tuning: { ...hk75Base, satDirectOffCore: 0.65 } },
    { id: 'h75_off72', group: 'hk75_offcore', description: 'Quad hinge k=0.75 w=1.0 offCore=0.72', tuning: { ...hk75Base, satDirectOffCore: 0.72 } },
    { id: 'h75_off80', group: 'hk75_offcore', description: 'Quad hinge k=0.75 w=1.0 offCore=0.80', tuning: { ...hk75Base, satDirectOffCore: 0.80 } },
    { id: 'h75_off90', group: 'hk75_offcore', description: 'Quad hinge k=0.75 w=1.0 offCore=0.90', tuning: { ...hk75Base, satDirectOffCore: 0.90 } },

    // 4. Family C1: ReLU k=0.75 w=0.50 (3 singles)
    { id: 'relu_k75_w50', group: 'relu_offcore', description: 'ULT6 member: ReLU k=0.75 w=0.50 offCore=0.50', tuning: { ...reluBase(0.50) } },
    { id: 'relu_w50_off65', group: 'relu_offcore', description: 'ReLU k=0.75 w=0.50 offCore=0.65', tuning: { ...reluBase(0.50), satDirectOffCore: 0.65 } },
    { id: 'relu_w50_off72', group: 'relu_offcore', description: 'ReLU k=0.75 w=0.50 offCore=0.72', tuning: { ...reluBase(0.50), satDirectOffCore: 0.72 } },

    // 5. Family C2: ReLU k=0.75 w=0.75 (5 singles)
    { id: 'relu_k75_w75', group: 'relu_offcore', description: 'ULT6 member: ReLU k=0.75 w=0.75 offCore=0.50', tuning: { ...reluBase(0.75) } },
    { id: 'relu_w75_off58', group: 'relu_offcore', description: 'ReLU k=0.75 w=0.75 offCore=0.58', tuning: { ...reluBase(0.75), satDirectOffCore: 0.58 } },
    { id: 'relu_w75_off65', group: 'relu_offcore', description: 'ReLU k=0.75 w=0.75 offCore=0.65', tuning: { ...reluBase(0.75), satDirectOffCore: 0.65 } },
    { id: 'relu_w75_off72', group: 'relu_offcore', description: 'ReLU k=0.75 w=0.75 offCore=0.72', tuning: { ...reluBase(0.75), satDirectOffCore: 0.72 } },
    { id: 'relu_w75_off80', group: 'relu_offcore', description: 'ReLU k=0.75 w=0.75 offCore=0.80', tuning: { ...reluBase(0.75), satDirectOffCore: 0.80 } },

    // 6. Family C3: ReLU k=0.75 w=1.00 (6 singles)
    { id: 'relu_k75_w100', group: 'relu_offcore', description: 'ULT6 member: ReLU k=0.75 w=1.00 offCore=0.50', tuning: { ...reluBase(1.00) } },
    { id: 'relu_w100_off58', group: 'relu_offcore', description: 'ReLU k=0.75 w=1.00 offCore=0.58', tuning: { ...reluBase(1.00), satDirectOffCore: 0.58 } },
    { id: 'relu_w100_off65', group: 'relu_offcore', description: 'ReLU k=0.75 w=1.00 offCore=0.65', tuning: { ...reluBase(1.00), satDirectOffCore: 0.65 } },
    { id: 'relu_w100_off72', group: 'relu_offcore', description: 'ReLU k=0.75 w=1.00 offCore=0.72', tuning: { ...reluBase(1.00), satDirectOffCore: 0.72 } },
    { id: 'relu_w100_off80', group: 'relu_offcore', description: 'ReLU k=0.75 w=1.00 offCore=0.80', tuning: { ...reluBase(1.00), satDirectOffCore: 0.80 } },
    { id: 'relu_w100_off90', group: 'relu_offcore', description: 'ReLU k=0.75 w=1.00 offCore=0.90', tuning: { ...reluBase(1.00), satDirectOffCore: 0.90 } },

    // 7. Family C4: ReLU k=0.75 w=1.50 (3 singles)
    { id: 'relu_k75_w150', group: 'relu_offcore', description: 'ULT6 member: ReLU k=0.75 w=1.50 offCore=0.50', tuning: { ...reluBase(1.50) } },
    { id: 'relu_w150_off65', group: 'relu_offcore', description: 'ReLU k=0.75 w=1.50 offCore=0.65', tuning: { ...reluBase(1.50), satDirectOffCore: 0.65 } },
    { id: 'relu_w150_off72', group: 'relu_offcore', description: 'ReLU k=0.75 w=1.50 offCore=0.72', tuning: { ...reluBase(1.50), satDirectOffCore: 0.72 } },
  ];
}

interface RunOneOutput {
  metrics: RunMetrics;
  dates: string[];
  nav: number[];
}

function runOne(
  sds: RealStockDataset,
  ds: ReturnType<typeof getRealMarketDataset>,
  useMinuteExec: boolean,
  baseTuning: 'default' | 'prev' | 'steady' | 'steady_prev',
  override: Partial<V6TuningParams>
): RunOneOutput {
  const t0 = Date.now();
  const cfg = { ...STRATEGY_V10_CONFIG, v10Profile: 'growth' as const, useMinuteExec };
  const base =
    baseTuning === 'prev'
      ? PREV_V10_TUNING
      : baseTuning === 'steady_prev'
        ? PREV_V10_STEADY_TUNING
        : baseTuning === 'steady'
          ? DEFAULT_V10_STEADY_TUNING
          : DEFAULT_V10_TUNING;
  const tuning: V6TuningParams = { ...base, ...override };
  const m = evalCoreSimulationMetrics(cfg, ds, sds, tuning);
  const isStats = calcSegmentStats(
    m.series.filter((p) => p.date <= '2020-12-31'),
    ds.tradingDaysPerYear
  );
  const oosStats = calcSegmentStats(
    m.series.filter((p) => p.date >= '2021-01-01'),
    ds.tradingDaysPerYear
  );
  const posYears = m.yearlyStats.filter((y) => y.strategyReturn > 0).length;
  const yearly = m.yearlyStats
    .map((y) => `${y.year.slice(2)}:${(y.strategyReturn * 100).toFixed(1)}%`)
    .join(' ');
  const nav0 = m.series[0]?.strategyNav || 1;
  const dates = m.series.map((p) => p.date);
  const nav = m.series.map((p) => Number((p.strategyNav / nav0).toFixed(5)));
  return {
    metrics: {
      cagr: m.cagr,
      maxDrawdown: m.maxDrawdown,
      annualVol: m.annualVol,
      sharpe: m.sharpe,
      calmar: m.calmar,
      isCagr: isStats.cagr,
      isMaxDd: isStats.maxDd,
      oosCagr: oosStats.cagr,
      oosMaxDd: oosStats.maxDd,
      y2026: m.y2026,
      y2026Dd: m.y2026Dd,
      posYears,
      totalYears: m.yearlyStats.length,
      yearly,
      elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
    },
    dates,
    nav,
  };
}

function evalNavMetrics(dates: string[], nav: number[], annFactor: number): RunMetrics {
  const n = Math.min(dates.length, nav.length);
  if (n < 2) {
    return {
      cagr: 0,
      maxDrawdown: 0,
      annualVol: 0,
      sharpe: 0,
      calmar: 0,
      isCagr: 0,
      isMaxDd: 0,
      oosCagr: 0,
      oosMaxDd: 0,
      y2026: 0,
      y2026Dd: 0,
      posYears: 0,
      totalYears: 0,
      yearly: '',
      elapsedSec: 0,
    };
  }
  const endNav = nav[n - 1] / nav[0];
  const years = Math.max(0.5, n / annFactor);
  const cagr = endNav > 0 ? Math.pow(endNav, 1 / years) - 1 : 0;
  const dailyRets: number[] = [];
  let peak = nav[0];
  let maxDd = 0;
  for (let i = 0; i < n; i++) {
    if (nav[i] > peak) peak = nav[i];
    if (peak > 0) {
      const dd = (peak - nav[i]) / peak;
      if (dd > maxDd) maxDd = dd;
    }
    if (i > 0 && nav[i - 1] > 0) dailyRets.push(nav[i] / nav[i - 1] - 1);
  }
  const meanD = dailyRets.reduce((a, b) => a + b, 0) / Math.max(1, dailyRets.length);
  const varD =
    dailyRets.reduce((a, b) => a + (b - meanD) ** 2, 0) / Math.max(1, dailyRets.length - 1);
  const annualVol = Math.sqrt(varD * annFactor);
  const sharpe = annualVol > 1e-6 ? (cagr - 0.02) / annualVol : 0;
  const calmar = maxDd > 1e-6 ? cagr / maxDd : 0;

  const calcSeg = (pred: (d: string) => boolean) => {
    const idxs: number[] = [];
    for (let i = 0; i < n; i++) if (pred(dates[i])) idxs.push(i);
    if (idxs.length < 2) return { cagr: 0, dd: 0 };
    const e0 = nav[idxs[0]];
    const e1 = nav[idxs[idxs.length - 1]];
    const yrs = (idxs.length - 1) / annFactor;
    const sc = e0 > 0 && e1 > 0 && yrs > 0 ? Math.pow(e1 / e0, 1 / yrs) - 1 : 0;
    let pk = e0;
    let mdd = 0;
    for (const k of idxs) {
      if (nav[k] > pk) pk = nav[k];
      if (pk > 0) {
        const dd = (pk - nav[k]) / pk;
        if (dd > mdd) mdd = dd;
      }
    }
    return { cagr: sc, dd: mdd };
  };

  const isSeg = calcSeg((d) => d <= '2020-12-31');
  const oosSeg = calcSeg((d) => d >= '2021-01-01');

  const yearsMap = new Map<string, { start: number; end: number; peak: number; dd: number }>();
  for (let i = 0; i < n; i++) {
    const yr = dates[i].slice(0, 4);
    const prevVal = i > 0 ? nav[i - 1] : nav[0];
    let rec = yearsMap.get(yr);
    if (!rec) {
      rec = { start: prevVal, end: nav[i], peak: nav[i], dd: 0 };
      yearsMap.set(yr, rec);
    } else {
      rec.end = nav[i];
      if (nav[i] > rec.peak) rec.peak = nav[i];
      if (rec.peak > 0) {
        const dd = (rec.peak - nav[i]) / rec.peak;
        if (dd > rec.dd) rec.dd = dd;
      }
    }
  }
  const yrKeys = [...yearsMap.keys()].sort();
  let posYears = 0;
  const yrParts: string[] = [];
  let y2026 = 0;
  let y2026Dd = 0;
  for (const yr of yrKeys) {
    const rec = yearsMap.get(yr)!;
    const ret = rec.start > 0 ? rec.end / rec.start - 1 : 0;
    if (ret > 0) posYears++;
    yrParts.push(`${yr.slice(2)}:${(ret * 100).toFixed(1)}%`);
    if (yr === '2026') {
      y2026 = ret;
      y2026Dd = rec.dd;
    }
  }

  return {
    cagr,
    maxDrawdown: maxDd,
    annualVol,
    sharpe,
    calmar,
    isCagr: isSeg.cagr,
    isMaxDd: isSeg.dd,
    oosCagr: oosSeg.cagr,
    oosMaxDd: oosSeg.dd,
    y2026,
    y2026Dd,
    posYears,
    totalYears: yrKeys.length,
    yearly: yrParts.join(' '),
    elapsedSec: 0,
  };
}

function combineNavSeries(
  dates: string[],
  seriesList: number[][],
  weights: number[],
  mode: 'annual' | 'bh'
): number[] {
  const n = dates.length;
  const k = seriesList.length;
  const wSum = weights.reduce((a, b) => a + b, 0) || 1;
  const normW = weights.map((w) => w / wSum);
  if (mode === 'bh') {
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      let acc = 0;
      for (let j = 0; j < k; j++) acc += normW[j] * seriesList[j][i];
      out[i] = acc;
    }
    return out;
  }
  const units = normW.map((w, j) => (seriesList[j][0] > 0 ? w / seriesList[j][0] : 0));
  const out = new Array<number>(n);
  let lastYear = dates[0].slice(0, 4);
  for (let i = 0; i < n; i++) {
    let total = 0;
    for (let j = 0; j < k; j++) total += units[j] * seriesList[j][i];
    out[i] = total;
    const yr = dates[i].slice(0, 4);
    if (yr !== lastYear && i > 0) {
      for (let j = 0; j < k; j++) {
        units[j] = seriesList[j][i] > 0 ? (total * normW[j]) / seriesList[j][i] : 0;
      }
      lastYear = yr;
    }
  }
  return out;
}

// Strictly causal monthly-rebalanced trailing inverse-volatility sleeve combiner (zero lookahead: uses bars <= i - 1)
function combineNavSeriesInvVol(
  dates: string[],
  seriesList: number[][],
  volWin: number
): number[] {
  const k = seriesList.length;
  const n = dates.length;
  if (n === 0 || k === 0) return [];
  const units = seriesList.map((s) => (s[0] > 0 ? 1 / (k * s[0]) : 0));
  const out = new Array<number>(n);
  let lastYm = dates[0].slice(0, 7);
  for (let i = 0; i < n; i++) {
    let total = 0;
    for (let j = 0; j < k; j++) total += units[j] * seriesList[j][i];
    out[i] = total;
    const ym = dates[i].slice(0, 7);
    if (ym !== lastYm && i >= 20) {
      const start = Math.max(1, i - volWin);
      const rawW = new Array<number>(k);
      let sumW = 0;
      for (let j = 0; j < k; j++) {
        const arr = seriesList[j];
        let sq = 0;
        let cnt = 0;
        for (let t = start; t < i; t++) {
          if (arr[t - 1] > 0) {
            const r = arr[t] / arr[t - 1] - 1;
            sq += r * r;
            cnt++;
          }
        }
        const vol = cnt >= 10 ? Math.max(0.005, Math.sqrt(sq / cnt)) : 0.015;
        rawW[j] = 1 / vol;
        sumW += rawW[j];
      }
      if (sumW > 0) {
        for (let j = 0; j < k; j++) {
          units[j] = seriesList[j][i] > 0 ? (total * (rawW[j] / sumW)) / seriesList[j][i] : 0;
        }
      }
      lastYm = ym;
    }
  }
  return out;
}

function pct(v: number | undefined | null): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
  return `${(v * 100).toFixed(2)}%`;
}

function num(v: number | undefined | null): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
  return v.toFixed(2);
}

function appendStepSummary(md: string) {
  const sumFile = process.env.GITHUB_STEP_SUMMARY;
  if (sumFile) {
    fs.appendFileSync(sumFile, md + '\n', 'utf8');
  }
}

async function runAuditMode() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const ds = getRealMarketDataset();
  const sds = getRealStockDataset();
  if (!sds) throw new Error('Missing stock dataset');

  const dates = ds.dates;
  const T = dates.length;
  const lastDate = dates[T - 1];
  const idxStart = dates.findIndex((d) => d >= '2015-07-06');
  const idx2016 = dates.findIndex((d) => d >= '2016-01-01');
  const idx2020 = dates.findIndex((d) => d >= '2020-01-01');
  const idx2025 = dates.findIndex((d) => d >= '2025-01-01');
  const idx2026 = dates.findIndex((d) => d >= '2026-01-01');
  const idxDec26 = dates.findIndex((d) => d >= '2026-12-01');

  const rawBase = JSON.parse(
    zlib
      .gunzipSync(fs.readFileSync(path.resolve(process.cwd(), 'src/quant/data/realStockDataDaily.json.gz')))
      .toString('utf8')
  ) as { dates: string[] };
  const dateMismatchCount = rawBase.dates.filter((d, i) => d !== dates[i]).length;

  function summarizeStocks(label: string, start: number, end: number): UniverseSummary {
    let aliveLast = 0;
    let aliveDec26 = 0;
    let pre2026End = 0;
    let pre2025End = 0;
    let stCount = 0;
    let pre2016 = 0;
    let post2020 = 0;
    const boards: Record<string, number> = {};
    const inactiveSamples: string[] = [];
    for (let j = start; j < end; j++) {
      const m = sds.stocks[j];
      if (m.lastBarIdx === T - 1) aliveLast++;
      if (m.lastBarIdx >= idxDec26) aliveDec26++;
      if (m.lastBarIdx < idx2026) pre2026End++;
      if (m.lastBarIdx < idx2025) pre2025End++;
      if (m.firstBarIdx <= idx2016) pre2016++;
      if (m.firstBarIdx >= idx2020) post2020++;
      if (/ST|\*/i.test(m.name)) stCount++;
      boards[m.board] = (boards[m.board] || 0) + 1;
      if (m.lastBarIdx < T - 1 && inactiveSamples.length < 8) {
        inactiveSamples.push(`${m.code}(${m.name}):${m.lastDate}`);
      }
    }
    const ew = computeEwStats(sds, start, end, idxStart, 242);
    return {
      label,
      total: end - start,
      aliveLast,
      aliveDec26,
      pre2026End,
      pre2025End,
      stCount,
      pre2016,
      post2020,
      boards,
      ewCagr: ew.ewCagr,
      ewMaxDd: ew.ewMaxDd,
      ewMult: ew.ewMult,
      inactiveSamples,
    };
  }

  let eAliveLast = 0;
  let eAliveDec26 = 0;
  let ePre2026 = 0;
  let ePre2025 = 0;
  let ePre2016 = 0;
  let ePost2020 = 0;
  const eInactive: string[] = [];
  for (const e of ds.etfs) {
    if (e.lastBarIdx === T - 1) eAliveLast++;
    if (e.lastBarIdx >= idxDec26) eAliveDec26++;
    if (e.lastBarIdx < idx2026) ePre2026++;
    if (e.lastBarIdx < idx2025) ePre2025++;
    if (e.firstBarIdx <= idx2016) ePre2016++;
    if (e.firstBarIdx >= idx2020) ePost2020++;
    if (e.lastBarIdx < T - 1 && eInactive.length < 8) {
      eInactive.push(`${e.code}(${e.name}):${e.lastDate}`);
    }
  }
  const etfSummary: UniverseSummary = {
    label: 'ETFS_927',
    total: ds.etfs.length,
    aliveLast: eAliveLast,
    aliveDec26: eAliveDec26,
    pre2026End: ePre2026,
    pre2025End: ePre2025,
    stCount: 0,
    pre2016: ePre2016,
    post2020: ePost2020,
    boards: { ETF: ds.etfs.length },
    ewCagr: null,
    ewMaxDd: null,
    ewMult: null,
    inactiveSamples: eInactive,
  };

  const yrs = (T - 1 - idxStart) / 242;
  const csi300Cagr = Math.pow(ds.csi300Close[T - 1] / ds.csi300Close[idxStart], 1 / yrs) - 1;
  const csi1000Cagr = Math.pow(ds.csi1000Close[T - 1] / ds.csi1000Close[idxStart], 1 / yrs) - 1;

  const report: AuditMetaReport = {
    generatedAt: new Date().toISOString(),
    dateStart: dates[idxStart],
    dateEnd: lastDate,
    totalDates: T,
    dateMismatchCount,
    csi300Cagr,
    csi1000Cagr,
    universes: [
      summarizeStocks('BASE_462', 0, Math.min(BASE_SPLIT_COUNT, sds.stocks.length)),
      summarizeStocks('EXTRA_800', BASE_SPLIT_COUNT, sds.stocks.length),
      summarizeStocks('COMBINED_1262', 0, sds.stocks.length),
      etfSummary,
    ],
  };

  fs.writeFileSync(path.join(OUT_DIR, 'audit-meta.json'), JSON.stringify(report, null, 2), 'utf8');

  const lines = [
    `## 样本池与幸存者偏差审计 (${report.dateStart} ~ ${report.dateEnd})`,
    `- 总交易日: \`${T}\` | 日期错位: \`${dateMismatchCount}\` | 沪深300 年化: **${pct(csi300Cagr)}** | 中证1000 年化: **${pct(csi1000Cagr)}**`,
    '',
    '| 池子 | 总数 | 最新活跃 | 2026前终止 | 2025前终止 | ST | 2020+新发 | 复权等权年化 | 等权最大回撤 | 倍数 |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...report.universes.map(
      (u) =>
        `| ${u.label} | ${u.total} | ${u.aliveLast} | ${u.pre2026End} | ${u.pre2025End} | ${u.stCount} | ${u.post2020} | ${pct(u.ewCagr)} | ${u.ewMaxDd !== null ? `-${pct(u.ewMaxDd)}` : '-'} | ${u.ewMult !== null ? `${u.ewMult.toFixed(2)}x` : '-'} |`
    ),
  ];
  const md = lines.join('\n');
  console.log(md);
  appendStepSummary(md);
}

async function runSweepMode() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const shard = Number(getArg('shard', '0'));
  const shards = Math.max(1, Number(getArg('shards', '1')));
  const useMinuteExec = getArg('minute', 'false') === 'true';
  const all = buildSweepCandidates();
  const mine = all.filter((_, i) => i % shards === shard);

  const ds = getRealMarketDataset();
  const sds = getRealStockDataset();
  if (!sds) throw new Error('Missing stock dataset');
  const baseSds = sliceStockDataset(sds, 0, Math.min(BASE_SPLIT_COUNT, sds.stocks.length));
  const extraSds = sliceStockDataset(sds, BASE_SPLIT_COUNT, sds.stocks.length);

  console.log(
    `[Shard ${shard}/${shards}] Running ${mine.length}/${all.length} candidates (useMinuteExec=${useMinuteExec})`
  );

  const results: CandidateResult[] = [];
  let sharedDates: string[] = [];
  for (const cand of mine) {
    const mode = cand.universeMode ?? 'both';
    const baseT = cand.baseTuning ?? 'default';
    let combined: RunMetrics | null = null;
    let extra800: RunMetrics | null = null;
    let base462: RunMetrics | null = null;
    let combinedNav: number[] | undefined;
    let extra800Nav: number[] | undefined;

    if (mode === 'both') {
      const cOut = runOne(sds, ds, useMinuteExec, baseT, cand.tuning);
      const eOut = runOne(extraSds, ds, useMinuteExec, baseT, cand.tuning);
      combined = cOut.metrics;
      extra800 = eOut.metrics;
      combinedNav = cOut.nav;
      extra800Nav = eOut.nav;
      if (sharedDates.length === 0) sharedDates = cOut.dates;
    } else if (mode === 'base_only') {
      base462 = runOne(baseSds, ds, useMinuteExec, baseT, cand.tuning).metrics;
    } else {
      const eOut = runOne(extraSds, ds, useMinuteExec, baseT, cand.tuning);
      extra800 = eOut.metrics;
      extra800Nav = eOut.nav;
      if (sharedDates.length === 0) sharedDates = eOut.dates;
    }

    const row: CandidateResult = {
      id: cand.id,
      group: cand.group,
      description: cand.description,
      tuning: cand.tuning,
      combined,
      extra800,
      base462,
      combinedNav,
      extra800Nav,
    };
    results.push(row);

    const cTxt = combined
      ? `1262=${pct(combined.cagr)}/-${pct(combined.maxDrawdown)}/Sh${num(combined.sharpe)}/Cal${num(combined.calmar)}`
      : base462
        ? `BASE462=${pct(base462.cagr)}/-${pct(base462.maxDrawdown)}/Sh${num(base462.sharpe)}/Cal${num(base462.calmar)}`
        : '';
    const eTxt = extra800
      ? `EXTRA800=${pct(extra800.cagr)}/-${pct(extra800.maxDrawdown)}/Sh${num(extra800.sharpe)}/Cal${num(extra800.calmar)}`
      : '';
    console.log(`  [${cand.id}] ${cTxt} | ${eTxt}`);
  }

  fs.writeFileSync(
    path.join(OUT_DIR, `shard-${shard}.json`),
    JSON.stringify(
      {
        shard,
        shards,
        useMinuteExec,
        tradingDaysPerYear: ds.tradingDaysPerYear,
        dates: sharedDates,
        generatedAt: new Date().toISOString(),
        results,
      },
      null,
      2
    ),
    'utf8'
  );
}

async function sendDingTalkSummary(title: string, markdownText: string) {
  const webhook = (process.env.PUSH_DINGTALK_WEBHOOK || '').trim();
  if (!webhook) {
    console.log('DingTalk webhook not configured; skipping push.');
    return;
  }
  const keyword = (process.env.PUSH_DINGTALK_KEYWORD || 'V10').trim();
  const safeTitle = title.includes(keyword) ? title : `${keyword} ${title}`;
  const safeText = markdownText.includes(keyword) ? markdownText : `**${keyword}**\n\n${markdownText}`;
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      msgtype: 'markdown',
      markdown: { title: safeTitle, text: safeText },
    }),
  });
  const body = (await res.json()) as { errcode?: number; errmsg?: string };
  if (!res.ok || (body.errcode !== undefined && body.errcode !== 0)) {
    throw new Error(`DingTalk push failed: errcode=${body.errcode} errmsg=${body.errmsg}`);
  }
  console.log('DingTalk sweep summary pushed.');
}

function buildRowMd(r: CandidateResult): string {
  const c = r.combined ?? r.base462;
  const e = r.extra800;
  return `| \`${r.id}\` | ${r.group} | ${pct(c?.cagr)} | ${c ? `-${pct(c.maxDrawdown)}` : '-'} | ${num(c?.sharpe)} | ${num(c?.calmar)} | ${pct(c?.y2026)} | ${pct(e?.cagr)} | ${e ? `-${pct(e.maxDrawdown)}` : '-'} | ${num(e?.sharpe)} | ${num(e?.calmar)} | ${pct(e?.y2026)} | ${pct(e?.oosCagr)} |`;
}

async function runMergeMode() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const files = fs
    .readdirSync(OUT_DIR)
    .filter((f) => /^shard-\d+\.json$/.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const singleResults: CandidateResult[] = [];
  let useMinuteExec = false;
  let tradingDaysPerYear = 242;
  let sharedDates: string[] = [];
  for (const f of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8')) as {
      useMinuteExec?: boolean;
      tradingDaysPerYear?: number;
      dates?: string[];
      results: CandidateResult[];
    };
    useMinuteExec = Boolean(parsed.useMinuteExec);
    if (typeof parsed.tradingDaysPerYear === 'number' && parsed.tradingDaysPerYear > 0) {
      tradingDaysPerYear = parsed.tradingDaysPerYear;
    }
    if (sharedDates.length === 0 && Array.isArray(parsed.dates) && parsed.dates.length > 0) {
      sharedDates = parsed.dates;
    }
    singleResults.push(...parsed.results);
  }

  const byId = new Map<string, CandidateResult>(singleResults.map((r) => [r.id, r]));

  // Build exact annual-rebalanced multi-sleeve ensembles (plus buy-and-hold split sanity check)
  const navStoreC = new Map<string, number[]>();
  const navStoreE = new Map<string, number[]>();
  for (const r of singleResults) {
    if (r.combinedNav && r.combinedNav.length === sharedDates.length) navStoreC.set(r.id, r.combinedNav);
    if (r.extra800Nav && r.extra800Nav.length === sharedDates.length) navStoreE.set(r.id, r.extra800Nav);
  }

  const makeEnsemble = (
    id: string,
    group: 'ensemble' | 'hybrid',
    description: string,
    members: string[],
    weights?: number[]
  ): CandidateResult | null => {
    if (sharedDates.length < 2) return null;
    const w = weights ?? members.map(() => 1);
    const cList = members.map((m) => navStoreC.get(m));
    const eList = members.map((m) => navStoreE.get(m));
    if (cList.some((x) => !x) || eList.some((x) => !x)) return null;
    const cArr = cList as number[][];
    const eArr = eList as number[][];
    const cNav = combineNavSeries(sharedDates, cArr, w, 'annual');
    const eNav = combineNavSeries(sharedDates, eArr, w, 'annual');
    const cBh = combineNavSeries(sharedDates, cArr, w, 'bh');
    const eBh = combineNavSeries(sharedDates, eArr, w, 'bh');
    navStoreC.set(id, cNav);
    navStoreE.set(id, eNav);

    const memberRows = members.map((m) => byId.get(m)).filter((x): x is CandidateResult => Boolean(x));
    const cMetrics = evalNavMetrics(sharedDates, cNav, tradingDaysPerYear);
    const eMetrics = evalNavMetrics(sharedDates, eNav, tradingDaysPerYear);
    const cBhM = evalNavMetrics(sharedDates, cBh, tradingDaysPerYear);
    const eBhM = evalNavMetrics(sharedDates, eBh, tradingDaysPerYear);

    const worstC1262Dd = memberRows.length ? Math.max(...memberRows.map((x) => x.combined?.maxDrawdown ?? 0)) : undefined;
    const worstE800Dd = memberRows.length ? Math.max(...memberRows.map((x) => x.extra800?.maxDrawdown ?? 0)) : undefined;
    const avgC1262Cagr = memberRows.length
      ? memberRows.reduce((a, x) => a + (x.combined?.cagr ?? 0), 0) / memberRows.length
      : undefined;
    const avgE800Cagr = memberRows.length
      ? memberRows.reduce((a, x) => a + (x.extra800?.cagr ?? 0), 0) / memberRows.length
      : undefined;

    const built: CandidateResult = {
      id,
      group,
      description,
      tuning: {},
      combined: cMetrics,
      extra800: eMetrics,
      base462: null,
      ensembleMeta: {
        members,
        weights: w,
        rebal: 'annual',
        bhCombinedCagr: cBhM.cagr,
        bhCombinedDd: cBhM.maxDrawdown,
        bhExtraCagr: eBhM.cagr,
        bhExtraDd: eBhM.maxDrawdown,
        worstMemberC1262Dd: worstC1262Dd,
        worstMemberE800Dd: worstE800Dd,
        avgMemberC1262Cagr: avgC1262Cagr,
        avgMemberE800Cagr: avgE800Cagr,
      },
    };
    byId.set(id, built);
    return built;
  };

  const ensResults: CandidateResult[] = [];
  const pushEns = (r: CandidateResult | null) => {
    if (r) ensResults.push(r);
  };

  // Round 10: Time-tranching, multi-horizon hold, real minute-bar microstructure, liquidity/vol diversity & causal inv-vol weighting
  const makeInvVolEnsemble = (
    id: string,
    description: string,
    members: string[],
    volWin: number
  ): CandidateResult | null => {
    if (sharedDates.length < 2) return null;
    const cList = members.map((m) => navStoreC.get(m));
    const eList = members.map((m) => navStoreE.get(m));
    if (cList.some((x) => !x) || eList.some((x) => !x)) return null;
    const cArr = cList as number[][];
    const eArr = eList as number[][];
    const cNav = combineNavSeriesInvVol(sharedDates, cArr, volWin);
    const eNav = combineNavSeriesInvVol(sharedDates, eArr, volWin);
    const eqW = members.map(() => 1);
    const cBh = combineNavSeries(sharedDates, cArr, eqW, 'bh');
    const eBh = combineNavSeries(sharedDates, eArr, eqW, 'bh');
    navStoreC.set(id, cNav);
    navStoreE.set(id, eNav);
    const memberRows = members.map((m) => byId.get(m)).filter((x): x is CandidateResult => Boolean(x));
    const cMetrics = evalNavMetrics(sharedDates, cNav, tradingDaysPerYear);
    const eMetrics = evalNavMetrics(sharedDates, eNav, tradingDaysPerYear);
    const cBhM = evalNavMetrics(sharedDates, cBh, tradingDaysPerYear);
    const eBhM = evalNavMetrics(sharedDates, eBh, tradingDaysPerYear);
    const built: CandidateResult = {
      id,
      group: 'ensemble',
      description,
      tuning: {},
      combined: cMetrics,
      extra800: eMetrics,
      base462: null,
      ensembleMeta: {
        members,
        weights: eqW,
        rebal: 'annual',
        bhCombinedCagr: cBhM.cagr,
        bhCombinedDd: cBhM.maxDrawdown,
        bhExtraCagr: eBhM.cagr,
        bhExtraDd: eBhM.maxDrawdown,
        worstMemberC1262Dd: memberRows.length ? Math.max(...memberRows.map((x) => x.combined?.maxDrawdown ?? 0)) : undefined,
        worstMemberE800Dd: memberRows.length ? Math.max(...memberRows.map((x) => x.extra800?.maxDrawdown ?? 0)) : undefined,
        avgMemberC1262Cagr: memberRows.length ? memberRows.reduce((a, x) => a + (x.combined?.cagr ?? 0), 0) / memberRows.length : undefined,
        avgMemberE800Cagr: memberRows.length ? memberRows.reduce((a, x) => a + (x.extra800?.cagr ?? 0), 0) / memberRows.length : undefined,
      },
    };
    byId.set(id, built);
    return built;
  };

  const ult6Members = ['v10_new_default', 'h75_off65', 'relu_k75_w50', 'relu_k75_w75', 'relu_k75_w100', 'relu_k75_w150'];
  const ult8Members = [...ult6Members, 'relu_w75_off65', 'relu_w100_off65'];
  const off65All6 = ['lin_off65', 'h75_off65', 'relu_w50_off65', 'relu_w75_off65', 'relu_w100_off65', 'relu_w150_off65'];
  const off72All6 = ['lin_off72', 'h75_off72', 'relu_w50_off72', 'relu_w75_off72', 'relu_w100_off72', 'relu_w150_off72'];
  const off80Core4 = ['lin_off80', 'h75_off80', 'relu_w75_off80', 'relu_w100_off80'];
  const off65_72Mix = [...off65All6, ...off72All6];
  const off58_65_72Core = [
    'lin_off58', 'h75_off58', 'relu_w75_off58', 'relu_w100_off58',
    'lin_off65', 'h75_off65', 'relu_w75_off65', 'relu_w100_off65',
    'lin_off72', 'h75_off72', 'relu_w75_off72', 'relu_w100_off72',
  ];

  pushEns(
    makeEnsemble('ENS_ult6', 'ensemble', 'Ref live v10.3: 6-sleeve equal 1/6', ult6Members)
  );
  pushEns(
    makeEnsemble('ENS_ult8', 'ensemble', 'R11 winner: ULT6 + relu_w75_off65 + relu_w100_off65', ult8Members)
  );
  pushEns(
    makeInvVolEnsemble('ENS_ult8_iv120', 'Causal monthly 120d inv-vol weighted ENS_ult8', ult8Members, 120)
  );
  pushEns(
    makeEnsemble(
      'ENS_ult8_80_steady20',
      'hybrid',
      '80% ENS_ult8 + 20% V10.2 Steady (defensive blend)',
      [...ult8Members, 'v10_steady_new'],
      [...ult8Members.map(() => 1), 2]
    )
  );
  pushEns(
    makeEnsemble('ENS_off65_all6', 'ensemble', 'All 6 ULT6 sleeves aligned at offCore=0.65', off65All6)
  );
  pushEns(
    makeInvVolEnsemble('ENS_off65_all6_iv120', 'Causal monthly 120d inv-vol weighted ENS_off65_all6', off65All6, 120)
  );
  pushEns(
    makeEnsemble(
      'ENS_off65_all6_80_steady20',
      'hybrid',
      '80% ENS_off65_all6 + 20% V10.2 Steady',
      [...off65All6, 'v10_steady_new'],
      [4, 4, 4, 4, 4, 4, 6]
    )
  );
  pushEns(
    makeEnsemble('ENS_off72_all6', 'ensemble', 'All 6 ULT6 sleeves aligned at offCore=0.72', off72All6)
  );
  pushEns(
    makeInvVolEnsemble('ENS_off72_all6_iv120', 'Causal monthly 120d inv-vol weighted ENS_off72_all6', off72All6, 120)
  );
  pushEns(
    makeEnsemble('ENS_off80_core4', 'ensemble', 'Core 4 families (lin/hk75/w75/w100) at offCore=0.80', off80Core4)
  );
  pushEns(
    makeEnsemble('ENS_off65_72_mix', 'ensemble', '12-sleeve blend: 6 at offCore=0.65 + 6 at offCore=0.72', off65_72Mix)
  );
  pushEns(
    makeEnsemble('ENS_off58_65_72_core', 'ensemble', '12-sleeve plateau: core 4 × offCore {0.58, 0.65, 0.72}', off58_65_72Core)
  );

  // Strip raw daily NAV arrays before saving committed JSON
  const cleanSingleResults: CandidateResult[] = singleResults.map(({ combinedNav: _c, extra800Nav: _e, ...rest }) => rest);
  const allResults: CandidateResult[] = [...cleanSingleResults, ...ensResults];

  let meta: AuditMetaReport | null = null;
  const metaPath = path.join(OUT_DIR, 'audit-meta.json');
  if (fs.existsSync(metaPath)) {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as AuditMetaReport;
  }

  // CSV export
  const csvHeader = [
    'id',
    'group',
    'description',
    'c1262_cagr',
    'c1262_dd',
    'c1262_sharpe',
    'c1262_calmar',
    'c1262_is_cagr',
    'c1262_oos_cagr',
    'c1262_y26',
    'e800_cagr',
    'e800_dd',
    'e800_sharpe',
    'e800_calmar',
    'e800_is_cagr',
    'e800_oos_cagr',
    'e800_y26',
    'e800_pos_years',
    'b462_cagr',
    'b462_dd',
    'tuning_json',
  ].join(',');

  const csvRows = allResults.map((r) => {
    const c = r.combined;
    const e = r.extra800;
    const b = r.base462;
    const esc = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const f4 = (n?: number | null) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(4) : '');
    return [
      esc(r.id),
      esc(r.group),
      esc(r.description),
      f4(c?.cagr),
      f4(c?.maxDrawdown),
      f4(c?.sharpe),
      f4(c?.calmar),
      f4(c?.isCagr),
      f4(c?.oosCagr),
      f4(c?.y2026),
      f4(e?.cagr),
      f4(e?.maxDrawdown),
      f4(e?.sharpe),
      f4(e?.calmar),
      f4(e?.isCagr),
      f4(e?.oosCagr),
      f4(e?.y2026),
      e ? `${e.posYears}/${e.totalYears}` : '',
      f4(b?.cagr),
      f4(b?.maxDrawdown),
      esc(JSON.stringify(r.tuning)),
    ].join(',');
  });

  fs.writeFileSync(path.join(OUT_DIR, 'sweep_results.csv'), [csvHeader, ...csvRows].join('\n'), 'utf8');
  fs.writeFileSync(
    path.join(OUT_DIR, 'sweep_results.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), useMinuteExec, meta, results: allResults }, null, 2),
    'utf8'
  );

  const byDualCalmar = [...allResults]
    .filter((r) => r.combined && r.extra800)
    .sort(
      (a, b) =>
        Math.min(b.combined!.calmar, b.extra800!.calmar) -
        Math.min(a.combined!.calmar, a.extra800!.calmar)
    );

  const byDualSharpe = [...allResults]
    .filter((r) => r.combined && r.extra800)
    .sort(
      (a, b) =>
        Math.min(b.combined!.sharpe, b.extra800!.sharpe) +
        0.5 * (b.combined!.sharpe + b.extra800!.sharpe) -
        (Math.min(a.combined!.sharpe, a.extra800!.sharpe) +
          0.5 * (a.combined!.sharpe + a.extra800!.sharpe))
    );

  const lowDdBoth = [...allResults]
    .filter((r) => r.combined && r.extra800 && r.combined.maxDrawdown <= 0.15 && r.extra800.maxDrawdown <= 0.15)
    .sort((a, b) => Math.min(b.combined!.cagr, b.extra800!.cagr) - Math.min(a.combined!.cagr, a.extra800!.cagr));

  const tableHdr = [
    '| ID | 分组 | 1262年化 | 1262回撤 | Sh | Cal | 26年 | **E800年化** | **E800回撤** | **Sh** | **Cal** | **26年** | **OOS>=21** |',
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  const ult6Row = byId.get('ENS_ult6');
  const newRow = byId.get('v10_new_default');
  const steadyRow = byId.get('v10_steady_new');

  const ensDiagHdr = [
    '| 集成ID | 1262集成 (年化/DD) | 成员最差DD | 成员均年化 | 1262不调仓 | E800集成 (年化/DD) | 成员最差DD | 成员均年化 | E800不调仓 |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  const ensDiagRows = ensResults.map((r) => {
    const em = r.ensembleMeta!;
    return `| \`${r.id}\` | ${pct(r.combined?.cagr)} / -${pct(r.combined?.maxDrawdown)} | -${pct(em.worstMemberC1262Dd)} | ${pct(em.avgMemberC1262Cagr)} | ${pct(em.bhCombinedCagr)}/-${pct(em.bhCombinedDd)} | ${pct(r.extra800?.cagr)} / -${pct(r.extra800?.maxDrawdown)} | -${pct(em.worstMemberE800Dd)} | ${pct(em.avgMemberE800Cagr)} | ${pct(em.bhExtraCagr)}/-${pct(em.bhExtraDd)} |`;
  });

  const mdLines = [
    `# AV10 第 12 轮：satDirectOffCore 高原与 ENS_ult8 / off65_all6 终审`,
    `- 生成时间: \`${new Date().toISOString()}\``,
    `- 执行模式: \`${useMinuteExec ? '含真实分钟级分片 (TWAP)' : '纯日线开盘撮合 (快速)'}\``,
    `- 单策略候选: \`${cleanSingleResults.length}\` | 合成集成/混合组合: \`${ensResults.length}\` | 分片数: \`${files.length}\``,
    '',
    ...(meta
      ? [
          `## 1. 样本池与幸存者偏差 (${meta.dateStart} ~ ${meta.dateEnd})`,
          `- 沪深300 年化: **${pct(meta.csi300Cagr)}** | 中证1000 年化: **${pct(meta.csi1000Cagr)}** | 日期错位: \`${meta.dateMismatchCount}\``,
          '| 池子 | 总数 | 最新活跃 | 2026前终止 | 2025前终止 | ST | 复权等权年化 | 等权回撤 |',
          '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
          ...meta.universes.map(
            (u) =>
              `| ${u.label} | ${u.total} | ${u.aliveLast} | ${u.pre2026End} | ${u.pre2025End} | ${u.stCount} | ${pct(u.ewCagr)} | ${u.ewMaxDd !== null ? `-${pct(u.ewMaxDd)}` : '-'} |`
          ),
          '',
        ]
      : []),
    `## 2. 现行基准对比（默认旗舰 v10.3 ENS_ult6 / 单核进取 v10.1 / 稳健 v10.2）`,
    ...tableHdr,
    ...[ult6Row, newRow, steadyRow].filter((x): x is CandidateResult => Boolean(x)).map(buildRowMd),
    '',
    `## 3. 集成与混合组合全榜（零前视年度/月度因果波动率倒数再平衡）`,
    ...tableHdr,
    ...ensResults.map(buildRowMd),
    '',
    `## 4. 去悬崖诊断：集成 vs 成员最差回撤 & 成员均年化（含纯买入持有不调仓对照）`,
    ...ensDiagHdr,
    ...ensDiagRows,
    '',
    `## 5. 双池同时 <= 15% 回撤前沿（按双池较低年化降序）`,
    ...(lowDdBoth.length > 0 ? [...tableHdr, ...lowDdBoth.slice(0, 12).map(buildRowMd)] : ['*无候选双池同时满足最大回撤 <= 15%*']),
    '',
    `## 6. 双池综合夏普 Top 12`,
    ...tableHdr,
    ...byDualSharpe.slice(0, 12).map(buildRowMd),
    '',
    `## 7. 双池最低 Calmar Top 12`,
    ...tableHdr,
    ...byDualCalmar.slice(0, 12).map(buildRowMd),
    '',
    `## 8. 全部单策略明细`,
    ...tableHdr,
    ...cleanSingleResults.map(buildRowMd),
  ];

  const md = mdLines.join('\n');
  fs.writeFileSync(path.join(OUT_DIR, 'REPORT.md'), md, 'utf8');
  console.log(md);
  appendStepSummary(md);

  if (process.env.PUSH_DINGTALK_ENABLED === 'true') {
    const top5 = byDualSharpe
      .slice(0, 5)
      .map(
        (r, i) =>
          `${i + 1}. \`${r.id}\`: 1262 ${pct(r.combined?.cagr)}/-${pct(r.combined?.maxDrawdown)}/Sh${num(r.combined?.sharpe)} | E800 ${pct(r.extra800?.cagr)}/-${pct(r.extra800?.maxDrawdown)}/Sh${num(r.extra800?.sharpe)}`
      )
      .join('\n');
    const summaryText = [
      `### V10 第 12 轮 satDirectOffCore 高原终审完成（${cleanSingleResults.length} 单 + ${ensResults.length} 集成）`,
      ult6Row
        ? `- 旗舰 v10.3 (ENS_ult6): 1262 **${pct(ult6Row.combined?.cagr)} / -${pct(ult6Row.combined?.maxDrawdown)}** | E800 **${pct(ult6Row.extra800?.cagr)} / -${pct(ult6Row.extra800?.maxDrawdown)}**`
        : '',
      newRow
        ? `- 进取 V10.1: 1262 **${pct(newRow.combined?.cagr)} / -${pct(newRow.combined?.maxDrawdown)}** | E800 **${pct(newRow.extra800?.cagr)} / -${pct(newRow.extra800?.maxDrawdown)}**`
        : '',
      steadyRow
        ? `- 稳健 V10.2: 1262 **${pct(steadyRow.combined?.cagr)} / -${pct(steadyRow.combined?.maxDrawdown)}** | E800 **${pct(steadyRow.extra800?.cagr)} / -${pct(steadyRow.extra800?.maxDrawdown)}**`
        : '',
      `- 双池同时 <=15% 回撤命中: \`${lowDdBoth.length}\` 组`,
      '',
      '**双池综合夏普 Top 5:**',
      top5 || '- 暂无',
      '',
      '完整报告请打开 GitHub Actions 页面的 Summary 或查看 `audit-results` 分支。',
    ]
      .filter(Boolean)
      .join('\n');
    await sendDingTalkSummary('V10 第 12 轮报告已生成', summaryText);
  }
}

async function main() {
  const mode = getArg('mode', 'audit') as Mode;
  if (mode === 'audit') {
    await runAuditMode();
  } else if (mode === 'sweep') {
    await runSweepMode();
  } else if (mode === 'merge') {
    await runMergeMode();
  } else {
    throw new Error(`Unknown --mode=${mode}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
