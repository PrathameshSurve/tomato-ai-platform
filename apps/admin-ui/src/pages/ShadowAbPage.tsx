import { useEffect, useState } from 'react';
import { RefreshCw, GitCompare, Split } from 'lucide-react';
import { apiFetch, formatInr } from '../api';

export function ShadowAbPage() {
  const [shadow, setShadow] = useState<any>(null);
  const [ab, setAb] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const [sRes, aRes] = await Promise.all([
        apiFetch('/api/shadow/comparisons'),
        apiFetch('/api/analytics/ab'),
      ]);
      setShadow(sRes);
      setAb(aRes.variants ?? []);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const ss = shadow?.summary ?? {};

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Shadow Traffic & A/B Experiments</h1>
          <p className="text-sm text-slate-500">Compare candidate models asynchronously in production (G3) and track live A/B split metrics.</p>
        </div>
        <button onClick={load} className="btn-secondary">
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      {/* A/B Routing */}
      <div className="card p-5 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
          <Split className="h-4 w-4 text-blue-600" /> A/B Routing Online Metrics
        </h2>
        {ab.length === 0 ? (
          <p className="text-xs text-slate-400">No A/B traffic yet. Enable A/B split on a team in the Teams tab to collect online metrics.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 text-slate-500 uppercase border-b border-slate-200">
                <tr>
                  <th className="px-3 py-2">Team</th>
                  <th className="px-3 py-2">Variant</th>
                  <th className="px-3 py-2">Model</th>
                  <th className="px-3 py-2">Requests</th>
                  <th className="px-3 py-2">p50 / p95 ms</th>
                  <th className="px-3 py-2">Avg Cost</th>
                  <th className="px-3 py-2">Errors / Fallbacks</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {ab.map((row, idx) => (
                  <tr key={idx}>
                    <td className="px-3 py-2 font-medium">{row.team_name}</td>
                    <td className="px-3 py-2">
                      <span className={`badge ${row.ab_variant === 'A' ? 'bg-blue-100 text-blue-800' : 'bg-purple-100 text-purple-800'}`}>
                        Variant {row.ab_variant}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono">{row.model}</td>
                    <td className="px-3 py-2">{row.requests}</td>
                    <td className="px-3 py-2">{row.p50_ms} / {row.p95_ms} ms</td>
                    <td className="px-3 py-2">{formatInr(row.avg_cost_inr, 5)}</td>
                    <td className="px-3 py-2">{row.errors} / {row.fallbacks}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Shadow Summary */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="card p-4">
          <p className="text-xs text-slate-500">Comparisons</p>
          <p className="text-xl font-bold text-slate-900 mt-1">{ss.total_comparisons ?? 0}</p>
        </div>
        <div className="card p-4">
          <p className="text-xs text-slate-500">Avg Agreement</p>
          <p className="text-xl font-bold text-emerald-700 mt-1">{Math.round((ss.avg_agreement ?? 0) * 100)}%</p>
        </div>
        <div className="card p-4">
          <p className="text-xs text-slate-500">Latency (Prim / Shadow)</p>
          <p className="text-xl font-bold text-slate-900 mt-1">{ss.avg_primary_latency_ms ?? 0} / {ss.avg_shadow_latency_ms ?? 0} ms</p>
        </div>
        <div className="card p-4">
          <p className="text-xs text-slate-500">Cost Avg (Prim / Shadow)</p>
          <p className="text-sm font-bold text-slate-900 mt-2">{formatInr(ss.avg_primary_cost_inr, 5)} / {formatInr(ss.avg_shadow_cost_inr, 5)}</p>
        </div>
      </div>

      <div className="card p-5 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
          <GitCompare className="h-4 w-4 text-tomato-600" /> Recent Shadow Comparisons
        </h2>
        {(shadow?.comparisons ?? []).length === 0 ? (
          <p className="text-xs text-slate-400">No shadow comparisons recorded yet. Enable Shadow Traffic on a team in the Teams tab.</p>
        ) : (
          <div className="space-y-3">
            {shadow.comparisons.map((c: any) => (
              <div key={c.id} className="rounded-lg border border-slate-200 p-3.5 text-xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-slate-800">{c.team_name}</span>
                    <span className="font-mono text-slate-600">{c.primary_model}</span>
                    <span className="text-slate-400">vs</span>
                    <span className="font-mono text-tomato-700">{c.shadow_model}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="badge bg-emerald-100 text-emerald-800">
                      {Math.round(c.agreement_score * 100)}% agreement
                    </span>
                    <span className="text-slate-500">{c.primary_latency_ms}ms vs {c.shadow_latency_ms}ms</span>
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  <div className="bg-slate-50 rounded p-2 border border-slate-200">
                    <p className="text-[10px] font-semibold uppercase text-slate-500">Primary ({formatInr(c.primary_cost_inr, 5)})</p>
                    <p className="mt-1 text-slate-700 line-clamp-3">{c.primary_preview}</p>
                  </div>
                  <div className="bg-tomato-50/40 rounded p-2 border border-tomato-100">
                    <p className="text-[10px] font-semibold uppercase text-tomato-700">Shadow ({formatInr(c.shadow_cost_inr, 5)})</p>
                    <p className="mt-1 text-slate-700 line-clamp-3">{c.shadow_error ? `ERROR: ${c.shadow_error}` : c.shadow_preview}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
