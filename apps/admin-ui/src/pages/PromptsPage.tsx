import { useEffect, useState } from 'react';
import { CheckCircle2, Plus, Rocket } from 'lucide-react';
import { apiFetch, type AuthUser } from '../api';

export function PromptsPage({ user }: { user: AuthUser }) {
  const [prompts, setPrompts] = useState<any[]>([]);
  const [selected, setSelected] = useState<any>(null);
  const [showNewVer, setShowNewVer] = useState(false);
  const [verForm, setVerForm] = useState({
    system_prompt: '',
    user_template: '',
    default_model: 'auto',
    changelog: '',
  });
  const [msg, setMsg] = useState('');
  const isAdmin = user.role === 'admin';

  const load = async () => {
    const res = await apiFetch('/api/prompts');
    setPrompts(res.prompts);
    if (selected) {
      const updated = res.prompts.find((p: any) => p.id === selected.id);
      if (updated) setSelected(updated);
    } else if (res.prompts.length > 0) {
      setSelected(res.prompts[0]);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const openNewVersion = () => {
    const latest = selected?.versions?.[0];
    setVerForm({
      system_prompt: latest?.system_prompt ?? '',
      user_template: latest?.user_template ?? '',
      default_model: latest?.default_model ?? 'auto',
      changelog: '',
    });
    setShowNewVer(true);
  };

  const createVersion = async () => {
    if (!selected) return;
    await apiFetch(`/api/prompts/${selected.id}/versions`, {
      method: 'POST',
      body: JSON.stringify(verForm),
    });
    setShowNewVer(false);
    setMsg('New version created. Run an Eval to compare before promoting!');
    await load();
  };

  const promote = async (version: number) => {
    if (!selected) return;
    await apiFetch(`/api/prompts/${selected.id}/promote`, {
      method: 'POST',
      body: JSON.stringify({ version }),
    });
    setMsg(`Promoted ${selected.name} v${version} to LIVE without a deploy (Redis cache invalidated).`);
    await load();
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Prompt Registry</h1>
        <p className="text-sm text-slate-500">Versioned templates with variables and zero-deploy live promotion.</p>
      </div>

      {msg && (
        <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-4 py-2.5 text-sm text-emerald-800 flex justify-between">
          <span>{msg}</span>
          <button onClick={() => setMsg('')} className="text-xs underline">Dismiss</button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="card divide-y divide-slate-100 h-fit overflow-hidden">
          {prompts.map((p) => (
            <button
              key={p.id}
              onClick={() => setSelected(p)}
              className={`w-full text-left p-4 transition ${selected?.id === p.id ? 'bg-tomato-50/70 border-l-4 border-tomato-600' : 'hover:bg-slate-50'}`}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono font-semibold text-sm text-slate-900">{p.name}</span>
                <span className="badge bg-emerald-100 text-emerald-800">v{p.active_version} live</span>
              </div>
              <p className="mt-1 text-xs text-slate-500">{p.description}</p>
            </button>
          ))}
        </div>

        {selected && (
          <div className="lg:col-span-2 space-y-4">
            <div className="card p-5 flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold font-mono text-slate-900">{selected.name}</h2>
                <p className="text-xs text-slate-500">{selected.description} · Use header <code>x-tomato-prompt: {selected.name}</code></p>
              </div>
              {isAdmin && (
                <button onClick={openNewVersion} className="btn-primary text-xs">
                  <Plus className="h-3.5 w-3.5" /> New Version
                </button>
              )}
            </div>

            {showNewVer && (
              <div className="card p-5 space-y-3 border-tomato-200">
                <h3 className="font-semibold text-sm text-slate-900">Draft New Version</h3>
                <div>
                  <label className="text-xs font-medium text-slate-600">System Prompt</label>
                  <textarea rows={3} className="input mt-1 font-mono text-xs" value={verForm.system_prompt} onChange={(e) => setVerForm({ ...verForm, system_prompt: e.target.value })} />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-600">User Template (use <code>{'{{variable}}'}</code>)</label>
                  <textarea rows={3} className="input mt-1 font-mono text-xs" value={verForm.user_template} onChange={(e) => setVerForm({ ...verForm, user_template: e.target.value })} />
                </div>
                <div>
                  <label className="text-xs font-medium text-slate-600">Changelog</label>
                  <input className="input mt-1" value={verForm.changelog} onChange={(e) => setVerForm({ ...verForm, changelog: e.target.value })} placeholder="Tighter refund policy instructions" />
                </div>
                <div className="flex justify-end gap-2">
                  <button onClick={() => setShowNewVer(false)} className="btn-secondary">Cancel</button>
                  <button onClick={createVersion} className="btn-primary">Save Version</button>
                </div>
              </div>
            )}

            <div className="space-y-3">
              {(selected.versions ?? []).map((v: any) => {
                const isLive = v.id === selected.active_version_id;
                return (
                  <div key={v.id} className={`card p-4 ${isLive ? 'ring-2 ring-emerald-400' : ''}`}>
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-sm text-slate-900">v{v.version}</span>
                        {isLive && (
                          <span className="badge bg-emerald-100 text-emerald-800">
                            <CheckCircle2 className="h-3 w-3" /> Active (LIVE)
                          </span>
                        )}
                        <span className="text-xs text-slate-500">{v.changelog}</span>
                      </div>
                      {isAdmin && !isLive && (
                        <button onClick={() => promote(v.version)} className="btn-secondary text-xs">
                          <Rocket className="h-3.5 w-3.5 text-tomato-600" /> Promote to Live
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                      <div className="bg-slate-50 rounded-lg p-3 border border-slate-200">
                        <p className="font-semibold text-slate-500 mb-1 uppercase text-[10px]">System Prompt</p>
                        <pre className="whitespace-pre-wrap font-mono text-slate-800">{v.system_prompt}</pre>
                      </div>
                      <div className="bg-slate-50 rounded-lg p-3 border border-slate-200">
                        <p className="font-semibold text-slate-500 mb-1 uppercase text-[10px]">User Template</p>
                        <pre className="whitespace-pre-wrap font-mono text-slate-800">{v.user_template}</pre>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {(v.variables ?? []).map((vr: string) => (
                        <span key={vr} className="badge bg-blue-50 text-blue-700 font-mono">{`{{${vr}}}`}</span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
