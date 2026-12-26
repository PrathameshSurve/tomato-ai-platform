import { useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  Cpu,
  FileCode2,
  FlaskConical,
  Flame,
  GitCompare,
  LogOut,
  ScrollText,
  Users,
} from 'lucide-react';
import { apiFetch, getStoredToken, setStoredToken, type AuthUser } from './api';
import { OverviewPage } from './pages/OverviewPage';
import { TeamsPage } from './pages/TeamsPage';
import { PromptsPage } from './pages/PromptsPage';
import { EvalsPage } from './pages/EvalsPage';
import { ShadowAbPage } from './pages/ShadowAbPage';
import { TracesPage } from './pages/TracesPage';
import { RefundAgentPage } from './pages/RefundAgentPage';
import { LabPage } from './pages/LabPage';
import { McpPage } from './pages/McpPage';

const NAV = [
  { id: 'overview', label: 'Overview', icon: Activity },
  { id: 'teams', label: 'Teams & Keys', icon: Users },
  { id: 'prompts', label: 'Prompt Registry', icon: FileCode2 },
  { id: 'evals', label: 'Evals', icon: FlaskConical },
  { id: 'shadow', label: 'Shadow & A/B', icon: GitCompare },
  { id: 'traces', label: 'Traces', icon: ScrollText },
  { id: 'agent', label: 'Refund Agent', icon: Bot },
  { id: 'lab', label: 'Chaos & PII Lab', icon: Flame },
  { id: 'mcp', label: 'MCP Server', icon: Cpu },
];

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [checking, setChecking] = useState(true);
  const [tab, setTab] = useState('overview');
  const [traceSearch, setTraceSearch] = useState('');

  // Login state
  const [email, setEmail] = useState('admin@tomato.ai');
  const [password, setPassword] = useState('tomato-admin-demo');
  const [loginError, setLoginError] = useState('');

  useEffect(() => {
    const onLogout = () => setUser(null);
    window.addEventListener('tomato:logout', onLogout);

    if (!getStoredToken()) {
      setChecking(false);
      return;
    }
    apiFetch<{ user: AuthUser }>('/api/auth/me')
      .then((res) => setUser(res.user))
      .catch(() => setStoredToken(null))
      .finally(() => setChecking(false));

    return () => window.removeEventListener('tomato:logout', onLogout);
  }, []);

  const handleLogin = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setLoginError('');
    try {
      const res = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      setStoredToken(res.token);
      setUser(res.user);
    } catch (err: any) {
      setLoginError(err.message);
    }
  };

  const logout = () => {
    setStoredToken(null);
    setUser(null);
  };

  const openTrace = (traceId: string) => {
    setTraceSearch(traceId);
    setTab('traces');
  };

  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500">
        Loading Tomato AI Platform...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl p-8 space-y-6">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-tomato-600 flex items-center justify-center text-white font-black text-xl">
              T
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-900">Tomato AI Platform</h1>
              <p className="text-xs text-slate-500">Internal LLM Gateway & Control Plane</p>
            </div>
          </div>

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="text-xs font-medium text-slate-600">Email</label>
              <input className="input mt-1" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">Password</label>
              <input type="password" className="input mt-1" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {loginError && <p className="text-xs text-rose-600">{loginError}</p>}
            <button type="submit" className="btn-primary w-full py-2.5">Sign in to Control Plane</button>
          </form>

          <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs text-slate-600 space-y-1">
            <p className="font-semibold text-slate-800">Demo Logins</p>
            <p>Admin: <code className="font-mono">admin@tomato.ai</code> / <code className="font-mono">tomato-admin-demo</code></p>
            <p>Viewer: <code className="font-mono">viewer@tomato.ai</code> / <code className="font-mono">tomato-viewer-demo</code></p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex bg-slate-50">
      {/* Sidebar */}
      <aside className="w-60 shrink-0 bg-slate-950 text-slate-300 flex flex-col justify-between">
        <div>
          <div className="p-5 flex items-center gap-2.5 border-b border-slate-800">
            <div className="h-8 w-8 rounded-lg bg-tomato-600 flex items-center justify-center text-white font-black">
              T
            </div>
            <div>
              <div className="text-sm font-bold text-white leading-tight">Tomato AI</div>
              <div className="text-[10px] text-slate-400">LLM Gateway Platform</div>
            </div>
          </div>
          <nav className="p-3 space-y-1">
            {NAV.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => {
                    if (item.id === 'traces') setTraceSearch('');
                    setTab(item.id);
                  }}
                  className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition ${
                    active
                      ? 'bg-tomato-600 text-white'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800/80'
                  }`}
                >
                  <item.icon className="h-4 w-4" />
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="p-4 border-t border-slate-800 flex items-center justify-between">
          <div className="min-w-0">
            <p className="text-xs font-medium text-white truncate">{user.name}</p>
            <p className="text-[10px] text-slate-400 uppercase">{user.role}</p>
          </div>
          <button onClick={logout} title="Sign out" className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800">
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </aside>

      {/* Main content */}
      <main className="flex-1 min-w-0 p-6 lg:p-8 overflow-y-auto">
        <div className="max-w-7xl mx-auto">
          {tab === 'overview' && <OverviewPage onNavigate={setTab} />}
          {tab === 'teams' && <TeamsPage user={user} />}
          {tab === 'prompts' && <PromptsPage user={user} />}
          {tab === 'evals' && <EvalsPage user={user} />}
          {tab === 'shadow' && <ShadowAbPage />}
          {tab === 'traces' && <TracesPage initialSearch={traceSearch} key={traceSearch || 'all'} />}
          {tab === 'agent' && <RefundAgentPage onOpenTrace={openTrace} />}
          {tab === 'lab' && <LabPage />}
          {tab === 'mcp' && <McpPage />}
        </div>
      </main>
    </div>
  );
}
