import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LeadSinkDispatcher } from '@mia/integrations';
import type {
  LeadSink,
  LLMClient,
  LLMConfig,
  LLMConnectionTestResult,
  LLMStreamEvent,
  LLMStreamRequest,
} from '@mia/core';
import { createMiaApp, type MiaAppHandle } from '../src/app.js';

function streamed(content: string): LLMStreamEvent[] {
  return [
    { type: 'delta', text: content },
    { type: 'done', content, toolCalls: [], finishReason: 'stop' },
  ];
}

class FakeLLM implements LLMClient {
  readonly requests: LLMStreamRequest[] = [];
  private cursor = 0;

  constructor(private readonly replies: string[] = ['Hello from MIA']) {}

  async *streamChat(request: LLMStreamRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamEvent> {
    this.requests.push(request);
    const reply = this.replies[Math.min(this.cursor++, this.replies.length - 1)] ?? 'Hello from MIA';
    for (const event of streamed(reply)) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      yield event;
    }
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'Fake LLM ready', latencyMs: 3 };
  }
}

interface SseEvent {
  type: string;
  [key: string]: unknown;
}

function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split('\n\n')) {
    const dataLine = block.split('\n').find((line) => line.startsWith('data:'));
    if (!dataLine) continue;
    try {
      events.push(JSON.parse(dataLine.slice(5).trim()) as SseEvent);
    } catch {
      // Ignore non-JSON frames.
    }
  }
  return events;
}

let dir: string;
let knowledgeDir: string;
let studioDist: string;
let widgetScript: string;
let handle: MiaAppHandle;
const extraHandles: MiaAppHandle[] = [];

async function boot(overrides: {
  env?: Record<string, string | undefined>;
  llm?: LLMClient;
  llmTester?: (config: LLMConfig) => Promise<LLMConnectionTestResult>;
  dispatcher?: LeadSinkDispatcher;
} = {}): Promise<MiaAppHandle> {
  return createMiaApp({
    env: {
      MIA_SESSION_SECRET: 'server-test-session-secret-123456',
      ...overrides.env,
    },
    dataDir: dir,
    knowledgeDir,
    studioDistPath: studioDist,
    widgetScriptPath: widgetScript,
    storagePath: ':memory:',
    llmClient: overrides.llm ?? new FakeLLM(),
    ...(overrides.llmTester ? { llmTester: overrides.llmTester } : {}),
    ...(overrides.dispatcher ? { dispatcher: overrides.dispatcher } : {}),
    configOverrides: {
      buffer: {
        baseDebounceMs: 5,
        typingExtendMs: 5,
        incompleteExtendMs: 5,
        fastFlushMs: 2,
        maxBatchMessages: 8,
        maxBatchChars: 5_000,
      },
    },
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mia-server-'));
  knowledgeDir = join(dir, 'knowledge');
  studioDist = join(dir, 'studio-dist');
  widgetScript = join(dir, 'mia-widget.js');
  await mkdir(knowledgeDir, { recursive: true });
  await mkdir(join(studioDist, 'assets'), { recursive: true });
  await writeFile(
    join(knowledgeDir, 'faq.md'),
    '# Atelier FAQ\n\n## Pricing\n\nHandmade ceramic mugs cost 25 euros.\n',
    'utf8',
  );
  await writeFile(
    join(studioDist, 'index.html'),
    '<!doctype html><html><body><div id="root">MIA Studio</div></body></html>',
    'utf8',
  );
  await writeFile(join(studioDist, 'assets', 'app.js'), 'console.log("studio")', 'utf8');
  await writeFile(widgetScript, 'console.log("mia-widget")', 'utf8');
  handle = await boot();
});

afterEach(async () => {
  for (const extra of extraHandles.splice(0)) {
    await extra.close();
  }
  await handle.close();
  await rm(dir, { recursive: true, force: true });
});

describe('health & static serving', () => {
  it('reports health and serves the built widget bundle', async () => {
    const health = await handle.app.request('/health');
    expect(health.status).toBe(200);
    const data = (await health.json()) as { ok: boolean; knowledgeChunks: number; uptimeSec: number };
    expect(data.ok).toBe(true);
    expect(data.knowledgeChunks).toBeGreaterThan(0);
    expect(data.uptimeSec).toBeGreaterThanOrEqual(0);

    const script = await handle.app.request('/widget/mia-widget.js');
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(await script.text()).toContain('mia-widget');
  });

  it('serves the Studio SPA, assets and falls back for client routes only', async () => {
    const index = await handle.app.request('/');
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('MIA Studio');

    const asset = await handle.app.request('/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('application/javascript');

    const spaRoute = await handle.app.request('/models');
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain('MIA Studio');

    const unknownApi = await handle.app.request('/api/nope');
    expect(unknownApi.status).toBe(404);
  });
});

describe('studio configuration', () => {
  it('masks secrets and preserves them when masked placeholder values are saved', async () => {
    const withSecret = await boot({ env: { MIA_LLM_API_KEY: 'sk-super-secret-1234' } });
    extraHandles.push(withSecret);

    const initial = await withSecret.app.request('/api/studio/config');
    const initialBody = (await initial.json()) as {
      llm: { model: string; apiKey: { configured: boolean; preview: string } };
    };
    expect(initialBody.llm.apiKey.configured).toBe(true);
    expect(initialBody.llm.apiKey.preview).toContain('1234');
    expect(JSON.stringify(initialBody)).not.toContain('sk-super-secret-1234');

    const update = await withSecret.app.request('/api/studio/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ llm: { model: 'qwen3:8b', apiKey: '••••1234' } }),
    });
    expect(update.status).toBe(200);
    expect(withSecret.getConfig().llm.model).toBe('qwen3:8b');
    expect(withSecret.getConfig().llm.apiKey).toBe('sk-super-secret-1234');

    const roundTrip = await withSecret.app.request('/api/studio/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        llm: { apiKey: { configured: true, preview: '••••1234' }, temperature: 0.2 },
      }),
    });
    expect(roundTrip.status).toBe(200);
    expect(withSecret.getConfig().llm.apiKey).toBe('sk-super-secret-1234');
    expect(withSecret.getConfig().llm.temperature).toBe(0.2);

    const realUpdate = await withSecret.app.request('/api/studio/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ llm: { apiKey: 'sk-new-key-9999' } }),
    });
    expect(realUpdate.status).toBe(200);
    expect(withSecret.getConfig().llm.apiKey).toBe('sk-new-key-9999');
    const persisted = withSecret.storage.getSetting('runtime_config') ?? '';
    expect(persisted).toContain('sk-new-key-9999');
  });

  it('applies persona changes live without restarting the engine', async () => {
    const llm = new FakeLLM(['Live reload reply']);
    const app = await boot({ llm });
    extraHandles.push(app);

    const update = await app.app.request('/api/studio/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ persona: { businessName: 'Live Reload Atelier' } }),
    });
    expect(update.status).toBe(200);

    const sessionResponse = await app.app.request('/api/widget/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const session = (await sessionResponse.json()) as { sessionToken: string };
    const chat = await app.app.request('/api/widget/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.sessionToken}`,
      },
      body: JSON.stringify({ message: 'Do you have volume discounts?' }),
    });
    await chat.text();

    expect(llm.requests).toHaveLength(1);
    expect(llm.requests[0]?.messages[0]?.content).toContain('Live Reload Atelier');
  });

  it('requires the optional Studio admin bearer token', async () => {
    const protectedApp = await boot({ env: { MIA_STUDIO_ADMIN_TOKEN: 'studio-secret' } });
    extraHandles.push(protectedApp);

    expect((await protectedApp.app.request('/api/studio/config')).status).toBe(401);
    expect(
      (
        await protectedApp.app.request('/api/studio/config', {
          headers: { Authorization: 'Bearer wrong' },
        })
      ).status,
    ).toBe(401);
    const ok = await protectedApp.app.request('/api/studio/config', {
      headers: { Authorization: 'Bearer studio-secret' },
    });
    expect(ok.status).toBe(200);
  });

  it('tests LLM and integration connections', async () => {
    let testedModel = '';
    const sink: LeadSink = {
      id: 'fake',
      name: 'Fake sink',
      isEnabled: () => true,
      sendLeadEvent: async () => ({
        sinkId: 'fake',
        sinkName: 'Fake sink',
        ok: true,
        attempts: 1,
        durationMs: 1,
      }),
      testConnection: async () => ({ sinkId: 'fake', ok: true, message: 'ok', latencyMs: 2 }),
    };
    const app = await boot({
      dispatcher: new LeadSinkDispatcher([sink]),
      llmTester: async (config) => {
        testedModel = config.model;
        return { ok: true, message: 'tested', latencyMs: 7 };
      },
    });
    extraHandles.push(app);

    const llm = await app.app.request('/api/studio/test-llm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ llm: { model: 'custom-model' } }),
    });
    expect(llm.status).toBe(200);
    expect((await llm.json()) as { ok: boolean }).toMatchObject({ ok: true });
    expect(testedModel).toBe('custom-model');

    const all = await app.app.request('/api/studio/test-integration', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const allBody = (await all.json()) as { results: Array<{ sinkId: string; ok: boolean }> };
    expect(allBody.results).toHaveLength(1);
    expect(allBody.results[0]?.ok).toBe(true);

    const one = await app.app.request('/api/studio/test-integration', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sinkId: 'missing' }),
    });
    const oneBody = (await one.json()) as { results: Array<{ sinkId: string; ok: boolean }> };
    expect(oneBody.results[0]?.ok).toBe(false);
  });
});

describe('studio knowledge editor', () => {
  it('lists, reads, writes, hot-reloads, searches and deletes files', async () => {
    const list = await handle.app.request('/api/studio/knowledge');
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as {
      files: Array<{ name: string }>;
      stats: { chunks: number } | null;
    };
    expect(listBody.files.some((file) => file.name === 'faq.md')).toBe(true);
    expect(listBody.stats?.chunks).toBeGreaterThan(0);

    const save = await handle.app.request('/api/studio/knowledge/new.md', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: '# New page\n\n## Unique section\n\nSupercalifragilistic knowledge phrase.\n',
      }),
    });
    expect(save.status).toBe(200);

    const read = await handle.app.request('/api/studio/knowledge/new.md');
    expect(read.status).toBe(200);
    expect(((await read.json()) as { content: string }).content).toContain('Supercalifragilistic');

    const search = await handle.app.request('/api/studio/knowledge/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'Supercalifragilistic knowledge phrase' }),
    });
    expect(search.status).toBe(200);
    const citations = (await search.json()) as Array<{ source: string; heading: string }>;
    expect(citations.length).toBeGreaterThan(0);
    expect(citations[0]?.source).toBe('new.md');

    const reload = await handle.app.request('/api/studio/knowledge/reload', { method: 'POST' });
    expect(reload.status).toBe(200);
    expect((await reload.json()) as { ok: boolean }).toMatchObject({ ok: true });

    const remove = await handle.app.request('/api/studio/knowledge/new.md', { method: 'DELETE' });
    expect(remove.status).toBe(200);
    expect((await handle.app.request('/api/studio/knowledge/new.md')).status).toBe(404);
  });

  it('rejects path traversal and unsupported extensions', async () => {
    for (const name of ['..%2F.env', '%2e%2e%2f.env', '..%5C.env']) {
      const response = await handle.app.request(`/api/studio/knowledge/${name}`);
      expect([400, 403, 404]).toContain(response.status);
      expect(response.status).not.toBe(200);
    }

    const writeEscape = await handle.app.request('/api/studio/knowledge/..%2F..%2Fsecret.md', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'nope' }),
    });
    expect([400, 403]).toContain(writeEscape.status);

    const badExtension = await handle.app.request('/api/studio/knowledge/app.exe', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'nope' }),
    });
    expect(badExtension.status).toBe(400);
  });

  it('returns overview counts, recent leads and audit logs', async () => {
    const session = handle.storage.getOrCreateSession({ sessionId: 'ses_overview_0000000001', channel: 'web' });
    handle.storage.createLead({
      sessionId: session.sessionId,
      channel: 'web',
      name: 'Anna',
      phoneNormalized: '+79991234567',
      phoneRaw: '+7 999 123 45 67',
      requestSummary: 'Ceramic mug',
    });
    handle.storage.addAuditLog({
      role: 'admin',
      level: 'info',
      eventType: 'test',
      message: 'overview audit',
    });

    const overview = await handle.app.request('/api/studio/overview');
    expect(overview.status).toBe(200);
    const data = (await overview.json()) as {
      sessionsCount: number;
      leadsCount: number;
      activeLeadsCount: number;
      recentLeads: Array<{ name: string }>;
      auditLogs: Array<{ eventType: string }>;
    };
    expect(data.sessionsCount).toBeGreaterThanOrEqual(1);
    expect(data.leadsCount).toBe(1);
    expect(data.activeLeadsCount).toBe(1);
    expect(data.recentLeads[0]?.name).toBe('Anna');
    expect(data.auditLogs.some((log) => log.eventType === 'test')).toBe(true);
  });
});

describe('widget + webhook end-to-end', () => {
  it('bootstraps a widget session, streams a chat reply and restores history', async () => {
    const sessionResponse = await handle.app.request('/api/widget/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'en' }),
    });
    expect(sessionResponse.status).toBe(200);
    const session = (await sessionResponse.json()) as { sessionToken: string; sessionId: string };

    const chat = await handle.app.request('/api/widget/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.sessionToken}`,
      },
      body: JSON.stringify({ message: 'Hello MIA' }),
    });
    expect(chat.status).toBe(200);
    const events = parseSse(await chat.text());
    const done = events.find((event) => event.type === 'done');
    expect(done?.['reply']).toBe('Hello from MIA');

    const history = await handle.app.request('/api/widget/history', {
      headers: { Authorization: `Bearer ${session.sessionToken}` },
    });
    expect(history.status).toBe(200);
    const historyBody = (await history.json()) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(historyBody.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(historyBody.messages[1]?.content).toBe('Hello from MIA');
  });

  it('accepts a signed universal webhook payload', async () => {
    const body = JSON.stringify({ externalUserId: 'crm-1', text: 'Hello from CRM', langHint: 'en' });
    const timestamp = String(Date.now());
    const { createHmac } = await import('node:crypto');
    const signature = createHmac('sha256', 'hook-secret').update(`${timestamp}.${body}`, 'utf8').digest('hex');

    const webhookApp = await boot({ env: { MIA_WEBHOOK_SECRET: 'hook-secret' } });
    extraHandles.push(webhookApp);
    const response = await webhookApp.app.request('/api/channels/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MIA-Timestamp': timestamp,
        'X-MIA-Signature': `sha256=${signature}`,
      },
      body,
    });
    expect(response.status).toBe(200);
    const data = (await response.json()) as { ok: boolean; reply: string; channel: string };
    expect(data.ok).toBe(true);
    expect(data.channel).toBe('webhook');
    expect(data.reply).toBe('Hello from MIA');
  });
});
