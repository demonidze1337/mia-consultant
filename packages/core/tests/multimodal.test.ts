import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KnowledgeBase,
  LLMHttpError,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MiaEngine,
  MiaStorage,
  OpenAICompatibleLLMClient,
  SttClient,
  SttError,
  validateAudioUpload,
  validateImageAttachments,
} from '../src/index.js';
import type {
  BusinessPersonaConfig,
  ChatAttachment,
  EngineStreamEvent,
  LLMClient,
  LLMConfig,
  LLMConnectionTestResult,
  LLMStreamEvent,
  LLMStreamRequest,
  SttConfig,
  ValidationLimitsConfig,
} from '../src/index.js';

/* -------------------------------------------------------------------------------------------------
 * Fixtures & helpers
 * ------------------------------------------------------------------------------------------------ */

const PERSONA: BusinessPersonaConfig = {
  businessName: 'Test Atelier',
  businessDescription: 'Handmade ceramics',
  agentName: 'Mia',
  tone: 'friendly',
  customInstructions: '',
};

const LIMITS: ValidationLimitsConfig = {
  minNameLength: 2,
  minPhoneDigits: 10,
  maxPhoneDigits: 15,
  minRequestLength: 5,
  leadCooldownMs: 60_000,
  maxDailyEscalations: 3,
};

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]);
const GIF_BYTES = Uint8Array.from([...Buffer.from('GIF89a'), 0x01, 0x02, 0x03]);
const WEBP_BYTES = Uint8Array.from([...Buffer.from('RIFF'), 0x04, 0x00, 0x00, 0x00, ...Buffer.from('WEBP'), 0x01]);

function toDataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

function pngAttachment(overrides: Partial<ChatAttachment> = {}): ChatAttachment {
  const bytes = PNG_BYTES;
  return {
    kind: 'image',
    mimeType: 'image/png',
    dataUrl: toDataUrl('image/png', bytes),
    name: 'photo.png',
    sizeBytes: bytes.byteLength,
    ...overrides,
  };
}

function sttConfig(overrides: Partial<SttConfig> = {}): SttConfig {
  return {
    enabled: true,
    provider: 'openai_compat',
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'whisper-1',
    timeoutMs: 5_000,
    maxAudioBytes: 1024 * 1024,
    ...overrides,
  };
}

interface MockServer {
  port: number;
  close: () => Promise<void>;
}

const openServers: MockServer[] = [];

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void,
): Promise<MockServer> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Mock server did not bind to a TCP port.');
  const mock: MockServer = {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  openServers.push(mock);
  return mock;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
});

/* -------------------------------------------------------------------------------------------------
 * STT
 * ------------------------------------------------------------------------------------------------ */

describe('SttClient', () => {
  it('posts multipart audio to an OpenAI-compatible /audio/transcriptions endpoint', async () => {
    let seenUrl = '';
    let seenAuth = '';
    let seenBody = '';
    const mock = await startMockServer((req, res, body) => {
      seenUrl = req.url ?? '';
      seenAuth = String(req.headers.authorization ?? '');
      seenBody = body.toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '  Hello world  ', language: 'en' }));
    });

    const client = new SttClient(
      sttConfig({
        baseUrl: `http://127.0.0.1:${mock.port}/v1`,
        apiKey: 'sk-test-secret',
      }),
    );

    const result = await client.transcribe({
      audio: new TextEncoder().encode('fake-webm-audio'),
      mimeType: 'audio/webm;codecs=opus',
      filename: '../../etc/voice.webm',
      language: 'de',
    });

    expect(seenUrl).toBe('/v1/audio/transcriptions');
    expect(seenAuth).toBe('Bearer sk-test-secret');
    expect(seenBody).toContain('name="file"; filename="voice.webm"');
    expect(seenBody).toContain('name="model"');
    expect(seenBody).toContain('whisper-1');
    expect(seenBody).toContain('name="response_format"');
    expect(seenBody).toContain('name="language"');
    expect(seenBody).toContain('de');
    expect(result.text).toBe('Hello world');
    expect(result.lang).toBe('de');
    expect(result.provider).toBe('openai_compat');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('uses the native whisper.cpp /inference contract without a model field', async () => {
    let seenUrl = '';
    let seenBody = '';
    const mock = await startMockServer((req, res, body) => {
      seenUrl = req.url ?? '';
      seenBody = body.toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'Привет мир' }));
    });

    const client = new SttClient(
      sttConfig({
        provider: 'whisper_local',
        baseUrl: `http://127.0.0.1:${mock.port}/inference`,
      }),
    );

    const result = await client.transcribe({
      audio: new TextEncoder().encode('fake-wav-audio'),
      mimeType: 'audio/wav',
      filename: 'note.wav',
    });

    expect(seenUrl).toBe('/inference');
    expect(seenBody).toContain('name="response_format"');
    expect(seenBody).not.toContain('name="model"');
    expect(result.text).toBe('Привет мир');
    expect(result.provider).toBe('whisper_local');
  });

  it('does not duplicate /audio/transcriptions when the base URL already includes it', async () => {
    let seenUrl = '';
    const mock = await startMockServer((req, res) => {
      seenUrl = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'ok' }));
    });

    const client = new SttClient(
      sttConfig({
        baseUrl: `http://127.0.0.1:${mock.port}/v1/audio/transcriptions`,
      }),
    );

    await client.transcribe({ audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/mpeg' });
    expect(seenUrl).toBe('/v1/audio/transcriptions');
  });

  it('accepts plain-text transcript responses from simple local servers', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('  plain transcript  ');
    });
    const client = new SttClient(sttConfig({ baseUrl: `http://127.0.0.1:${mock.port}/v1` }));

    const result = await client.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/ogg' });
    expect(result.text).toBe('plain transcript');
  });

  it('rejects empty, unknown-MIME and oversized audio before any network call', async () => {
    expect(validateAudioUpload(new Uint8Array(), 'audio/webm', 100)).toMatchObject({ ok: false });
    expect(validateAudioUpload(new Uint8Array([1]), 'audio/midi', 100)).toMatchObject({ ok: false });
    expect(validateAudioUpload(new Uint8Array(101), 'audio/webm', 100)).toMatchObject({ ok: false });

    const client = new SttClient(sttConfig({ maxAudioBytes: 2 }));
    await expect(client.transcribe({ audio: new Uint8Array(3), mimeType: 'audio/webm' })).rejects.toMatchObject({
      name: 'SttError',
      code: 'invalid_audio',
    });
    await expect(client.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/midi' })).rejects.toMatchObject({
      code: 'invalid_audio',
    });
  });

  it('times out with a clean message and never leaks the API key', async () => {
    const mock = await startMockServer(() => {
      // Never respond: the client must abort via its own timeout.
    });
    const client = new SttClient(
      sttConfig({
        baseUrl: `http://127.0.0.1:${mock.port}/v1`,
        apiKey: 'sk-super-secret',
        timeoutMs: 40,
      }),
    );

    try {
      await client.transcribe({ audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm' });
      throw new Error('Expected transcribe() to time out.');
    } catch (error) {
      expect(error).toBeInstanceOf(SttError);
      const sttError = error as SttError;
      expect(sttError.code).toBe('timeout');
      expect(sttError.retryable).toBe(true);
      expect(sttError.message).not.toContain('sk-super-secret');
    }
  });

  it('redacts the API key from provider error bodies', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('invalid key sk-super-secret');
    });
    const client = new SttClient(
      sttConfig({ baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiKey: 'sk-super-secret' }),
    );

    await expect(
      client.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/webm' }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(SttError);
      const sttError = error as SttError;
      expect(sttError.code).toBe('http_error');
      expect(sttError.status).toBe(401);
      expect(sttError.message).not.toContain('sk-super-secret');
      expect(sttError.message).toContain('***');
      return true;
    });
  });

  it('testConnection() probes /models for OpenAI-compatible servers', async () => {
    let seenPath = '';
    const mock = await startMockServer((req, res) => {
      seenPath = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });
    const client = new SttClient(sttConfig({ baseUrl: `http://127.0.0.1:${mock.port}/v1` }));

    const result = await client.testConnection();
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(seenPath).toBe('/v1/models');
  });

  it('testConnection() treats native whisper.cpp 4xx replies as reachable', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('Method Not Allowed');
    });
    const client = new SttClient(
      sttConfig({ provider: 'whisper_local', baseUrl: `http://127.0.0.1:${mock.port}/inference` }),
    );

    const result = await client.testConnection();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('405');
  });

  it('testConnection() reports unreachable endpoints without leaking secrets', async () => {
    const mock = await startMockServer((_req, res) => res.end());
    const port = mock.port;
    await mock.close();
    openServers.splice(openServers.indexOf(mock), 1);

    const client = new SttClient(
      sttConfig({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-hidden',
        timeoutMs: 500,
      }),
    );

    const result = await client.testConnection();
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain('sk-hidden');
  });

  it('updateConfig() swaps the live endpoint and getConfig() returns a defensive copy', async () => {
    const client = new SttClient(sttConfig({ baseUrl: 'http://127.0.0.1:1/v1' }));
    const snapshot = client.getConfig();
    snapshot.baseUrl = 'http://evil.invalid';
    expect(client.getConfig().baseUrl).toBe('http://127.0.0.1:1/v1');

    client.updateConfig(sttConfig({ baseUrl: 'http://127.0.0.1:2/v1', model: 'whisper-large' }));
    expect(client.getConfig()).toMatchObject({ baseUrl: 'http://127.0.0.1:2/v1', model: 'whisper-large' });
  });
});

/* -------------------------------------------------------------------------------------------------
 * Attachment validation
 * ------------------------------------------------------------------------------------------------ */

describe('validateImageAttachments', () => {
  it('accepts valid PNG, JPEG, WebP and GIF data URLs', () => {
    const cases: Array<[string, Uint8Array]> = [
      ['image/jpeg', JPEG_BYTES],
      ['image/png', PNG_BYTES],
      ['image/webp', WEBP_BYTES],
      ['image/gif', GIF_BYTES],
    ];

    for (const [mimeType, bytes] of cases) {
      const result = validateImageAttachments([
        { kind: 'image', mimeType, dataUrl: toDataUrl(mimeType, bytes) },
      ]);
      expect(result.ok, mimeType).toBe(true);
      if (!result.ok) continue;
      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.mimeType).toBe(mimeType);
      expect(result.items[0]!.sizeBytes).toBe(bytes.byteLength);
      expect(result.items[0]!.kind).toBe('image');
    }
  });

  it('recomputes sizeBytes and strips control characters from names', () => {
    const result = validateImageAttachments([
      pngAttachment({ sizeBytes: 999_999, name: `  my\u0000photo\u001f.png  ` }),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items[0]!.sizeBytes).toBe(PNG_BYTES.byteLength);
    expect(result.items[0]!.name).toBe('myphoto.png');
  });

  it('treats missing attachments as an empty list', () => {
    expect(validateImageAttachments(undefined)).toEqual({ ok: true, items: [] });
    expect(validateImageAttachments(null)).toEqual({ ok: true, items: [] });
  });

  it('rejects image/svg+xml and non-data-URL sources', () => {
    const svg = Buffer.from('<svg onload="alert(1)"></svg>').toString('base64');
    expect(
      validateImageAttachments([
        { kind: 'image', mimeType: 'image/svg+xml', dataUrl: `data:image/svg+xml;base64,${svg}` },
      ]),
    ).toMatchObject({ ok: false });

    expect(
      validateImageAttachments([{ kind: 'image', mimeType: 'image/png', dataUrl: 'http://evil.test/a.png' }]),
    ).toMatchObject({ ok: false });
    expect(
      validateImageAttachments([{ kind: 'image', mimeType: 'image/png', dataUrl: 'javascript:alert(1)' }]),
    ).toMatchObject({ ok: false });
  });

  it('rejects MIME mismatches, invalid base64 and spoofed magic bytes', () => {
    expect(
      validateImageAttachments([pngAttachment({ dataUrl: toDataUrl('image/jpeg', JPEG_BYTES) })]),
    ).toMatchObject({ ok: false });

    expect(
      validateImageAttachments([
        { kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,!!!!' },
      ]),
    ).toMatchObject({ ok: false });

    expect(
      validateImageAttachments([
        {
          kind: 'image',
          mimeType: 'image/png',
          dataUrl: `data:image/png;base64,${Buffer.from('<html>not an image</html>').toString('base64')}`,
        },
      ]),
    ).toMatchObject({ ok: false });
  });

  it('rejects more than three images', () => {
    const four = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, () => pngAttachment());
    expect(validateImageAttachments(four)).toMatchObject({
      ok: false,
      error: expect.stringContaining('Maximum: 3'),
    });
  });

  it('rejects decoded payloads above 4 MB', () => {
    const oversized = new Uint8Array(MAX_IMAGE_ATTACHMENT_BYTES + 1);
    oversized.set(PNG_BYTES, 0);
    const result = validateImageAttachments([
      { kind: 'image', mimeType: 'image/png', dataUrl: toDataUrl('image/png', oversized) },
    ]);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('exceeds') });
  });

  it('rejects non-objects and wrong kinds', () => {
    expect(validateImageAttachments('nope')).toMatchObject({ ok: false });
    expect(validateImageAttachments([null])).toMatchObject({ ok: false });
    expect(validateImageAttachments([{ kind: 'file', mimeType: 'image/png', dataUrl: 'data:,' }])).toMatchObject({
      ok: false,
    });
  });
});

/* -------------------------------------------------------------------------------------------------
 * LLM multimodal serialization
 * ------------------------------------------------------------------------------------------------ */

function sseResponse(content: string): Response {
  const payload = JSON.stringify({
    choices: [{ delta: { content }, finish_reason: 'stop' }],
  });
  return new Response(`data: ${payload}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

interface CapturedRequest {
  url: string;
  body: {
    messages?: Array<{ role: string; content: unknown }>;
    [key: string]: unknown;
  };
}

function createCapturingFetch(reply = 'ok'): { fetchFn: typeof fetch; captured: CapturedRequest[] } {
  const captured: CapturedRequest[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
    return sseResponse(reply);
  }) as typeof fetch;
  return { fetchFn, captured };
}

describe('OpenAICompatibleLLMClient multimodal serialization', () => {
  it('serializes user attachments as an OpenAI image_url content array', async () => {
    const { fetchFn, captured } = createCapturingFetch('I see a mug.');
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'http://mock.local/v1',
      model: 'vision-model',
      fetchFn,
    });

    const events: LLMStreamEvent[] = [];
    for await (const event of client.streamChat({
      messages: [
        { role: 'system', content: 'system prompt' },
        {
          role: 'user',
          content: '',
          attachments: [pngAttachment(), { ...pngAttachment({ mimeType: 'image/gif' }), dataUrl: toDataUrl('image/gif', GIF_BYTES) }],
        },
      ],
    })) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({ type: 'done', content: 'I see a mug.' });
    const user = captured[0]!.body.messages![1]!;
    expect(Array.isArray(user.content)).toBe(true);
    const parts = user.content as Array<Record<string, unknown>>;
    expect(parts[0]).toEqual({ type: 'text', text: 'Please analyze the attached image(s).' });
    expect(parts[1]).toEqual({ type: 'image_url', image_url: { url: pngAttachment().dataUrl } });
    expect(parts[2]).toMatchObject({ type: 'image_url' });
    expect(captured[0]!.url).toBe('http://mock.local/v1/chat/completions');
  });

  it('keeps plain string content when no attachments are present (backward compatible)', async () => {
    const { fetchFn, captured } = createCapturingFetch('plain');
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'http://mock.local/v1',
      model: 'text-model',
      fetchFn,
    });

    for await (const _event of client.streamChat({
      messages: [{ role: 'user', content: 'Hello there' }],
    })) {
      // Drain the stream.
    }

    expect(captured[0]!.body.messages![0]).toEqual({ role: 'user', content: 'Hello there' });
  });

  it('exposes supportsVision through getConfig()', () => {
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'http://mock.local/v1',
      model: 'text-model',
      supportsVision: false,
      fetchFn: createCapturingFetch().fetchFn,
    });
    expect(client.getConfig().supportsVision).toBe(false);
    expect(client.getConfig().apiKey).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------------------------------
 * MiaEngine multimodal behaviour
 * ------------------------------------------------------------------------------------------------ */

class ScriptedLLM implements LLMClient {
  readonly requests: LLMStreamRequest[] = [];
  private cursor = 0;

  constructor(
    private readonly scripts: LLMStreamEvent[][],
    private readonly config?: Partial<LLMConfig>,
  ) {}

  async *streamChat(request: LLMStreamRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamEvent> {
    this.requests.push(request);
    const events = this.scripts[this.cursor++] ?? [];
    for (const event of events) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      yield event;
    }
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'scripted', latencyMs: 1 };
  }

  getConfig(): LLMConfig {
    return {
      provider: 'custom',
      presetId: 'cloud_byok',
      baseUrl: 'http://mock.local/v1',
      model: 'scripted',
      temperature: 0.4,
      maxTokens: 512,
      requestTimeoutMs: 1000,
      ...this.config,
    };
  }
}

class VisionRejectingLLM implements LLMClient {
  readonly requests: LLMStreamRequest[] = [];

  async *streamChat(request: LLMStreamRequest): AsyncGenerator<LLMStreamEvent> {
    // The engine mutates its conversation for the fallback retry; snapshot each request.
    this.requests.push({
      ...request,
      messages: request.messages.map((message) => ({
        ...message,
        ...(message.attachments ? { attachments: message.attachments.map((item) => ({ ...item })) } : {}),
      })),
    });
    const user = [...request.messages].reverse().find((message) => message.role === 'user');
    if (user?.attachments && user.attachments.length > 0) {
      throw new LLMHttpError(400, 'Bad Request', 'image_url content parts are not supported by this model');
    }
    yield { type: 'delta', text: 'I cannot analyze images, but I can help in text.' };
    yield {
      type: 'done',
      content: 'I cannot analyze images, but I can help in text.',
      toolCalls: [],
      finishReason: 'stop',
    };
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'vision-rejecting', latencyMs: 1 };
  }

  getConfig(): LLMConfig {
    return {
      provider: 'custom',
      presetId: 'cloud_byok',
      baseUrl: 'http://mock.local/v1',
      model: 'text-only',
      temperature: 0.4,
      maxTokens: 512,
      requestTimeoutMs: 1000,
      supportsVision: true,
    };
  }
}

function lastUserMessage(request: LLMStreamRequest): LLMStreamRequest['messages'][number] {
  const user = [...request.messages].reverse().find((message) => message.role === 'user');
  if (!user) throw new Error('No user message in request.');
  return user;
}

describe('MiaEngine multimodal turns', () => {
  let storage: MiaStorage;
  let knowledgeDir: string;
  let knowledge: KnowledgeBase;

  beforeEach(async () => {
    storage = new MiaStorage({ path: ':memory:' });
    knowledgeDir = await mkdtemp(join(tmpdir(), 'mia-multimodal-kb-'));
    knowledge = new KnowledgeBase({ rootDir: knowledgeDir });
  });

  afterEach(async () => {
    storage.close();
    await rm(knowledgeDir, { recursive: true, force: true });
  });

  function createEngine(llm: LLMClient): MiaEngine {
    return new MiaEngine({
      storage,
      knowledge,
      llm,
      persona: PERSONA,
      validationLimits: LIMITS,
      autoLoadKnowledge: false,
      onError: () => undefined,
    });
  }

  async function collect(generator: AsyncGenerator<EngineStreamEvent>): Promise<EngineStreamEvent[]> {
    const events: EngineStreamEvent[] = [];
    for await (const event of generator) events.push(event);
    return events;
  }

  it('sends image_url parts and persists only compact metadata in SQLite', async () => {
    const reply = 'Nice mug!';
    const { fetchFn, captured } = createCapturingFetch(reply);
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'http://mock.local/v1',
      model: 'vision-model',
      supportsVision: true,
      fetchFn,
    });
    const engine = createEngine(client);

    const events = await collect(
      engine.processMessage({
        sessionId: 'ses_image_only',
        channel: 'web',
        text: '',
        attachments: [pngAttachment()],
      }),
    );

    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'done', reply });

    const wireUser = captured[0]!.body.messages!.at(-1)!;
    expect(Array.isArray(wireUser.content)).toBe(true);
    const parts = wireUser.content as Array<Record<string, unknown>>;
    expect(parts[0]).toEqual({ type: 'text', text: 'Please analyze the attached image(s).' });
    expect(parts[1]).toEqual({ type: 'image_url', image_url: { url: pngAttachment().dataUrl } });

    const stored = storage.getRecentMessages('ses_image_only', 10);
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ role: 'user', content: '[Image attached]' });
    expect(JSON.stringify(stored)).not.toContain('base64');
  });

  it('keeps the typed caption as the stored content and sends it with the image', async () => {
    const { fetchFn, captured } = createCapturingFetch('ok');
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'http://mock.local/v1',
      model: 'vision-model',
      fetchFn,
    });
    const engine = createEngine(client);

    await collect(
      engine.processMessage({
        sessionId: 'ses_caption',
        channel: 'web',
        text: 'What colour is this mug?',
        attachments: [pngAttachment()],
      }),
    );

    const wireUser = captured[0]!.body.messages!.at(-1)!;
    expect((wireUser.content as Array<Record<string, unknown>>)[0]).toEqual({
      type: 'text',
      text: 'What colour is this mug?',
    });
    expect(storage.getRecentMessages('ses_caption', 10)[0]).toMatchObject({
      role: 'user',
      content: 'What colour is this mug?',
    });
  });

  it('never sends image_url to a model explicitly marked supportsVision: false', async () => {
    const llm = new ScriptedLLM(
      [
        [
          { type: 'delta', text: 'Image analysis is unavailable.' },
          {
            type: 'done',
            content: 'Image analysis is unavailable.',
            toolCalls: [],
            finishReason: 'stop',
          },
        ],
      ],
      { supportsVision: false },
    );
    const engine = createEngine(llm);

    const events = await collect(
      engine.processMessage({
        sessionId: 'ses_text_only',
        channel: 'web',
        text: '',
        attachments: [pngAttachment()],
      }),
    );

    expect(events.at(-1)).toMatchObject({ type: 'done', reply: 'Image analysis is unavailable.' });
    const user = lastUserMessage(llm.requests[0]!);
    expect(user.attachments).toBeUndefined();
    expect(user.content).toContain('does not support image input');
    expect(user.content).toContain('Please analyze the attached image(s).');
  });

  it('retries once as text-only when the provider rejects image_url with HTTP 400', async () => {
    const llm = new VisionRejectingLLM();
    const engine = createEngine(llm);

    const events = await collect(
      engine.processMessage({
        sessionId: 'ses_vision_rejected',
        channel: 'web',
        text: 'Look at this',
        attachments: [pngAttachment()],
      }),
    );

    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      reply: 'I cannot analyze images, but I can help in text.',
    });
    expect(llm.requests).toHaveLength(2);
    expect(lastUserMessage(llm.requests[0]!).attachments).toHaveLength(1);

    const fallbackUser = lastUserMessage(llm.requests[1]!);
    expect(fallbackUser.attachments).toBeUndefined();
    expect(fallbackUser.content).toContain('endpoint rejected the image input');
    expect(fallbackUser.content).toContain('Look at this');
  });

  it('rejects unsupported attachments with a structured error before calling the LLM', async () => {
    const llm = new ScriptedLLM([]);
    const engine = createEngine(llm);

    const events = await collect(
      engine.processMessage({
        sessionId: 'ses_bad_attachment',
        channel: 'web',
        text: 'see attached',
        attachments: [
          {
            kind: 'image',
            mimeType: 'image/svg+xml' as never,
            dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          },
        ],
      }),
    );

    expect(llm.requests).toHaveLength(0);
    expect(events).toEqual([
      expect.objectContaining({ type: 'error', code: 'invalid_attachment', retryable: false }),
    ]);
  });

  it('still rejects truly empty messages', async () => {
    const llm = new ScriptedLLM([]);
    const engine = createEngine(llm);
    const events = await collect(
      engine.processMessage({ sessionId: 'ses_empty', channel: 'web', text: '   ' }),
    );
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'empty_message' })]);
  });
});
