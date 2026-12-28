import fs from 'node:fs';
import path from 'node:path';
import {
  STRATEGY_V8_CONFIG,
  STRATEGY_V9_CONFIG,
  STRATEGY_V10_CONFIG,
} from '../src/quant/constants';
import { runBacktest } from '../src/quant/backtestEngine';
import { getRealMarketDataset, getStockShardFreshnessStats } from '../src/quant/marketData';
import {
  syncLiveBatchQuotesForUniverse,
  syncRealMarketDataToLatest,
} from '../src/quant/realDataUpdater';
import {
  getChinaClockParts,
  getTradingSessionStatus,
  isWithinGithubCatchupWindow,
} from '../src/quant/tradingSession';
import {
  buildScaledHoldingPnlMap,
  scaleOrdersForPrincipal,
  scaleTradeRecordForPrincipal,
  shouldDefaultFixedPrincipal,
} from '../src/quant/livePrincipalSizing';
import {
  createEmptyLiveArchive,
  DEFAULT_LIVE_ARCHIVE_SINCE_DATE,
  normalizeLiveHeldPositions,
  upsertArchiveFromBacktest,
} from '../src/quant/liveHistoryStore';
import { LiveRunAuditEntry, V9LiveHistoryArchive } from '../src/quant/types';
import {
  detectAndPushNewTradeSignals,
  dispatchToEnabledChannels,
  exportDispatchedTradeKeys,
  getInternalPushConfig,
  importDispatchedTradeKeys,
  PushPortfolioStats,
  sendMarkdownSystemAlert,
} from '../server/pushService';
import { getDelistedStressPoolStatus, loadLocalPitDataset } from '../server/pitLoader';
import { auditCandidatesWithPit, formatPitRiskMarkdownNote } from '../src/quant/pitRiskFilter';
import {
  evaluateDataStaleness,
  formatDataStalenessMarkdownAlert,
} from '../src/quant/dataStaleness';
import {
  fetchFuyaoAuctionSnapshot,
  fetchFuyaoLimitUpSentiment,
  fetchFuyaoValuations,
  formatFuyaoAuctionMarkdown,
  formatFuyaoClosingMarkdown,
  hasFuyaoApiKey,
  isFuyaoTradingDay,
} from '../src/quant/fuyaoClient';

interface PushStateFile {
  dispatchedKeys: string[];
  lastSummaryDate?: string;
}

const DEFAULT_ARCHIVE_PATH = path.resolve(
  process.cwd(),
  'src/quant/data/v10LiveHistory.json'
);

function resolveStrategyTarget() {
  const raw = (process.env.STRATEGY_VERSION || 'v10').trim().toLowerCase();
  if (raw === 'v8') {
    return {
      shortTag: 'V8',
      label: 'v8.0 旗舰多引擎Alpha',
      config: STRATEGY_V8_CONFIG,
    };
  }
  if (raw === 'v9') {
    return {
      shortTag: 'V9',
      label: 'v9.0 10万专注实盘Alpha',
      config: STRATEGY_V9_CONFIG,
    };
  }
  return {
    shortTag: 'V10',
    label: 'V10无前视 · 八核 Top-7 集成',
    config: STRATEGY_V10_CONFIG,
  };
}

function parseBoolEnv(val: string | undefined): boolean {
  if (!val) return false;
  return ['1', 'true', 'yes'].includes(val.trim().toLowerCase());
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

/**
 * Returns milliseconds until the next CST minute boundary (hh:mm:02) inside the target day.
 * If already at/past the target minute, returns 0.
 */
function msUntilCstMinute(targetMinutesOfDay: number, offsetSec = 2): number {
  const now = new Date();
  const { minutesOfDay, clockText } = getChinaClockParts(now);
  const currentSec = Number(clockText.slice(6, 8)) || 0;
  const currentTotalSec = minutesOfDay * 60 + currentSec;
  const targetTotalSec = targetMinutesOfDay * 60 + offsetSec;
  const diffSec = targetTotalSec - currentTotalSec;
  return diffSec > 0 ? diffSec * 1000 : 0;
}

/**
 * Computes the next exact 5-minute CST wall-clock tick (:00, :05, ..., :55 + 2s buffer).
 */
function msUntilNext5MinTick(): { waitMs: number; nextMinuteOfDay: number } {
  const now = new Date();
  const { minutesOfDay, clockText } = getChinaClockParts(now);
  const sec = Number(clockText.slice(6, 8)) || 0;
  const nextBucket = (Math.floor(minutesOfDay / 5) + 1) * 5;
  const waitSec = (nextBucket * 60 + 2) - (minutesOfDay * 60 + sec);
  return { waitMs: Math.max(1000, waitSec * 1000), nextMinuteOfDay: nextBucket };
}

function loadPushState(statePath: string): PushStateFile {
  try {
    if (fs.existsSync(statePath)) {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<PushStateFile>;
      return {
        dispatchedKeys: Array.isArray(raw.dispatchedKeys) ? raw.dispatchedKeys : [],
        lastSummaryDate: typeof raw.lastSummaryDate === 'string' ? raw.lastSummaryDate : undefined,
      };
    }
  } catch {
    // Ignore corrupted state file cleanly
  }
  return { dispatchedKeys: [] };
}

function savePushState(statePath: string, state: PushStateFile): void {
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, statePath);
}

function loadLiveArchive(archivePath: string): V9LiveHistoryArchive {
  try {
    if (fs.existsSync(archivePath)) {
      const raw = JSON.parse(fs.readFileSync(archivePath, 'utf8')) as V9LiveHistoryArchive;
      if (raw && Array.isArray(raw.trades) && Array.isArray(raw.dailySnapshots)) {
        return raw;
      }
    }
  } catch {
    // Ignore corrupted archive cleanly
  }
  return createEmptyLiveArchive();
}

function saveLiveArchive(archivePath: string, archive: V9LiveHistoryArchive): void {
  const dir = path.dirname(archivePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${archivePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(archive, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, archivePath);
}

async function runSingleTick(opts: {
  forceRun: boolean;
  syncDailyHistory: boolean;
  pushDailySummary: boolean;
  dryRun: boolean;
  statePath: string;
  archivePath: string;
  strategy: ReturnType<typeof resolveStrategyTarget>;
}): Promise<{ pushedTrades: number; pushedOrders: number; dailySummarySent: boolean }> {
  const {
    forceRun,
    syncDailyHistory,
    pushDailySummary,
    dryRun,
    statePath,
    archivePath,
    strategy,
  } = opts;

  const session = getTradingSessionStatus();
  const inGithubWindow = isWithinGithubCatchupWindow();
  // Persist closing daily K-lines starting 15:05 CST (+ evening backup catch-up up to 22:30 CST)
  const isPostCloseSyncClockWindow =
    session.isWeekday &&
    session.clockText >= '15:05:00' &&
    session.clockText <= '22:30:00';
  // Dedicated 16:00 CST daily closing summary + next-day 09:35 plan window (+ evening backup up to 22:30 CST)
  const isDailySummaryClockWindow =
    session.isWeekday &&
    session.clockText >= '15:58:00' &&
    session.clockText <= '22:30:00';
  const shouldSyncDailyHistory = syncDailyHistory || isPostCloseSyncClockWindow;
  const shouldPushDailySummary = pushDailySummary || isDailySummaryClockWindow;

  console.log(
    `[AV10] CST=${session.dateStr} ${session.clockText} | phase=${session.phase} | inCronWindow=${inGithubWindow} | strategy=${strategy.shortTag} | force=${forceRun}`
  );

  if (
    !inGithubWindow &&
    !session.isPreOpenSignal &&
    !forceRun &&
    !shouldSyncDailyHistory &&
    !shouldPushDailySummary
  ) {
    console.log('[AV10] Outside Mon-Fri 09:00-11:30 / 13:00-15:05 / 16:00-22:30 CST window; skipping.');
    return { pushedTrades: 0, pushedOrders: 0, dailySummarySent: false };
  }

  // Step 1: Official A-share holiday guard (skips Chinese statutory holidays cleanly when not forced)
  if (!forceRun && hasFuyaoApiKey()) {
    const isTrading = await isFuyaoTradingDay(session.dateStr);
    if (isTrading === false) {
      console.log(`[AV10] Fuyao calendar: ${session.dateStr} is a statutory market holiday; skipping run.`);
      return { pushedTrades: 0, pushedOrders: 0, dailySummarySent: false };
    }
    if (isTrading === true) {
      console.log(`[AV10] Fuyao calendar: ${session.dateStr} confirmed as official A-share trading day.`);
    }
  }

  const pushCfg = getInternalPushConfig();
  const hasChannel =
    pushCfg.dingtalkEnabled ||
    pushCfg.feishuEnabled ||
    pushCfg.webhookEnabled;
  console.log(
    `[AV10] Channels: dingtalk=${pushCfg.dingtalkEnabled} (webhookSet=${Boolean(pushCfg.dingtalkWebhook)}, secretSet=${Boolean(pushCfg.dingtalkSecret)}), feishu=${pushCfg.feishuEnabled}, webhook=${pushCfg.webhookEnabled}`
  );
  if (!hasChannel && !dryRun) {
    console.log(
      '[AV10] Warning: No notification channel enabled in secrets. Computing signals without dispatching.'
    );
  }

  const state = loadPushState(statePath);
  const existingArchive = loadLiveArchive(archivePath);

  // Merge deduplication keys from both Actions cache and Git-committed ledger so cache misses never cause duplicates
  importDispatchedTradeKeys([
    ...state.dispatchedKeys,
    ...(existingArchive.dispatchedKeys ?? []),
  ]);
  const knownLastSummaryDate = state.lastSummaryDate || existingArchive.lastSummarySentDate;

  const dsMeta = getRealMarketDataset();
  const dsLatestDate = dsMeta.dates[dsMeta.dates.length - 1] || '';
  const stockFreshness = getStockShardFreshnessStats();
  const hasStaleStockShards = stockFreshness.staleRecentStocks > 5;
  const calendarGapDays =
    dsLatestDate && session.dateStr
      ? Math.round(
          (Date.parse(`${session.dateStr}T00:00:00Z`) -
            Date.parse(`${dsLatestDate}T00:00:00Z`)) /
            86400000
        )
      : 999;
  const maxAllowedGap = session.weekday === 1 ? 3 : 1;
  const needsAutoHeal =
    (session.isWeekday && calendarGapDays > maxAllowedGap) || hasStaleStockShards;
  const isPostCloseSyncWindow =
    isPostCloseSyncClockWindow && dsLatestDate < session.dateStr;

  if (shouldSyncDailyHistory || needsAutoHeal || isPostCloseSyncWindow) {
    if (hasStaleStockShards && !shouldSyncDailyHistory) {
      console.log(
        `[AV10] Stock shards lag behind ${dsLatestDate} (${stockFreshness.staleRecentStocks} active stocks missing); auto-healing all stock shards...`
      );
    } else if (needsAutoHeal && !shouldSyncDailyHistory) {
      console.log(
        `[AV10] Daily dataset (${dsLatestDate}) lags behind ${session.dateStr}; auto-healing missing historical daily K-lines...`
      );
    } else if (isPostCloseSyncWindow && !syncDailyHistory) {
      console.log(
        `[AV10] Post-close window (${session.clockText} CST) reached; persisting closing daily K-lines for ${session.dateStr}...`
      );
    }
    const histSync = await syncRealMarketDataToLatest({
      force: shouldSyncDailyHistory || isPostCloseSyncWindow,
      minCheckIntervalMs: 0,
    });
    console.log(
      `[AV10] Daily K-line sync: updated=${histSync.updated}, latestDate=${histSync.latestDate}, addedDays=${histSync.addedDays}`
    );
  }

  const liveQuote = await syncLiveBatchQuotesForUniverse([]);
  console.log(
    `[AV10] Live quotes (${liveQuote.source}): updated=${liveQuote.updated}, quotes=${liveQuote.totalQuotes}, marketTime=${liveQuote.marketDate} ${liveQuote.marketTime}, elapsed=${liveQuote.elapsedMs}ms`
  );

  const result = runBacktest(strategy.config);
  const marketDate = result.dailyReview.date;
  const prevMarketDate =
    result.series.length >= 2
      ? result.series[result.series.length - 2].date
      : marketDate;
  // Only catch up prevMarketDate fills during the morning session if yesterday's closing summary wasn't already sent,
  // so afternoon/post-close runs never re-push adjusted historical fills from yesterday.
  const canCatchupPrevDay =
    prevMarketDate !== marketDate &&
    session.clockText < '10:30:00' &&
    knownLastSummaryDate !== prevMarketDate &&
    (state.dispatchedKeys.length > 0 || (existingArchive.dispatchedKeys?.length ?? 0) > 0);
  const lookbackDates = canCatchupPrevDay
    ? [prevMarketDate, marketDate]
    : [marketDate];

  const lastPt = result.series[result.series.length - 1];
  const useFixedPrincipal = shouldDefaultFixedPrincipal(result.config);
  const isEngineRealLot = Boolean(result.todayOverview.realLotPrincipalMode);
  const principalRmb = result.config.initialCapital;
  const compoundedEquityRmb =
    result.config.initialCapital * (lastPt?.strategyNav ?? 1);
  const scaledTrades = useFixedPrincipal
    ? isEngineRealLot
      ? result.trades
      : result.trades.map((t) => scaleTradeRecordForPrincipal(t, principalRmb))
    : result.trades;
  const scaledOrders = useFixedPrincipal
    ? isEngineRealLot
      ? result.latestOrders
      : scaleOrdersForPrincipal(result.latestOrders, principalRmb)
    : result.latestOrders;
  const holdingPnlByCode: Record<
    string,
    { unrealizedPnlRmb: number; unrealizedPnlPct: number }
  > = useFixedPrincipal && !isEngineRealLot
    ? buildScaledHoldingPnlMap(result.todayOverview.heldPositions, principalRmb)
    : Object.fromEntries(
        result.todayOverview.heldPositions.map((pos) => [
          pos.code,
          {
            unrealizedPnlRmb: pos.unrealizedPnlRmb,
            unrealizedPnlPct: pos.unrealizedPnlPct,
          },
        ])
      );
  const cleanHeldPositions = normalizeLiveHeldPositions(
    result.todayOverview.heldPositions
  );
  const totalMarketValueRmb = cleanHeldPositions.reduce(
    (sum, p) => sum + p.marketValueRmb,
    0
  );
  const cashRmb = Math.max(
    0,
    Math.round(
      (principalRmb * (result.todayOverview.cashExposurePct ?? 0)) / 100
    )
  );

  const portfolioStats: PushPortfolioStats = {
    totalEquityRmb: useFixedPrincipal ? principalRmb : compoundedEquityRmb,
    ...(useFixedPrincipal && Math.abs(compoundedEquityRmb - principalRmb) > 5000
      ? { compoundedEquityRmb }
      : {}),
    todayReturnPct: result.todayOverview.dailyReturnPct,
    totalReturnPct: result.totalReturn * 100,
    cashRmb,
    totalMarketValueRmb,
    holdingPnlByCode,
    heldPositions: cleanHeldPositions,
  };

  console.log(
    `[AV10] ${strategy.shortTag} (${marketDate}): CAGR=${(result.cagr * 100).toFixed(2)}%, MaxDD=-${(result.maxDrawdown * 100).toFixed(2)}%, Equity=${(result.latestEquityExposure * 100).toFixed(1)}%, Principal=¥${Math.round(portfolioStats.totalEquityRmb ?? principalRmb).toLocaleString()}, Holdings=${cleanHeldPositions.map((p) => `${p.code}:${p.shares}股/${p.weightPct.toFixed(1)}%`).join(', ')}`
  );

  let pushedTrades = 0;
  let pushedOrders = 0;
  let dailySummarySent = false;

  if (!dryRun) {
    // Step 1: Optional 09:20-09:45 CST call auction observation note for held & pending A-share stocks
    let orderExtraNote = '';
    if (
      hasFuyaoApiKey() &&
      session.clockText >= '09:20:00' &&
      session.clockText <= '09:45:00'
    ) {
      try {
        const auctionCodes = [
          ...scaledOrders.filter((o) => o.action !== 'HOLD').map((o) => o.code),
          ...cleanHeldPositions.map((p) => p.code),
        ];
        const auctionItems = await fetchFuyaoAuctionSnapshot(auctionCodes, 'final');
        orderExtraNote = formatFuyaoAuctionMarkdown(auctionItems);
        if (orderExtraNote) {
          console.log(`[AV10] Fuyao auction snapshot fetched: ${auctionItems.length} stocks.`);
        }
      } catch (err) {
        console.warn('[AV10] Fuyao auction note skipped:', err instanceof Error ? err.message : err);
      }
    }

    // Step 1.5: Strict zero-lookahead PIT financial red-line audit (exclusion warning only, never tunes weights)
    let pitWarningNote = '';
    try {
      const pitDs = loadLocalPitDataset();
      const delistedStatus = getDelistedStressPoolStatus();
      const pitCodes = [
        ...scaledOrders.filter((o) => o.action !== 'HOLD').map((o) => o.code),
        ...cleanHeldPositions.map((p) => p.code),
      ];
      const pitReport = auditCandidatesWithPit({
        codes: pitCodes,
        dataset: pitDs,
        asOfDate: marketDate,
        delistedStressCount: delistedStatus.count,
      });
      pitWarningNote = formatPitRiskMarkdownNote(pitReport);
      if (pitReport.rejectCount > 0) {
        console.log(`[AV10] PIT red-line alerts: ${pitReport.rejected.map((r) => r.code).join(', ')}`);
      }
    } catch (err) {
      console.warn('[AV10] PIT check skipped:', err instanceof Error ? err.message : err);
    }

    const twapNote =
      '> 执行提示：首根 5m K线时间戳 `09:35` 对应 `09:30–09:35` 成交均价；实盘建议避免 `09:30` 集合竞价单笔市价，采用分批 TWAP/限价拆单。';
    const combinedOrderNote = [orderExtraNote, pitWarningNote, twapNote]
      .filter(Boolean)
      .join('\n\n');

    const pushRes = await detectAndPushNewTradeSignals({
      strategyLabel: strategy.label,
      marketDate,
      lookbackDates,
      trades: scaledTrades,
      orders: scaledOrders,
      portfolioStats,
      orderExtraNote: combinedOrderNote,
    });
    pushedTrades = pushRes.pushedTrades;
    pushedOrders = pushRes.pushedOrders;
    console.log(
      `[AV10] Signal check: pushedTrades=${pushedTrades}, pushedOrders=${pushedOrders}, results=${JSON.stringify(pushRes.results)}`
    );

    const canSendDailySummary =
      shouldPushDailySummary &&
      (forceRun ||
        (knownLastSummaryDate !== marketDate && marketDate === session.dateStr));

    // Send 16:00 daily summary even if intraday trades already dispatched earlier that day
    if (canSendDailySummary) {
      let closingExtraNote = '';
      if (hasFuyaoApiKey()) {
        try {
          const heldCodes = cleanHeldPositions.map((p) => p.code);
          const [sentiment, valuations] = await Promise.all([
            fetchFuyaoLimitUpSentiment(marketDate),
            fetchFuyaoValuations(heldCodes),
          ]);
          closingExtraNote = formatFuyaoClosingMarkdown(sentiment, valuations);
          console.log(
            `[AV10] Fuyao closing enrichment: sentiment=${Boolean(sentiment)}, valuations=${valuations.length}`
          );
        } catch (err) {
          console.warn('[AV10] Fuyao closing enrichment skipped:', err instanceof Error ? err.message : err);
        }
      }

      const summaryRes = await dispatchToEnabledChannels({
        strategyLabel: strategy.label,
        marketDate,
        trades: scaledTrades.filter((t) => t.date === marketDate),
        orders: scaledOrders,
        triggerSource: forceRun && !isDailySummaryClockWindow ? 'manual_test' : 'auto_live',
        summaryMode: 'daily_1600_summary',
        portfolioStats,
        extraMarkdownNote: [closingExtraNote, pitWarningNote, twapNote].filter(Boolean).join('\n\n'),
      });
      console.log(
        `[AV10] 16:00 Daily summary dispatch: sentCount=${summaryRes.sentCount}, results=${JSON.stringify(summaryRes.results)}`
      );
      if (summaryRes.sentCount > 0) {
        dailySummarySent = true;
        state.lastSummaryDate = marketDate;
      }
    }

    // Step 2: Post-close 16:30+ CST data staleness watchdog alert (deduplicated per date)
    const latestSnapDate =
      existingArchive.dailySnapshots.length > 0
        ? existingArchive.dailySnapshots[existingArchive.dailySnapshots.length - 1].date
        : marketDate;
    const staleness = evaluateDataStaleness({
      latestMarketDate: marketDate,
      latestArchiveDate: latestSnapDate,
    });
    if (staleness.severity === 'alert' && staleness.isPostCloseCheckWindow) {
      const alertRes = await sendMarkdownSystemAlert({
        title: `[${strategy.shortTag}] 数据滞后告警 (${staleness.latestMarketDate || '缺失'})`,
        markdown: formatDataStalenessMarkdownAlert(staleness, strategy.shortTag),
        dedupKey: staleness.alertKey,
      });
      console.log(
        `[AV10] Data staleness alert: severity=${staleness.severity}, sent=${alertRes.sentCount}, skippedDup=${alertRes.skippedDuplicate}`
      );
    }
  } else {
    console.log('[AV10] DRY_RUN=1 set, skipping outbound channel dispatch.');
  }

  const todayTradesCount = scaledTrades.filter((t) => t.date === marketDate).length;
  const runStatus: LiveRunAuditEntry['status'] =
    pushedTrades > 0
      ? 'pushed_trade'
      : dailySummarySent
        ? 'pushed_summary'
        : pushedOrders > 0
          ? 'pushed_order'
          : 'checked_hold';

  const runLog: LiveRunAuditEntry = {
    runId: `run-${process.env.GITHUB_RUN_ID || Date.now()}`,
    runAtCst: `${session.dateStr} ${session.clockText}`,
    marketDate,
    clockText: session.clockText,
    source: process.env.GITHUB_ACTIONS ? 'github_actions' : 'server_live',
    status: runStatus,
    quotesUpdated: liveQuote.updated,
    tradesDetected: todayTradesCount,
    pushedTrades,
    pushedOrders,
    dailySummarySent,
    note:
      pushedTrades > 0
        ? `成交 ${pushedTrades} 笔并已即时推送钉钉（附 ${cleanHeldPositions.length} 只实盘持仓）`
        : dailySummarySent
          ? `16:00 每日持仓与交易汇总已发送（当日成交 ${todayTradesCount} 笔 · 持仓 ${cleanHeldPositions.length} 只）`
          : pushedOrders > 0
            ? `调仓指令已发送 ${pushedOrders} 笔`
            : `监控正常 · 当日暂持仓 ${cleanHeldPositions.length} 只，未触发新买卖`,
  };

  const nextDispatchedKeys = exportDispatchedTradeKeys(500);
  const archiveUpdate = upsertArchiveFromBacktest(existingArchive, {
    result,
    sinceDate: DEFAULT_LIVE_ARCHIVE_SINCE_DATE,
    recordedAtCst: `${session.dateStr} ${session.clockText}`,
    runLog,
    lastSummarySentDate: dailySummarySent
      ? marketDate
      : existingArchive.lastSummarySentDate,
    dispatchedKeys: nextDispatchedKeys,
  });

  // Always commit/update archive when trades added, snapshot updated, summary sent, or explicit run
  const shouldPersistArchive =
    archiveUpdate.addedTrades.length > 0 ||
    archiveUpdate.snapshotUpdated ||
    dailySummarySent ||
    pushedTrades > 0 ||
    pushedOrders > 0 ||
    forceRun ||
    isPostCloseSyncClockWindow ||
    existingArchive.trades.length === 0;

  if (shouldPersistArchive) {
    saveLiveArchive(archivePath, archiveUpdate.archive);
    console.log(
      `[AV10] Saved trade archive (${archivePath}): trades=${archiveUpdate.archive.trades.length} (+${archiveUpdate.addedTrades.length}), snapshots=${archiveUpdate.archive.dailySnapshots.length}, runLogs=${archiveUpdate.archive.runLogs.length}`
    );
  }

  state.dispatchedKeys = nextDispatchedKeys;
  savePushState(statePath, state);
  return { pushedTrades, pushedOrders, dailySummarySent };
}

async function main() {
  const forceRun = parseBoolEnv(process.env.FORCE_RUN);
  const syncDailyHistory = parseBoolEnv(process.env.SYNC_DAILY_HISTORY);
  const pushDailySummary = parseBoolEnv(process.env.PUSH_DAILY_SUMMARY);
  const sessionLoop = parseBoolEnv(process.env.SESSION_LOOP);
  const waitUntil1600 = parseBoolEnv(process.env.WAIT_UNTIL_1600);
  const dryRun = parseBoolEnv(process.env.DRY_RUN);
  const strategy = resolveStrategyTarget();
  const statePath = path.resolve(
    process.cwd(),
    process.env.PUSH_STATE_FILE || '.apexquant-push-state.json'
  );
  const archivePath = path.resolve(
    process.cwd(),
    process.env.LIVE_HISTORY_FILE || DEFAULT_ARCHIVE_PATH
  );

  // Pre-warmed 16:00 CST daily summary mode (absorbs GitHub cron startup delay)
  if (waitUntil1600) {
    const startClock = getChinaClockParts();
    if (!startClock.weekday || startClock.weekday > 5) {
      console.log('[AV10] Weekend; skipping 16:00 summary wait.');
      return;
    }
    const waitMs = msUntilCstMinute(16 * 60, 2);
    if (waitMs > 0) {
      console.log(
        `[AV10] Pre-warmed for 16:00 CST summary (current ${startClock.clockText}); sleeping ${(waitMs / 1000).toFixed(0)}s...`
      );
      await sleep(waitMs);
    }
    await runSingleTick({
      forceRun: false,
      syncDailyHistory: true,
      pushDailySummary: true,
      dryRun,
      statePath,
      archivePath,
      strategy,
    });
    return;
  }

  // Pre-warmed intra-session daemon loop (exact 5-min CST ticks: 09:30-11:30 / 13:00-15:05)
  if (sessionLoop) {
    const init = getChinaClockParts();
    if (init.weekday < 1 || init.weekday > 5) {
      console.log('[AV10] Weekend; skipping session loop.');
      return;
    }
    const isMorning = init.minutesOfDay < 12 * 60;
    const sessionStart = isMorning ? 9 * 60 + 15 : 13 * 60;
    const sessionEnd = isMorning ? 11 * 60 + 30 : 15 * 60 + 5;
    console.log(
      `[AV10] Session daemon started at ${init.dateStr} ${init.clockText} CST (target ${isMorning ? '09:15-11:30' : '13:00-15:05'}, exact 5-min wall-clock ticks).`
    );

    // Pre-warm dataset in memory before market open so first tick fires within ~1-2s!
    getRealMarketDataset();
    if (init.minutesOfDay < sessionStart) {
      const preWait = msUntilCstMinute(sessionStart, 2);
      console.log(`[AV10] Pre-warmed dataset; sleeping ${(preWait / 1000).toFixed(0)}s until open...`);
      await sleep(preWait);
    }

    while (true) {
      const nowParts = getChinaClockParts();
      if (nowParts.minutesOfDay > sessionEnd + 1) {
        console.log(`[AV10] Reached end of session (${nowParts.clockText} CST); exiting daemon cleanly.`);
        break;
      }
      try {
        await runSingleTick({
          forceRun: false,
          syncDailyHistory: !isMorning && nowParts.minutesOfDay >= 15 * 60 + 5,
          pushDailySummary: false,
          dryRun,
          statePath,
          archivePath,
          strategy,
        });
      } catch (tickErr) {
        console.error(`[AV10] Tick error at ${nowParts.clockText} CST (will retry next 5-min mark):`, tickErr);
      }

      const afterParts = getChinaClockParts();
      if (afterParts.minutesOfDay >= sessionEnd) {
        console.log(`[AV10] Final session tick complete (${afterParts.clockText} CST); exiting cleanly.`);
        break;
      }
      const { waitMs, nextMinuteOfDay } = msUntilNext5MinTick();
      if (nextMinuteOfDay > sessionEnd) {
        const finalWait = msUntilCstMinute(sessionEnd, 2);
        if (finalWait <= 0) break;
        await sleep(finalWait);
      } else {
        console.log(`[AV10] Next exact 5-min tick in ${(waitMs / 1000).toFixed(1)}s...`);
        await sleep(waitMs);
      }
    }
    return;
  }

  // Single-shot mode (workflow_dispatch / watchdog failover)
  await runSingleTick({
    forceRun,
    syncDailyHistory,
    pushDailySummary,
    dryRun,
    statePath,
    archivePath,
    strategy,
  });
}

main().catch((err) => {
  console.error('[AV10] Fatal error:', err);
  process.exit(1);
});
