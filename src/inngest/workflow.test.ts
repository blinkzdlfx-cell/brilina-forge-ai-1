import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { handleApiRequest } from '../server/router';
import { runAgentTaskWorkflow } from './functions/agentTask';

test('runAgentTaskWorkflow exports production Inngest retries, concurrency caps, idempotency, and cancelOn', () => {
  const fnOpts = (runAgentTaskWorkflow as unknown as { opts?: Record<string, unknown> })
    .opts;
  assert.ok(fnOpts, 'Inngest function opts must be defined');
  assert.equal(fnOpts.id, 'run-agent-task-workflow');
  assert.equal(fnOpts.retries, 3);
  assert.equal(fnOpts.idempotency, 'event.data.idempotencyKey');
  assert.ok(Array.isArray(fnOpts.concurrency));
  assert.equal(fnOpts.concurrency.length, 2);
  assert.ok(Array.isArray(fnOpts.cancelOn));
  assert.equal(fnOpts.cancelOn.length, 1);
});

test('GET /api/health returns honest server readiness state', async () => {
  const res = await handleApiRequest(new Request('http://localhost:3000/api/health'));
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    app: string;
    supabaseConfigured: boolean;
    neonConfigured: boolean;
    inngestConfigured: boolean;
    encryptionConfigured: boolean;
    githubApp: { configured: boolean; webhookConfigured: boolean };
  };
  assert.equal(body.ok, true);
  assert.equal(body.app, 'Brilina Forge AI');
  assert.equal(typeof body.supabaseConfigured, 'boolean');
  assert.equal(typeof body.neonConfigured, 'boolean');
  assert.equal(typeof body.inngestConfigured, 'boolean');
  assert.equal(typeof body.encryptionConfigured, 'boolean');
  assert.equal(typeof body.githubApp.configured, 'boolean');
});

test('GET /api/inngest responds with Inngest SDK introspection status in dev mode', async () => {
  const prevDev = process.env.INNGEST_DEV;
  try {
    process.env.INNGEST_DEV = '1';
    const res = await handleApiRequest(new Request('http://localhost:3000/api/inngest'));
    assert.equal(res.status, 200);
    const json = (await res.json()) as { function_count?: number; mode?: string };
    assert.equal(json.function_count, 1);
    assert.equal(json.mode, 'dev');
  } finally {
    if (prevDev === undefined) delete process.env.INNGEST_DEV;
    else process.env.INNGEST_DEV = prevDev;
  }
});

test('Protected routes enforce strict Supabase authentication', async () => {
  const protectedEndpoints: Array<{ method: string; path: string; body?: string }> = [
    { method: 'GET', path: '/api/tasks' },
    {
      method: 'POST',
      path: '/api/tasks',
      body: JSON.stringify({ prompt: 'Run test', model: 'gemini-4-hydrogen' }),
    },
    {
      method: 'PUT',
      path: '/api/providers',
      body: JSON.stringify({ provider: 'groq', apiKey: 'gsk_1234567890' }),
    },
    {
      method: 'POST',
      path: '/api/github/app/install-state',
      body: JSON.stringify({}),
    },
    {
      method: 'DELETE',
      path: '/api/github/app/installations/12345',
    },
    {
      method: 'GET',
      path: '/api/memories',
    },
    {
      method: 'POST',
      path: '/api/memories',
      body: JSON.stringify({ content: 'test memory' }),
    },
  ];

  for (const endpoint of protectedEndpoints) {
    const res = await handleApiRequest(
      new Request(`http://localhost:3000${endpoint.path}`, {
        method: endpoint.method,
        headers: endpoint.body
          ? { 'Content-Type': 'application/json', Authorization: 'Bearer spoofed.jwt.token' }
          : { Authorization: 'Bearer spoofed.jwt.token' },
        body: endpoint.body,
      }),
    );
    assert.equal(
      res.status,
      401,
      `${endpoint.method} ${endpoint.path} must reject unauthenticated or spoofed requests`,
    );
  }
});

test('POST /api/github/webhook verifies HMAC signature cleanly', async () => {
  const prevSecret = process.env.GITHUB_WEBHOOK_SECRET;
  try {
    delete process.env.GITHUB_WEBHOOK_SECRET;
    const unconfigured = await handleApiRequest(
      new Request('http://localhost:3000/api/github/webhook', {
        method: 'POST',
        body: '{}',
      }),
    );
    assert.equal(unconfigured.status, 503);

    process.env.GITHUB_WEBHOOK_SECRET = 'test_webhook_secret_abc';
    const rawBody = JSON.stringify({ action: 'created', installation: { id: 77 } });
    const sig = `sha256=${crypto
      .createHmac('sha256', 'test_webhook_secret_abc')
      .update(rawBody)
      .digest('hex')}`;

    const badSig = await handleApiRequest(
      new Request('http://localhost:3000/api/github/webhook', {
        method: 'POST',
        headers: { 'x-hub-signature-256': 'sha256=deadbeef', 'x-github-event': 'installation' },
        body: rawBody,
      }),
    );
    assert.equal(badSig.status, 401);

    const goodSig = await handleApiRequest(
      new Request('http://localhost:3000/api/github/webhook', {
        method: 'POST',
        headers: { 'x-hub-signature-256': sig, 'x-github-event': 'installation' },
        body: rawBody,
      }),
    );
    assert.equal(goodSig.status, 200);
    const parsed = (await goodSig.json()) as { ok: boolean; installationId: number };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.installationId, 77);
  } finally {
    if (prevSecret === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = prevSecret;
  }
});
