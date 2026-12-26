import { useEffect, useState } from 'react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend } from 'recharts';
import { Play, Trophy, Loader2 } from 'lucide-react';
import { apiFetch, formatInr, type AuthUser } from '../api';

export function EvalsPage({ user }: { user: AuthUser }) {
  const [datasets, setDatasets] = useState<any[]>([]);
  const [prompts, setPrompts] = useState<any[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [selectedRun, setSelectedRun] = useState<any>(null);
  const [runResults, setRunResults] = useState<any[]>([]);
  const [form, setForm] = useState({
    dataset_id: '',
    prompt_name: '',
    models: 'gemini-2.0-flash, gpt-4o-mini',
  });
  const isAdmin = user.role === 'admin';

  const loadAll = async () => {
    const [dRes, pRes, rRes] = await Promise.all([
      apiFetch('/api/evals/datasets'),
      apiFetch('/api/prompts'),
      apiFetch('/api/evals/runs'),
    ]);
    setDatasets(dRes.datasets);
    setPrompts(pRes.prompts);
    setRuns(rRes.runs);
    if (!form.dataset_id && dRes.datasets[0]) {
      setForm((f) => ({ ...f, dataset_id: dRes.datasets[0].id }));
    }
    if (!form.prompt_name && pRes.prompts[0]) {
      setForm((f) => ({ ...f, prompt_name: pRes.prompts[0].name }));
    }
    if (!selectedRun && rRes.runs[0]) {
      await loadRunDetail(rRes.runs[0].id);
    }
  };

  const loadRunDetail = async (id: string) => {
    const res = await apiFetch(`/api/evals/runs/${id}`);
    setSelectedRun(res.run);
    setRunResults(res.results);
  };

  useEffect(() => {
    void loadAll();
  }, []);

  // Poll active eval runs automatically
  useEffect(() => {
    if (!selectedRun || !['queued', 'running'].includes(selectedRun.status)) return;
    const t = setInterval(() => {
      void loadRunDetail(selectedRun.id);
      void apiFetch('/api/evals/runs').then((r) => setRuns(r.runs));
    }, 1500);
    return () => clearInterval(t);
  }, [selectedRun?.id, selectedRun?.status]);

  const launchRun = async () => {
    const prompt = prompts.find((p) => p.name === form.prompt_name);
    const vers = (prompt?.versions ?? []).map((v: any) => v.version).slice(0, 2).sort();
    const res = await apiFetch('/api/evals/runs', {
      method: 'POST',
      body: JSON.stringify({
        dataset_id: form.dataset_id,
        prompt_name: form.prompt_name,
        versions: vers.length > 0 ? vers : [1, 2],
        models: form.models.split(',').map((s) => s.trim()).filter(Boolean),
      }),
    });
    await loadAll();
    await loadRunDetail(res.id);
  };

  const summaryRows: any[] = selectedRun?.summary?.rows ?? [];
  const winner = selectedRun?.summary?.winner;
  const chartData = summaryRows.map((r) => ({
    name: `v${r.prompt_version} · ${r.model}`,
    accuracy_pct: Math.round(r.avg_score * 100),
    avg_latency_ms: r.avg_latency_ms,
    cost_paise: Number((r.total_cost_inr * 100).toFixed(3)),
  }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Evaluations & Model Comparisons</h1>
        <p className="text-sm text-slate-500">Compare prompt v1 vs v2 across 2 models on accuracy, latency, and cost (₹) via background eval-runner jobs.</p>
      </div>

      {isAdmin && (
        <div className="card p-5 flex flex-wrap items-end gap-3">
          <div className="flex-1 min-w-[180px]">
            <label className="text-xs font-medium text-slate-600">Dataset</label>
            <select className="input mt-1" value={form.dataset_id} onChange={(e) => setForm({ ...form, dataset_id: e.target.value })}>
              {datasets.map((d) => (
                <option key={d.id} value={d.id}>{d.name} ({d.item_count} cases)</option>
              ))}
            </select>
          </div>
          <div className="flex-1 min-w-[180px]">
            <label className="text-xs font-medium text-slate-600">Prompt (compares v1 vs v2)</label>
            <select className="input mt-1" value={form.prompt_name} onChange={(e) => setForm({ ...form, prompt_name: e.target.value })}>
              {prompts.map((p) => (
                <option key={p.id} value={p.name}>{p.name}</option>
              ))}
            </select>
          </div>
          <div className="flex-1 min-w-[200px]">
            <label className="text-xs font-medium text-slate-600">Models (comma-separated)</label>
            <input className="input mt-1" value={form.models} onChange={(e) => setForm({ ...form, models: e.target.value })} />
          </div>
          <button onClick={launchRun} className="btn-primary">
            <Play className="h-4 w-4" /> Run Comparison
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
        <div className="card divide-y divide-slate-100 h-fit">
          {runs.length === 0 ? (
            <p className="p-4 text-xs text-slate-400">No eval runs yet.</p>
          ) : (
            runs.map((r) => (
              <button
                key={r.id}
                onClick={() => loadRunDetail(r.id)}
                className={`w-full text-left p-3.5 hover:bg-slate-50 ${selectedRun?.id === r.id ? 'bg-tomato-50/70 border-l-4 border-tomato-600' : ''}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-xs text-slate-900 truncate">{r.name}</span>
                  <span className={`badge ${r.status === 'completed' ? 'bg-emerald-100 text-emerald-800' : r.status === 'failed' ? 'bg-rose-100 text-rose-800' : 'bg-blue-100 text-blue-800'}`}>
                    {r.status}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">{r.completed_cases}/{r.total_cases} cases</p>
              </button>
            ))
          )}
        </div>

        {selectedRun && (
          <div className="lg:col-span-3 space-y-5">
            {['queued', 'running'].includes(selectedRun.status) && (
              <div className="card p-4 flex items-center gap-3 text-sm text-blue-700 bg-blue-50 border-blue-200">
                <Loader2 className="h-4 w-4 animate-spin" />
                Running eval matrix via gateway… {selectedRun.completed_cases} / {selectedRun.total_cases} completed
              </div>
            )}

            {winner && (
              <div className="rounded-xl bg-amber-50 border border-amber-200 p-4 flex items-center gap-3">
                <Trophy className="h-6 w-6 text-amber-600 shrink-0" />
                <div className="text-sm">
                  <span className="font-semibold text-amber-900">Winning Combination: </span>
                  <span className="font-mono font-bold text-amber-950">v{winner.prompt_version} on {winner.model}</span>
                  <span className="text-amber-800 ml-2">
                    ({Math.round(winner.avg_score * 100)}% accuracy · {winner.avg_latency_ms} ms avg · {formatInr(winner.total_cost_inr, 5)} total)
                  </span>
                </div>
              </div>
            )}

            {chartData.length > 0 && (
              <div className="card p-5">
                <h3 className="text-sm font-semibold text-slate-800 mb-3">Accuracy (%) vs Average Latency (ms)</h3>
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={chartData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                      <YAxis tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Legend />
                      <Bar dataKey="accuracy_pct" fill="#10b981" name="Accuracy (%)" radius={[4, 4, 0, 0]} />
                      <Bar dataKey="avg_latency_ms" fill="#3b82f6" name="Avg Latency (ms)" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}

            <div className="card overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 text-slate-500 uppercase border-b border-slate-200">
                    <tr>
                      <th className="px-4 py-2.5">Version</th>
                      <th className="px-4 py-2.5">Model</th>
                      <th className="px-4 py-2.5">Pass Rate</th>
                      <th className="px-4 py-2.5">Avg Score</th>
                      <th className="px-4 py-2.5">Avg / p95 ms</th>
                      <th className="px-4 py-2.5">Total Cost (₹)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {summaryRows.map((r) => (
                      <tr key={`${r.prompt_version}-${r.model}`}>
                        <td className="px-4 py-2.5 font-mono font-semibold">v{r.prompt_version}</td>
                        <td className="px-4 py-2.5 font-mono">{r.model}</td>
                        <td className="px-4 py-2.5">{Math.round(r.pass_rate * 100)}%</td>
                        <td className="px-4 py-2.5 font-semibold">{(r.avg_score * 100).toFixed(1)}%</td>
                        <td className="px-4 py-2.5">{r.avg_latency_ms} / {r.p95_latency_ms} ms</td>
                        <td className="px-4 py-2.5">{formatInr(r.total_cost_inr, 5)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {runResults.length > 0 && (
              <div className="card p-4">
                <h3 className="text-xs font-semibold uppercase text-slate-500 mb-3">Row-Level Outputs ({runResults.length})</h3>
                <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 text-xs">
                  {runResults.map((res) => (
                    <div key={res.id} className="py-2 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className={`badge ${res.passed ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}`}>
                            {res.passed ? 'PASS' : 'FAIL'}
                          </span>
                          <span className="font-mono font-semibold">v{res.prompt_version} · {res.model}</span>
                          <span className="text-slate-400">{res.latency_ms} ms</span>
                        </div>
                        <p className="text-slate-600 mt-1 line-clamp-2">{res.output_text || res.error_message}</p>
                      </div>
                      <span className="font-mono text-slate-500 shrink-0">{Math.round(res.score * 100)}%</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
