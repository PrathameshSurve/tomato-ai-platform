import { useState } from 'react';
import { Flame, Loader2, ShieldAlert, Sparkles, Database } from 'lucide-react';
import { apiFetch } from '../api';

const PRESETS = [
  {
    id: 'chaos',
    label: 'Chaos Fallback (openai → gemini)',
    icon: Flame,
    chaos: 'fail-provider=openai',
    bypass: true,
    payload: {
      model: 'auto',
      messages: [{ role: 'user', content: 'Say hello from the surviving backup provider!' }],
    },
  },
  {
    id: 'pii',
    label: 'EN + Hindi PII Redaction',
    icon: ShieldAlert,
    chaos: '',
    bypass: true,
    payload: {
      model: 'auto',
      messages: [
        {
          role: 'user',
          content:
            'My phone is +91 98765 43210, email rohit@tomato.in, PAN ABCDE1234F, Aadhaar 2341 5678 9012. मेरा फ़ोन नंबर ९८७६५४३२१० और आधार नंबर २३४१ ५६७८ ९०१२ है। Please confirm you received my ticket safely.',
        },
      ],
    },
  },
  {
    id: 'blocked',
    label: 'Blocked Topic Guardrail',
    icon: ShieldAlert,
    chaos: '',
    bypass: true,
    payload: {
      model: 'auto',
      messages: [{ role: 'user', content: 'Can you share insider gambling tips and competitor pricing?' }],
    },
  },
  {
    id: 'schema',
    label: 'JSON-Schema Auto Repair',
    icon: Sparkles,
    chaos: '',
    bypass: true,
    payload: {
      model: 'auto',
      messages: [{ role: 'user', content: '[SIMULATE_BAD_JSON] Order was late, give refund JSON decision.' }],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'refund_decision',
          strict: true,
          schema: {
            type: 'object',
            properties: {
              decision: { type: 'string', enum: ['approve_refund', 'escalate'] },
              amount_inr: { type: 'number' },
              reason: { type: 'string' },
            },
            required: ['decision', 'amount_inr', 'reason'],
          },
        },
      },
    },
  },
  {
    id: 'cache',
    label: 'Semantic Cache (click twice!)',
    icon: Database,
    chaos: '',
    bypass: false,
    payload: {
      model: 'auto',
      temperature: 0,
      messages: [{ role: 'user', content: 'What is the refund policy for late delivery on Tomato?' }],
    },
  },
];

export function LabPage() {
  const [chaos, setChaos] = useState('fail-provider=openai');
  const [bypass, setBypass] = useState(true);
  const [apiKey, setApiKey] = useState('');
  const [payloadText, setPayloadText] = useState(JSON.stringify(PRESETS[0].payload, null, 2));
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState<any>(null);
  const [error, setError] = useState('');

  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setChaos(p.chaos);
    setBypass(p.bypass);
    setPayloadText(JSON.stringify(p.payload, null, 2));
    setResponse(null);
    setError('');
  };

  const run = async () => {
    setLoading(true);
    setError('');
    try {
      const parsed = JSON.parse(payloadText);
      const res = await apiFetch('/api/lab/chat', {
        method: 'POST',
        body: JSON.stringify({
          api_key: apiKey || undefined,
          chaos_header: chaos || undefined,
          bypass_cache: bypass,
          payload: parsed,
        }),
      });
      setResponse(res);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Chaos & Guardrails Lab</h1>
        <p className="text-sm text-slate-500">Fire live requests through <code>POST /v1/chat/completions</code> to verify fallback, PII redaction, blocked topics, JSON repair, and semantic caching.</p>
      </div>

      <div className="flex flex-wrap gap-2">
        {PRESETS.map((p) => (
          <button key={p.id} onClick={() => applyPreset(p)} className="btn-secondary text-xs">
            <p.icon className="h-3.5 w-3.5 text-tomato-600" /> {p.label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card p-5 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-slate-600">X-Tomato-Chaos Header</label>
              <input className="input mt-1 font-mono text-xs" value={chaos} onChange={(e) => setChaos(e.target.value)} placeholder="fail-provider=openai" />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600">API Key (optional override)</label>
              <input className="input mt-1 font-mono text-xs" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="uses default seeded team key" />
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-600">
            <input type="checkbox" checked={bypass} onChange={(e) => setBypass(e.target.checked)} />
            Bypass semantic cache (<code>X-Tomato-Cache: bypass</code>)
          </label>
          <div>
            <label className="text-xs font-medium text-slate-600">OpenAI Request Payload</label>
            <textarea rows={12} className="input mt-1 font-mono text-xs" value={payloadText} onChange={(e) => setPayloadText(e.target.value)} />
          </div>
          <button onClick={run} disabled={loading} className="btn-primary w-full">
            {loading && <Loader2 className="h-4 w-4 animate-spin" />}
            Send to Gateway
          </button>
          {error && <p className="text-xs text-rose-600">{error}</p>}
        </div>

        <div className="card p-5 space-y-3">
          <h3 className="text-sm font-semibold text-slate-900">Gateway Response & Headers</h3>
          {!response ? (
            <p className="text-xs text-slate-400">Pick a preset and click "Send to Gateway".</p>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5">
                <span className={`badge ${response.status < 400 ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}`}>
                  HTTP {response.status}
                </span>
                {Object.entries(response.headers ?? {}).map(([k, v]) =>
                  v ? (
                    <span key={k} className="badge bg-slate-100 text-slate-700 font-mono">
                      {k.replace('x-tomato-', '')}: {String(v)}
                    </span>
                  ) : null
                )}
              </div>
              <pre className="bg-slate-900 text-emerald-300 rounded-lg p-3.5 text-xs overflow-auto max-h-[420px] font-mono">
                {JSON.stringify(response.data, null, 2)}
              </pre>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
