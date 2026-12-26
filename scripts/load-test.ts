/**
 * G2 Load Test: Fires 50 concurrent SSE streaming requests against the Tomato AI Gateway
 * and measures gateway overhead p50/p95/p99 (provider time excluded via X-Tomato-Gateway-Overhead-Ms).
 *
 * Usage:
 *   GATEWAY_URL=http://localhost:3001 CONCURRENCY=50 TOTAL_REQUESTS=150 npm run load-test
 */

const GATEWAY_URL = (process.env.GATEWAY_URL ?? 'http://localhost:3001').replace(/\/$/, '');
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 50);
const TOTAL_REQUESTS = Number(process.env.TOTAL_REQUESTS ?? 100);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

async function runSingleStream(apiKey: string, idx: number): Promise<{
  ok: boolean;
  totalMs: number;
  overheadMs: number;
  chunks: number;
  error?: string;
}> {
  const start = performance.now();
  try {
    const res = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Tomato-Cache': 'bypass',
      },
      body: JSON.stringify({
        model: 'auto',
        stream: true,
        messages: [{ role: 'user', content: `Load test stream #${idx}: summarize Tomato SLA quickly.` }],
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok || !res.body) {
      return {
        ok: false,
        totalMs: performance.now() - start,
        overheadMs: 0,
        chunks: 0,
        error: `HTTP ${res.status}`,
      };
    }

    const overheadHeader = Number(res.headers.get('x-tomato-gateway-overhead-ms') ?? 0);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let chunks = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      for (const line of text.split('\n')) {
        if (line.startsWith('data: ') && !line.includes('[DONE]')) chunks += 1;
      }
    }

    return {
      ok: chunks > 0,
      totalMs: performance.now() - start,
      overheadMs: overheadHeader,
      chunks,
    };
  } catch (err) {
    return {
      ok: false,
      totalMs: performance.now() - start,
      overheadMs: 0,
      chunks: 0,
      error: (err as Error).message,
    };
  }
}

async function main() {
  let apiKey = process.env.LOAD_TEST_API_KEY ?? '';
  if (!apiKey) {
    const teamRes = await fetch(`${GATEWAY_URL}/api/eval/team`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Load Test Team',
        rpm: 10000,
        budget_inr: 50000,
      }),
    });
    if (!teamRes.ok) {
      throw new Error(`Failed to provision eval team: HTTP ${teamRes.status}`);
    }
    const teamData = (await teamRes.json()) as { api_key: string };
    apiKey = teamData.api_key;
  }

  console.log(`Starting load test: ${TOTAL_REQUESTS} SSE streams (${CONCURRENCY} concurrent) -> ${GATEWAY_URL}`);
  const suiteStart = performance.now();

  const results: Array<{ ok: boolean; totalMs: number; overheadMs: number; chunks: number; error?: string }> = [];
  let cursor = 0;

  async function worker() {
    while (cursor < TOTAL_REQUESTS) {
      const idx = cursor++;
      results.push(await runSingleStream(apiKey, idx));
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, TOTAL_REQUESTS) }, () => worker()));

  const wallSec = (performance.now() - suiteStart) / 1000;
  const okResults = results.filter((r) => r.ok);
  const overheads = okResults.map((r) => r.overheadMs).sort((a, b) => a - b);
  const totals = okResults.map((r) => r.totalMs).sort((a, b) => a - b);

  console.log('\n=== Tomato AI Gateway SSE Load Test Results ===');
  console.log(`Concurrency:          ${CONCURRENCY}`);
  console.log(`Total Requests:       ${TOTAL_REQUESTS}`);
  console.log(`Succeeded / Failed:   ${okResults.length} / ${results.length - okResults.length}`);
  console.log(`Error Rate:           ${(((results.length - okResults.length) / TOTAL_REQUESTS) * 100).toFixed(2)}%`);
  console.log(`Wall Time:            ${wallSec.toFixed(2)} s`);
  console.log(`Throughput:           ${(okResults.length / wallSec).toFixed(1)} streams/s`);
  const p95Overhead = percentile(overheads, 95);
  const passed = okResults.length === TOTAL_REQUESTS && p95Overhead < 50;
  console.log(`GW Overhead p50/p95/p99: ${percentile(overheads, 50)} / ${p95Overhead} / ${percentile(overheads, 99)} ms`);
  console.log(`Total E2E   p50/p95/p99: ${percentile(totals, 50)} / ${percentile(totals, 95)} / ${percentile(totals, 99)} ms`);
  console.log(`Target (<50ms p95 OH):   ${passed ? 'PASS' : 'FAIL'}`);
  if (!passed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
