import { useEffect, useState } from 'react';
import { Bot, Loader2, Send, ExternalLink, ShieldCheck } from 'lucide-react';
import { apiFetch, formatInr } from '../api';

export function RefundAgentPage({ onOpenTrace }: { onOpenTrace: (traceId: string) => void }) {
  const [orders, setOrders] = useState<any[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState('ORD-1001');
  const [message, setMessage] = useState(
    'My biryani order ORD-1001 arrived 42 minutes late! Call me at +91 9876543210 or email priya@example.com.'
  );
  const [chaos, setChaos] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');

  const loadOrders = async () => {
    try {
      const res = await apiFetch('/api/agent/orders');
      setOrders(res.orders ?? []);
    } catch (e: any) {
      setError(e.message);
    }
  };

  useEffect(() => {
    void loadOrders();
  }, []);

  const pickOrder = (o: any) => {
    setSelectedOrderId(o.id);
    setMessage(
      `Hi Tomato support, order ${o.id} had an issue (${o.notes || 'late delivery'}). Please check my refund eligibility.`
    );
  };

  const runAgent = async () => {
    setRunning(true);
    setError('');
    setResult(null);
    try {
      const res = await apiFetch('/api/agent/resolve', {
        method: 'POST',
        body: JSON.stringify({
          order_id: selectedOrderId,
          message,
          model: 'auto',
          chaos_header: chaos || undefined,
        }),
      });
      setResult(res);
      await loadOrders();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Refund-Resolution Agent (M8)</h1>
        <p className="text-sm text-slate-500">Live tool-calling agent over the mock Postgres orders database — routes 100% of LLM calls through the Tomato Gateway.</p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Orders list */}
        <div className="card p-4 space-y-2 h-fit">
          <h2 className="text-xs font-semibold uppercase text-slate-500 mb-2">Seeded Orders DB</h2>
          {orders.map((o) => (
            <button
              key={o.id}
              onClick={() => pickOrder(o)}
              className={`w-full text-left rounded-lg border p-3 text-xs transition ${
                selectedOrderId === o.id ? 'border-tomato-500 bg-tomato-50/50' : 'border-slate-200 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono font-bold text-slate-900">{o.id}</span>
                <span className={`badge ${o.status === 'refunded' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'}`}>
                  {o.status}
                </span>
              </div>
              <p className="text-slate-600 mt-1">{o.restaurant_name} · ₹{o.total_inr}</p>
              <p className="text-[11px] text-slate-400 mt-0.5 line-clamp-1">{o.notes}</p>
            </button>
          ))}
        </div>

        {/* Agent runner */}
        <div className="lg:col-span-2 space-y-4">
          <div className="card p-5 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-slate-600">Order ID</label>
                <input className="input mt-1 font-mono" value={selectedOrderId} onChange={(e) => setSelectedOrderId(e.target.value)} />
              </div>
              <div>
                <label className="text-xs font-medium text-slate-600">Optional Chaos Header</label>
                <select className="input mt-1" value={chaos} onChange={(e) => setChaos(e.target.value)}>
                  <option value="">None (normal routing)</option>
                  <option value="fail-provider=openai">X-Tomato-Chaos: fail-provider=openai</option>
                  <option value="fail-provider=gemini">X-Tomato-Chaos: fail-provider=gemini</option>
                </select>
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">Customer Complaint (try adding phone, Aadhaar, PAN, or Hindi PII)</label>
              <textarea rows={3} className="input mt-1" value={message} onChange={(e) => setMessage(e.target.value)} />
            </div>
            <div className="flex justify-end">
              <button onClick={runAgent} disabled={running} className="btn-primary">
                {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                {running ? 'Running Agent...' : 'Run Refund Agent'}
              </button>
            </div>
            {error && <p className="text-xs text-rose-600">{error}</p>}
          </div>

          {result && (
            <div className="card p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold text-slate-900">
                  <Bot className="h-5 w-5 text-tomato-600" /> Agent Resolution
                </div>
                <div className="flex flex-wrap gap-1.5 text-xs">
                  <span className="badge bg-slate-100 text-slate-700">{result.elapsed_ms} ms</span>
                  <span className="badge bg-blue-100 text-blue-800">{formatInr(result.total_cost_inr, 5)}</span>
                  <span className="badge bg-violet-100 text-violet-800">
                    <ShieldCheck className="h-3 w-3" /> PII redacted: {result.pii_redacted_count}
                  </span>
                </div>
              </div>

              <div className="rounded-lg bg-emerald-50 border border-emerald-200 p-3.5 text-sm text-emerald-950">
                {result.answer}
              </div>

              <div>
                <p className="text-xs font-semibold uppercase text-slate-500 mb-2">Tool Calls Executed ({result.tool_calls.length})</p>
                <div className="space-y-2">
                  {result.tool_calls.map((tc: any, idx: number) => (
                    <div key={idx} className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs">
                      <div className="font-mono font-bold text-slate-800">{idx + 1}. {tc.name}({JSON.stringify(tc.args)})</div>
                      <pre className="mt-1.5 text-[11px] text-slate-600 overflow-x-auto">{JSON.stringify(tc.result, null, 2)}</pre>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <p className="text-xs font-semibold uppercase text-slate-500 mb-2">Gateway Trace IDs</p>
                <div className="flex flex-wrap gap-2">
                  {result.trace_ids.map((tid: string) => (
                    <button
                      key={tid}
                      onClick={() => onOpenTrace(tid)}
                      className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1 text-xs font-mono text-white hover:bg-slate-700"
                    >
                      {tid} <ExternalLink className="h-3 w-3" />
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
