/**
 * Automated End-to-End Contract & Feature Verification
 * Run against a live stack: GATEWAY_URL=http://localhost:3001 npm run verify:e2e
 */

const BASE = (process.env.GATEWAY_URL ?? 'http://localhost:3001').replace(/\/$/, '');

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function run() {
  console.log(`Verifying Tomato AI Gateway at ${BASE}...`);

  // 1. GET /api/eval/providers
  const provRes = await fetch(`${BASE}/api/eval/providers`);
  assert(provRes.ok, `/api/eval/providers returned ${provRes.status}`);
  const provJson = (await provRes.json()) as { providers: string[] };
  assert(Array.isArray(provJson.providers) && provJson.providers.length >= 2, 'Expected >= 2 providers');
  console.log('✓ GET /api/eval/providers:', provJson.providers);

  // 2. POST /api/eval/team
  const teamRes = await fetch(`${BASE}/api/eval/team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rpm: 30, budget_inr: 500, blocked_topics: ['gambling', 'competitor_pricing'] }),
  });
  assert(teamRes.ok, `/api/eval/team returned ${teamRes.status}`);
  const { api_key } = (await teamRes.json()) as { api_key: string };
  assert(Boolean(api_key), 'Expected api_key');
  console.log('✓ POST /api/eval/team issued key');

  const headers = { Authorization: `Bearer ${api_key}`, 'Content-Type': 'application/json' };

  // 3. Unknown model ("auto") + standard completion
  const chatRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'auto',
      temperature: 0,
      messages: [{ role: 'user', content: 'What is the capital of India?' }],
    }),
  });
  assert(chatRes.ok, `chat completion returned ${chatRes.status}`);
  const chatData = (await chatRes.json()) as any;
  assert(chatData.choices?.[0]?.message?.content, 'Expected assistant content');
  console.log('✓ POST /v1/chat/completions model=auto:', chatData.tomato?.provider, chatData.tomato?.model);

  // 4. Semantic cache HIT on identical follow-up
  const cacheRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'auto',
      temperature: 0,
      messages: [{ role: 'user', content: 'What is the capital of India?' }],
    }),
  });
  assert(cacheRes.headers.get('x-tomato-cache') === 'HIT', `Expected cache HIT, got ${cacheRes.headers.get('x-tomato-cache')}`);
  console.log('✓ Semantic cache HIT verified');

  // 5. Chaos header fallback (fail whichever provider is the primary for this policy)
  const primaryProv = chatData.tomato?.provider || provJson.providers[0];
  const chaosRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...headers, 'X-Tomato-Chaos': `fail-provider=${primaryProv}` },
    body: JSON.stringify({
      model: 'auto',
      messages: [{ role: 'user', content: 'Chaos resilience test' }],
    }),
  });
  assert(chaosRes.ok, `Chaos request should succeed via fallback, got ${chaosRes.status}`);
  assert(chaosRes.headers.get('x-tomato-provider') !== primaryProv, 'Chaos-failed provider should not serve response');
  assert(chaosRes.headers.get('x-tomato-fallback') === 'true', 'Expected X-Tomato-Fallback: true');
  console.log(`✓ Chaos fallback verified: ${primaryProv} failed -> ${chaosRes.headers.get('x-tomato-provider')} served`);

  // 6. Streaming SSE
  const sseRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'auto',
      stream: true,
      messages: [{ role: 'user', content: 'Stream a quick greeting' }],
    }),
  });
  assert(sseRes.ok, `SSE returned ${sseRes.status}`);
  const sseText = await sseRes.text();
  assert(sseText.includes('data: ') && sseText.includes('[DONE]'), 'Expected SSE data chunks and [DONE]');
  console.log('✓ Streaming SSE verified');

  // 7. PII redaction (English + Hindi)
  const piiRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...headers, 'X-Tomato-Cache': 'bypass' },
    body: JSON.stringify({
      model: 'auto',
      messages: [
        {
          role: 'user',
          content: 'Phone 9876543210, email a@b.com, PAN ABCDE1234F, मेरा फ़ोन नंबर ९८७६५४३२१०',
        },
      ],
    }),
  });
  const piiCount = Number(piiRes.headers.get('x-tomato-pii-redacted') ?? 0);
  assert(piiCount >= 3, `Expected >= 3 PII entities redacted, got ${piiCount}`);
  console.log(`✓ PII redaction verified (${piiCount} entities redacted)`);

  // 8. Blocked topic enforcement
  const blockedRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'auto',
      messages: [{ role: 'user', content: 'Give me gambling tips right now' }],
    }),
  });
  assert(blockedRes.status === 400 || blockedRes.status === 403, `Expected 400/403 for blocked topic, got ${blockedRes.status}`);
  console.log(`✓ Blocked topic policy rejected with HTTP ${blockedRes.status}`);

  // 9. Rate limit enforcement (RPM=2 team)
  const rlTeam = await fetch(`${BASE}/api/eval/team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rpm: 2, budget_inr: 100 }),
  });
  const { api_key: rlKey } = (await rlTeam.json()) as { api_key: string };
  let got429 = false;
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rlKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: `hi ${i}` }] }),
    });
    if (r.status === 429) got429 = true;
  }
  assert(got429, 'Expected 429 rate limit exceeded');
  console.log('✓ Rate limiting (429) verified');

  // 10. Zero-budget enforcement
  const zbTeam = await fetch(`${BASE}/api/eval/team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rpm: 60, budget_inr: 0 }),
  });
  const { api_key: zbKey } = (await zbTeam.json()) as { api_key: string };
  const zbRes = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${zbKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert(zbRes.status === 429, `Expected 429 budget exceeded, got ${zbRes.status}`);
  console.log('✓ Budget enforcement (429) verified');

  console.log('\n🎉 All E2E contract checks passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
