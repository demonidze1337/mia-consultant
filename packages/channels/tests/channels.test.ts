import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bot } from 'grammy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IpRateLimiter,
  KnowledgeBase,
  MiaEngine,
  MiaStorage,
  SessionTokenService,
  SmartMessageBuffer,
  generateSessionId,
} from '@mia/core';
import type {
  BusinessPersonaConfig,
  BufferLimitsConfig,
  LeadSinkEvent,
  LLMClient,
  LLMConnectionTestResult,
  LLMStreamEvent,
  LLMStreamRequest,
  SinkDispatchResult,
  ValidationLimitsConfig,
} from '@mia/core';
import {
  createTelegramBot,
  createUniversalWebhookRouter,
  createWidgetRouter,
  splitMessage,
} from '../src/index.js';
import type { WidgetApiOptions } from '../src/index.js';

const SECRET = 'test-session-secret-1234567890';

const PERSONA: BusinessPersonaConfig = {
  businessName: 'Channel Test Studio',
  businessDescription: 'Testing the widget and channels',
  agentName: 'Mia',
  tone: 'friendly',
  customInstructions: '',
};

const LIMITS: ValidationLimitsConfig = {
  minNameLength: 2,
  minPhoneDigits: 10,
  maxPhoneDigits: 15,
  minRequestLength: 5,
  leadCooldownMs: 0,
  maxDailyEscalations: 3,
};

const BUFFER_LIMITS: BufferLimitsConfig = {
  baseDebounceMs: 5,
  typingExtendMs: 5,
  incompleteExtendMs: 5,
  fastFlushMs: 2,
  maxBatchMessages: 10,
  maxBatchChars: 5_000,
  dailyMessageLimit: 100,
  floodWindowMs: 1_000,
  floodMaxBatches: 50,
  floodMaxMessagesPerBatch: 50,
  banDurationMs: 60_000,
  sessionTtlMs: 60_000,
};

function streamed(content: string): LLMStreamEvent[] {
  return [
    { type: 'delta', text: content },
    { type: 'done', content, toolCalls: [], finishReason: 'stop' },
  ];
}

class ScriptedLLM implements LLMClient {
  readonly requests: LLMStreamRequest[] = [];
  private cursor = 0;

  constructor(private readonly scripts: Array<LLMStreamEvent[] | ((request: LLMStreamRequest) => LLMStreamEvent[])> = []) {}

  async *streamChat(request: LLMStreamRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamEvent> {
    this.requests.push(request);
    const script = this.scripts[this.cursor++] ?? streamed('Scripted reply');
    const events = typeof script === 'function' ? script(request) : script;
    for (const event of events) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      yield event;
    }
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'scripted', latencyMs: 1 };
  }
}

class BlockingFirstLLM implements LLMClient {
  calls = 0;
  private readonly startedResolve: () => void;
  readonly started: Promise<void>;

  constructor() {
    let resolve!: () => void;
    this.started = new Promise<void>((done) => {
      resolve = done;
    });
    this.startedResolve = resolve;
  }

  async *streamChat(_request: LLMStreamRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamEvent> {
    this.calls += 1;
    if (this.calls === 1) {
      yield { type: 'delta', text: 'draft' };
      this.startedResolve();
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      });
      return;
    }
    yield { type: 'delta', text: 'final' };
    yield { type: 'done', content: 'final', toolCalls: [], finishReason: 'stop' };
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'blocking', latencyMs: 1 };
  }
}

let storage: MiaStorage;
let knowledgeDir: string;
let knowledge: KnowledgeBase;
let buffer: SmartMessageBuffer;
let tokenService: SessionTokenService;

function createEngine(llm: LLMClient): MiaEngine {
  return new MiaEngine({
    storage,
    knowledge,
    llm,
    persona: PERSONA,
    validationLimits: LIMITS,
    autoLoadKnowledge: true,
    onError: () => undefined,
  });
}

function createBuffer(): SmartMessageBuffer {
  return new SmartMessageBuffer({
    storage,
    limits: BUFFER_LIMITS,
    onFlush: async () => undefined,
    onError: () => undefined,
  });
}

function makeOptions(engine: MiaEngine, extra: Partial<WidgetApiOptions> = {}): WidgetApiOptions {
  return {
    storage,
    engine,
    buffer,
    tokenService,
    knowledge,
    validationLimits: LIMITS,
    defaultQuickReplies: ['Pricing', 'Booking'],
    ...extra,
  };
}

function jsonRequest(
  router: ReturnType<typeof createWidgetRouter>,
  path: string,
  body: unknown,
  token?: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return router.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

interface SseEvent {
  type: string;
  [key: string]: unknown;
}

function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split('\n\n')) {
    const dataLine = block
      .split('\n')
      .find((line) => line.startsWith('data:'));
    if (!dataLine) continue;
    try {
      events.push(JSON.parse(dataLine.slice(5).trim()) as SseEvent);
    } catch {
      // ignore non-JSON comment frames
    }
  }
  return events;
}

beforeEach(async () => {
  storage = new MiaStorage({ path: ':memory:' });
  knowledgeDir = await mkdtemp(join(tmpdir(), 'mia-channels-kb-'));
  await writeFile(
    join(knowledgeDir, 'faq.md'),
    '# FAQ\n\n## Pricing\n\nVolume discounts are available for orders above ten pieces.\n',
    'utf8',
  );
  knowledge = new KnowledgeBase({ rootDir: knowledgeDir });
  await knowledge.load();
  buffer = createBuffer();
  tokenService = new SessionTokenService({ secret: SECRET });
});

afterEach(async () => {
  buffer.dispose();
  storage.close();
  await rm(knowledgeDir, { recursive: true, force: true });
});

describe('web widget API', () => {
  it('gives two clients behind the same IP separate HMAC sessions and isolated histories', async () => {
    const engine = createEngine(
      new ScriptedLLM([streamed('Hello client A'), streamed('Hello client B')]),
    );
    const router = createWidgetRouter(makeOptions(engine, { trustProxyHeaders: true }));
    const headers = { 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' };

    const responseA = await jsonRequest(router, '/api/widget/session', { lang: 'en' }, undefined, headers);
    const responseB = await jsonRequest(router, '/api/widget/session', { lang: 'en' }, undefined, headers);
    const sessionA = (await responseA.json()) as { sessionToken: string; sessionId: string };
    const sessionB = (await responseB.json()) as { sessionToken: string; sessionId: string };

    expect(sessionA.sessionId).not.toBe(sessionB.sessionId);
    expect(sessionA.sessionToken).not.toBe(sessionB.sessionToken);

    const chat = await jsonRequest(
      router,
      '/api/widget/chat',
      { message: 'Hello from client A' },
      sessionA.sessionToken,
      headers,
    );
    expect(chat.status).toBe(200);
    const events = parseSse(await chat.text());
    const done = events.find((event) => event.type === 'done');
    expect(done?.['reply']).toBe('Hello client A');

    const historyA = await router.request('/api/widget/history', {
      headers: { Authorization: `Bearer ${sessionA.sessionToken}` },
    });
    const historyAData = (await historyA.json()) as { messages: Array<{ role: string }> };
    expect(historyAData.messages.map((message) => message.role)).toEqual(['user', 'assistant']);

    const historyB = await router.request('/api/widget/history', {
      headers: { 'X-MIA-Session': sessionB.sessionToken },
    });
    const historyBData = (await historyB.json()) as { messages: unknown[] };
    expect(historyBData.messages).toHaveLength(0);
  });

  it('restores a session from a valid token and returns its active lead', async () => {
    const engine = createEngine(new ScriptedLLM());
    const router = createWidgetRouter(makeOptions(engine));
    const first = await jsonRequest(router, '/api/widget/session', { lang: 'ru' });
    const session = (await first.json()) as { sessionToken: string; sessionId: string; lang: string };
    expect(session.lang).toBe('ru');

    const lead = storage.createLead({
      sessionId: session.sessionId,
      channel: 'web',
      name: 'Anna',
      phoneNormalized: '+79991234567',
      phoneRaw: '+7 999 123 45 67',
      requestSummary: 'Ceramic mug',
      lang: 'ru',
    });

    const restored = await jsonRequest(router, '/api/widget/session', {
      sessionToken: session.sessionToken,
      lang: 'ru',
    });
    const restoredData = (await restored.json()) as {
      sessionToken: string;
      sessionId: string;
      activeLead: { id: string } | null;
      quickReplies: string[];
    };
    expect(restoredData.sessionId).toBe(session.sessionId);
    expect(restoredData.activeLead?.id).toBe(lead.id);
    expect(restoredData.quickReplies).toEqual(['Pricing', 'Booking']);

    const garbage = await jsonRequest(router, '/api/widget/session', {
      sessionToken: 'not-a-token',
      lang: 'en',
    });
    const garbageData = (await garbage.json()) as { sessionId: string };
    expect(garbageData.sessionId).not.toBe(session.sessionId);
  });

  it('rejects missing/expired tokens with 401', async () => {
    const shortLived = new SessionTokenService({ secret: SECRET, ttlSeconds: 10 });
    const engine = createEngine(new ScriptedLLM());
    const router = createWidgetRouter(makeOptions(engine, { tokenService: shortLived }));

    const sid = generateSessionId();
    storage.getOrCreateSession({ sessionId: sid, channel: 'web' });
    const expired = shortLived.issue(sid, 'web', Date.now() - 60_000);

    expect((await router.request('/api/widget/history')).status).toBe(401);
    expect(
      (
        await router.request('/api/widget/history', {
          headers: { Authorization: `Bearer ${expired}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await router.request('/api/widget/history', {
          headers: { Authorization: 'Bearer malformed.token' },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await jsonRequest(router, '/api/widget/chat', { message: 'hello' })
      ).status,
    ).toBe(401);
    expect(
      (
        await jsonRequest(router, '/api/widget/typing', { typing: true })
      ).status,
    ).toBe(401);
  });

  it('enforces the CORS origin allowlist and handles preflight', async () => {
    const engine = createEngine(new ScriptedLLM());
    const router = createWidgetRouter(
      makeOptions(engine, {
        allowedOrigins: ['https://good.test', 'https://*.example.com'],
      }),
    );

    const evil = await jsonRequest(router, '/api/widget/session', {}, undefined, {
      Origin: 'https://evil.test',
    });
    expect(evil.status).toBe(403);

    const good = await jsonRequest(router, '/api/widget/session', {}, undefined, {
      Origin: 'https://good.test',
    });
    expect(good.status).toBe(200);
    expect(good.headers.get('access-control-allow-origin')).toBe('https://good.test');

    const wildcard = await jsonRequest(router, '/api/widget/session', {}, undefined, {
      Origin: 'https://app.example.com',
    });
    expect(wildcard.status).toBe(200);
    expect(wildcard.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const apex = await jsonRequest(router, '/api/widget/session', {}, undefined, {
      Origin: 'https://example.com',
    });
    expect(apex.status).toBe(403);

    const preflight = await router.request('/api/widget/session', {
      method: 'OPTIONS',
      headers: { Origin: 'https://good.test' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');

    const blockedPreflight = await router.request('/api/widget/session', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.test' },
    });
    expect(blockedPreflight.status).toBe(403);
  });

  it('throttles chat by IP with 429 + Retry-After without merging sessions', async () => {
    const engine = createEngine(new ScriptedLLM([streamed('one'), streamed('two')]));
    const router = createWidgetRouter(
      makeOptions(engine, { rateLimiter: new IpRateLimiter(1, 60_000) }),
    );
    const sessionResponse = await jsonRequest(router, '/api/widget/session', {});
    const session = (await sessionResponse.json()) as { sessionToken: string };

    const first = await jsonRequest(router, '/api/widget/chat', { message: 'first' }, session.sessionToken);
    expect(first.status).toBe(200);
    await first.text();

    const second = await jsonRequest(router, '/api/widget/chat', { message: 'second' }, session.sessionToken);
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeTruthy();
    const body = (await second.json()) as { error: string; message: string };
    expect(body.error).toBe('rate_limited');
    expect(body.message.length).toBeGreaterThan(0);
  });

  it('streams SSE and supersedes an in-flight turn so only the merged answer completes', async () => {
    const llm = new BlockingFirstLLM();
    const engine = createEngine(llm);
    const router = createWidgetRouter(makeOptions(engine));
    const sessionResponse = await jsonRequest(router, '/api/widget/session', {});
    const session = (await sessionResponse.json()) as { sessionToken: string };

    const firstResponse = await jsonRequest(
      router,
      '/api/widget/chat',
      { message: 'First question?' },
      session.sessionToken,
    );
    expect(firstResponse.status).toBe(200);
    const firstText = firstResponse.text();

    await llm.started;

    const secondResponse = await jsonRequest(
      router,
      '/api/widget/chat',
      { message: 'Second question?' },
      session.sessionToken,
    );
    expect(secondResponse.status).toBe(200);
    const secondText = secondResponse.text();

    const [firstSse, secondSse] = await Promise.all([firstText, secondText]);
    expect(firstSse).toContain('superseded');
    expect(parseSse(firstSse).some((event) => event.type === 'superseded')).toBe(true);

    const secondEvents = parseSse(secondSse);
    const done = secondEvents.find((event) => event.type === 'done');
    expect(done?.['reply']).toBe('final');
    expect(secondEvents.some((event) => event.type === 'superseded')).toBe(false);
    expect(llm.calls).toBe(2);
  });

  it('validates and dispatches interactive lead actions through the native tools', async () => {
    const engine = createEngine(new ScriptedLLM());
    const sinkCalls: LeadSinkEvent[] = [];
    const onLeadEvent = async (event: LeadSinkEvent): Promise<SinkDispatchResult[]> => {
      sinkCalls.push(event);
      return [
        { sinkId: 'test', sinkName: 'Test', ok: true, externalId: `ext-${sinkCalls.length}`, attempts: 1, durationMs: 1 },
      ];
    };
    const router = createWidgetRouter(makeOptions(engine, { onLeadEvent }));
    const sessionResponse = await jsonRequest(router, '/api/widget/session', {});
    const session = (await sessionResponse.json()) as { sessionToken: string };

    const invalid = await jsonRequest(
      router,
      '/api/widget/lead-action',
      {
        action: 'submit_lead',
        name: 'Anna',
        phone: '+7abc1234567',
        request_summary: 'Ceramic mug',
      },
      session.sessionToken,
    );
    const invalidData = (await invalid.json()) as {
      ok: boolean;
      result: { ok: boolean; field?: string; reason?: string };
    };
    expect(invalid.status).toBe(200);
    expect(invalidData.ok).toBe(false);
    expect(invalidData.result.field).toBe('phone');
    expect(storage.getActiveLead(session.sessionId)).toBeNull();
    expect(sinkCalls).toHaveLength(0);

    const valid = await jsonRequest(
      router,
      '/api/widget/lead-action',
      {
        action: 'submit_lead',
        name: 'Anna',
        phone: '+7 (999) 123-45-67',
        request_summary: 'Ceramic mug set',
        preferred_time: 'Saturday',
      },
      session.sessionToken,
    );
    const validData = (await valid.json()) as {
      ok: boolean;
      card?: { type: string; lead?: { id: string } };
      activeLead: { id: string; phoneNormalized: string } | null;
    };
    expect(validData.ok).toBe(true);
    expect(validData.card?.type).toBe('lead_summary');
    expect(validData.activeLead?.phoneNormalized).toBe('+79991234567');
    expect(storage.getActiveLead(session.sessionId)?.id).toBe(validData.activeLead?.id);
    expect(sinkCalls).toHaveLength(1);
    expect(sinkCalls[0]?.eventType).toBe('lead_created');

    const cancelled = await jsonRequest(
      router,
      '/api/widget/lead-action',
      { action: 'cancel_lead' },
      session.sessionToken,
    );
    const cancelledData = (await cancelled.json()) as { ok: boolean; activeLead: unknown };
    expect(cancelledData.ok).toBe(true);
    expect(cancelledData.activeLead).toBeNull();
    expect(sinkCalls.map((event) => event.eventType)).toEqual(['lead_created', 'lead_cancelled']);

    const escalated = await jsonRequest(
      router,
      '/api/widget/lead-action',
      { action: 'escalate', reason: 'Needs a human specialist', contact: '+79991234567' },
      session.sessionToken,
    );
    const escalatedData = (await escalated.json()) as {
      ok: boolean;
      card?: { type: string };
    };
    expect(escalatedData.ok).toBe(true);
    expect(escalatedData.card?.type).toBe('escalation_form');
    expect(sinkCalls.map((event) => event.eventType)).toEqual([
      'lead_created',
      'lead_cancelled',
      'escalation_requested',
    ]);
  });

  it('validates typing payloads and returns buffer state', async () => {
    const engine = createEngine(new ScriptedLLM());
    const router = createWidgetRouter(makeOptions(engine));
    const sessionResponse = await jsonRequest(router, '/api/widget/session', {});
    const session = (await sessionResponse.json()) as { sessionToken: string };

    const ok = await jsonRequest(router, '/api/widget/typing', { typing: true }, session.sessionToken);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { ok: boolean; scheduled: boolean };
    expect(body.ok).toBe(true);
    expect(body.scheduled).toBe(false);

    const invalid = await jsonRequest(
      router,
      '/api/widget/typing',
      { typing: 'yes' },
      session.sessionToken,
    );
    expect(invalid.status).toBe(400);
  });

  it('localizes banned/daily-limit responses (banned branch)', async () => {
    const engine = createEngine(new ScriptedLLM());
    const router = createWidgetRouter(makeOptions(engine));
    const sessionResponse = await jsonRequest(router, '/api/widget/session', { lang: 'de' });
    const session = (await sessionResponse.json()) as { sessionToken: string; sessionId: string };

    storage.setSessionBan(session.sessionId, new Date(Date.now() + 60_000).toISOString());
    const banned = await jsonRequest(
      router,
      '/api/widget/chat',
      { message: 'hello' },
      session.sessionToken,
    );
    expect(banned.status).toBe(403);
    const body = (await banned.json()) as { error: string; message: string };
    expect(body.error).toBe('banned');
    expect(body.message).toContain('Minuten');
  });
});

describe('universal webhook channel', () => {
  function signedHeaders(body: string, timestamp: number, secret = 'whsec_test'): Record<string, string> {
    const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex');
    return {
      'Content-Type': 'application/json',
      'X-MIA-Timestamp': String(timestamp),
      'X-MIA-Signature': `sha256=${signature}`,
    };
  }

  it('verifies HMAC, rejects replay/tamper and persists sessions by externalUserId', async () => {
    const engine = createEngine(new ScriptedLLM([streamed('Webhook reply'), streamed('Second reply')]));
    const router = createUniversalWebhookRouter({ storage, engine, secret: 'whsec_test', maxSkewSeconds: 300 });

    const body = JSON.stringify({ externalUserId: 'crm-user-1', text: 'Hello from CRM', langHint: 'en' });
    const timestamp = Date.now();
    const first = await router.request('/api/channels/webhook', {
      method: 'POST',
      headers: signedHeaders(body, timestamp),
      body,
    });
    expect(first.status).toBe(200);
    const firstData = (await first.json()) as { ok: boolean; sessionId: string; reply: string; channel: string };
    expect(firstData.ok).toBe(true);
    expect(firstData.reply).toBe('Webhook reply');
    expect(firstData.channel).toBe('webhook');

    const session = storage.getSession(firstData.sessionId);
    expect(session?.externalUserId).toBe('crm-user-1');
    expect(session?.channel).toBe('webhook');

    const body2 = JSON.stringify({ externalUserId: 'crm-user-1', text: 'Second message', langHint: 'en' });
    const second = await router.request('/api/channels/webhook', {
      method: 'POST',
      headers: signedHeaders(body2, Date.now()),
      body: body2,
    });
    expect(second.status).toBe(200);
    const secondData = (await second.json()) as { sessionId: string; reply: string };
    expect(secondData.sessionId).toBe(firstData.sessionId);
    expect(secondData.reply).toBe('Second reply');

    const missing = await router.request('/api/channels/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(missing.status).toBe(401);

    const oldTimestamp = Date.now() - 10 * 60_000;
    const replayed = await router.request('/api/channels/webhook', {
      method: 'POST',
      headers: signedHeaders(body, oldTimestamp),
      body,
    });
    expect(replayed.status).toBe(401);

    const tamperedBody = JSON.stringify({ externalUserId: 'crm-user-1', text: 'Tampered' });
    const tampered = await router.request('/api/channels/webhook', {
      method: 'POST',
      headers: signedHeaders(body, Date.now()),
      body: tamperedBody,
    });
    expect(tampered.status).toBe(401);
  });

  it('validates the inbound payload and supports unsigned mode', async () => {
    const engine = createEngine(new ScriptedLLM([streamed('Unsigned reply')]));
    const unsignedRouter = createUniversalWebhookRouter({ storage, engine });

    const invalid = await unsignedRouter.request('/api/channels/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalUserId: 'user', text: '   ' }),
    });
    expect(invalid.status).toBe(400);

    const body = JSON.stringify({ externalUserId: 'user-2', text: 'Hello unsigned' });
    const ok = await unsignedRouter.request('/api/channels/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(ok.status).toBe(200);
    const data = (await ok.json()) as { ok: boolean; reply: string };
    expect(data.ok).toBe(true);
    expect(data.reply).toBe('Unsigned reply');

    const signedRouter = createUniversalWebhookRouter({ storage, engine, secret: 'secret' });
    const invalidSignature = await signedRouter.request('/api/channels/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MIA-Timestamp': String(Date.now()) },
      body,
    });
    expect(invalidSignature.status).toBe(401);
  });
});

describe('telegram channel', () => {
  interface ApiCall {
    method: string;
    payload: Record<string, unknown>;
  }

  function createTestBot(): { bot: Bot; calls: ApiCall[] } {
    const bot = new Bot('123:TEST', {
      botInfo: {
        id: 1,
        is_bot: true,
        first_name: 'MIA',
        username: 'mia_test_bot',
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      },
      client: { apiRoot: 'http://localhost:1' },
    });
    const calls: ApiCall[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      const result =
        method === 'sendMessage'
          ? { message_id: calls.length, date: 0, chat: { id: 1, type: 'private' }, text: String(payload.text ?? '') }
          : true;
      return { ok: true, result } as never;
    });
    return { bot, calls };
  }

  let updateId = 1;

  function update(text: string, userId = 1): { update_id: number; message: Record<string, unknown> } {
    const command = text.startsWith('/') ? text.split(/\s+/u)[0]! : null;
    return {
      update_id: updateId++,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1_000),
        chat: { id: userId, type: 'private', first_name: 'User' },
        from: { id: userId, is_bot: false, first_name: 'User', language_code: 'en' },
        text,
        ...(command
          ? { entities: [{ type: 'bot_command', offset: 0, length: command.length }] }
          : {}),
      },
    };
  }

  it('returns null when the token is blank', () => {
    expect(
      createTelegramBot({ token: '', storage, engine: createEngine(new ScriptedLLM()), buffer, knowledge }),
    ).toBeNull();
    expect(
      createTelegramBot({ token: '   ', storage, engine: createEngine(new ScriptedLLM()), buffer, knowledge }),
    ).toBeNull();
  });

  it('greets, routes text through the engine and sends typing actions', async () => {
    const { bot, calls } = createTestBot();
    const llm = new ScriptedLLM([streamed('Assistant reply')]);
    const engine = createEngine(llm);
    const telegram = createTelegramBot({ token: '123:TEST', storage, engine, buffer, knowledge }, { bot });
    expect(telegram).toBe(bot);

    await bot.handleUpdate(update('/start') as never);
    expect(calls.some((call) => call.method === 'sendMessage')).toBe(true);
    expect(String(calls.at(-1)?.payload['text'])).toContain('MIA');

    await bot.handleUpdate(update('Hello there') as never);
    const typingCall = calls.find((call) => call.method === 'sendChatAction');
    expect(typingCall?.payload['action']).toBe('typing');
    expect(String(calls.at(-1)?.payload['text'])).toBe('Assistant reply');
    expect(llm.requests).toHaveLength(1);
  });

  it('restricts /update to admins and reports hot-reload stats', async () => {
    const { bot, calls } = createTestBot();
    const engine = createEngine(new ScriptedLLM());
    const hotReload = vi.spyOn(knowledge, 'hotReload');
    createTelegramBot(
      { token: '123:TEST', storage, engine, buffer, knowledge, adminUserIds: [1] },
      { bot },
    );

    await bot.handleUpdate(update('/update', 2) as never);
    expect(String(calls.at(-1)?.payload['text'])).toContain('administrators');
    expect(hotReload).not.toHaveBeenCalled();

    await bot.handleUpdate(update('/update', 1) as never);
    expect(hotReload).toHaveBeenCalledTimes(1);
    const text = String(calls.at(-1)?.payload['text']);
    expect(text).toContain('1 file');
    expect(text).toContain('1 chunk');
  });

  it('cancels an active lead and notifies the owner', async () => {
    const { bot, calls } = createTestBot();
    const engine = createEngine(new ScriptedLLM());
    const events: LeadSinkEvent[] = [];
    const chatId = 77;
    const sessionId = `telegram_${chatId}`;
    storage.getOrCreateSession({
      sessionId,
      channel: 'telegram',
      externalUserId: String(chatId),
      lang: 'en',
    });
    const lead = storage.createLead({
      sessionId,
      channel: 'telegram',
      name: 'Anna',
      phoneNormalized: '+79991234567',
      phoneRaw: '+7 999 123 45 67',
      requestSummary: 'Ceramic mug',
      lang: 'en',
    });

    createTelegramBot(
      { token: '123:TEST', storage, engine, buffer, knowledge },
      {
        bot,
        onLeadEvent: async (event) => {
          events.push(event);
          return [];
        },
      },
    );

    await bot.handleUpdate(update('/cancel', chatId) as never);
    expect(storage.getLead(lead.id)?.status).toBe('cancelled');
    expect(events).toHaveLength(1);
    expect(events[0]?.eventType).toBe('lead_cancelled');
    expect(String(calls.at(-1)?.payload['text'])).toContain('cancelled');

    await bot.handleUpdate(update('/cancel', chatId) as never);
    expect(String(calls.at(-1)?.payload['text'])).toContain('no active request');
  });

  it('splits long replies safely on line and word boundaries', () => {
    const longLine = 'word '.repeat(2_000).trim();
    const chunks = splitMessage(`Header\n${longLine}\nFooter`, 4_096);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4_096);
    expect(chunks[0]).toBe('Header');
    expect(chunks.join('\n')).toContain('Footer');
    expect(splitMessage('')).toEqual([]);
    const emoji = splitMessage('🙂'.repeat(5_000), 4_096);
    for (const chunk of emoji) expect(chunk).not.toMatch(/^[\uD800-\uDBFF]$/u);
  });
});
