import { BrokerFillRecord } from './types';

export interface SlippageFillMetric extends BrokerFillRecord {
  notionalRmb: number;
  /** Positive = adverse slippage (cost), negative = favorable price improvement. */
  slippageBps: number;
  /** Excess cost vs modelBaselineBps in RMB (positive = costlier than backtest assumption). */
  excessCostVsModelRmb: number;
}

export interface SideSlippageStats {
  count: number;
  meanBps: number;
  medianBps: number;
  p90Bps: number;
  notionalRmb: number;
}

export interface SlippageReconciliationSummary {
  modelBaselineBps: number;
  fillCount: number;
  totalNotionalRmb: number;
  totalSlippageCostRmb: number;
  totalExcessCostVsModelRmb: number;
  meanBps: number;
  medianBps: number;
  p75Bps: number;
  p90Bps: number;
  weightedMeanBps: number;
  status: 'no_data' | 'within_model' | 'elevated' | 'exceeds_model';
  statusLabel: string;
  buy: SideSlippageStats;
  sell: SideSlippageStats;
  items: SlippageFillMetric[];
}

export const DEFAULT_MODEL_SLIPPAGE_BPS = 5;

const VALID_SIDES = new Set<BrokerFillRecord['side']>(['BUY', 'SELL', 'ADD', 'REDUCE']);

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * Math.min(1, Math.max(0, q));
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1] ?? sorted[base];
  return sorted[base] + rest * (next - sorted[base]);
}

function round2(v: number): number {
  return Number.isFinite(v) ? Number(v.toFixed(2)) : 0;
}

/**
 * Signed adverse slippage in bps:
 * - BUY / ADD: (fillPrice - refPrice) / refPrice * 10000
 * - SELL / REDUCE: (refPrice - fillPrice) / refPrice * 10000
 */
export function computeSlippageBps(
  side: BrokerFillRecord['side'],
  fillPrice: number,
  refPrice: number
): number {
  if (!(fillPrice > 0) || !(refPrice > 0)) return 0;
  const isBuy = side === 'BUY' || side === 'ADD';
  const raw = isBuy
    ? ((fillPrice - refPrice) / refPrice) * 10_000
    : ((refPrice - fillPrice) / refPrice) * 10_000;
  return round2(raw);
}

export function validateBrokerFillInput(
  raw: Record<string, unknown>,
  recordedAt: string
): { ok: true; record: BrokerFillRecord } | { ok: false; error: string } {
  const tradeDate = typeof raw.tradeDate === 'string' ? raw.tradeDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
    return { ok: false, error: '成交日期格式须为 YYYY-MM-DD' };
  }
  const code = typeof raw.code === 'string' ? raw.code.trim().toUpperCase().slice(0, 12) : '';
  if (!/^[0-9]{6}(\.(SH|SZ|BJ))?$/.test(code)) {
    return { ok: false, error: '证券代码格式无效（示例：600519 或 510300.SH）' };
  }
  const sideRaw = typeof raw.side === 'string' ? raw.side.trim().toUpperCase() : '';
  if (!VALID_SIDES.has(sideRaw as BrokerFillRecord['side'])) {
    return { ok: false, error: '成交方向仅支持 BUY / SELL / ADD / REDUCE' };
  }
  const side = sideRaw as BrokerFillRecord['side'];

  const fillShares = Math.round(Number(raw.fillShares));
  if (!Number.isFinite(fillShares) || fillShares < 1 || fillShares > 100_000_000) {
    return { ok: false, error: '成交股数须为正整数' };
  }
  const fillPrice = Number(raw.fillPrice);
  const refPrice = Number(raw.refPrice);
  if (!Number.isFinite(fillPrice) || fillPrice <= 0 || fillPrice > 100_000) {
    return { ok: false, error: '实际成交均价须大于 0' };
  }
  if (!Number.isFinite(refPrice) || refPrice <= 0 || refPrice > 100_000) {
    return { ok: false, error: '参考基准价（信号/TWAP价）须大于 0' };
  }

  let feeRmb: number | undefined;
  if (raw.feeRmb !== undefined && raw.feeRmb !== null && raw.feeRmb !== '') {
    const f = Number(raw.feeRmb);
    if (!Number.isFinite(f) || f < 0 || f > 1_000_000) {
      return { ok: false, error: '实际费用须为非负数值' };
    }
    feeRmb = round2(f);
  }

  const execTime =
    typeof raw.execTime === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(raw.execTime.trim())
      ? raw.execTime.trim().length === 5
        ? `${raw.execTime.trim()}:00`
        : raw.execTime.trim()
      : undefined;

  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 24) : undefined;
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 120) : undefined;
  const id =
    typeof raw.id === 'string' && /^fill-[a-zA-Z0-9_-]{4,48}$/.test(raw.id.trim())
      ? raw.id.trim()
      : `fill-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  return {
    ok: true,
    record: {
      id,
      tradeDate,
      ...(execTime ? { execTime } : {}),
      code,
      ...(name ? { name } : {}),
      side,
      fillShares,
      fillPrice: Number(fillPrice.toFixed(4)),
      refPrice: Number(refPrice.toFixed(4)),
      ...(feeRmb !== undefined ? { feeRmb } : {}),
      ...(note ? { note } : {}),
      recordedAt,
    },
  };
}

function summarizeSide(items: SlippageFillMetric[]): SideSlippageStats {
  if (items.length === 0) {
    return { count: 0, meanBps: 0, medianBps: 0, p90Bps: 0, notionalRmb: 0 };
  }
  const sorted = items.map((x) => x.slippageBps).sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const notionalRmb = items.reduce((acc, x) => acc + x.notionalRmb, 0);
  return {
    count: items.length,
    meanBps: round2(sum / items.length),
    medianBps: round2(quantile(sorted, 0.5)),
    p90Bps: round2(quantile(sorted, 0.9)),
    notionalRmb: Math.round(notionalRmb),
  };
}

export function computeSlippageSummary(
  fills: BrokerFillRecord[] | undefined | null,
  modelBaselineBps = DEFAULT_MODEL_SLIPPAGE_BPS
): SlippageReconciliationSummary {
  const list = Array.isArray(fills) ? fills : [];
  if (list.length === 0) {
    return {
      modelBaselineBps,
      fillCount: 0,
      totalNotionalRmb: 0,
      totalSlippageCostRmb: 0,
      totalExcessCostVsModelRmb: 0,
      meanBps: 0,
      medianBps: 0,
      p75Bps: 0,
      p90Bps: 0,
      weightedMeanBps: 0,
      status: 'no_data',
      statusLabel: '待录入券商实盘成交价以核验 +5bps 滑点假设',
      buy: summarizeSide([]),
      sell: summarizeSide([]),
      items: [],
    };
  }

  const items: SlippageFillMetric[] = list
    .map((f) => {
      const notionalRmb = f.fillShares * f.refPrice;
      const slippageBps = computeSlippageBps(f.side, f.fillPrice, f.refPrice);
      const excessCostVsModelRmb = ((slippageBps - modelBaselineBps) / 10_000) * notionalRmb;
      return {
        ...f,
        notionalRmb: Math.round(notionalRmb),
        slippageBps,
        excessCostVsModelRmb: round2(excessCostVsModelRmb),
      };
    })
    .sort((a, b) =>
      a.tradeDate !== b.tradeDate
        ? b.tradeDate.localeCompare(a.tradeDate)
        : (b.execTime ?? '').localeCompare(a.execTime ?? '')
    );

  const sortedBps = items.map((x) => x.slippageBps).sort((a, b) => a - b);
  const sumBps = sortedBps.reduce((acc, v) => acc + v, 0);
  const totalNotionalRmb = items.reduce((acc, x) => acc + x.notionalRmb, 0);
  const totalSlippageCostRmb = items.reduce(
    (acc, x) => acc + (x.slippageBps / 10_000) * x.notionalRmb,
    0
  );
  const totalExcessCostVsModelRmb = items.reduce(
    (acc, x) => acc + x.excessCostVsModelRmb,
    0
  );
  const medianBps = round2(quantile(sortedBps, 0.5));
  const p75Bps = round2(quantile(sortedBps, 0.75));
  const p90Bps = round2(quantile(sortedBps, 0.9));
  const weightedMeanBps =
    totalNotionalRmb > 0
      ? round2((totalSlippageCostRmb / totalNotionalRmb) * 10_000)
      : 0;

  let status: SlippageReconciliationSummary['status'] = 'within_model';
  let statusLabel = `实盘中位滑点 ${medianBps.toFixed(1)}bps ≤ 模型假设 ${modelBaselineBps}bps`;
  if (medianBps > modelBaselineBps * 1.6 || p90Bps > modelBaselineBps * 3.5) {
    status = 'exceeds_model';
    statusLabel = `滑点偏高（中位 ${medianBps.toFixed(1)}bps / P90 ${p90Bps.toFixed(1)}bps），建议检查 TWAP 拆单执行`;
  } else if (medianBps > modelBaselineBps) {
    status = 'elevated';
    statusLabel = `略高于模型假设（中位 ${medianBps.toFixed(1)}bps vs ${modelBaselineBps}bps），需持续跟踪`;
  }

  const buyItems = items.filter((x) => x.side === 'BUY' || x.side === 'ADD');
  const sellItems = items.filter((x) => x.side === 'SELL' || x.side === 'REDUCE');

  return {
    modelBaselineBps,
    fillCount: items.length,
    totalNotionalRmb: Math.round(totalNotionalRmb),
    totalSlippageCostRmb: round2(totalSlippageCostRmb),
    totalExcessCostVsModelRmb: round2(totalExcessCostVsModelRmb),
    meanBps: round2(sumBps / items.length),
    medianBps,
    p75Bps,
    p90Bps,
    weightedMeanBps,
    status,
    statusLabel,
    buy: summarizeSide(buyItems),
    sell: summarizeSide(sellItems),
    items,
  };
}
