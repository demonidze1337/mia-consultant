/**
 * Block 3A server wiring: STT configuration, secret redaction and Vision/Voice routing.
 *
 * These tests boot the real composed `createMiaApp` handle and talk to two local HTTP mocks:
 * - a key-protected Whisper server (`/v1/models` + `/v1/audio/transcriptions`), and
 * - an OpenAI-compatible chat server that records whether `image_url` parts arrive.
 *
 * No stubs replace the STT client, the config loader, or the SSE pipeline.
 */

import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BufferLimitsConfig } from '@mia/core';
import { createMiaApp, type MiaAppHandle } from '../src/app.js';

/* -------------------------------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------------------------------ */

const SESSION_SECRET = 'multimodal-server-session-secret-01';
const STT_KEY = 'sk-stt-live-secret-4321';
const STT_TRANSCRIPT = 'Здравствуйте! Хочу записаться на мастер-класс.';
const LLM_REPLY = 'I can see the ceramic mug in your photo.';
/** Real 1x1 transparent PNG — passes the magic-byte and canonical-base64 checks. */
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const FAST_BUFFER: BufferLimitsConfig = {
  baseDebounceMs: 25,
  typingExtendMs: 25,
  incompleteExtendMs: 25,
  fastFlushMs: 10,
  maxBatchMessages: 8,
  maxBatchChars: 5_000,
  dailyMessageLimit: 500,
  floodWindowMs: 60_000,
  floodMaxBatches: 50,
  floodMaxMessagesPerBatch: 50,
  banDurationMs: 1_000,
  sessionTtlMs: 60_000,
};

/* -------------------------------------------------------------------------------------------------
 * HTTP helpers
 * ------------------------------------------------------------------------------------------------ */

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
  server: HttpServer;
  port: number;
}> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Mock server did not receive a TCP address.'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

async function closeHttpServer(server: HttpServer | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function respondJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0] ?? '';
  return typeof value === 'string' ? value : '';
}

interface CapturedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/* -------------------------------------------------------------------------------------------------
 * Mock Whisper (speech-to-text) server
 * ------------------------------------------------------------------------------------------------ */

class MockWhisperServer {
  readonly requests: CapturedRequest[] = [];
  readonly apiKey = STT_KEY;
  transcript = STT_TRANSCRIPT;
  port = 0;
  private server: HttpServer | null = null;

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    const { server, port } = await listen((req, res) => {
      void this.onRequest(req, res);
    });
    this.server = server;
    this.port = port;
  }

  async stop(): Promise<void> {
    await closeHttpServer(this.server);
    this.server = null;
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Buffer;
    try {
      body = await readRawBody(req);
    } catch {
      respondJson(res, 400, { error: 'unreadable_body' });
      return;
    }

    const path = (req.url ?? '/').split('?')[0] ?? '/';
    this.requests.push({ method: req.method ?? 'GET', path, headers: req.headers, body });

    if (path !== '/v1/models' && path !== '/v1/audio/transcriptions') {
      respondJson(res, 404, { error: 'not_found', path });
      return;
    }

    const authorization = headerValue(req.headers, 'authorization');
    if (authorization !== `Bearer ${this.apiKey}`) {
      // Echoing the key on purpose: `SttClient` must redact upstream bodies before surfacing them.
      respondJson(res, 401, { error: { message: `Invalid API key ${this.apiKey}` } });
      return;
    }

    if (req.method === 'GET' && path === '/v1/models') {
      respondJson(res, 200, { object: 'list', data: [{ id: 'whisper-1', object: 'model' }] });
      return;
    }

    if (req.method === 'POST' && path === '/v1/audio/transcriptions') {
      const contentType = headerValue(req.headers, 'content-type');
      if (!contentType.startsWith('multipart/form-data')) {
        respondJson(res, 400, { error: 'expected_multipart', contentType });
        return;
      }
      respondJson(res, 200, { text: this.transcript });
      return;
    }

    respondJson(res, 405, { error: 'method_not_allowed', method: req.method });
  }
}

/* -------------------------------------------------------------------------------------------------
 * Mock OpenAI-compatible chat server (records vision parts)
 * ------------------------------------------------------------------------------------------------ */

interface CapturedLlmRequest {
  messages: Array<{ role: string; content: unknown }>;
}

class MockVisionLlmServer {
  readonly requests: CapturedLlmRequest[] = [];
  port = 0;
  private server: HttpServer | null = null;

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    const { server, port } = await listen((req, res) => {
      void this.onRequest(req, res);
    });
    this.server = server;
    this.port = port;
  }

  async stop(): Promise<void> {
    await closeHttpServer(this.server);
    this.server = null;
  }

  capturedJson(): string {
    return JSON.stringify(this.requests);
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    if (req.method === 'GET' && path === '/v1/models') {
      respondJson(res, 200, { data: [{ id: 'mock-vision-model', object: 'model' }] });
      return;
    }
    if (req.method !== 'POST' || path !== '/v1/chat/completions') {
      respondJson(res, 404, { error: { message: `Unknown mock LLM path: ${path}` } });
      return;
    }

    try {
      const payload = JSON.parse((await readRawBody(req)).toString('utf8')) as CapturedLlmRequest;
      this.requests.push({ messages: Array.isArray(payload.messages) ? payload.messages : [] });
    } catch {
      respondJson(res, 400, { error: { message: 'Invalid JSON body' } });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
    res.write(frame({ choices: [{ delta: { content: LLM_REPLY } }] }));
    res.write(frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

/* -------------------------------------------------------------------------------------------------
 * Hono helpers
 * ------------------------------------------------------------------------------------------------ */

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
      // Ignore keep-alive frames.
    }
  }
  return events;
}

function doneEvent(events: readonly SseEvent[]): { reply: string; lang: string } | undefined {
  return events.find((event) => event.type === 'done') as
    | { reply: string; lang: string }
    | undefined;
}

async function jsonRequest(
  app: MiaAppHandle,
  path: string,
  method: 'POST' | 'PUT' | 'PATCH',
  payload: unknown,
  token?: string,
): Promise<Response> {
  return app.app.request(path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
}

async function openSession(app: MiaAppHandle): Promise<{ sessionToken: string; sessionId: string }> {
  const response = await jsonRequest(app, '/api/widget/session', 'POST', {});
  expect(response.status).toBe(200);
  return (await response.json()) as { sessionToken: string; sessionId: string };
}

function audioForm(bytes: Uint8Array): FormData {
  const form = new FormData();
  form.append(
    'audio',
    new Blob([bytes as unknown as ArrayBuffer], { type: 'audio/webm;codecs=opus' }),
    'voice.webm',
  );
  return form;
}

async function transcribe(
  app: MiaAppHandle,
  token?: string,
): Promise<Response> {
  return app.app.request('/api/widget/transcribe', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: audioForm(new TextEncoder().encode('fake-webm-audio-bytes')),
  });
}

async function chatWithImage(app: MiaAppHandle, token: string): Promise<string> {
  const response = await jsonRequest(
    app,
    '/api/widget/chat',
    'POST',
    {
      message: 'Что на фото?',
      attachments: [
        {
          kind: 'image',
          mimeType: 'image/png',
          dataUrl: PNG_DATA_URL,
          name: 'photo.png',
        },
      ],
    },
    token,
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type') ?? '').toContain('text/event-stream');
  return response.text();
}

/* -------------------------------------------------------------------------------------------------
 * Test rig
 * ------------------------------------------------------------------------------------------------ */

interface Rig {
  dir: string;
  whisper: MockWhisperServer;
  llm: MockVisionLlmServer;
  boot: (envOverrides?: Record<string, string | undefined>) => Promise<MiaAppHandle>;
  dispose: () => Promise<void>;
}

async function createRig(): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'mia-multimodal-'));
  const knowledgeDir = join(dir, 'knowledge');
  await mkdir(knowledgeDir, { recursive: true });

  const whisper = new MockWhisperServer();
  const llm = new MockVisionLlmServer();
  await whisper.start();
  await llm.start();

  const apps: MiaAppHandle[] = [];

  const boot = async (envOverrides: Record<string, string | undefined> = {}): Promise<MiaAppHandle> => {
    const handle = await createMiaApp({
      env: {
        MIA_SESSION_SECRET: SESSION_SECRET,
        MIA_RATE_LIMIT_MAX: '10000',
        MIA_RATE_LIMIT_WINDOW_MS: '60000',
        MIA_LLM_PROVIDER: 'custom',
        MIA_LLM_BASE_URL: `${llm.baseUrl}/v1`,
        MIA_LLM_MODEL: 'mock-vision-model',
        MIA_LLM_SUPPORTS_VISION: 'true',
        MIA_LLM_TIMEOUT_MS: '5000',
        MIA_STT_ENABLED: 'true',
        MIA_STT_PROVIDER: 'whisper_local',
        MIA_STT_BASE_URL: `${whisper.baseUrl}/v1`,
        MIA_STT_API_KEY: STT_KEY,
        MIA_STT_MODEL: 'whisper-1',
        MIA_STT_LANGUAGE: 'ru',
        MIA_STT_TIMEOUT_MS: '5000',
        MIA_ALLOWED_ORIGINS: '*',
        ...envOverrides,
      },
      dataDir: join(dir, 'data'),
      knowledgeDir,
      widgetScriptPath: join(dir, 'mia-widget.js'),
      studioDistPath: join(dir, 'studio-dist'),
      storagePath: ':memory:',
      configOverrides: { buffer: FAST_BUFFER },
    });
    apps.push(handle);
    return handle;
  };

  return {
    dir,
    whisper,
    llm,
    boot,
    dispose: async () => {
      for (const app of apps.splice(0)) {
        await app.close();
      }
      await whisper.stop();
      await llm.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

let rig: Rig;

beforeEach(async () => {
  rig = await createRig();
});

afterEach(async () => {
  await rig.dispose();
});

/* -------------------------------------------------------------------------------------------------
 * Tests
 * ------------------------------------------------------------------------------------------------ */

describe('studio STT configuration', () => {
  it('masks the key everywhere, redacts exports and keeps the live key on import', async () => {
    const app = await rig.boot();

    const sanitizedResponse = await app.app.request('/api/studio/config');
    expect(sanitizedResponse.status).toBe(200);
    const sanitizedText = await sanitizedResponse.text();
    expect(sanitizedText).not.toContain(STT_KEY);
    const sanitized = JSON.parse(sanitizedText) as {
      stt: {
        enabled: boolean;
        provider: string;
        baseUrl: string;
        model: string;
        language?: string;
        apiKey: { configured: boolean; preview: string };
      };
    };
    expect(sanitized.stt).toMatchObject({
      enabled: true,
      provider: 'whisper_local',
      baseUrl: `${rig.whisper.baseUrl}/v1`,
      model: 'whisper-1',
      language: 'ru',
      apiKey: { configured: true, preview: '••••4321' },
    });

    const exportResponse = await app.app.request('/api/studio/config/export');
    expect(exportResponse.status).toBe(200);
    const exportText = await exportResponse.text();
    expect(exportText).not.toContain(STT_KEY);
    expect(exportText).not.toContain('••••4321');
    const bundle = JSON.parse(exportText) as {
      schemaVersion: number;
      config: { stt: { apiKey: { configured: boolean; preview: string }; baseUrl: string } };
    };
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.config.stt.apiKey).toEqual({ configured: true, preview: '' });
    expect(bundle.config.stt.baseUrl).toBe(`${rig.whisper.baseUrl}/v1`);

    // Import must never overwrite credentials, even when the bundle carries a raw key.
    const importResponse = await jsonRequest(app, '/api/studio/config/import', 'POST', {
      schemaVersion: 1,
      config: {
        stt: {
          enabled: true,
          provider: 'openai_compat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'whisper-large-v3',
          language: 'en',
          apiKey: 'attacker-supplied-key',
        },
      },
    });
    expect(importResponse.status).toBe(200);
    const importText = await importResponse.text();
    expect(importText).not.toContain('attacker-supplied-key');
    expect(importText).not.toContain(STT_KEY);

    const live = app.getConfig();
    expect(live.stt.apiKey).toBe(STT_KEY);
    expect(live.stt.provider).toBe('openai_compat');
    expect(live.stt.model).toBe('whisper-large-v3');
    expect(live.stt.language).toBe('en');
    // The live client was rebuilt, not just the persisted JSON.
    expect(app.stt.getConfig().apiKey).toBe(STT_KEY);
    expect(app.stt.getConfig().model).toBe('whisper-large-v3');

    // A partial save echoing the masked SecretStatus must not clear the key.
    const maskedPut = await jsonRequest(app, '/api/studio/config', 'PUT', {
      stt: { apiKey: { configured: true, preview: '••••4321' }, model: 'whisper-1' },
    });
    expect(maskedPut.status).toBe(200);
    expect(app.getConfig().stt.apiKey).toBe(STT_KEY);
    expect(app.stt.getConfig().model).toBe('whisper-1');

    // PATCH alias + `supportsVision` + language auto-detection ("auto" -> empty).
    const patchResponse = await jsonRequest(app, '/api/studio/config', 'PATCH', {
      llm: { supportsVision: false },
      stt: { language: 'auto', timeoutMs: 7_000 },
    });
    expect(patchResponse.status).toBe(200);
    const patched = (await patchResponse.json()) as {
      llm: { supportsVision?: boolean };
      stt: { language?: string; timeoutMs: number };
    };
    expect(patched.llm.supportsVision).toBe(false);
    expect(patched.stt.language).toBe('');
    expect(app.getConfig().stt.timeoutMs).toBe(7_000);
    expect(app.stt.getConfig().language).toBeUndefined();
  });

  it('validates invalid STT patches instead of persisting them', async () => {
    const app = await rig.boot();

    for (const body of [
      { stt: { baseUrl: 'ftp://files.example.com/v1' } },
      { stt: { timeoutMs: 10 } },
      { stt: { maxAudioBytes: 1 } },
      { stt: { provider: 'nope' } },
      { stt: { language: 'ru<script>' } },
      { llm: { supportsVision: 'yes' } },
    ]) {
      const response = await jsonRequest(app, '/api/studio/config', 'PATCH', body);
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(payload.error).toBe('invalid_config');
    }

    expect(app.getConfig().stt.baseUrl).toBe(`${rig.whisper.baseUrl}/v1`);
    expect(app.getConfig().stt.timeoutMs).toBe(5_000);
  });

  it('loads STT/vision env defaults and ignores invalid values', async () => {
    const app = await rig.boot({
      MIA_STT_PROVIDER: 'openai_compat',
      MIA_STT_MODEL: 'gpt-4o-mini-transcribe',
      MIA_STT_LANGUAGE: 'auto',
      MIA_STT_TIMEOUT_MS: '1200',
      MIA_STT_MAX_AUDIO_BYTES: '2048',
      MIA_LLM_SUPPORTS_VISION: 'false',
    });

    const config = app.getConfig();
    expect(config.stt.provider).toBe('openai_compat');
    expect(config.stt.model).toBe('gpt-4o-mini-transcribe');
    expect(config.stt.language).toBeUndefined();
    expect(config.stt.timeoutMs).toBe(1_200);
    expect(config.stt.maxAudioBytes).toBe(2_048);
    expect(config.llm.supportsVision).toBe(false);

    const bootstrap = await app.app.request('/api/widget/bootstrap');
    expect(await bootstrap.json()).toMatchObject({ voiceEnabled: true, visionEnabled: false });

    // Invalid env values are ignored instead of crashing the boot.
    const fallback = await rig.boot({
      MIA_STT_PROVIDER: 'not-a-provider',
      MIA_STT_TIMEOUT_MS: '-1',
      MIA_STT_MAX_AUDIO_BYTES: '0',
      MIA_STT_LANGUAGE: 'auto',
      MIA_LLM_SUPPORTS_VISION: 'maybe',
    });
    expect(fallback.getConfig().stt.provider).toBe('whisper_local');
    expect(fallback.getConfig().stt.timeoutMs).toBe(30_000);
    expect(fallback.getConfig().stt.maxAudioBytes).toBe(10 * 1024 * 1024);
    expect(fallback.getConfig().llm.supportsVision).toBeUndefined();
  });
});

describe('POST /api/studio/test-stt', () => {
  it('probes the live endpoint, preserves a masked key and reports failures cleanly', async () => {
    const app = await rig.boot();

    // No body: test the live config (API key comes from SQLite/env).
    const live = await jsonRequest(app, '/api/studio/test-stt', 'POST', {});
    expect(live.status).toBe(200);
    const liveText = await live.text();
    expect(liveText).not.toContain(STT_KEY);
    const liveResult = JSON.parse(liveText) as { ok: boolean; message: string; latencyMs: number };
    expect(liveResult.ok).toBe(true);
    expect(liveResult.message).toMatch(/connected|reachable/iu);
    expect(liveResult.latencyMs).toBeGreaterThanOrEqual(0);

    // Masked placeholder from Studio must reuse the stored key, not send "••••4321".
    const masked = await jsonRequest(app, '/api/studio/test-stt', 'POST', {
      stt: { apiKey: { configured: true, preview: '••••4321' } },
    });
    expect(masked.status).toBe(200);
    expect(((await masked.json()) as { ok: boolean }).ok).toBe(true);

    // A genuinely wrong key is rejected by the provider and surfaces as `ok: false`.
    const wrongKey = await jsonRequest(app, '/api/studio/test-stt', 'POST', {
      stt: { apiKey: 'sk-wrong-key-0000' },
    });
    expect(wrongKey.status).toBe(200);
    const wrongText = await wrongKey.text();
    expect(wrongText).not.toContain('sk-wrong-key-0000');
    const wrong = JSON.parse(wrongText) as { ok: boolean; message: string };
    expect(wrong.ok).toBe(false);
    expect(wrong.message).toMatch(/Authentication failed/iu);

    // Unreachable host: a clean `{ ok: false }` result, never a 500 or a stack trace.
    const unreachable = await jsonRequest(app, '/api/studio/test-stt', 'POST', {
      stt: { baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 1_000 },
    });
    expect(unreachable.status).toBe(200);
    const unreachableResult = (await unreachable.json()) as { ok: boolean; message: string };
    expect(unreachableResult.ok).toBe(false);
    expect(unreachableResult.message).toMatch(/Connection failed|timed out/iu);

    // Schema validation still applies to the test endpoint.
    const invalid = await jsonRequest(app, '/api/studio/test-stt', 'POST', {
      stt: { baseUrl: 'javascript:alert(1)' },
    });
    expect(invalid.status).toBe(400);

    const modelProbes = rig.whisper.requests.filter((request) => request.path === '/v1/models');
    expect(modelProbes.length).toBe(3);
    // Live + masked-placeholder probes reuse the stored key; the explicit wrong key is sent as typed.
    expect(headerValue(modelProbes[0]!.headers, 'authorization')).toBe(`Bearer ${STT_KEY}`);
    expect(headerValue(modelProbes[1]!.headers, 'authorization')).toBe(`Bearer ${STT_KEY}`);
    expect(headerValue(modelProbes[2]!.headers, 'authorization')).toBe('Bearer sk-wrong-key-0000');
  });
});

describe('widget voice + vision end-to-end', () => {
  it('transcribes multipart audio and forwards image attachments to the LLM', async () => {
    const app = await rig.boot();
    const session = await openSession(app);

    const bootstrapResponse = await app.app.request('/api/widget/bootstrap');
    expect(bootstrapResponse.status).toBe(200);
    expect(await bootstrapResponse.json()).toMatchObject({
      ok: true,
      voiceEnabled: true,
      visionEnabled: true,
    });

    // Authentication is mandatory even though multipart parsing happens first.
    const anonymous = await transcribe(app);
    expect(anonymous.status).toBe(401);

    const transcribeResponse = await transcribe(app, session.sessionToken);
    expect(transcribeResponse.status).toBe(200);
    const transcribeText = await transcribeResponse.text();
    expect(transcribeText).not.toContain(STT_KEY);
    expect(JSON.parse(transcribeText)).toMatchObject({
      ok: true,
      text: STT_TRANSCRIPT,
      lang: 'ru',
    });

    const sttRequest = rig.whisper.requests.find(
      (request) => request.path === '/v1/audio/transcriptions',
    );
    expect(sttRequest).toBeDefined();
    expect(headerValue(sttRequest!.headers, 'authorization')).toBe(`Bearer ${STT_KEY}`);
    const multipart = sttRequest!.body.toString('utf8');
    expect(multipart).toContain('name="model"');
    expect(multipart).toContain('whisper-1');
    expect(multipart).toContain('name="language"');
    expect(multipart).toContain('ru');
    expect(multipart).toContain('voice.webm');

    const chatText = await chatWithImage(app, session.sessionToken);
    const done = doneEvent(parseSse(chatText));
    expect(done).toBeDefined();
    expect(done?.reply).toBe(LLM_REPLY);

    const captured = rig.llm.capturedJson();
    expect(captured).toContain('image_url');
    expect(captured).toContain('data:image/png;base64,');
    const lastRequest = rig.llm.requests.at(-1);
    const lastUser = [...(lastRequest?.messages ?? [])]
      .reverse()
      .find((message) => message.role === 'user');
    expect(Array.isArray(lastUser?.content)).toBe(true);
    const parts = lastUser?.content as Array<{ type: string; image_url?: { url: string } }>;
    expect(parts[0]).toMatchObject({ type: 'text' });
    expect(parts[1]?.type).toBe('image_url');
    expect(parts[1]?.image_url?.url).toBe(PNG_DATA_URL);
  });

  it('live-updates capabilities and never sends images to a text-only model', async () => {
    const app = await rig.boot();
    const session = await openSession(app);

    const disable = await jsonRequest(app, '/api/studio/config', 'PUT', {
      llm: { supportsVision: false },
      stt: { enabled: false },
    });
    expect(disable.status).toBe(200);

    const disabledBootstrap = await app.app.request('/api/widget/bootstrap');
    expect(await disabledBootstrap.json()).toMatchObject({
      voiceEnabled: false,
      visionEnabled: false,
    });

    const disabledTranscribe = await transcribe(app, session.sessionToken);
    expect(disabledTranscribe.status).toBe(503);
    expect(((await disabledTranscribe.json()) as { error: string }).error).toMatch(/not enabled/iu);

    const requestsBefore = rig.llm.requests.length;
    const chatText = await chatWithImage(app, session.sessionToken);
    const done = doneEvent(parseSse(chatText));
    expect(done?.reply).toBe(LLM_REPLY);
    expect(rig.llm.requests.length).toBeGreaterThan(requestsBefore);

    const textOnlyRequests = rig.llm.requests.slice(requestsBefore);
    expect(JSON.stringify(textOnlyRequests)).not.toContain('image_url');
    expect(JSON.stringify(textOnlyRequests)).not.toContain('data:image/png');
    const lastUser = [...(textOnlyRequests.at(-1)?.messages ?? [])]
      .reverse()
      .find((message) => message.role === 'user');
    expect(typeof lastUser?.content).toBe('string');

    // Re-enabling through Studio must restore both the capability flags and the mic route.
    const enable = await jsonRequest(app, '/api/studio/config', 'PUT', {
      llm: { supportsVision: true },
      stt: { enabled: true },
    });
    expect(enable.status).toBe(200);
    const enabledBootstrap = await app.app.request('/api/widget/bootstrap');
    expect(await enabledBootstrap.json()).toMatchObject({
      voiceEnabled: true,
      visionEnabled: true,
    });
    expect((await transcribe(app, session.sessionToken)).status).toBe(200);
  });
});
