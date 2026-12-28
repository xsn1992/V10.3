/**
 * Strict Zero-Lookahead Point-in-Time (PIT) Financial Red-Line Filter.
 *
 * Design principle (anti-overfitting):
 * - NEVER feeds financial ratios into alpha scoring or weight tuning.
 * - ONLY applies transparent, hard disqualification red lines using filings
 *   whose `effDate` (actual report_date + 1 day, or statutory fallback) <= `asOfDate`.
 * - Gracefully returns `status: 'unknown'` when no PIT record is available so
 *   live signals are never silently wiped out by missing data.
 */

export interface PitAnnualRecord {
  fy: number;
  effDate: string; // YYYY-MM-DD (strictly zero-lookahead filing_date + 1d)
  periodEnd: string;
  rev: number | null;
  cost: number | null;
  opProfit: number | null;
  netProfit: number | null;
  equity: number | null;
  assets: number | null;
  debt: number | null;
  cash: number | null;
  ar: number | null;
  ocf: number | null;
  capex: number | null;
}

export interface PitDataset {
  generatedAt: string;
  source: string;
  stockCount: number;
  byCode: Record<string, PitAnnualRecord[]>;
}

export type PitRedLineRuleId =
  | 'CONSECUTIVE_NET_LOSS'
  | 'NEGATIVE_EQUITY'
  | 'EXTREME_LEVERAGE'
  | 'CASH_AR_DISTRESS';

export interface PitRedLineOptions {
  /** Reject when latest N consecutive annual reports have netProfit < 0 (default 2). */
  consecutiveLossYears: number;
  /** Reject when latest debt / assets exceeds this ratio (default 0.90). */
  maxDebtToAssets: number;
  /** Reject when latest ocf < 0 AND accounts_receivable / revenue exceeds this ratio (default 0.80). */
  maxArToRevWithNegOcf: number;
}

export const DEFAULT_PIT_REDLINE_OPTIONS: PitRedLineOptions = {
  consecutiveLossYears: 2,
  maxDebtToAssets: 0.9,
  maxArToRevWithNegOcf: 0.8,
};

export interface PitStockVerdict {
  code: string;
  status: 'pass' | 'reject' | 'unknown';
  latestFy: number | null;
  latestEffDate: string | null;
  triggeredRules: PitRedLineRuleId[];
  reasons: string[];
}

export interface PitBatchAuditReport {
  asOfDate: string;
  datasetLoaded: boolean;
  datasetGeneratedAt: string | null;
  datasetStockCount: number;
  delistedStressLoaded: boolean;
  delistedStressCount: number;
  options: PitRedLineOptions;
  checkedCount: number;
  passCount: number;
  rejectCount: number;
  unknownCount: number;
  verdicts: PitStockVerdict[];
  rejected: PitStockVerdict[];
}

export function normalizePitCode(code: string): string {
  const digits = String(code || '').replace(/[^0-9]/g, '');
  return digits.length >= 6 ? digits.slice(-6) : code.trim();
}

export function isStockLikeCode(code: string): boolean {
  const c = normalizePitCode(code);
  return /^(000|001|002|003|300|301|600|601|603|605|688|689|83|87|88|43)/.test(c);
}

/**
 * Evaluates hard financial red lines strictly using filings with `effDate <= asOfDate`.
 */
export function evaluatePitRedLines(
  code: string,
  records: PitAnnualRecord[] | undefined | null,
  asOfDate: string,
  options: Partial<PitRedLineOptions> = {}
): PitStockVerdict {
  const opts: PitRedLineOptions = { ...DEFAULT_PIT_REDLINE_OPTIONS, ...options };
  const normCode = normalizePitCode(code);
  if (!Array.isArray(records) || records.length === 0) {
    return {
      code: normCode,
      status: 'unknown',
      latestFy: null,
      latestEffDate: null,
      triggeredRules: [],
      reasons: [],
    };
  }

  // Strict zero-lookahead filter: only filings already public before `asOfDate`
  const visible = records
    .filter((r) => Boolean(r?.effDate) && r.effDate <= asOfDate)
    .sort((a, b) => a.fy - b.fy || a.effDate.localeCompare(b.effDate));

  if (visible.length === 0) {
    return {
      code: normCode,
      status: 'unknown',
      latestFy: null,
      latestEffDate: null,
      triggeredRules: [],
      reasons: [],
    };
  }

  // Deduplicate by fiscal year keeping latest visible filing date
  const byFy = new Map<number, PitAnnualRecord>();
  for (const rec of visible) {
    byFy.set(rec.fy, rec);
  }
  const annual = Array.from(byFy.values()).sort((a, b) => a.fy - b.fy);
  const latest = annual[annual.length - 1];
  const triggeredRules: PitRedLineRuleId[] = [];
  const reasons: string[] = [];

  // Rule 1: Consecutive annual net losses (e.g. FY2024 & FY2025 both < 0)
  const lossN = Math.max(2, Math.round(opts.consecutiveLossYears));
  if (annual.length >= lossN) {
    const tail = annual.slice(-lossN);
    const allContiguous = tail.every((r, idx) => idx === 0 || r.fy === tail[idx - 1].fy + 1);
    const allLoss = tail.every((r) => typeof r.netProfit === 'number' && r.netProfit < 0);
    if (allContiguous && allLoss) {
      triggeredRules.push('CONSECUTIVE_NET_LOSS');
      reasons.push(
        `连续${lossN}年年报亏损（${tail.map((r) => `FY${r.fy}`).join('/')}）`
      );
    }
  }

  // Rule 2: Negative or zero shareholders' equity (insolvency)
  if (typeof latest.equity === 'number' && latest.equity <= 0) {
    triggeredRules.push('NEGATIVE_EQUITY');
    reasons.push(`FY${latest.fy} 归母/总净资产≤0`);
  }

  // Rule 3: Extreme leverage (debt / assets > maxDebtToAssets)
  if (
    typeof latest.debt === 'number' &&
    typeof latest.assets === 'number' &&
    latest.assets > 0 &&
    latest.debt / latest.assets > opts.maxDebtToAssets
  ) {
    const levPct = ((latest.debt / latest.assets) * 100).toFixed(1);
    triggeredRules.push('EXTREME_LEVERAGE');
    reasons.push(`FY${latest.fy} 负债率 ${levPct}% > ${(opts.maxDebtToAssets * 100).toFixed(0)}%`);
  }

  // Rule 4: Operating cash flow negative + elevated receivables-to-revenue
  if (
    typeof latest.ocf === 'number' &&
    latest.ocf < 0 &&
    typeof latest.ar === 'number' &&
    typeof latest.rev === 'number' &&
    latest.rev > 0 &&
    latest.ar / latest.rev > opts.maxArToRevWithNegOcf
  ) {
    const arPct = ((latest.ar / latest.rev) * 100).toFixed(1);
    triggeredRules.push('CASH_AR_DISTRESS');
    reasons.push(
      `FY${latest.fy} 经营现金流为负且应收/营收=${arPct}% > ${(opts.maxArToRevWithNegOcf * 100).toFixed(0)}%`
    );
  }

  return {
    code: normCode,
    status: triggeredRules.length > 0 ? 'reject' : 'pass',
    latestFy: latest.fy,
    latestEffDate: latest.effDate,
    triggeredRules,
    reasons,
  };
}

export function auditCandidatesWithPit(params: {
  codes: string[];
  dataset: PitDataset | null;
  asOfDate: string;
  options?: Partial<PitRedLineOptions>;
  delistedStressCount?: number;
}): PitBatchAuditReport {
  const opts: PitRedLineOptions = { ...DEFAULT_PIT_REDLINE_OPTIONS, ...(params.options ?? {}) };
  const uniqueCodes = Array.from(
    new Set(params.codes.map((c) => normalizePitCode(c)).filter((c) => isStockLikeCode(c)))
  );
  const byCode = params.dataset?.byCode ?? {};
  const verdicts = uniqueCodes.map((code) =>
    evaluatePitRedLines(code, byCode[code], params.asOfDate, opts)
  );
  const rejected = verdicts.filter((v) => v.status === 'reject');
  const passCount = verdicts.filter((v) => v.status === 'pass').length;
  const unknownCount = verdicts.filter((v) => v.status === 'unknown').length;
  const delistedCount = params.delistedStressCount ?? 0;

  return {
    asOfDate: params.asOfDate,
    datasetLoaded: Boolean(params.dataset && params.dataset.stockCount > 0),
    datasetGeneratedAt: params.dataset?.generatedAt ?? null,
    datasetStockCount: params.dataset?.stockCount ?? 0,
    delistedStressLoaded: delistedCount > 0,
    delistedStressCount: delistedCount,
    options: opts,
    checkedCount: verdicts.length,
    passCount,
    rejectCount: rejected.length,
    unknownCount,
    verdicts,
    rejected,
  };
}

export function formatPitRiskMarkdownNote(report: PitBatchAuditReport): string {
  if (!report.datasetLoaded || report.rejected.length === 0) return '';
  const lines = report.rejected.map(
    (r) => `- \`${r.code}\`（FY${r.latestFy ?? '?'} · 生效 ${r.latestEffDate ?? '-'}）：${r.reasons.join('；')}`
  );
  return `### PIT 财报硬排雷预警（零前视 · 公告日+1生效）\n${lines.join('\n')}`;
}
