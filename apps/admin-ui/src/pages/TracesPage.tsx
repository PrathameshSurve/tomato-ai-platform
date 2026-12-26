import { useEffect, useState } from 'react';
import { RefreshCw, Search, X } from 'lucide-react';
import { apiFetch, formatInr } from '../api';

export function TracesPage({ initialSearch = '' }: { initialSearch?: string }) {
  const [traces, setTraces] = useState<any[]>([]);
  const [search, setSearch] = useState(initialSearch);
  const [filters, setFilters] = useState({
    cache_hit: false,
    fallback_used: false,
    pii_only: false,
    blocked_only: false,
    errors_only: false,
  });
  const [selected, setSelected] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ limit: '75' });
      if (search.trim()) qs.set('search', search.trim());
      if (filters.cache_hit) qs.set('cache_hit', 'true');
      if (filters.fallback_used) qs.set('fallback_used', 'true');
      if (filters.pii_only) qs.set('pii_only', 'true');
      if (filters.blocked_only) qs.set('blocked_only', 'true');
      if (filters.errors_only) qs.set('errors_only', 'true');
      const res = await apiFetch(`/api/traces?${qs.toString()}`);
      setTraces(res.traces);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [filters]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Traces Explorer</h1>
          <p className="text-sm text-slate-500">Every gateway request with PII-redacted payloads, latency breakdown, fallbacks, and INR cost.</p>
        </div>
        <button onClick={load} className="btn-secondary">
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      {/* Filters */}
      <div className="card p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="h-4 w-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            className="input pl-9"
            placeholder="Search trace ID, model, or redacted prompt…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && load()}
          />
        </div>
        {(
          [
            ['cache_hit', 'Cache Hits'],
            ['fallback_used', 'Fallbacks'],
            ['pii_only', 'PII Redacted'],
            ['blocked_only', 'Blocked'],
            ['errors_only', 'Errors'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            onClick={() => setFilters((f) => ({ ...f, [key]: !f[key] }))}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium border transition ${
              filters[key]
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 text-slate-500 uppercase border-b border-slate-200">
              <tr>
                <th className="px-3 py-2.5">Time</th>
                <th className="px-3 py-2.5">Team</th>
                <th className="px-3 py-2.5">Provider / Model</th>
                <th className="px-3 py-2.5">Status / Flags</th>
                <th className="px-3 py-2.5">Tokens</th>
                <th className="px-3 py-2.5">Cost (₹)</th>
                <th className="px-3 py-2.5">Total / GW Overhead</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {traces.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                    No matching traces yet.
                  </td>
                </tr>
              ) : (
                traces.map((tr) => (
                  <tr
                    key={tr.id}
                    onClick={() => setSelected(tr)}
                    className="hover:bg-slate-50 cursor-pointer"
                  >
                    <td className="px-3 py-2.5 text-slate-500 whitespace-nowrap">
                      {new Date(tr.created_at).toLocaleTimeString()}
                    </td>
                    <td className="px-3 py-2.5 font-medium text-slate-800">{tr.team_name}</td>
                    <td className="px-3 py-2.5 font-mono">
                      <span className="text-slate-600">{tr.resolved_provider ?? '—'}</span>
                      {tr.resolved_model && <span className="text-slate-400"> / {tr.resolved_model}</span>}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex flex-wrap gap-1">
                        <span className={`badge ${tr.status_code < 400 ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}`}>
                          {tr.status_code}
                        </span>
                        {tr.cache_hit && <span className="badge bg-emerald-50 text-emerald-700 border border-emerald-200">{tr.cache_type}</span>}
                        {tr.fallback_used && <span className="badge bg-amber-100 text-amber-800">fallback</span>}
                        {tr.pii_redacted_count > 0 && <span className="badge bg-violet-100 text-violet-800">PII×{tr.pii_redacted_count}</span>}
                        {tr.schema_repaired && <span className="badge bg-sky-100 text-sky-800">repaired</span>}
                        {tr.blocked_topic && <span className="badge bg-rose-100 text-rose-800">blocked:{tr.blocked_topic}</span>}
                        {tr.ab_variant && <span className="badge bg-blue-100 text-blue-800">AB:{tr.ab_variant}</span>}
                        {tr.metadata?.agent && <span className="badge bg-slate-200 text-slate-700">agent</span>}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 font-mono">{tr.total_tokens}</td>
                    <td className="px-3 py-2.5 font-mono">{formatInr(tr.cost_inr, 5)}</td>
                    <td className="px-3 py-2.5 font-mono whitespace-nowrap">
                      {tr.total_latency_ms} ms <span className="text-slate-400">({tr.gateway_overhead_ms} ms)</span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Trace Detail Drawer */}
      {selected && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex justify-end">
          <div className="w-full max-w-xl bg-white h-full shadow-2xl overflow-y-auto p-6 space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-lg font-bold text-slate-900">Trace Detail</h2>
                <p className="text-xs font-mono text-slate-500">{selected.id}</p>
              </div>
              <button onClick={() => setSelected(null)} className="p-1 text-slate-400 hover:text-slate-700">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs bg-slate-50 p-3.5 rounded-lg border border-slate-200">
              <div><span className="text-slate-500">Team:</span> <b>{selected.team_name}</b></div>
              <div><span className="text-slate-500">Policy:</span> <b>{selected.route_policy}</b></div>
              <div><span className="text-slate-500">Provider:</span> <b className="font-mono">{selected.resolved_provider ?? 'none'}</b></div>
              <div><span className="text-slate-500">Model:</span> <b className="font-mono">{selected.resolved_model ?? selected.requested_model}</b></div>
              <div><span className="text-slate-500">Tokens:</span> <b className="font-mono">{selected.prompt_tokens} in / {selected.completion_tokens} out</b></div>
              <div><span className="text-slate-500">Cost:</span> <b className="font-mono">{formatInr(selected.cost_inr, 6)}</b></div>
              <div><span className="text-slate-500">Total / Provider:</span> <b className="font-mono">{selected.total_latency_ms} / {selected.provider_latency_ms} ms</b></div>
              <div><span className="text-slate-500">GW Overhead:</span> <b className="font-mono">{selected.gateway_overhead_ms} ms</b></div>
              {selected.prompt_name && <div><span className="text-slate-500">Prompt:</span> <b className="font-mono">{selected.prompt_name}@{selected.prompt_version}</b></div>}
              {selected.fallback_from?.length > 0 && (
                <div className="col-span-2"><span className="text-slate-500">Fallback chain:</span> <b className="font-mono text-amber-700">{selected.fallback_from.join(' → ')} → {selected.resolved_provider}</b></div>
              )}
              {selected.pii_types?.length > 0 && (
                <div className="col-span-2"><span className="text-slate-500">PII redacted:</span> <b className="text-violet-700">{selected.pii_types.join(', ')} ({selected.pii_redacted_count})</b></div>
              )}
            </div>

            <div>
              <p className="text-xs font-semibold uppercase text-slate-500 mb-1">Request Preview (PII Redacted)</p>
              <pre className="bg-slate-900 text-slate-100 rounded-lg p-3 text-xs whitespace-pre-wrap font-mono">{selected.request_preview || '(empty)'}</pre>
            </div>

            <div>
              <p className="text-xs font-semibold uppercase text-slate-500 mb-1">Response Preview</p>
              <pre className="bg-slate-50 border border-slate-200 text-slate-800 rounded-lg p-3 text-xs whitespace-pre-wrap font-mono">{selected.response_preview || selected.error_message || '(empty)'}</pre>
            </div>

            <div>
              <p className="text-xs font-semibold uppercase text-slate-500 mb-1">Metadata</p>
              <pre className="bg-slate-50 border border-slate-200 text-slate-700 rounded-lg p-3 text-[11px] overflow-x-auto">{JSON.stringify(selected.metadata ?? {}, null, 2)}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
