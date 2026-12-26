/**
 * Read-only client for Tonghuashun (HiThink) Fuyao Financial API (fuyao.aicubes.cn).
 * Used strictly for Step 1 live-ops enrichment (trading calendar, 09:25 auction check,
 * 16:00 market limit-up sentiment & display-only held-stock valuations).
 *
 * Security & Zero-Lookahead Guarantees:
 * - Reads API key exclusively from process.env.HITHINK_FINANCE_API_KEY (never hardcoded).
 * - Returns null / empty cleanly when key is unset or upstream fails (never breaks live push).
 * - Never feeds live valuation snapshots back into historical backtest logic.
 */

const FUYAO_BASE_URL = 'https://fuyao.aicubes.cn';
const DEFAULT_TIMEOUT_MS = 6000;

let cachedTradingDaySet: { fetchedAtMs: number; days: Set<string>; minDate: string; maxDate: string } | null = null;

export interface FuyaoAuctionItem {
  thscode: string;
  code: string;
  name: string;
  auctionPrice: number | null;
  auctionPct: number | null;
  auctionVolume: number | null;
  auctionAmount: number | null;
  auctionUnmatched: number | null;
  auctionTurnoverPct: number | null;
  auctionYesterdayRatioPct: number | null;
  auctionVolumeRatio: number | null;
  preClosePrice: number | null;
}

export interface FuyaoValuationItem {
  thscode: string;
  code: string;
  name: string;
  peTtm: number | null;
  peMrq: number | null;
  pbMrq: number | null;
  psTtm: number | null;
  pcfTtm: number | null;
}

export interface FuyaoLimitUpSentiment {
  tradeDate: string;
  sealRate: number | null;
  limitUpCount: number;
  openCount: number;
  touchedCount: number;
  limitDownCount: number | null;
  maxBoardNum: number | null;
}

export function getFuyaoApiKey(): string {
  return (process.env.HITHINK_FINANCE_API_KEY || '').trim();
}

export function hasFuyaoApiKey(): boolean {
  return Boolean(getFuyaoApiKey());
}

/**
 * Convert A-share code (`600519`, `sh600519`, `000001.SZ`, `920002`) to Fuyao thscode.
 * Returns null for ETFs/non-A-share equity prefixes when `stocksOnly` is true.
 */
export function normalizeToThscode(rawCode: string, stocksOnly = false): string | null {
  if (!rawCode) return null;
  const trimmed = rawCode.trim().toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(trimmed)) {
    const num = trimmed.slice(0, 6);
    if (stocksOnly && !isAShareStockDigits(num)) return null;
    return trimmed;
  }
  const m = trimmed.match(/^(SH|SZ|BJ)(\d{6})$/);
  if (m) {
    if (stocksOnly && !isAShareStockDigits(m[2])) return null;
    return `${m[2]}.${m[1]}`;
  }
  const digits = trimmed.match(/^(\d{6})$/)?.[1];
  if (!digits) return null;
  if (stocksOnly && !isAShareStockDigits(digits)) return null;
  if (digits.startsWith('6') || digits.startsWith('5')) return `${digits}.SH`;
  if (digits.startsWith('0') || digits.startsWith('3') || digits.startsWith('1')) return `${digits}.SZ`;
  if (digits.startsWith('4') || digits.startsWith('8') || digits.startsWith('92')) return `${digits}.BJ`;
  return null;
}

export function isAShareStockDigits(digits: string): boolean {
  return (
    digits.startsWith('60') ||
    digits.startsWith('68') ||
    digits.startsWith('00') ||
    digits.startsWith('30') ||
    digits.startsWith('83') ||
    digits.startsWith('87') ||
    digits.startsWith('88') ||
    digits.startsWith('92') ||
    digits.startsWith('43')
  );
}

function normalizeDateYmd(dateStr: string): string {
  return dateStr.replace(/-/g, '').slice(0, 8);
}

async function fuyaoGetJson<T>(
  apiPath: string,
  opts?: { apiKey?: string; timeoutMs?: number }
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const apiKey = (opts?.apiKey ?? getFuyaoApiKey()).trim();
  if (!apiKey) return { ok: false, error: 'missing_api_key' };
  try {
    const res = await fetch(`${FUYAO_BASE_URL}${apiPath}`, {
      method: 'GET',
      headers: {
        'X-api-key': apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as { code?: number; message?: string; data?: T };
    if (body?.code !== 0 || body.data === undefined) {
      return { ok: false, error: `code=${body?.code} ${body?.message || ''}`.trim() };
    }
    return { ok: true, data: body.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'network_error' };
  }
}

function toNumOrNull(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Checks whether `dateStr` (YYYY-MM-DD) is an official A-share trading day according to Fuyao.
 * Returns `null` when API key is missing, call fails, or date falls outside the returned 1-year window
 * (callers should fall back to weekday checks on `null`).
 */
export async function isFuyaoTradingDay(
  dateStr: string,
  opts?: { apiKey?: string; forceRefresh?: boolean }
): Promise<boolean | null> {
  const apiKey = (opts?.apiKey ?? getFuyaoApiKey()).trim();
  if (!apiKey) return null;

  const now = Date.now();
  if (
    opts?.forceRefresh ||
    !cachedTradingDaySet ||
    now - cachedTradingDaySet.fetchedAtMs > 6 * 60 * 60 * 1000
  ) {
    const resp = await fuyaoGetJson<{ item?: Array<{ date?: string }> }>(
      '/api/a-share/calendar/trading-days',
      { apiKey }
    );
    if (!resp.ok || !Array.isArray(resp.data.item) || resp.data.item.length === 0) {
      return null;
    }
    const days = new Set<string>();
    let minDate = '99999999';
    let maxDate = '00000000';
    for (const row of resp.data.item) {
      const ymd = typeof row.date === 'string' ? normalizeDateYmd(row.date) : '';
      if (ymd.length === 8) {
        days.add(ymd);
        if (ymd < minDate) minDate = ymd;
        if (ymd > maxDate) maxDate = ymd;
      }
    }
    cachedTradingDaySet = { fetchedAtMs: now, days, minDate, maxDate };
  }

  const target = normalizeDateYmd(dateStr);
  if (target < cachedTradingDaySet.minDate || target > cachedTradingDaySet.maxDate) {
    return null;
  }
  return cachedTradingDaySet.days.has(target);
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Fetches 09:25 call auction snapshots for up to 100 A-share stocks per batch.
 */
export async function fetchFuyaoAuctionSnapshot(
  rawCodes: string[],
  stage: 'live' | 'final' = 'final',
  opts?: { apiKey?: string }
): Promise<FuyaoAuctionItem[]> {
  if (!(opts?.apiKey ?? getFuyaoApiKey()).trim()) return [];
  const thscodes = Array.from(
    new Set(rawCodes.map((c) => normalizeToThscode(c, true)).filter((x): x is string => Boolean(x)))
  );
  if (thscodes.length === 0) return [];

  const results: FuyaoAuctionItem[] = [];
  for (const chunk of chunkArray(thscodes, 100)) {
    const resp = await fuyaoGetJson<{ item?: Array<Record<string, unknown>> }>(
      `/api/a-share/auction/snapshot?thscodes=${encodeURIComponent(chunk.join(','))}&stage=${stage}`,
      opts
    );
    if (!resp.ok || !Array.isArray(resp.data.item)) continue;
    for (const row of resp.data.item) {
      const thscode = String(row.thscode || '');
      if (!thscode) continue;
      results.push({
        thscode,
        code: String(row.ticker || thscode.slice(0, 6)),
        name: String(row.name || ''),
        auctionPrice: toNumOrNull(row.auction_price),
        auctionPct: toNumOrNull(row.auction_pct),
        auctionVolume: toNumOrNull(row.auction_volume),
        auctionAmount: toNumOrNull(row.auction_amount),
        auctionUnmatched: toNumOrNull(row.auction_unmatched),
        auctionTurnoverPct: toNumOrNull(row.auction_turnover_pct),
        auctionYesterdayRatioPct: toNumOrNull(row.auction_yesterday_ratio_pct),
        auctionVolumeRatio: toNumOrNull(row.auction_volume_ratio),
        preClosePrice: toNumOrNull(row.pre_close_price),
      });
    }
  }
  return results;
}

/**
 * Fetches latest display-only A-share valuation snapshot (PE TTM/MRQ, PB MRQ, PS, PCF).
 * DO NOT feed into historical backtests (no historical series).
 */
export async function fetchFuyaoValuations(
  rawCodes: string[],
  opts?: { apiKey?: string }
): Promise<FuyaoValuationItem[]> {
  if (!(opts?.apiKey ?? getFuyaoApiKey()).trim()) return [];
  const thscodes = Array.from(
    new Set(rawCodes.map((c) => normalizeToThscode(c, true)).filter((x): x is string => Boolean(x)))
  );
  if (thscodes.length === 0) return [];

  const results: FuyaoValuationItem[] = [];
  for (const chunk of chunkArray(thscodes, 100)) {
    const resp = await fuyaoGetJson<{ item?: Array<Record<string, unknown>> }>(
      `/api/a-share/valuations/snapshot?thscodes=${encodeURIComponent(chunk.join(','))}`,
      opts
    );
    if (!resp.ok || !Array.isArray(resp.data.item)) continue;
    for (const row of resp.data.item) {
      const thscode = String(row.thscode || '');
      if (!thscode) continue;
      results.push({
        thscode,
        code: String(row.ticker || thscode.slice(0, 6)),
        name: String(row.name || ''),
        peTtm: toNumOrNull(row.pe_ttm),
        peMrq: toNumOrNull(row.pe_mrq),
        pbMrq: toNumOrNull(row.pb_mrq),
        psTtm: toNumOrNull(row.ps_ttm),
        pcfTtm: toNumOrNull(row.pcf_ttm),
      });
    }
  }
  return results;
}

/**
 * Fetches daily A-share limit-up/limit-down/break sentiment summary from Fuyao.
 */
export async function fetchFuyaoLimitUpSentiment(
  dateStr?: string,
  opts?: { apiKey?: string }
): Promise<FuyaoLimitUpSentiment | null> {
  if (!(opts?.apiKey ?? getFuyaoApiKey()).trim()) return null;
  const query = dateStr ? `?date=${encodeURIComponent(dateStr)}` : '';
  const resp = await fuyaoGetJson<{
    trade_date?: string;
    seal_rate?: number | null;
    open_stock_count?: number;
    limit_up_stock_count?: number;
    touched_limit_up_stock_count?: number;
    exact_boards?: Array<{ board_num?: number }>;
  }>(`/api/a-share/special-data/limit-up-statistics${query}`, opts);
  if (!resp.ok) return null;

  const tradeDate = String(resp.data.trade_date || dateStr || '');
  let limitDownCount: number | null = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
    const dayMs = Date.parse(`${tradeDate}T00:00:00+08:00`);
    if (Number.isFinite(dayMs)) {
      const ldResp = await fuyaoGetJson<{ pagination?: { total?: number } }>(
        `/api/a-share/special-data/limit-down-pool?date_ms=${dayMs}&page=1&size=1`,
        opts
      );
      if (ldResp.ok && typeof ldResp.data.pagination?.total === 'number') {
        limitDownCount = ldResp.data.pagination.total;
      }
    }
  }

  let maxBoardNum: number | null = null;
  if (Array.isArray(resp.data.exact_boards)) {
    for (const b of resp.data.exact_boards) {
      if (typeof b.board_num === 'number' && (maxBoardNum === null || b.board_num > maxBoardNum)) {
        maxBoardNum = b.board_num;
      }
    }
  }

  return {
    tradeDate,
    sealRate: toNumOrNull(resp.data.seal_rate),
    limitUpCount: Number(resp.data.limit_up_stock_count ?? 0),
    openCount: Number(resp.data.open_stock_count ?? 0),
    touchedCount: Number(resp.data.touched_limit_up_stock_count ?? 0),
    limitDownCount,
    maxBoardNum,
  };
}

function fmtSignedPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function fmtAmountWan(yuan: number | null): string {
  if (yuan === null || !Number.isFinite(yuan)) return '—';
  if (Math.abs(yuan) >= 1e8) return `${(yuan / 1e8).toFixed(2)}亿`;
  return `${(yuan / 1e4).toFixed(0)}万`;
}

/**
 * Formats a concise pre-open call auction warning/observation block for DingTalk markdown.
 */
export function formatFuyaoAuctionMarkdown(items: FuyaoAuctionItem[]): string {
  const valid = items.filter((x) => x.auctionPrice !== null && x.auctionPrice > 0);
  if (valid.length === 0) return '';
  const lines = ['#### 集合竞价速览（同花顺官方）'];
  for (const it of valid.slice(0, 10)) {
    const riskFlags: string[] = [];
    if (it.auctionPct !== null && it.auctionPct >= 6.5) riskFlags.push('高开偏猛');
    if (it.auctionPct !== null && it.auctionPct <= -4.0) riskFlags.push('低开承压');
    if (it.auctionVolumeRatio !== null && it.auctionVolumeRatio >= 3.0) riskFlags.push('放量异动');
    const flagText = riskFlags.length > 0 ? ` ⚠️${riskFlags.join('/')}` : '';
    const vr = it.auctionVolumeRatio !== null ? ` · 量比${it.auctionVolumeRatio.toFixed(1)}` : '';
    lines.push(
      `- \`${it.code}\` ${it.name || ''}：竞价 **${fmtSignedPct(it.auctionPct)}**（额 ${fmtAmountWan(it.auctionAmount)}${vr}）${flagText}`
    );
  }
  return lines.join('\n');
}

/**
 * Formats a concise closing market sentiment + held-stock valuation note for 16:00 DingTalk summary.
 */
export function formatFuyaoClosingMarkdown(
  sentiment: FuyaoLimitUpSentiment | null,
  valuations: FuyaoValuationItem[]
): string {
  const sections: string[] = [];
  if (sentiment) {
    const sealText = sentiment.sealRate !== null ? `${(sentiment.sealRate * 100).toFixed(1)}%` : '—';
    const ldText = sentiment.limitDownCount !== null ? ` · 跌停 **${sentiment.limitDownCount}** 家` : '';
    const boardText = sentiment.maxBoardNum !== null ? ` · 最高 **${sentiment.maxBoardNum}** 连板` : '';
    let mood = '中性';
    if (sentiment.limitDownCount !== null && sentiment.limitDownCount >= 40) {
      mood = '冰点退潮';
    } else if (sentiment.sealRate !== null && sentiment.sealRate >= 0.72 && sentiment.limitUpCount >= 55) {
      mood = '偏强';
    } else if (sentiment.sealRate !== null && sentiment.sealRate < 0.6) {
      mood = '分歧偏弱';
    }
    sections.push(
      `#### 市场情绪参考（同花顺 · ${sentiment.tradeDate} · ${mood}）\n` +
        `- 涨停 **${sentiment.limitUpCount}** 家 · 炸板 **${sentiment.openCount}** 家（封板率 **${sealText}**）${ldText}${boardText}`
    );
  }

  const validVals = valuations.filter(
    (v) => v.peTtm !== null || v.pbMrq !== null
  );
  if (validVals.length > 0) {
    const lines = ['#### 持仓股最新估值快照（仅展示，不参与回测）'];
    for (const v of validVals.slice(0, 10)) {
      const pe = v.peTtm !== null ? `PE ${v.peTtm.toFixed(1)}` : 'PE —';
      const pb = v.pbMrq !== null ? `PB ${v.pbMrq.toFixed(2)}` : 'PB —';
      const warn = v.peTtm !== null && v.peTtm < 0 ? ' ⚠️亏损' : '';
      lines.push(`- \`${v.code}\` ${v.name || ''}：${pe} / ${pb}${warn}`);
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}
