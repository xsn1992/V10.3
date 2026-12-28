import React, { useCallback, useEffect, useState } from 'react';
import { Trash2, PlusCircle } from 'lucide-react';
import { SlippageReconciliationSummary } from '../quant/slippageAudit';

interface SlippageReconciliationCardProps {
  defaultDate: string;
}

export const SlippageReconciliationCard: React.FC<SlippageReconciliationCardProps> = ({
  defaultDate,
}) => {
  const [summary, setSummary] = useState<SlippageReconciliationSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [tradeDate, setTradeDate] = useState(defaultDate);
  const [code, setCode] = useState('');
  const [side, setSide] = useState<'BUY' | 'SELL' | 'ADD' | 'REDUCE'>('BUY');
  const [fillShares, setFillShares] = useState('100');
  const [fillPrice, setFillPrice] = useState('');
  const [refPrice, setRefPrice] = useState('');
  const [feeRmb, setFeeRmb] = useState('');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      const resp = await fetch('/api/live-slippage');
      const data = await resp.json();
      if (resp.ok && data?.ok && data.summary) {
        setSummary(data.summary);
      }
    } catch {
      // Non-fatal read
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (defaultDate && !tradeDate) setTradeDate(defaultDate);
  }, [defaultDate, tradeDate]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const resp = await fetch('/api/live-slippage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tradeDate,
          code,
          side,
          fillShares: Number(fillShares),
          fillPrice: Number(fillPrice),
          refPrice: Number(refPrice),
          ...(feeRmb !== '' ? { feeRmb: Number(feeRmb) } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data?.ok) {
        setError(data?.error || '录入失败，请检查输入');
      } else {
        setSummary(data.summary);
        setCode('');
        setFillPrice('');
        setRefPrice('');
        setFeeRmb('');
        setNote('');
      }
    } catch {
      setError('网络异常，保存失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const resp = await fetch(`/api/live-slippage/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const data = await resp.json();
      if (resp.ok && data?.ok) setSummary(data.summary);
    } catch {
      // Ignore transient error
    }
  };

  const toneClass =
    summary?.status === 'exceeds_model'
      ? 'bg-red-50 border-red-200 text-red-700'
      : summary?.status === 'elevated'
        ? 'bg-amber-50 border-amber-200 text-amber-800'
        : summary?.status === 'within_model'
          ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
          : 'bg-slate-50 border-slate-200 text-slate-600';

  return (
    <section
      className="bg-white border border-slate-200 rounded-lg p-5 space-y-4"
      data-testid="slippage-reconciliation-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">
            实盘滑点对账（券商实际成交价 vs 信号/TWAP 基准）
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            回测采用单层 +5bps 兜底滑点假设；录入真实券商成交记录即可持续校验实盘滑点中位数与 P90。
          </p>
        </div>
        <div className={`text-xs font-medium px-2.5 py-1 rounded border ${toneClass}`}>
          {summary?.statusLabel ?? '加载滑点对账中...'}
        </div>
      </div>

      {/* KPI Row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3 text-xs">
        <div className="bg-slate-50 border border-slate-200 rounded-md p-2.5">
          <div className="text-slate-500">已录入笔数</div>
          <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
            {summary?.fillCount ?? 0}
          </div>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-md p-2.5">
          <div className="text-slate-500">中位滑点</div>
          <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
            {summary?.fillCount ? `${summary.medianBps.toFixed(1)} bps` : '—'}
          </div>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-md p-2.5">
          <div className="text-slate-500">P90 滑点</div>
          <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
            {summary?.fillCount ? `${summary.p90Bps.toFixed(1)} bps` : '—'}
          </div>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-md p-2.5">
          <div className="text-slate-500">买入均值</div>
          <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
            {summary?.buy.count ? `${summary.buy.meanBps.toFixed(1)} bps` : '—'}
          </div>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-md p-2.5">
          <div className="text-slate-500">卖出均值</div>
          <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
            {summary?.sell.count ? `${summary.sell.meanBps.toFixed(1)} bps` : '—'}
          </div>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-md p-2.5">
          <div className="text-slate-500">相对 +5bps 超额损耗</div>
          <div className="text-base font-mono font-semibold text-slate-900 mt-0.5">
            {summary?.fillCount
              ? `${summary.totalExcessCostVsModelRmb >= 0 ? '+' : ''}¥${summary.totalExcessCostVsModelRmb.toFixed(1)}`
              : '—'}
          </div>
        </div>
      </div>

      {/* Add Fill Form */}
      <form
        onSubmit={handleAdd}
        className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2 items-end pt-1"
      >
        <div>
          <label className="block text-[11px] text-slate-500 mb-0.5">日期</label>
          <input
            type="date"
            value={tradeDate}
            onChange={(e) => setTradeDate(e.target.value)}
            required
            className="w-full px-2 py-1.5 text-xs font-mono border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-0.5">代码</label>
          <input
            type="text"
            placeholder="600519"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
            className="w-full px-2 py-1.5 text-xs font-mono border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-0.5">方向</label>
          <select
            value={side}
            onChange={(e) => setSide(e.target.value as 'BUY' | 'SELL' | 'ADD' | 'REDUCE')}
            className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded bg-white"
          >
            <option value="BUY">买入</option>
            <option value="SELL">卖出</option>
            <option value="ADD">加仓</option>
            <option value="REDUCE">减仓</option>
          </select>
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-0.5">股数</label>
          <input
            type="number"
            min="1"
            step="1"
            value={fillShares}
            onChange={(e) => setFillShares(e.target.value)}
            required
            className="w-full px-2 py-1.5 text-xs font-mono border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-0.5">实际成交均价</label>
          <input
            type="number"
            step="0.0001"
            min="0.0001"
            placeholder="10.01"
            value={fillPrice}
            onChange={(e) => setFillPrice(e.target.value)}
            required
            className="w-full px-2 py-1.5 text-xs font-mono border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-0.5">参考价/TWAP</label>
          <input
            type="number"
            step="0.0001"
            min="0.0001"
            placeholder="10.00"
            value={refPrice}
            onChange={(e) => setRefPrice(e.target.value)}
            required
            className="w-full px-2 py-1.5 text-xs font-mono border border-slate-300 rounded"
          />
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-0.5">费用(可选¥)</label>
          <input
            type="number"
            step="0.01"
            min="0"
            placeholder="5.00"
            value={feeRmb}
            onChange={(e) => setFeeRmb(e.target.value)}
            className="w-full px-2 py-1.5 text-xs font-mono border border-slate-300 rounded"
          />
        </div>
        <button
          type="submit"
          disabled={submitting}
          className="px-3 py-1.5 text-xs font-medium rounded bg-blue-700 text-white hover:bg-blue-800 disabled:opacity-50 inline-flex items-center justify-center gap-1 whitespace-nowrap"
        >
          <PlusCircle className="w-3.5 h-3.5" />
          录入成交
        </button>
      </form>

      {error && <div className="text-xs text-red-600 font-medium">{error}</div>}

      {summary && summary.items.length > 0 && (
        <div className="overflow-x-auto border-t border-slate-100 pt-2">
          <table className="w-full text-xs text-left">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-1.5 pr-2 font-medium">日期</th>
                <th className="py-1.5 px-2 font-medium">代码</th>
                <th className="py-1.5 px-2 font-medium">方向</th>
                <th className="py-1.5 px-2 font-medium text-right">股数</th>
                <th className="py-1.5 px-2 font-medium text-right">成交价</th>
                <th className="py-1.5 px-2 font-medium text-right">参考价</th>
                <th className="py-1.5 px-2 font-medium text-right">滑点 (bps)</th>
                <th className="py-1.5 px-2 font-medium text-right">vs +5bps</th>
                <th className="py-1.5 pl-2 font-medium text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
              {summary.items.slice(0, 20).map((item) => (
                <tr key={item.id} className="hover:bg-slate-50">
                  <td className="py-1.5 pr-2 text-slate-700">{item.tradeDate}</td>
                  <td className="py-1.5 px-2 text-slate-900 font-semibold">{item.code}</td>
                  <td className="py-1.5 px-2 font-sans">{item.side}</td>
                  <td className="py-1.5 px-2 text-right">{item.fillShares}</td>
                  <td className="py-1.5 px-2 text-right">{item.fillPrice.toFixed(3)}</td>
                  <td className="py-1.5 px-2 text-right text-slate-500">{item.refPrice.toFixed(3)}</td>
                  <td
                    className={`py-1.5 px-2 text-right font-semibold ${
                      item.slippageBps > 5 ? 'text-red-600' : 'text-emerald-700'
                    }`}
                  >
                    {item.slippageBps > 0 ? '+' : ''}
                    {item.slippageBps.toFixed(1)}
                  </td>
                  <td className="py-1.5 px-2 text-right text-slate-700">
                    {item.excessCostVsModelRmb >= 0 ? '+' : ''}¥{item.excessCostVsModelRmb.toFixed(1)}
                  </td>
                  <td className="py-1.5 pl-2 text-right">
                    <button
                      type="button"
                      onClick={() => handleDelete(item.id)}
                      className="text-slate-400 hover:text-red-600 p-0.5"
                      title="删除此条记录"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};
