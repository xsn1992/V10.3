import { getChinaClockParts } from './tradingSession';

export interface DataStalenessReport {
  checkedAtCst: string;
  isWeekday: boolean;
  isPostCloseCheckWindow: boolean;
  expectedLatestDate: string;
  latestMarketDate: string;
  latestArchiveDate: string;
  lagCalendarDays: number;
  archiveLagCalendarDays: number;
  isStale: boolean;
  severity: 'ok' | 'warn' | 'alert';
  reason: string;
  alertKey: string;
}

function parseIsoDayMs(dateStr: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return NaN;
  return Date.parse(`${dateStr}T00:00:00Z`);
}

function addCalendarDays(dateStr: string, deltaDays: number): string {
  const ms = parseIsoDayMs(dateStr);
  if (!Number.isFinite(ms)) return dateStr;
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function calendarDiffDays(later: string, earlier: string): number {
  const a = parseIsoDayMs(later);
  const b = parseIsoDayMs(earlier);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 999;
  return Math.round((a - b) / 86_400_000);
}

/**
 * Returns the latest expected completed A-share trading date (Mon-Fri, no statutory holiday table).
 * - Mon-Fri >= 16:30 CST => today
 * - Mon-Fri < 16:30 CST => previous weekday (Friday if Monday)
 * - Sat/Sun => preceding Friday
 */
export function resolveExpectedLatestTradingDate(now: Date = new Date()): string {
  const { dateStr, weekday, clockText } = getChinaClockParts(now);
  if (weekday === 6) return addCalendarDays(dateStr, -1); // Saturday -> Friday
  if (weekday === 0) return addCalendarDays(dateStr, -2); // Sunday -> Friday
  if (clockText >= '16:30:00') return dateStr;
  // Before 16:30 on a weekday, expect prior weekday
  return weekday === 1 ? addCalendarDays(dateStr, -3) : addCalendarDays(dateStr, -1);
}

export function evaluateDataStaleness(params: {
  latestMarketDate: string;
  latestArchiveDate?: string;
  now?: Date;
  isMarketHoliday?: boolean;
}): DataStalenessReport {
  const now = params.now ?? new Date();
  const { dateStr, weekday, clockText } = getChinaClockParts(now);
  const isWeekday = weekday >= 1 && weekday <= 5;
  const isPostCloseCheckWindow = isWeekday && clockText >= '16:30:00';
  const rawExpected = resolveExpectedLatestTradingDate(now);
  const expectedLatestDate =
    params.isMarketHoliday && rawExpected === dateStr
      ? weekday === 1
        ? addCalendarDays(dateStr, -3)
        : addCalendarDays(dateStr, -1)
      : rawExpected;

  const latestMarketDate = (params.latestMarketDate || '').slice(0, 10);
  const latestArchiveDate = (params.latestArchiveDate || latestMarketDate).slice(0, 10);
  const lagCalendarDays = latestMarketDate
    ? Math.max(0, calendarDiffDays(expectedLatestDate, latestMarketDate))
    : 999;
  const archiveLagCalendarDays = latestArchiveDate
    ? Math.max(0, calendarDiffDays(expectedLatestDate, latestArchiveDate))
    : 999;

  let severity: DataStalenessReport['severity'] = 'ok';
  let reason = `行情与实盘档案已对齐至 ${latestMarketDate || '-'}`;

  if (!latestMarketDate || lagCalendarDays >= 5) {
    severity = 'alert';
    reason = `日线行情严重滞后（当前 ${latestMarketDate || '缺失'}，预期 ≥ ${expectedLatestDate}，落后 ${lagCalendarDays} 自然日）`;
  } else if (isPostCloseCheckWindow && !params.isMarketHoliday && latestMarketDate < expectedLatestDate) {
    severity = 'alert';
    reason = `交易日 16:30 后行情仍未更新至今日 ${expectedLatestDate}（当前停留在 ${latestMarketDate}）`;
  } else if (lagCalendarDays > 0) {
    severity = 'warn';
    reason = `行情停留在 ${latestMarketDate}，落后预期交易日 ${expectedLatestDate}（若遇法定节假日属正常）`;
  } else if (archiveLagCalendarDays >= 3) {
    severity = 'warn';
    reason = `实盘档案快照 ${latestArchiveDate} 落后行情日期 ${latestMarketDate}`;
  }

  return {
    checkedAtCst: `${dateStr} ${clockText}`,
    isWeekday,
    isPostCloseCheckWindow,
    expectedLatestDate,
    latestMarketDate,
    latestArchiveDate,
    lagCalendarDays,
    archiveLagCalendarDays,
    isStale: severity !== 'ok',
    severity,
    reason,
    alertKey: `STALE|${expectedLatestDate}|${latestMarketDate || 'NONE'}`,
  };
}

export function formatDataStalenessMarkdownAlert(
  report: DataStalenessReport,
  strategyTag = 'V10'
): string {
  return [
    `### [${strategyTag}] 数据滞后告警`,
    `- 核验时间: ${report.checkedAtCst} CST`,
    `- 行情日期: \`${report.latestMarketDate || '缺失'}\`（预期 \`${report.expectedLatestDate}\`）`,
    `- 实盘档案: \`${report.latestArchiveDate || '缺失'}\``,
    `- 告警说明: ${report.reason}`,
    `- 建议处理: 检查 GitHub Actions 日线同步任务、\`daily-data-latest\` Release 与数据源连通性。`,
  ].join('\n');
}
