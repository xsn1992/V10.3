import React, { useEffect, useState } from 'react';
import { ShieldCheck, AlertTriangle } from 'lucide-react';

interface DataHealthResponse {
  ok: boolean;
  staleness: {
    severity: 'ok' | 'warn' | 'alert';
    expectedLatestDate: string;
    latestMarketDate: string;
    reason: string;
  };
  pushSecurity: {
    dingtalkEnabled: boolean;
    dingtalkMode: 'signed_hmac' | 'keyword_only' | 'unconfigured';
    hasDingtalkSecret: boolean;
  };
  pit: {
    datasetLoaded: boolean;
    stockCount: number;
    delistedStressLoaded: boolean;
    delistedStressCount: number;
  };
  cache: {
    memoryEntries: number;
    diskSnapshotReady: boolean;
  };
  slippageFillsCount: number;
  liquidityGuardDefaultPct: number;
}

export const SystemHealthBanner: React.FC = () => {
  const [health, setHealth] = useState<DataHealthResponse | null>(null);

  useEffect(() => {
    fetch('/api/data-health')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.ok) setHealth(d as DataHealthResponse);
      })
      .catch(() => {
        // Non-blocking health check
      });
  }, []);

  if (!health) return null;

  const staleTone =
    health.staleness.severity === 'alert'
      ? 'border-red-200 bg-red-50 text-red-800'
      : health.staleness.severity === 'warn'
        ? 'border-amber-200 bg-amber-50 text-amber-900'
        : 'border-emerald-200 bg-emerald-50 text-emerald-800';

  const pushLabel =
    health.pushSecurity.dingtalkMode === 'signed_hmac'
      ? 'HMAC-SHA256 加签'
      : health.pushSecurity.dingtalkMode === 'keyword_only'
        ? '仅关键词模式（建议配加签Secret）'
        : '未配置钉钉';

  return (
    <section
      className="bg-white border border-slate-200 rounded-lg p-4 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3 text-xs"
      data-testid="system-health-banner"
    >
      <div className={`border rounded-md p-2.5 flex items-start gap-2 ${staleTone}`}>
        {health.staleness.severity === 'ok' ? (
          <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" />
        ) : (
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
        )}
        <div>
          <div className="font-semibold">行情新鲜度监测</div>
          <div className="mt-0.5 leading-snug">{health.staleness.reason}</div>
        </div>
      </div>

      <div className="border border-slate-200 bg-slate-50 rounded-md p-2.5">
        <div className="font-semibold text-slate-800">PIT 财报硬排雷（零前视）</div>
        <div className="text-slate-600 mt-0.5 leading-snug">
          {health.pit.datasetLoaded
            ? `已加载 ${health.pit.stockCount} 只股票公告日+1财报`
            : '模块已就绪（待拉取 fuyao_pit_fundamentals.json.gz）'}
          {' · '}
          {health.pit.delistedStressLoaded
            ? `退市压力池 ${health.pit.delistedStressCount} 只`
            : '退市压力池未挂载'}
        </div>
      </div>

      <div className="border border-slate-200 bg-slate-50 rounded-md p-2.5">
        <div className="font-semibold text-slate-800">推送安全与执行约束</div>
        <div className="text-slate-600 mt-0.5 leading-snug">
          钉钉：{pushLabel} · 默认流动性上限 ≤{health.liquidityGuardDefaultPct}%（20日均额）
        </div>
      </div>

      <div className="border border-slate-200 bg-slate-50 rounded-md p-2.5">
        <div className="font-semibold text-slate-800">首屏快照与滑点样本</div>
        <div className="text-slate-600 mt-0.5 leading-snug">
          磁盘快照缓存：{health.cache.diskSnapshotReady ? '已就绪' : '冷启动中'} · 实盘滑点记录：
          {health.slippageFillsCount} 笔
        </div>
      </div>
    </section>
  );
};
