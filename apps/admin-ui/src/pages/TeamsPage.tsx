import { useEffect, useState } from 'react';
import { Copy, KeyRound, Plus, Shield, Trash2, Check } from 'lucide-react';
import { apiFetch, formatInr, formatNum, type AuthUser } from '../api';

export function TeamsPage({ user }: { user: AuthUser }) {
  const [teams, setTeams] = useState<any[]>([]);
  const [selectedTeam, setSelectedTeam] = useState<any>(null);
  const [keys, setKeys] = useState<any[]>([]);
  const [newKeySecret, setNewKeySecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({
    name: '',
    rpm_limit: 60,
    budget_inr: 5000,
    token_budget: 2000000,
    routing_policy: 'cheapest',
    blocked_topics: 'gambling, competitor_pricing',
  });
  const [error, setError] = useState('');
  const isAdmin = user.role === 'admin';

  const loadTeams = async () => {
    const res = await apiFetch('/api/teams');
    setTeams(res.teams);
    if (selectedTeam) {
      const updated = res.teams.find((t: any) => t.id === selectedTeam.id);
      if (updated) setSelectedTeam(updated);
    } else if (res.teams.length > 0) {
      setSelectedTeam(res.teams[0]);
    }
  };

  useEffect(() => {
    void loadTeams();
  }, []);

  useEffect(() => {
    if (!selectedTeam) return;
    void apiFetch(`/api/teams/${selectedTeam.id}/keys`).then((r) => setKeys(r.keys));
  }, [selectedTeam?.id]);

  const createTeam = async () => {
    setError('');
    try {
      const res = await apiFetch('/api/teams', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          blocked_topics: form.blocked_topics.split(',').map((s) => s.trim()).filter(Boolean),
        }),
      });
      setNewKeySecret(res.api_key);
      setShowCreate(false);
      await loadTeams();
    } catch (e: any) {
      setError(e.message);
    }
  };

  const updateTeam = async (patch: Record<string, unknown>) => {
    if (!selectedTeam) return;
    await apiFetch(`/api/teams/${selectedTeam.id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    await loadTeams();
  };

  const issueKey = async () => {
    if (!selectedTeam) return;
    const res = await apiFetch(`/api/teams/${selectedTeam.id}/keys`, {
      method: 'POST',
      body: JSON.stringify({ name: `Key ${keys.length + 1}` }),
    });
    setNewKeySecret(res.api_key);
    const kRes = await apiFetch(`/api/teams/${selectedTeam.id}/keys`);
    setKeys(kRes.keys);
  };

  const revokeKey = async (keyId: string) => {
    await apiFetch(`/api/keys/${keyId}`, { method: 'DELETE' });
    const kRes = await apiFetch(`/api/teams/${selectedTeam.id}/keys`);
    setKeys(kRes.keys);
  };

  const copySecret = () => {
    if (!newKeySecret) return;
    void navigator.clipboard.writeText(newKeySecret);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Teams, API Keys & Policies</h1>
          <p className="text-sm text-slate-500">Per-team ₹ budgets, RPM limits, routing policy, blocked topics, shadow traffic & A/B experiments.</p>
        </div>
        {isAdmin && (
          <button onClick={() => setShowCreate(!showCreate)} className="btn-primary">
            <Plus className="h-4 w-4" /> New Team
          </button>
        )}
      </div>

      {newKeySecret && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-emerald-800 uppercase">New API Key Issued (copy now — shown once)</p>
            <code className="block mt-1 text-sm font-mono text-emerald-950 truncate">{newKeySecret}</code>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={copySecret} className="btn-secondary text-xs">
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
            <button onClick={() => setNewKeySecret(null)} className="text-xs text-slate-500 hover:text-slate-700">Dismiss</button>
          </div>
        </div>
      )}

      {showCreate && (
        <div className="card p-5 space-y-4">
          <h3 className="font-semibold text-slate-900">Create Team</h3>
          {error && <p className="text-xs text-rose-600">{error}</p>}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="text-xs font-medium text-slate-600">Team Name</label>
              <input className="input mt-1" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Customer Support" />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">Routing Policy</label>
              <select className="input mt-1" value={form.routing_policy} onChange={(e) => setForm({ ...form, routing_policy: e.target.value })}>
                <option value="cheapest">cheapest</option>
                <option value="fastest">fastest</option>
                <option value="best_quality">best_quality</option>
              </select>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">RPM Limit</label>
              <input className="input mt-1" type="number" value={form.rpm_limit} onChange={(e) => setForm({ ...form, rpm_limit: Number(e.target.value) })} />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">Monthly Budget (₹)</label>
              <input className="input mt-1" type="number" value={form.budget_inr} onChange={(e) => setForm({ ...form, budget_inr: Number(e.target.value) })} />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">Token Budget</label>
              <input className="input mt-1" type="number" value={form.token_budget} onChange={(e) => setForm({ ...form, token_budget: Number(e.target.value) })} />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">Blocked Topics (comma-sep)</label>
              <input className="input mt-1" value={form.blocked_topics} onChange={(e) => setForm({ ...form, blocked_topics: e.target.value })} />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={() => setShowCreate(false)} className="btn-secondary">Cancel</button>
            <button onClick={createTeam} className="btn-primary">Create Team & Issue Key</button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Team list */}
        <div className="card divide-y divide-slate-100 overflow-hidden h-fit">
          {teams.map((t) => {
            const pct = t.budget_inr > 0 ? Math.min(100, (t.month_spend_inr / t.budget_inr) * 100) : 0;
            const active = selectedTeam?.id === t.id;
            return (
              <button
                key={t.id}
                onClick={() => setSelectedTeam(t)}
                className={`w-full text-left p-4 transition ${active ? 'bg-tomato-50/70 border-l-4 border-tomato-600' : 'hover:bg-slate-50'}`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-sm text-slate-900">{t.name}</span>
                  <span className="badge bg-slate-100 text-slate-700">{t.routing_policy}</span>
                </div>
                <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
                  <span>{formatInr(t.month_spend_inr, 3)} / ₹{t.budget_inr}</span>
                  <span>{t.rpm_limit} RPM</span>
                </div>
                <div className="mt-1.5 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                  <div className={`h-full ${pct > 85 ? 'bg-rose-500' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
                </div>
              </button>
            );
          })}
        </div>

        {/* Selected Team Details */}
        {selectedTeam && (
          <div className="lg:col-span-2 space-y-6">
            <div className="card p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-lg font-bold text-slate-900">{selectedTeam.name}</h2>
                  <p className="text-xs text-slate-500 font-mono">{selectedTeam.id}</p>
                </div>
                <div className="text-right text-xs text-slate-500">
                  <div>{formatNum(selectedTeam.month_requests)} reqs this month</div>
                  <div>{formatNum(selectedTeam.month_tokens)} / {formatNum(selectedTeam.token_budget)} tokens</div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
                <div>
                  <label className="text-xs font-medium text-slate-500">Routing Policy</label>
                  <select
                    disabled={!isAdmin}
                    className="input mt-1"
                    value={selectedTeam.routing_policy}
                    onChange={(e) => updateTeam({ routing_policy: e.target.value })}
                  >
                    <option value="cheapest">cheapest</option>
                    <option value="fastest">fastest</option>
                    <option value="best_quality">best_quality</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-500">RPM Limit</label>
                  <input
                    disabled={!isAdmin}
                    type="number"
                    className="input mt-1"
                    defaultValue={selectedTeam.rpm_limit}
                    onBlur={(e) => updateTeam({ rpm_limit: Number(e.target.value) })}
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-500">Monthly Budget (₹)</label>
                  <input
                    disabled={!isAdmin}
                    type="number"
                    className="input mt-1"
                    defaultValue={selectedTeam.budget_inr}
                    onBlur={(e) => updateTeam({ budget_inr: Number(e.target.value) })}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2 border-t border-slate-100">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    disabled={!isAdmin}
                    type="checkbox"
                    checked={selectedTeam.cache_enabled}
                    onChange={(e) => updateTeam({ cache_enabled: e.target.checked })}
                  />
                  Semantic Cache (≥ {selectedTeam.cache_threshold})
                </label>
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    disabled={!isAdmin}
                    type="checkbox"
                    checked={selectedTeam.shadow_enabled}
                    onChange={(e) =>
                      updateTeam({
                        shadow_enabled: e.target.checked,
                        shadow_model: selectedTeam.shadow_model || 'gpt-4o-mini',
                      })
                    }
                  />
                  Shadow Traffic ({selectedTeam.shadow_model || 'gpt-4o-mini'})
                </label>
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    disabled={!isAdmin}
                    type="checkbox"
                    checked={selectedTeam.ab_enabled}
                    onChange={(e) =>
                      updateTeam({
                        ab_enabled: e.target.checked,
                        ab_model_a: selectedTeam.ab_model_a || 'gemini-2.0-flash',
                        ab_model_b: selectedTeam.ab_model_b || 'gpt-4o-mini',
                      })
                    }
                  />
                  A/B Split ({selectedTeam.ab_split_pct}% A)
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100">
                <Shield className="h-3.5 w-3.5 text-slate-400" />
                <span className="text-xs text-slate-500 mr-1">Blocked topics:</span>
                {(selectedTeam.blocked_topics ?? []).length === 0 ? (
                  <span className="text-xs text-slate-400">None</span>
                ) : (
                  (selectedTeam.blocked_topics ?? []).map((topic: string) => (
                    <span key={topic} className="badge bg-rose-50 text-rose-700 border border-rose-200">{topic}</span>
                  ))
                )}
              </div>
            </div>

            {/* API Keys */}
            <div className="card p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-semibold text-slate-900 flex items-center gap-2 text-sm">
                  <KeyRound className="h-4 w-4 text-slate-500" /> API Keys
                </h3>
                {isAdmin && (
                  <button onClick={issueKey} className="btn-secondary text-xs">
                    <Plus className="h-3.5 w-3.5" /> Issue Key
                  </button>
                )}
              </div>
              <div className="divide-y divide-slate-100">
                {keys.map((k) => (
                  <div key={k.id} className="py-2.5 flex items-center justify-between text-xs">
                    <div>
                      <span className="font-medium text-slate-800">{k.name}</span>
                      <span className="ml-2 font-mono text-slate-500">{k.key_prefix}</span>
                      {k.revoked_at && <span className="ml-2 badge bg-slate-200 text-slate-600">revoked</span>}
                    </div>
                    {isAdmin && !k.revoked_at && (
                      <button onClick={() => revokeKey(k.id)} className="text-rose-600 hover:text-rose-800 p-1">
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
