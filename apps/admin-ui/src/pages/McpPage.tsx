import { useEffect, useState } from 'react';
import { Cpu, Play } from 'lucide-react';
import { apiFetch } from '../api';

export function McpPage() {
  const [tools, setTools] = useState<any[]>([]);
  const [output, setOutput] = useState<any>(null);
  const [activeTool, setActiveTool] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    void apiFetch('/api/mcp/tools')
      .then((r) => setTools(r.tools ?? []))
      .catch((e) => setError(e.message));
  }, []);

  const callTool = async (name: string) => {
    setActiveTool(name);
    setError('');
    try {
      const args = name === 'top_spending_teams' ? { days: 1 } : name === 'get_latency_metrics' ? { hours: 24 } : {};
      const res = await apiFetch('/api/mcp/call', {
        method: 'POST',
        body: JSON.stringify({ name, arguments: args }),
      });
      setOutput(res);
    } catch (e: any) {
      setError(e.message);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">MCP Platform Server (Bonus)</h1>
        <p className="text-sm text-slate-500">
          Model Context Protocol server exposing live Tomato analytics tools via <code>Streamable HTTP (/mcp)</code> and <code>stdio</code>.
        </p>
      </div>

      {error && <p className="text-xs text-rose-600">{error}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card divide-y divide-slate-100 h-fit">
          {tools.map((t) => (
            <div key={t.name} className="p-4 flex items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <Cpu className="h-4 w-4 text-tomato-600" />
                  <span className="font-mono font-semibold text-sm text-slate-900">{t.name}</span>
                </div>
                <p className="text-xs text-slate-500 mt-1">{t.description}</p>
              </div>
              <button onClick={() => callTool(t.name)} className="btn-secondary text-xs shrink-0">
                <Play className="h-3 w-3" /> Run
              </button>
            </div>
          ))}
        </div>

        <div className="card p-5 space-y-3 h-fit">
          <h2 className="text-sm font-semibold text-slate-900">
            Tool Output {activeTool && <span className="font-mono text-tomato-600">({activeTool})</span>}
          </h2>
          {!output ? (
            <p className="text-xs text-slate-400">Try clicking "Run" on <code>top_spending_teams</code> to answer: "Which team spent the most yesterday?"</p>
          ) : (
            <pre className="bg-slate-900 text-slate-100 rounded-lg p-3.5 text-xs overflow-auto max-h-[450px] font-mono">
              {JSON.stringify(output.result, null, 2)}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
