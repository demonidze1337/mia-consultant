import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  KnowledgeBase,
  MiaEngine,
  MiaStorage,
  SessionTokenService,
  SmartMessageBuffer,
  SttClient,
  generateSessionId,
} from '@mia/core';
import type {
  BusinessPersonaConfig,
  BufferLimitsConfig,
  ChatAttachment,
  LLMClient,
  LLMConfig,
  LLMConnectionTestResult,
  LLMStreamEvent,
  LLMStreamRequest,
  SttConfig,
  ValidationLimitsConfig,
} from '@mia/core';
import { createWidgetRouter } from '../src/index.js';
import type { WidgetApiOptions } from '../src/index.js';

/* -------------------------------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------------------------------ */

const SECRET = 'multimodal-channel-secret-0987654321';

const PERSONA: BusinessPersonaConfig = {
  businessName: 'Multimodal Channel Studio',
  businessDescription: 'Testing audio and image channels',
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

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]);
const GIF_BYTES = Uint8Array.from([...Buffer.from('GIF89a'), 0x01, 0x02, 0x03]);

function toDataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

function imageAttachment(
  mimeType: ChatAttachment['mimeType'] = 'image/png',
  bytes: Uint8Array = PNG_BYTES,
  name = 'photo.png',
): ChatAttachment {
  return {
    kind: 'image',
    mimeType,
    dataUrl: toDataUrl(mimeType, bytes),
    name,
    // Deliberately wrong: the server must recompute the real decoded size.
    sizeBytes: 1,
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

/* -------------------------------------------------------------------------------------------------
 * Mock STT server
 * ------------------------------------------------------------------------------------------------ */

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
 * Scripted vision LLM
 * ------------------------------------------------------------------------------------------------ */

function streamed(content: string): LLMStreamEvent[] {
  return [
    { type: 'delta', text: content },
    { type: 'done', content, toolCalls: [], finishReason: 'stop' },
  ];
}

const VISION_CONFIG: LLMConfig = {
  provider: 'custom',
  presetId: 'cloud_byok',
  baseUrl: 'http://127.0.0.1:1/v1',
  model: 'vision-model',
  temperature: 0.2,
  maxTokens: 512,
  requestTimeoutMs: 5_000,
  supportsVision: true,
};

class CapturingVisionLLM implements LLMClient {
  readonly requests: LLMStreamRequest[] = [];

  constructor(
    private readonly reply = 'Image received',
    private readonly supportsVision = true,
  ) {}

  async *streamChat(request: LLMStreamRequest): AsyncGenerator<LLMStreamEvent> {
    this.requests.push(request);
    for (const event of streamed(this.reply)) yield event;
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'scripted', latencyMs: 1 };
  }

  getConfig(): LLMConfig {
    return { ...VISION_CONFIG, supportsVision: this.supportsVision };
  }

  /** Flattens every `image_url` part the engine forwarded to the provider. */
  imageUrls(): string[] {
    const urls: string[] = [];
    for (const request of this.requests) {
      for (const message of request.messages) {
        if (!message.attachments) continue;
        for (const attachment of message.attachments) urls.push(attachment.dataUrl);
      }
    }
    return urls;
  }

  lastUserMessage(): LLMStreamRequest['messages'][number] | undefined {
    const request = this.requests.at(-1);
    if (!request) return undefined;
    for (let index = request.messages.length - 1; index >= 0; index -= 1) {
      const message = request.messages[index]!;
      if (message.role === 'user') return message;
    }
    return undefined;
  }
}

/* -------------------------------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------------------------------ */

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

function makeOptions(engine: MiaEngine, extra: Partial<WidgetApiOptions> = {}): WidgetApiOptions {
  return {
    storage,
    engine,
    buffer,
    tokenService,
    knowledge,
    validationLimits: LIMITS,
    defaultQuickReplies: ['Pricing'],
    ...extra,
  };
}

function jsonRequest(
  router: ReturnType<typeof createWidgetRouter>,
  path: string,
  body: unknown,
  token?: string,
): Promise<Response> {
  return router.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'X-MIA-Session-Token': token } : {}),
    },
    body: JSON.stringify(body),
  });
}

/** Creates a real storage session and an HMAC token bound to it. */
function issueSession(channel: 'web' | 'telegram' = 'web', lang = 'en'): { token: string; sessionId: string } {
  const sessionId = generateSessionId();
  storage.getOrCreateSession({ sessionId, channel, lang });
  return { token: tokenService.issue(sessionId, channel), sessionId };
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

function audioForm(bytes: Uint8Array, mimeType = 'audio/webm;codecs=opus', extra: Record<string, string> = {}): FormData {
  const form = new FormData();
  const blob = new Blob([bytes as unknown as ArrayBuffer], { type: mimeType });
  form.append('audio', blob, 'voice.webm');
  for (const [key, value] of Object.entries(extra)) form.append(key, value);
  return form;
}

function transcribeRequest(
  router: ReturnType<typeof createWidgetRouter>,
  form: FormData,
  token?: string,
): Promise<Response> {
  return router.request('/api/widget/transcribe', {
    method: 'POST',
    headers: token ? { 'X-MIA-Session-Token': token } : {},
    body: form,
  });
}

beforeEach(async () => {
  storage = new MiaStorage({ path: ':memory:' });
  knowledgeDir = await mkdtemp(join(tmpdir(), 'mia-mm-channels-kb-'));
  await writeFile(
    join(knowledgeDir, 'faq.md'),
    '# FAQ\n\n## Pricing\n\nVolume discounts are available for orders above ten pieces.\n',
    'utf8',
  );
  knowledge = new KnowledgeBase({ rootDir: knowledgeDir });
  await knowledge.load();
  buffer = new SmartMessageBuffer({
    storage,
    limits: BUFFER_LIMITS,
    onFlush: async () => undefined,
    onError: () => undefined,
  });
  tokenService = new SessionTokenService({ secret: SECRET });
});

afterEach(async () => {
  buffer.dispose();
  storage.close();
  await rm(knowledgeDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------------------------------
 * Bootstrap capabilities
 * ------------------------------------------------------------------------------------------------ */

describe('GET /api/widget/bootstrap multimodal capabilities', () => {
  it('reports live voice and vision flags from getMultimodalCapabilities', async () => {
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(sttConfig({ enabled: false })),
        getMultimodalCapabilities: () => ({ voiceEnabled: true, visionEnabled: true }),
      }),
    );

    const response = await router.request('/api/widget/bootstrap');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      voiceEnabled: boolean;
      visionEnabled: boolean;
      quickReplies: string[];
    };
    expect(body.ok).toBe(true);
    expect(body.voiceEnabled).toBe(true);
    expect(body.visionEnabled).toBe(true);
    expect(body.quickReplies).toEqual(['Pricing']);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('reports both flags as false when the live probe disables multimodal input', async () => {
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(sttConfig({ enabled: true })),
        getMultimodalCapabilities: () => ({ voiceEnabled: false, visionEnabled: false }),
      }),
    );

    const body = (await (await router.request('/api/widget/bootstrap')).json()) as {
      voiceEnabled: boolean;
      visionEnabled: boolean;
    };
    expect(body.voiceEnabled).toBe(false);
    expect(body.visionEnabled).toBe(false);
  });

  it('falls back to the STT config and disables vision when no live probe is wired', async () => {
    const withStt = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), { stt: new SttClient(sttConfig()) }),
    );
    const enabledBody = (await (await withStt.request('/api/widget/bootstrap')).json()) as {
      voiceEnabled: boolean;
      visionEnabled: boolean;
    };
    expect(enabledBody.voiceEnabled).toBe(true);
    expect(enabledBody.visionEnabled).toBe(false);

    const withoutStt = createWidgetRouter(makeOptions(createEngine(new CapturingVisionLLM())));
    const disabledBody = (await (await withoutStt.request('/api/widget/bootstrap')).json()) as {
      voiceEnabled: boolean;
      visionEnabled: boolean;
    };
    expect(disabledBody.voiceEnabled).toBe(false);
    expect(disabledBody.visionEnabled).toBe(false);
  });

  it('survives a throwing capability probe instead of failing the bootstrap', async () => {
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(sttConfig({ enabled: true })),
        getMultimodalCapabilities: () => {
          throw new Error('provider exploded');
        },
      }),
    );

    const response = await router.request('/api/widget/bootstrap');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { voiceEnabled: boolean; visionEnabled: boolean };
    expect(body.voiceEnabled).toBe(true);
    expect(body.visionEnabled).toBe(false);
  });

  it('also exposes the flags through POST /api/widget/session', async () => {
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        getMultimodalCapabilities: () => ({ voiceEnabled: true, visionEnabled: true }),
      }),
    );
    const response = await jsonRequest(router, '/api/widget/session', { lang: 'en' });
    const body = (await response.json()) as { voiceEnabled?: boolean; visionEnabled?: boolean };
    expect(body.voiceEnabled).toBe(true);
    expect(body.visionEnabled).toBe(true);
  });
});

/* -------------------------------------------------------------------------------------------------
 * /api/widget/transcribe
 * ------------------------------------------------------------------------------------------------ */

describe('POST /api/widget/transcribe', () => {
  it('rejects a missing or invalid session token with 401', async () => {
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), { stt: new SttClient(sttConfig()) }),
    );
    const audio = new TextEncoder().encode('fake-webm-audio');

    const missing = await transcribeRequest(router, audioForm(audio));
    expect(missing.status).toBe(401);
    const missingBody = (await missing.json()) as { ok: boolean; error: string };
    expect(missingBody.ok).toBe(false);
    expect(missingBody.error.length).toBeGreaterThan(0);

    const malformed = await transcribeRequest(router, audioForm(audio), 'not-a-token');
    expect(malformed.status).toBe(401);

    const forged = await new SessionTokenService({ secret: 'a-completely-different-secret' }).issue(
      generateSessionId(),
      'web',
    );
    expect((await transcribeRequest(router, audioForm(audio), forged)).status).toBe(401);

    // A token minted for another channel must never unlock the web endpoint.
    const telegram = issueSession('telegram');
    expect((await transcribeRequest(router, audioForm(audio), telegram.token)).status).toBe(401);
  });

  it('rejects a valid token whose stored session no longer exists with 401', async () => {
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), { stt: new SttClient(sttConfig()) }),
    );
    const sessionId = generateSessionId();
    const token = tokenService.issue(sessionId, 'web');
    const response = await transcribeRequest(router, audioForm(new TextEncoder().encode('voice')), token);
    expect(response.status).toBe(401);
  });

  it('returns 503 when STT is not configured or explicitly disabled', async () => {
    const audio = new TextEncoder().encode('fake-webm-audio');
    const session = issueSession();

    const unconfigured = createWidgetRouter(makeOptions(createEngine(new CapturingVisionLLM())));
    const unconfiguredResponse = await transcribeRequest(unconfigured, audioForm(audio), session.token);
    expect(unconfiguredResponse.status).toBe(503);
    const unconfiguredBody = (await unconfiguredResponse.json()) as { ok: boolean; error: string };
    expect(unconfiguredBody.ok).toBe(false);
    expect(unconfiguredBody.error).toMatch(/not enabled/iu);

    const disabled = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(sttConfig({ enabled: false })),
      }),
    );
    expect((await transcribeRequest(disabled, audioForm(audio), session.token)).status).toBe(503);

    // Disabled must win even before auth is inspected.
    expect((await transcribeRequest(disabled, audioForm(audio))).status).toBe(503);
  });

  it('uploads multipart audio to a real STT server and returns the transcript', async () => {
    let seenUrl = '';
    let seenAuth = '';
    let seenBody = '';
    const mock = await startMockServer((req, res, body) => {
      seenUrl = req.url ?? '';
      seenAuth = String(req.headers.authorization ?? '');
      seenBody = body.toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '  Book a demo for Friday  ' }));
    });

    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(
          sttConfig({
            baseUrl: `http://127.0.0.1:${mock.port}/v1`,
            apiKey: 'sk-stt-secret',
          }),
        ),
      }),
    );
    const session = issueSession('web', 'ru');

    const response = await transcribeRequest(
      router,
      audioForm(new TextEncoder().encode('fake-webm-audio')),
      session.token,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; text: string; lang: string };
    expect(body.ok).toBe(true);
    expect(body.text).toBe('Book a demo for Friday');
    // No language configured on the client -> the session language is echoed back.
    expect(body.lang).toBe('ru');

    expect(seenUrl).toBe('/v1/audio/transcriptions');
    expect(seenAuth).toBe('Bearer sk-stt-secret');
    expect(seenBody).toContain('name="file"; filename="voice.webm"');
    expect(seenBody).toContain('fake-webm-audio');
    expect(seenBody).toContain('name="model"');
  });

  it('accepts the session token from the multipart form field', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'form token works' }));
    });
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(sttConfig({ baseUrl: `http://127.0.0.1:${mock.port}/v1` })),
      }),
    );
    const session = issueSession();

    const response = await transcribeRequest(
      router,
      audioForm(new TextEncoder().encode('voice-bytes'), 'audio/webm;codecs=opus', {
        sessionToken: session.token,
      }),
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { text: string }).text).toBe('form token works');
  });

  it('returns the configured language hint when the provider does not report one', async () => {
    const mock = await startMockServer((req, res, body) => {
      expect(body.toString('utf8')).toContain('name="language"');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'Guten Tag' }));
    });
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(sttConfig({ baseUrl: `http://127.0.0.1:${mock.port}/v1`, language: 'de' })),
      }),
    );
    const session = issueSession('web', 'en');

    const response = await transcribeRequest(router, audioForm(new TextEncoder().encode('voice')), session.token);
    const body = (await response.json()) as { text: string; lang: string };
    expect(body.text).toBe('Guten Tag');
    expect(body.lang).toBe('de');
  });

  it('rejects unsupported audio MIME types with 400', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'should never be reached' }));
    });
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(sttConfig({ baseUrl: `http://127.0.0.1:${mock.port}/v1` })),
      }),
    );
    const session = issueSession();

    const svgAudio = await transcribeRequest(
      router,
      audioForm(new TextEncoder().encode('<svg onload="alert(1)"/>'), 'image/svg+xml'),
      session.token,
    );
    expect(svgAudio.status).toBe(400);
    const body = (await svgAudio.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/Unsupported audio type/iu);

    const pdf = await transcribeRequest(
      router,
      audioForm(new TextEncoder().encode('%PDF-1.7'), 'application/pdf'),
      session.token,
    );
    expect(pdf.status).toBe(400);

    const emptyFile = await transcribeRequest(
      router,
      audioForm(new Uint8Array(0)),
      session.token,
    );
    expect(emptyFile.status).toBe(400);
  });

  it('rejects oversized audio with 400 before and after buffering', async () => {
    let calls = 0;
    const mock = await startMockServer((_req, res) => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'never' }));
    });
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        // 1 MB limit keeps the fixture small while still exercising both guards.
        stt: new SttClient(sttConfig({ baseUrl: `http://127.0.0.1:${mock.port}/v1`, maxAudioBytes: 1024 * 1024 })),
      }),
    );
    const session = issueSession();

    // Declared Content-Length guard (multipart overhead allowance is 256 KB).
    const declared = await transcribeRequest(
      router,
      audioForm(new Uint8Array(2 * 1024 * 1024)),
      session.token,
    );
    expect(declared.status).toBe(400);
    expect(((await declared.json()) as { ok: boolean }).ok).toBe(false);

    // Buffered guard: body fits the transport allowance but exceeds the audio limit.
    const buffered = await transcribeRequest(
      router,
      audioForm(new Uint8Array(1024 * 1024 + 8 * 1024)),
      session.token,
    );
    expect(buffered.status).toBe(400);
    const bufferedBody = (await buffered.json()) as { ok: boolean; error: string };
    expect(bufferedBody.ok).toBe(false);
    expect(bufferedBody.error).toMatch(/too large/iu);
    expect(calls).toBe(0);
  });

  it('rejects unsupported content types and missing audio fields', async () => {
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), { stt: new SttClient(sttConfig()) }),
    );
    const session = issueSession();

    const json = await router.request('/api/widget/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MIA-Session-Token': session.token },
      body: JSON.stringify({ audio: 'nope' }),
    });
    expect(json.status).toBe(415);

    const noFile = new FormData();
    noFile.append('sessionToken', session.token);
    const noAudio = await transcribeRequest(router, noFile, session.token);
    expect(noAudio.status).toBe(400);
    expect(((await noAudio.json()) as { error: string }).error).toMatch(/audio/iu);

    const wrongField = new FormData();
    wrongField.append('image', new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/png' }), 'x.png');
    expect((await transcribeRequest(router, wrongField, session.token)).status).toBe(400);
  });

  it('maps STT provider failures to 502/504 without leaking the API key', async () => {
    const failing = await startMockServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('boom sk-live-leak');
    });
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(
          sttConfig({ baseUrl: `http://127.0.0.1:${failing.port}/v1`, apiKey: 'sk-live-leak' }),
        ),
      }),
    );
    const session = issueSession();

    const response = await transcribeRequest(
      router,
      audioForm(new TextEncoder().encode('voice')),
      session.token,
    );
    expect(response.status).toBe(502);
    const raw = await response.text();
    expect(raw).not.toContain('sk-live-leak');
    expect((JSON.parse(raw) as { ok: boolean }).ok).toBe(false);
  });

  it('handles MediaRecorder audio/webm and audio/mp4 blobs end to end', async () => {
    // Chrome/Firefox emit `audio/webm;codecs=opus`, Safari emits `audio/mp4` from MediaRecorder.
    const seenMimes: string[] = [];
    const mock = await startMockServer((req, res, body) => {
      const contentType = String(req.headers['content-type'] ?? '');
      if (!contentType.includes('multipart/form-data') || req.url !== '/v1/audio/transcriptions') {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('bad request shape');
        return;
      }
      const text = body.toString('utf8');
      const mime = text.includes('audio/webm') ? 'audio/webm' : text.includes('audio/mp4') ? 'audio/mp4' : '';
      if (mime === '') {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('missing mime');
        return;
      }
      seenMimes.push(mime);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: `recorded via ${mime}` }));
    });
    const router = createWidgetRouter(
      makeOptions(createEngine(new CapturingVisionLLM()), {
        stt: new SttClient(sttConfig({ baseUrl: `http://127.0.0.1:${mock.port}/v1` })),
      }),
    );
    const session = issueSession();

    const webm = await transcribeRequest(
      router,
      audioForm(new TextEncoder().encode('webm-opus-bytes'), 'audio/webm;codecs=opus'),
      session.token,
    );
    expect(webm.status).toBe(200);
    expect(((await webm.json()) as { text: string }).text).toBe('recorded via audio/webm');

    const mp4Form = new FormData();
    mp4Form.append('audio', new Blob([Uint8Array.from([0, 1, 2, 3])], { type: 'audio/mp4' }), 'voice.m4a');
    const mp4 = await transcribeRequest(router, mp4Form, session.token);
    expect(mp4.status).toBe(200);
    expect(((await mp4.json()) as { text: string }).text).toBe('recorded via audio/mp4');
    expect(seenMimes).toEqual(['audio/webm', 'audio/mp4']);
  });
});

/* -------------------------------------------------------------------------------------------------
 * /api/widget/chat attachments
 * ------------------------------------------------------------------------------------------------ */

describe('POST /api/widget/chat image attachments', () => {
  it('accepts a PNG with empty text and forwards image_url parts to the LLM', async () => {
    const llm = new CapturingVisionLLM('I can see the product photo.');
    const router = createWidgetRouter(makeOptions(createEngine(llm)));
    const session = issueSession();

    const attachment = imageAttachment();
    const response = await jsonRequest(
      router,
      '/api/widget/chat',
      { message: '', attachments: [attachment] },
      session.token,
    );
    expect(response.status).toBe(200);

    const sse = await response.text();
    const done = parseSse(sse).find((event) => event.type === 'done');
    expect(done?.['reply']).toBe('I can see the product photo.');

    const urls = llm.imageUrls();
    expect(urls).toEqual([attachment.dataUrl]);
    const userTurn = llm.lastUserMessage();
    expect(userTurn?.attachments).toHaveLength(1);
    expect(userTurn?.attachments?.[0]?.mimeType).toBe('image/png');
    // The engine recomputes the decoded size instead of trusting the client.
    expect(userTurn?.attachments?.[0]?.sizeBytes).toBe(PNG_BYTES.byteLength);
    expect(userTurn?.content.length).toBeGreaterThan(0);
  });

  it('forwards up to three mixed raster attachments alongside text', async () => {
    const llm = new CapturingVisionLLM('Three images received.');
    const router = createWidgetRouter(makeOptions(createEngine(llm)));
    const session = issueSession();

    const attachments = [
      imageAttachment('image/png', PNG_BYTES, 'one.png'),
      imageAttachment('image/jpeg', JPEG_BYTES, 'two.jpg'),
      imageAttachment('image/gif', GIF_BYTES, 'three.gif'),
    ];
    const response = await jsonRequest(
      router,
      '/api/widget/chat',
      { message: 'Which one is best?', attachments },
      session.token,
    );
    expect(response.status).toBe(200);
    await response.text();

    expect(llm.imageUrls()).toEqual(attachments.map((item) => item.dataUrl));
  });

  it('rejects SVG, external URLs, mismatched MIME and non-image kinds with 400', async () => {
    const llm = new CapturingVisionLLM();
    const router = createWidgetRouter(makeOptions(createEngine(llm)));
    const session = issueSession();

    const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64');
    const cases: Array<{ label: string; attachments: unknown }> = [
      { label: 'svg mime', attachments: [{ kind: 'image', mimeType: 'image/svg+xml', dataUrl: `data:image/svg+xml;base64,${svgPayload}` }] },
      { label: 'svg as png', attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: `data:image/png;base64,${svgPayload}` }] },
      { label: 'external url', attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: 'https://evil.test/pixel.png' }] },
      { label: 'javascript url', attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: 'javascript:alert(1)' }] },
      { label: 'mime mismatch', attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: toDataUrl('image/jpeg', JPEG_BYTES) }] },
      { label: 'wrong kind', attachments: [{ kind: 'file', mimeType: 'image/png', dataUrl: toDataUrl('image/png', PNG_BYTES) }] },
      { label: 'not an array', attachments: { kind: 'image' } },
      { label: 'invalid base64', attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,!!!!' }] },
    ];

    for (const testCase of cases) {
      const response = await jsonRequest(
        router,
        '/api/widget/chat',
        { message: 'look', attachments: testCase.attachments },
        session.token,
      );
      expect(response.status, testCase.label).toBe(400);
      const body = (await response.json()) as { error: string; message: string };
      expect(body.error, testCase.label).toBe('invalid_attachment');
      expect(body.message.length, testCase.label).toBeGreaterThan(0);
    }

    expect(llm.requests).toHaveLength(0);
  });

  it('rejects more than three attachments and oversized images with 400', async () => {
    const llm = new CapturingVisionLLM();
    const router = createWidgetRouter(makeOptions(createEngine(llm)));
    const session = issueSession();

    const tooMany = await jsonRequest(
      router,
      '/api/widget/chat',
      {
        message: 'four',
        attachments: [1, 2, 3, 4].map(() => imageAttachment()),
      },
      session.token,
    );
    expect(tooMany.status).toBe(400);
    expect(((await tooMany.json()) as { message: string }).message).toMatch(/Too many attachments/iu);

    const oversizedBytes = new Uint8Array(4 * 1024 * 1024 + 64);
    oversizedBytes.set(PNG_BYTES, 0);
    const oversized = await jsonRequest(
      router,
      '/api/widget/chat',
      { message: '', attachments: [imageAttachment('image/png', oversizedBytes)] },
      session.token,
    );
    expect(oversized.status).toBe(400);
    expect(((await oversized.json()) as { message: string }).message).toMatch(/MB limit/iu);

    expect(llm.requests).toHaveLength(0);
  });

  it('still rejects an empty message with no attachments', async () => {
    const router = createWidgetRouter(makeOptions(createEngine(new CapturingVisionLLM())));
    const session = issueSession();
    const response = await jsonRequest(router, '/api/widget/chat', { message: '   ' }, session.token);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { message: string }).message).toMatch(/empty/iu);
  });

  it('keeps text-only turns free of image parts', async () => {
    const llm = new CapturingVisionLLM('plain reply');
    const router = createWidgetRouter(makeOptions(createEngine(llm)));
    const session = issueSession();

    const response = await jsonRequest(router, '/api/widget/chat', { message: 'Hello' }, session.token);
    expect(response.status).toBe(200);
    await response.text();
    expect(llm.imageUrls()).toEqual([]);
  });
});
