import { useEffect, useState } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, AreaChart, Area, CartesianGrid,
} from 'recharts';
import {
  Activity, AlertTriangle, Database, DollarSign, RefreshCw, ShieldCheck, Zap, Clock,
} from 'lucide-react';
import { apiFetch, formatInr, formatNum } from '../api';

export function OverviewPage({ onNavigate }: { onNavigate: (tab: string) => void }) {
  const [data, setData] = useState<any>(null);
  const [hours, setHours] = useState(24);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch(`/api/analytics/overview?hours=${hours}`);
      setData(res);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [hours]);

  const s = data?.summary ?? {};
  const breakers: any[] = data?.gateway_health?.breakers ?? [];
  const providersInfo: any[] = data?.gateway_health?.providers ?? [];

  const kpis = [
    { label: 'Total Requests', value: formatNum(s.total_requests), sub: `${s.error_rate_pct ?? 0}% error rate`, icon: Activity, color: 'text-slate-700 bg-slate-100' },
    { label: 'p50 / p95 Latency', value: `${s.p50_latency_ms ?? 0} / ${s.p95_latency_ms ?? 0} ms`, sub: `GW overhead p95: ${s.p95_overhead_ms ?? 0} ms`, icon: Clock, color: 'text-blue-700 bg-blue-50' },
    { label: 'Total Spend (INR)', value: formatInr(s.total_spend_inr, 3), sub: `${formatNum(s.total_tokens)} tokens`, icon: DollarSign, color: 'text-tomato-700 bg-tomato-50' },
    { label: 'Cache Hit Rate', value: `${s.cache_hit_rate_pct ?? 0}%`, sub: `${formatNum(s.cache_hits)} cache hits`, icon: Database, color: 'text-emerald-700 bg-emerald-50' },
    { label: 'Fallbacks Triggered', value: formatNum(s.fallbacks), sub: `${formatNum(s.schema_repairs)} JSON repairs`, icon: Zap, color: 'text-amber-700 bg-amber-50' },
    { label: 'PII Entities Redacted', value: formatNum(s.pii_redacted_total), sub: `${formatNum(s.blocked_count)} blocked policy hits`, icon: ShieldCheck, color: 'text-violet-700 bg-violet-50' },
  ];

  const tsData = (data?.timeseries ?? []).map((row: any) => ({
    ...row,
    label: new Date(row.bucket).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  }));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Platform Overview</h1>
          <p className="text-sm text-slate-500">Live telemetry from the async Redis Streams → Postgres trace pipeline.</p>
        </div>
        <div className="flex items-center gap-2">
          {[6, 24, 168].map((h) => (
            <button
              key={h}
              onClick={() => setHours(h)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium border ${
                hours === h
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
              }`}
            >
              {h === 168 ? '7d' : `${h}h`}
            </button>
          ))}
          <button onClick={load} className="btn-secondary">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
        {kpis.map((k) => (
          <div key={k.label} className="card p-4 flex items-start justify-between">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{k.label}</p>
              <p className="mt-1.5 text-2xl font-bold text-slate-900">{k.value}</p>
              <p className="mt-1 text-xs text-slate-500">{k.sub}</p>
            </div>
            <div className={`p-2.5 rounded-lg ${k.color}`}>
              <k.icon className="h-5 w-5" />
            </div>
          </div>
        ))}
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-800">Spend by Team (₹)</h2>
            <button onClick={() => onNavigate('teams')} className="text-xs text-tomato-600 hover:underline">
              Manage budgets →
            </button>
          </div>
          <div className="h-64">
            {(data?.spend_by_team ?? []).length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                No trace data in this window yet.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data.spend_by_team} layout="vertical" margin={{ left: 24, right: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis type="number" tick={{ fontSize: 11 }} />
                  <YAxis dataKey="team_name" type="category" width={110} tick={{ fontSize: 11 }} />
                  <Tooltip formatter={(v: any) => [`₹${Number(v).toFixed(4)}`, 'Spend']} />
                  <Bar dataKey="spend_inr" fill="#e11d48" radius={[0, 6, 6, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="card p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-800">Request Volume & p95 Latency</h2>
            <button onClick={() => onNavigate('traces')} className="text-xs text-tomato-600 hover:underline">
              Explore traces →
            </button>
          </div>
          <div className="h-64">
            {tsData.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                No time-series points yet.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={tsData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Area type="monotone" dataKey="requests" stroke="#0f172a" fill="#cbd5e1" fillOpacity={0.5} name="Requests" />
                  <Area type="monotone" dataKey="cache_hits" stroke="#10b981" fill="#a7f3d0" fillOpacity={0.5} name="Cache Hits" />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>

      {/* Provider Health & Circuit Breakers */}
      <div className="card p-5">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-800">Provider Health & Circuit Breakers</h2>
            <p className="text-xs text-slate-500">Rolling-window circuit breakers skip unhealthy providers automatically.</p>
          </div>
          <button onClick={() => onNavigate('lab')} className="btn-secondary text-xs">
            <AlertTriangle className="h-3.5 w-3.5" /> Open Chaos Lab
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {breakers.length === 0 ? (
            <p className="text-sm text-slate-400">Gateway health endpoint unavailable or no providers configured.</p>
          ) : (
            breakers.map((b) => {
              const info = providersInfo.find((p) => p.name === b.provider);
              const badgeColor =
                b.state === 'CLOSED'
                  ? 'bg-emerald-100 text-emerald-800'
                  : b.state === 'HALF_OPEN'
                    ? 'bg-amber-100 text-amber-800'
                    : 'bg-rose-100 text-rose-800';
              return (
                <div key={b.provider} className="rounded-lg border border-slate-200 p-4 bg-slate-50/50">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-900 uppercase text-sm">{b.provider}</span>
                    <span className={`badge ${badgeColor}`}>{b.state}</span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 text-xs text-slate-600">
                    <div>Mode: <span className="font-medium text-slate-800">{info?.mode ?? 'live'}</span></div>
                    <div>EWMA: <span className="font-medium text-slate-800">{b.ewmaLatencyMs} ms</span></div>
                    <div>Window OK: <span className="font-medium text-emerald-700">{b.successCount}</span></div>
                    <div>Window Fail: <span className="font-medium text-rose-700">{b.failureCount}</span></div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
