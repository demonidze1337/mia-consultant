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
  LLMToolCall,
} from '@mia/core';
import { createMiaApp, type MiaAppHandle } from '../src/app.js';
import type {
  ExportedConfigBundle,
  OllamaDiscoveryResponse,
  SimulationResponse,
  StudioSanitizedConfig,
} from '../src/types.js';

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
  fetchFn?: typeof fetch;
  /** Pass `null` to keep the default (schema-valid) buffer limits. */
  buffer?: {
    baseDebounceMs?: number;
    typingExtendMs?: number;
    incompleteExtendMs?: number;
    fastFlushMs?: number;
    maxBatchMessages?: number;
    maxBatchChars?: number;
  } | null;
} = {}): Promise<MiaAppHandle> {
  const buffer = overrides.buffer === undefined
    ? {
        baseDebounceMs: 5,
        typingExtendMs: 5,
        incompleteExtendMs: 5,
        fastFlushMs: 2,
        maxBatchMessages: 8,
        maxBatchChars: 5_000,
      }
    : overrides.buffer;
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
    ...(overrides.fetchFn ? { fetchFn: overrides.fetchFn } : {}),
    ...(buffer ? { configOverrides: { buffer } } : {}),
  });
}

function tableCount(app: MiaAppHandle, table: 'sessions' | 'leads' | 'escalations'): number {
  const row = app.storage.getDatabase().prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as
    | { c: number }
    | undefined;
  return Number(row?.c ?? 0);
}

class ToolScriptLLM implements LLMClient {
  readonly requests: LLMStreamRequest[] = [];
  private cursor = 0;

  constructor(private readonly script: Array<{ content: string; toolCalls?: LLMToolCall[] }>) {}

  async *streamChat(request: LLMStreamRequest): AsyncGenerator<LLMStreamEvent> {
    this.requests.push(request);
    const step = this.script[Math.min(this.cursor++, this.script.length - 1)]!;
    if (step.toolCalls && step.toolCalls.length > 0) {
      yield { type: 'done', content: step.content, toolCalls: step.toolCalls, finishReason: 'tool_calls' };
      return;
    }
    if (step.content !== '') yield { type: 'delta', text: step.content };
    yield { type: 'done', content: step.content, toolCalls: [], finishReason: 'stop' };
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'Tool script ready', latencyMs: 1 };
  }
}

class BrokenLLM implements LLMClient {
  async *streamChat(): AsyncGenerator<LLMStreamEvent> {
    throw new Error('upstream connection refused');
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: false, message: 'down', latencyMs: 1 };
  }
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

describe('studio v1.0: Ollama discovery', () => {
  it('discovers local models, strips /v1, dedupes and normalises entries', async () => {
    const calledUrls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'qwen3:8b',
              size: 4_700_000_000,
              modified_at: '2026-01-02T03:04:05Z',
              details: { parameter_size: '8.2B', quantization_level: 'Q4_K_M' },
            },
            { model: 'llama3.1:8b', size: 5_000_000_000 },
            { name: 'qwen3:8b' },
            { name: '   ' },
            'garbage',
            null,
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const app = await boot({ fetchFn });
    extraHandles.push(app);

    const response = await app.app.request(
      `/api/studio/ollama/models?baseUrl=${encodeURIComponent('http://localhost:11434/v1')}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const data = (await response.json()) as OllamaDiscoveryResponse;
    expect(data.reachable).toBe(true);
    expect(data.baseUrl).toBe('http://localhost:11434');
    expect(data.models.map((model) => model.name)).toEqual(['llama3.1:8b', 'qwen3:8b']);
    expect(data.models.find((model) => model.name === 'qwen3:8b')).toMatchObject({
      sizeBytes: 4_700_000_000,
      modifiedAt: '2026-01-02T03:04:05Z',
      parameterSize: '8.2B',
      quantization: 'Q4_K_M',
    });
    expect(calledUrls).toEqual(['http://localhost:11434/api/tags']);

    // No query parameter: defaults to the configured Ollama base URL.
    const defaulted = await app.app.request('/api/studio/ollama/models');
    expect(defaulted.status).toBe(200);
    expect(calledUrls[1]).toBe('http://localhost:11434/api/tags');
  });

  it('never returns 500 when Ollama is down and reports clean errors', async () => {
    const refused = (async () => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { name: 'TypeError' });
    }) as typeof fetch;
    const downApp = await boot({ fetchFn: refused });
    extraHandles.push(downApp);

    const down = await downApp.app.request('/api/studio/ollama/models');
    expect(down.status).toBe(200);
    const downBody = (await down.json()) as OllamaDiscoveryResponse;
    expect(downBody.reachable).toBe(false);
    expect(downBody.models).toEqual([]);
    expect(downBody.baseUrl).toBe('http://localhost:11434');
    expect(downBody.error).toContain('Could not reach Ollama');
    expect(downBody.error).not.toContain('ECONNREFUSED');
    expect(downBody.error).not.toContain('127.0.0.1:11434 connect');

    const timedOut = (async () => {
      throw Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' });
    }) as typeof fetch;
    const slowApp = await boot({ fetchFn: timedOut });
    extraHandles.push(slowApp);
    const slow = await slowApp.app.request('/api/studio/ollama/models');
    expect(slow.status).toBe(200);
    expect(((await slow.json()) as OllamaDiscoveryResponse).error).toContain('did not answer within 3000 ms');

    const httpError = (async () =>
      new Response('nope', { status: 503 })) as typeof fetch;
    const brokenApp = await boot({ fetchFn: httpError });
    extraHandles.push(brokenApp);
    const broken = await brokenApp.app.request('/api/studio/ollama/models');
    expect(broken.status).toBe(200);
    const brokenBody = (await broken.json()) as OllamaDiscoveryResponse;
    expect(brokenBody.reachable).toBe(false);
    expect(brokenBody.error).toContain('HTTP 503');

    const garbage = (async () =>
      new Response(JSON.stringify({ models: 'not-an-array' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const garbageApp = await boot({ fetchFn: garbage });
    extraHandles.push(garbageApp);
    const garbageResponse = await garbageApp.app.request('/api/studio/ollama/models');
    expect(garbageResponse.status).toBe(200);
    const garbageBody = (await garbageResponse.json()) as OllamaDiscoveryResponse;
    expect(garbageBody.reachable).toBe(true);
    expect(garbageBody.models).toEqual([]);
    expect(garbageBody.error).toContain('unexpected');
  });

  it('rejects invalid base URLs with 400 and never echoes credentials', async () => {
    const calls: string[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify({ models: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    const app = await boot({ fetchFn });
    extraHandles.push(app);

    for (const bad of ['ftp://localhost:11434', 'not-a-url', 'javascript:alert(1)', 'file:///etc/passwd']) {
      const response = await app.app.request(
        `/api/studio/ollama/models?baseUrl=${encodeURIComponent(bad)}`,
      );
      expect(response.status).toBe(400);
      expect((await response.json()) as { error: string }).toMatchObject({
        error: 'invalid_base_url',
      });
    }
    expect(calls).toHaveLength(0);

    // Credentials are stripped from the discovery DTO rather than reflected back.
    const withCredentials = await app.app.request(
      `/api/studio/ollama/models?baseUrl=${encodeURIComponent('http://user:pass@192.168.1.5:11434/v1/')}`,
    );
    const body = (await withCredentials.json()) as OllamaDiscoveryResponse;
    expect(body.baseUrl).toBe('http://192.168.1.5:11434');
    expect(JSON.stringify(body)).not.toContain('user');
    expect(JSON.stringify(body)).not.toContain('pass');
    expect(calls[0]).toBe('http://192.168.1.5:11434/api/tags');
  });

  it('protects the new studio endpoints with the admin token', async () => {
    const protectedApp = await boot({ env: { MIA_STUDIO_ADMIN_TOKEN: 'studio-secret' } });
    extraHandles.push(protectedApp);

    const endpoints: Array<[string, 'GET' | 'POST']> = [
      ['/api/studio/ollama/models', 'GET'],
      ['/api/studio/simulate', 'POST'],
      ['/api/studio/config/export', 'GET'],
      ['/api/studio/config/import', 'POST'],
    ];
    for (const [path, method] of endpoints) {
      expect((await protectedApp.app.request(path, { method })).status).toBe(401);
    }

    const authorized = await protectedApp.app.request('/api/studio/config/export', {
      headers: { Authorization: 'Bearer studio-secret' },
    });
    expect(authorized.status).toBe(200);
  });
});

describe('studio v1.0: sandboxed dialog simulator', () => {
  it('replays multi-turn scenarios with live knowledge citations but isolated state', async () => {
    const llm = new FakeLLM(['Hi! How can I help?', 'Handmade mugs cost 25 euros.']);
    const app = await boot({ llm });
    extraHandles.push(app);

    const response = await app.app.request('/api/studio/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: ['Hello', 'How much do ceramic mugs cost?'],
        langHint: 'en',
      }),
    });
    expect(response.status).toBe(200);
    const data = (await response.json()) as SimulationResponse;

    expect(data.sessionId).toMatch(/^sim_/u);
    expect(data.turns).toHaveLength(2);
    expect(data.turns[0]?.reply).toBe('Hi! How can I help?');
    expect(data.turns[1]?.reply).toBe('Handmade mugs cost 25 euros.');
    expect(data.turns[0]?.lang).toBe('en');
    expect(data.turns.every((turn) => turn.latencyMs >= 0)).toBe(true);
    expect(data.totalLatencyMs).toBe(
      data.turns.reduce((sum, turn) => sum + turn.latencyMs, 0),
    );

    expect(data.turns[0]?.tools).toEqual([]);
    expect(data.turns[0]?.activeLead).toBeNull();
    expect(data.turns[0]?.citations).toEqual([]);

    const pricing = data.turns[1]?.citations ?? [];
    expect(pricing.length).toBeGreaterThan(0);
    expect(pricing[0]?.source).toBe('faq.md');
    expect(pricing[0]?.heading).toContain('Pricing');
    expect(pricing[0]?.score).toBeGreaterThan(0);

    for (const turn of data.turns) expect(turn.error).toBeUndefined();
    expect(llm.requests).toHaveLength(2);

    // Sandbox isolation: simulator turns never touch the production database.
    expect(tableCount(app, 'sessions')).toBe(0);
    expect(tableCount(app, 'leads')).toBe(0);
    expect(tableCount(app, 'escalations')).toBe(0);
  });

  it('records tool traces and sandboxed lead state without calling CRM sinks', async () => {
    const sinkCalls: string[] = [];
    const sink: LeadSink = {
      id: 'spy',
      name: 'Spy sink',
      isEnabled: () => true,
      sendLeadEvent: async () => {
        sinkCalls.push('lead');
        return { sinkId: 'spy', sinkName: 'Spy sink', ok: true, attempts: 1, durationMs: 1 };
      },
      testConnection: async () => ({ sinkId: 'spy', ok: true, message: 'ok', latencyMs: 1 }),
    };
    const llm = new ToolScriptLLM([
      {
        content: '',
        toolCalls: [
          {
            id: 'call_sim_1',
            name: 'submit_lead',
            argumentsJson: JSON.stringify({
              name: 'Anna',
              phone: '+7 999 123 45 67',
              request_summary: 'Two ceramic mugs for pickup',
            }),
          },
        ],
      },
      { content: 'Your booking is confirmed, Anna.' },
    ]);
    const app = await boot({ llm, dispatcher: new LeadSinkDispatcher([sink]) });
    extraHandles.push(app);

    const response = await app.app.request('/api/studio/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: ['Book me tomorrow, Anna, +7 999 123 45 67'] }),
    });
    expect(response.status).toBe(200);
    const data = (await response.json()) as SimulationResponse;
    expect(data.turns).toHaveLength(1);
    const turn = data.turns[0]!;

    expect(turn.reply).toBe('Your booking is confirmed, Anna.');
    expect(turn.error).toBeUndefined();
    expect(turn.tools).toHaveLength(1);
    expect(turn.tools[0]).toMatchObject({ name: 'submit_lead', status: 'completed' });
    expect(turn.tools[0]?.summary).toContain('lead_');
    expect(turn.activeLead).toMatchObject({
      name: 'Anna',
      status: 'active',
      requestSummary: 'Two ceramic mugs for pickup',
    });
    expect(turn.activeLead?.phoneNormalized).toMatch(/^\+7\d{10}$/u);

    // Dry-run sink: zero CRM traffic, zero production persistence.
    expect(sinkCalls).toEqual([]);
    expect(tableCount(app, 'leads')).toBe(0);
    expect(tableCount(app, 'sessions')).toBe(0);
  });

  it('reports LLM failures without a 500 or production writes', async () => {
    const app = await boot({ llm: new BrokenLLM() });
    extraHandles.push(app);

    const response = await app.app.request('/api/studio/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: ['<script>alert(1)</script>'], langHint: 'en' }),
    });
    expect(response.status).toBe(200);
    const data = (await response.json()) as SimulationResponse;
    expect(data.turns).toHaveLength(1);
    expect(data.turns[0]?.reply).toBe('');
    expect(data.turns[0]?.error).toContain('upstream connection refused');
    expect(data.turns[0]?.tools).toEqual([]);
    expect(tableCount(app, 'sessions')).toBe(0);
  });

  it('rejects malformed or oversized simulation payloads', async () => {
    const cases: Array<{ body: string; status: number }> = [
      { body: 'not json', status: 400 },
      { body: '[]', status: 400 },
      { body: JSON.stringify({ messages: [] }), status: 400 },
      { body: JSON.stringify({ messages: ['   '] }), status: 400 },
      {
        body: JSON.stringify({ messages: Array.from({ length: 11 }, (_, index) => `turn ${index}`) }),
        status: 400,
      },
      { body: JSON.stringify({ messages: ['x'.repeat(4_001)] }), status: 400 },
      { body: JSON.stringify({ messages: ['hi'], langHint: '<script>' }), status: 400 },
      { body: `{"messages":["hi"],"pad":"${'x'.repeat(300_000)}"}`, status: 413 },
    ];

    for (const item of cases) {
      const response = await handle.app.request('/api/studio/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: item.body,
      });
      expect(response.status).toBe(item.status);
    }
  });
});

describe('studio v1.0: config export / import', () => {
  it('exports a sanitized bundle with zero secret values or previews', async () => {
    const app = await boot({
      env: {
        MIA_LLM_API_KEY: 'sk-live-secret-1234',
        MIA_LLM_BASE_URL: 'https://user:pass@llm.example.com/v1',
        TELEGRAM_BOT_TOKEN: '123456:telegram-secret',
        SMTP_PASS: 'smtp-super-secret',
      },
    });
    extraHandles.push(app);

    const response = await app.app.request('/api/studio/config/export');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toContain('mia-config.json');
    const text = await response.text();
    expect(text).not.toContain('sk-live-secret-1234');
    expect(text).not.toContain('telegram-secret');
    expect(text).not.toContain('smtp-super-secret');
    expect(text).not.toContain('••••');

    const bundle = JSON.parse(text) as ExportedConfigBundle;
    expect(bundle.schemaVersion).toBe(1);
    expect(Number.isNaN(Date.parse(bundle.exportedAt))).toBe(false);
    expect(bundle.config.llm.apiKey).toEqual({ configured: true, preview: '' });
    expect(bundle.config.integrations.telegram.botToken).toEqual({
      configured: true,
      preview: '',
    });
    expect(bundle.config.integrations.smtp.pass).toEqual({ configured: true, preview: '' });
    expect(bundle.config).not.toHaveProperty('presets');
    expect(bundle.config).not.toHaveProperty('channels');
    expect(bundle.config.llm.baseUrl).toBe('https://llm.example.com/v1');
    expect(bundle.config.persona.businessName).toBe('MIA Atelier');
    expect(bundle.config.widget.title).toBe('Chat with us');
  });

  it('imports bundles while preserving real secrets and hot-reloading the engine', async () => {
    const llm = new FakeLLM(['Imported persona reply']);
    const app = await boot({
      env: { MIA_LLM_API_KEY: 'sk-keep-me-4321', TELEGRAM_BOT_TOKEN: '999:keep-token' },
      llm,
    });
    extraHandles.push(app);

    const bundle = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      config: {
        llm: {
          provider: 'ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen3:8b',
          temperature: 0.2,
          // A shared template that tries to inject credentials must be ignored.
          apiKey: 'sk-template-attacker',
        },
        persona: { businessName: 'Imported Atelier' },
        widget: { title: 'Imported widget', accentColor: '#123456' },
        validation: { minPhoneDigits: 12 },
        integrations: {
          telegram: { enabled: true, botToken: 'template-token', adminChatIds: ['42'] },
          smtp: { enabled: false, host: 'smtp.example.com', pass: 'template-pass' },
        },
      },
    };

    const response = await app.app.request('/api/studio/config/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    expect(response.status).toBe(200);
    const sanitized = (await response.json()) as StudioSanitizedConfig;
    expect(sanitized.llm.model).toBe('qwen3:8b');
    expect(sanitized.llm.apiKey.configured).toBe(true);
    expect(JSON.stringify(sanitized)).not.toContain('sk-keep-me-4321');

    const config = app.getConfig();
    expect(config.llm.model).toBe('qwen3:8b');
    expect(config.llm.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(config.llm.apiKey).toBe('sk-keep-me-4321');
    expect(config.integrations.telegram?.botToken).toBe('999:keep-token');
    expect(config.integrations.telegram?.enabled).toBe(true);
    expect(config.integrations.telegram?.adminChatIds).toEqual(['42']);
    expect(config.integrations.smtp?.pass ?? '').toBe('');
    expect(config.integrations.smtp?.host).toBe('smtp.example.com');
    expect(config.persona.businessName).toBe('Imported Atelier');
    expect(config.widget.accentColor).toBe('#123456');
    expect(config.validation.minPhoneDigits).toBe(12);

    const persisted = app.storage.getSetting('runtime_config') ?? '';
    expect(persisted).toContain('"model":"qwen3:8b"');
    expect(persisted).toContain('"businessName":"Imported Atelier"');
    expect(persisted).not.toContain('sk-template-attacker');
    expect(persisted).not.toContain('template-token');
    expect(persisted).not.toContain('template-pass');

    // Live reload: the running engine immediately uses the imported persona.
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
      body: JSON.stringify({ message: 'Hello after import' }),
    });
    await chat.text();
    expect(llm.requests[0]?.messages[0]?.content).toContain('Imported Atelier');

    // A bare config patch (no envelope) is accepted too.
    const rawPatch = await app.app.request('/api/studio/config/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ persona: { businessName: 'Raw Patch Atelier' } }),
    });
    expect(rawPatch.status).toBe(200);
    expect(app.getConfig().persona.businessName).toBe('Raw Patch Atelier');
    expect(app.getConfig().llm.apiKey).toBe('sk-keep-me-4321');
  });

  it('rejects unsupported versions, malformed JSON and invalid fields', async () => {
    const cases: Array<{ body: string; status: number }> = [
      { body: 'not json', status: 400 },
      { body: '[]', status: 400 },
      { body: JSON.stringify({ schemaVersion: 2, config: { llm: { model: 'x' } } }), status: 400 },
      { body: JSON.stringify({ config: 'nope' }), status: 400 },
      { body: JSON.stringify({ llm: { temperature: 99 } }), status: 400 },
      { body: JSON.stringify({ llm: { provider: 'skynet' } }), status: 400 },
      { body: JSON.stringify({ allowedOrigins: Array.from({ length: 51 }, () => '*') }), status: 400 },
      { body: `{"pad":"${'x'.repeat(300_000)}"}`, status: 413 },
    ];

    for (const item of cases) {
      const response = await handle.app.request('/api/studio/config/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: item.body,
      });
      expect(response.status).toBe(item.status);
    }

    // Nothing invalid was persisted or applied.
    expect(handle.getConfig().llm.temperature).toBe(0.4);
  });

  it('round-trips an exported bundle into a second instance', async () => {
    const source = await boot({
      env: {
        MIA_BUSINESS_NAME: 'Round Trip Atelier',
        MIA_WIDGET_TITLE: 'Round Trip Chat',
        MIA_LLM_MODEL: 'qwen3:8b',
      },
      buffer: null,
    });
    extraHandles.push(source);

    const exported = await source.app.request('/api/studio/config/export');
    expect(exported.status).toBe(200);
    const bundle = (await exported.json()) as ExportedConfigBundle;

    const target = await boot({ buffer: null });
    extraHandles.push(target);
    expect(target.getConfig().persona.businessName).toBe('MIA Atelier');
    expect(target.getConfig().llm.model).toBe('qwen3.5:4b');

    const imported = await target.app.request('/api/studio/config/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    expect(imported.status).toBe(200);
    expect(target.getConfig().persona.businessName).toBe('Round Trip Atelier');
    expect(target.getConfig().widget.title).toBe('Round Trip Chat');
    expect(target.getConfig().llm.model).toBe('qwen3:8b');

    // Importing the bundle back into the source is a no-op for secrets.
    const reimport = await source.app.request('/api/studio/config/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    expect(reimport.status).toBe(200);
    expect(source.getConfig().persona.businessName).toBe('Round Trip Atelier');
  });
});
