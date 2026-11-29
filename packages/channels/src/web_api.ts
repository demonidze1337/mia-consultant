/**
 * Web widget HTTP + SSE API.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: sessions were keyed by client IP (shared NAT = shared chat), there was no CORS or
 *    origin allowlist, no rate limiting, and replies were polled/duplicated instead of streamed.
 * 2. Integration: `<mia-chat-widget>` bootstraps a session, restores history, posts messages into
 *    `SmartMessageBuffer`, consumes `MiaEngine` events over SSE, and submits inline lead/escalation
 *    forms through the exact same `executeNativeTool` path as the LLM tools.
 * 3. Weaknesses: trusting `X-Forwarded-For` unconditionally, deriving identity from IP, a second
 *    message during generation producing two replies, and forms bypassing validation/CRM logic.
 * 4. Design: HMAC session tokens only (random `generateSessionId`, never IP), strict origin
 *    allowlist + CORS, IP limiter used *only* as a throttle, a per-session `WidgetChatCoordinator`
 *    that bridges buffer flushes to engine streams, and supersede semantics that close stale SSE
 *    streams while the merged turn delivers one answer.
 * 5. Extras: localized 401/403/429 bodies, replay-safe history, interactive lead actions reusing
 *    tool validation/rollback, and no-store responses.
 */

import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  SttError,
  executeNativeTool,
  generateSessionId,
  normalizeLanguageTag,
  t,
  validateImageAttachments,
} from '@mia/core';
import type {
  ChatAttachment,
  KnowledgeCitation,
  LeadRecord,
  MessageBatch,
  SessionTokenPayload,
  SmartMessageBuffer,
  SttClient,
  SupportedLanguage,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolName,
  WidgetCardPayload,
} from '@mia/core';
import type {
  WidgetApiOptions,
  WidgetHistoryResponse,
  WidgetSessionResponse,
  WidgetSseEvent,
} from './types.js';

/* -------------------------------------------------------------------------------------------------
 * Errors / helpers
 * ------------------------------------------------------------------------------------------------ */

type JsonStatus = 400 | 401 | 403 | 404 | 415 | 429 | 500 | 502 | 503 | 504;

function errorResponse(c: Context, status: JsonStatus, body: Record<string, unknown>) {
  c.header('Cache-Control', 'no-store');
  return c.json(body, status);
}

function normalizeHint(value: string | undefined | null): SupportedLanguage | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return normalizeLanguageTag(value);
}

function resolveLang(...candidates: Array<string | null | undefined>): SupportedLanguage {
  for (const candidate of candidates) {
    const normalized = normalizeLanguageTag(candidate ?? null);
    if (normalized) return normalized;
  }
  return 'en';
}

function isOriginAllowed(origin: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return false;
  for (const pattern of allowed) {
    if (pattern === '*') return true;
    if (pattern === origin) return true;
    if (pattern.includes('*')) {
      const escaped = pattern
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
        .join('[^/]+');
      if (new RegExp(`^${escaped}$`, 'u').test(origin)) return true;
    }
  }
  return false;
}

/** IP is used strictly for throttling; it never becomes or influences a session id. */
function clientThrottleKey(c: Context, trustProxyHeaders: boolean): string {
  if (trustProxyHeaders) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded) return forwarded;
    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  return 'unknown';
}

function extractSessionToken(c: Context): string | null {
  const authorization = c.req.header('authorization')?.trim();
  if (authorization) {
    const match = /^Bearer\s+(.+)$/iu.exec(authorization);
    if (match?.[1]) return match[1].trim();
  }
  for (const headerName of ['x-mia-session-token', 'x-mia-session'] as const) {
    const header = c.req.header(headerName)?.trim();
    if (header && header !== '') return header;
  }
  return null;
}

function verifySessionToken(
  options: WidgetApiOptions,
  token: string | null,
): { token: string; payload: SessionTokenPayload } | null {
  if (token === null || token === '') return null;
  const verified = options.tokenService.verify(token);
  if (!verified.valid || verified.payload.ch !== 'web') return null;
  return { token, payload: verified.payload };
}

function authenticate(c: Context, options: WidgetApiOptions): { token: string; payload: SessionTokenPayload } | null {
  return verifySessionToken(options, extractSessionToken(c));
}

type MultimodalCapabilities = { voiceEnabled: boolean; visionEnabled: boolean };

function resolveMultimodalCapabilities(options: WidgetApiOptions): MultimodalCapabilities {
  if (options.getMultimodalCapabilities) {
    try {
      const reported = options.getMultimodalCapabilities();
      return {
        voiceEnabled: reported.voiceEnabled === true,
        visionEnabled: reported.visionEnabled === true,
      };
    } catch {
      // Capability reporting must never break bootstrapping; fall back to static config below.
    }
  }
  return {
    voiceEnabled: options.stt?.getConfig().enabled === true,
    visionEnabled: false,
  };
}

function isFileLike(value: unknown): value is File {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function' &&
    typeof (value as { type?: unknown }).type === 'string' &&
    typeof (value as { name?: unknown }).name === 'string'
  );
}

function declaredContentLength(c: Context): number | null {
  const raw = c.req.header('content-length');
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function rateLimitExceeded(c: Context, options: WidgetApiOptions): Response | null {
  if (!options.rateLimiter) return null;
  const observed = options.rateLimiter.consume(clientThrottleKey(c, options.trustProxyHeaders === true));
  if (observed.allowed) return null;
  const retryAfterMs = Math.max(0, observed.resetAtMs - Date.now());
  c.header('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1_000))));
  return errorResponse(c, 429, {
    error: 'rate_limited',
    message: t('en', 'system.rate_limited'),
    retryAfterMs,
  });
}

type BodyRead = { ok: true; value: unknown } | { ok: false };

async function readJsonBody(c: Context): Promise<BodyRead> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function validationDetails(error: z.ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
}

function msUntilNextUtcMidnight(nowMs: number): number {
  const now = new Date(nowMs);
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1_000, next - nowMs);
}

/* -------------------------------------------------------------------------------------------------
 * SSE turn coordinator
 * ------------------------------------------------------------------------------------------------ */

export interface WidgetTurnSubscription extends AsyncIterable<WidgetSseEvent> {
  close(): void;
  readonly closed: boolean;
}

class TurnChannel implements WidgetTurnSubscription {
  private queue: WidgetSseEvent[] = [];
  private waiter: ((result: IteratorResult<WidgetSseEvent>) => void) | null = null;
  closed = false;
  readonly sessionId: string;

  constructor(
    sessionId: string,
    private readonly onClose: (channel: TurnChannel) => void,
  ) {
    this.sessionId = sessionId;
  }

  push(event: WidgetSseEvent): void {
    if (this.closed) return;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter({ value: event, done: false });
      return;
    }
    this.queue.push(event);
  }

  supersede(reason: string): void {
    this.push({ type: 'superseded', reason });
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose(this);
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<WidgetSseEvent> {
    return {
      next: () => {
        const queued = this.queue.shift();
        if (queued !== undefined) return Promise.resolve({ value: queued, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<WidgetSseEvent>>((resolve) => {
          this.waiter = resolve;
        });
      },
    };
  }
}

interface SessionTurns {
  waiting: Set<TurnChannel>;
  active: Set<TurnChannel> | null;
}

const SUPERSEDED_REASON = 'superseded_by_newer_message';

/**
 * Bridges `SmartMessageBuffer` flushes to one `MiaEngine` turn per session and fans engine events
 * out to live SSE subscribers. A newer chat request supersedes the previous subscriber so exactly
 * one stream receives the merged answer.
 */
export class WidgetChatCoordinator {
  private static readonly byBuffer = new WeakMap<SmartMessageBuffer, WidgetChatCoordinator>();

  private readonly engine: WidgetApiOptions['engine'];
  private readonly buffer: SmartMessageBuffer;
  private readonly sessions = new Map<string, SessionTurns>();

  constructor(options: { buffer: SmartMessageBuffer; engine: WidgetApiOptions['engine'] }) {
    if (!options?.buffer || !options.engine) {
      throw new TypeError('WidgetChatCoordinator requires a buffer and an engine.');
    }
    this.buffer = options.buffer;
    this.engine = options.engine;
    this.buffer.setOnFlush((batch, signal) => this.handleBatch(batch, signal));
    WidgetChatCoordinator.byBuffer.set(this.buffer, this);
  }

  static resolve(buffer: SmartMessageBuffer, engine: WidgetApiOptions['engine']): WidgetChatCoordinator {
    const existing = WidgetChatCoordinator.byBuffer.get(buffer);
    if (existing && existing.engine === engine) return existing;
    return new WidgetChatCoordinator({ buffer, engine });
  }

  /** Registers a subscriber that will receive the next turn for this session. */
  subscribe(sessionId: string): WidgetTurnSubscription {
    const state = this.getState(sessionId);
    const channel = new TurnChannel(sessionId, (closed) => {
      state.waiting.delete(closed);
      state.active?.delete(closed);
      this.cleanup(sessionId, state);
    });
    state.waiting.add(channel);
    return channel;
  }

  /** Sends `superseded` to every older stream for this session and closes it. */
  supersedeOthers(sessionId: string, keep: WidgetTurnSubscription, reason: string = SUPERSEDED_REASON): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    for (const channel of [...state.waiting]) {
      if (channel !== keep) channel.supersede(reason);
    }
    if (state.active) {
      for (const channel of [...state.active]) {
        if (channel !== keep) channel.supersede(reason);
      }
    }
  }

  /** Runs the engine for one buffer batch and streams its events to the turn subscribers. */
  async handleBatch(batch: MessageBatch, signal: AbortSignal): Promise<void> {
    const state = this.getState(batch.sessionId);
    if (state.active && state.active.size > 0) {
      for (const old of [...state.active]) old.supersede(SUPERSEDED_REASON);
    }

    // Images from every message in the debounced batch travel into the single merged engine turn.
    const attachments: ChatAttachment[] = batch.messages
      .flatMap((message) => message.attachments ?? [])
      .slice(0, MAX_ATTACHMENTS_PER_MESSAGE);

    const subscribers = new Set(state.waiting);
    state.waiting.clear();
    state.active = subscribers;

    let finished = false;
    try {
      for await (const event of this.engine.processMessage({
        sessionId: batch.sessionId,
        channel: batch.channel,
        text: batch.text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(batch.lang ? { langHint: batch.lang } : {}),
        signal,
      })) {
        if (signal.aborted) break;
        for (const subscriber of subscribers) subscriber.push(event);
        if (event.type === 'done' || event.type === 'error') {
          finished = true;
          break;
        }
      }

      if (!finished && signal.aborted) {
        const reason = abortReason(signal);
        for (const subscriber of subscribers) {
          if (/supersed/iu.test(reason)) {
            subscriber.push({ type: 'superseded', reason: SUPERSEDED_REASON });
          } else {
            subscriber.push({
              type: 'error',
              code: 'aborted',
              message: 'Generation was aborted.',
              retryable: true,
            });
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        for (const subscriber of subscribers) {
          subscriber.push({
            type: 'error',
            code: 'engine_error',
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
          });
        }
      }
    } finally {
      for (const subscriber of subscribers) subscriber.close();
      if (state.active === subscribers) state.active = null;
      this.cleanup(batch.sessionId, state);
    }
  }

  private getState(sessionId: string): SessionTurns {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { waiting: new Set(), active: null };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private cleanup(sessionId: string, state: SessionTurns): void {
    // A newer subscription may have replaced the map entry while the old turn was finishing; never
    // delete a state object that is no longer the active one for this session.
    if (this.sessions.get(sessionId) !== state) return;
    if (state.waiting.size === 0 && (state.active === null || state.active.size === 0)) {
      this.sessions.delete(sessionId);
    }
  }
}

function abortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason.message;
  if (typeof reason === 'string') return reason;
  return '';
}

/* -------------------------------------------------------------------------------------------------
 * Router
 * ------------------------------------------------------------------------------------------------ */

const SessionBodySchema = z.object({
  sessionToken: z.string().min(1).max(2_048).optional(),
  lang: z.string().max(35).optional(),
});

const TypingBodySchema = z.object({
  typing: z.boolean(),
});

const ChatBodySchema = z.object({
  /** Optional when at least one image attachment is present. */
  message: z.string().max(20_000).optional(),
  attachments: z.unknown().optional(),
  typing: z.boolean().optional(),
  lang: z.string().max(35).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

const LeadActionBodySchema = z.object({
  action: z.enum(['submit_lead', 'cancel_lead', 'escalate']),
  lang: z.string().max(35).optional(),
  name: z.string().max(120).optional(),
  phone: z.string().max(64).optional(),
  request_summary: z.string().max(2_000).optional(),
  preferred_time: z.string().max(120).optional(),
  comment: z.string().max(1_000).optional(),
  reason: z.string().max(1_000).optional(),
  contact: z.string().max(200).optional(),
});

export interface WidgetLeadActionResponse {
  ok: boolean;
  lang: SupportedLanguage;
  result: ToolExecutionResult;
  card?: WidgetCardPayload;
  activeLead: LeadRecord | null;
  citations: KnowledgeCitation[];
}

export function createWidgetRouter(options: WidgetApiOptions): Hono {
  if (!options?.storage || !options.engine || !options.buffer || !options.tokenService || !options.knowledge) {
    throw new TypeError('createWidgetRouter requires storage, engine, buffer, tokenService and knowledge.');
  }

  const router = new Hono();
  const allowedOrigins = options.allowedOrigins ?? ['*'];
  const quickReplies = [...(options.defaultQuickReplies ?? [])];
  const coordinator = WidgetChatCoordinator.resolve(options.buffer, options.engine);
  const rateLimiter = options.rateLimiter;

  router.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    const allowed = origin === undefined || isOriginAllowed(origin, allowedOrigins);

    if (allowed && origin !== undefined) {
      c.header('Access-Control-Allow-Origin', allowedOrigins.includes('*') ? '*' : origin);
      c.header('Vary', 'Origin');
    } else if (allowed && allowedOrigins.includes('*')) {
      c.header('Access-Control-Allow-Origin', '*');
    }
    c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-MIA-Session, X-MIA-Session-Token');
    c.header('Access-Control-Max-Age', '86400');
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');

    if (c.req.method === 'OPTIONS') {
      if (!allowed) {
        return errorResponse(c, 403, { error: 'origin_not_allowed', message: 'Origin is not allowed.' });
      }
      return c.body(null, 204);
    }
    if (!allowed) {
      return errorResponse(c, 403, { error: 'origin_not_allowed', message: 'Origin is not allowed.' });
    }

    return await next();
  });

  /* ------------------------------- capability bootstrap ------------------------------- */

  router.get('/api/widget/bootstrap', (c) => {
    const capabilities = resolveMultimodalCapabilities(options);
    return c.json({
      ok: true,
      ...capabilities,
      quickReplies,
    });
  });

  /* ------------------------------- speech-to-text ------------------------------- */

  router.post('/api/widget/transcribe', async (c) => {
    const stt: SttClient | undefined = options.stt;
    if (!stt || !stt.getConfig().enabled) {
      return errorResponse(c, 503, {
        ok: false,
        error: 'Voice transcription is not enabled on this server.',
      });
    }

    const config = stt.getConfig();
    const contentLength = declaredContentLength(c);
    if (contentLength !== null && contentLength > config.maxAudioBytes + 256 * 1024) {
      // 400 (not 413) keeps the widget contract uniform: every rejected upload is actionable.
      return errorResponse(c, 400, {
        ok: false,
        error: `Audio file is too large. Maximum: ${Math.round(config.maxAudioBytes / (1024 * 1024))} MB.`,
      });
    }

    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    let audioBytes: Uint8Array | null = null;
    let mimeType = '';
    let filename: string | undefined;
    let formToken: string | undefined;

    if (contentType.includes('multipart/form-data')) {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.parseBody()) as Record<string, unknown>;
      } catch {
        return errorResponse(c, 400, { ok: false, error: 'Malformed multipart body.' });
      }
      const tokenField = body['sessionToken'];
      if (typeof tokenField === 'string') formToken = tokenField.trim();
      const candidate = body['audio'] ?? body['file'];
      if (!isFileLike(candidate)) {
        return errorResponse(c, 400, {
          ok: false,
          error: 'A multipart "audio" or "file" field is required.',
        });
      }
      audioBytes = new Uint8Array(await candidate.arrayBuffer());
      mimeType = candidate.type;
      filename = candidate.name !== '' ? candidate.name : undefined;
    } else if (contentType.startsWith('audio/')) {
      try {
        audioBytes = new Uint8Array(await c.req.arrayBuffer());
      } catch {
        return errorResponse(c, 400, { ok: false, error: 'Could not read the audio body.' });
      }
      mimeType = contentType.split(';')[0]!.trim();
    } else {
      return errorResponse(c, 415, {
        ok: false,
        error: 'Send multipart/form-data with an "audio" field or a raw audio/* body.',
      });
    }

    const auth = verifySessionToken(options, extractSessionToken(c) ?? formToken ?? null);
    if (!auth) {
      return errorResponse(c, 401, { ok: false, error: 'A valid session token is required.' });
    }
    const session = options.storage.getSession(auth.payload.sid);
    if (!session) {
      return errorResponse(c, 401, { ok: false, error: 'This session no longer exists.' });
    }

    const limited = rateLimitExceeded(c, options);
    if (limited) return limited;

    if (!audioBytes || audioBytes.byteLength === 0) {
      return errorResponse(c, 400, { ok: false, error: 'Audio file is empty.' });
    }

    try {
      const result = await stt.transcribe({
        audio: audioBytes,
        mimeType,
        ...(filename ? { filename } : {}),
      });
      return c.json({
        ok: true,
        text: result.text,
        lang: result.lang ?? resolveLang(session.lang),
      });
    } catch (error) {
      const sttError = error instanceof SttError ? error : null;
      const message = error instanceof Error ? error.message : 'Transcription failed.';
      if (sttError?.code === 'invalid_audio') {
        return errorResponse(c, 400, { ok: false, error: message });
      }
      if (sttError?.code === 'timeout') {
        return errorResponse(c, 504, { ok: false, error: message });
      }
      if (sttError?.code === 'http_error') {
        return errorResponse(c, 502, { ok: false, error: message });
      }
      return errorResponse(c, 502, { ok: false, error: message });
    }
  });

  /* ------------------------------- session bootstrap ------------------------------- */

  router.post('/api/widget/session', async (c) => {
    const read = await readJsonBody(c);
    if (!read.ok) {
      return errorResponse(c, 400, { error: 'invalid_body', message: 'Request body must be valid JSON.' });
    }
    const parsed = SessionBodySchema.safeParse(read.value ?? {});
    if (!parsed.success) {
      return errorResponse(c, 400, {
        error: 'invalid_body',
        message: 'Invalid session request.',
        issues: validationDetails(parsed.error),
      });
    }

    const hint = normalizeHint(parsed.data.lang);
    const providedToken = parsed.data.sessionToken?.trim();
    const capabilities = resolveMultimodalCapabilities(options);

    if (providedToken) {
      const verified = options.tokenService.verify(providedToken);
      if (verified.valid && verified.payload.ch === 'web') {
        const sessionId = verified.payload.sid;
        let session = options.storage.getSession(sessionId);
        if (!session) {
          session = options.storage.getOrCreateSession({
            sessionId,
            channel: 'web',
            lang: hint ?? 'en',
          });
        } else if (hint && normalizeLanguageTag(session.lang) !== hint) {
          session = options.storage.updateSessionLang(sessionId, hint);
        }

        const response: WidgetSessionResponse = {
          sessionToken: providedToken,
          sessionId,
          lang: session.lang,
          activeLead: options.storage.getActiveLead(sessionId),
          quickReplies,
          ...capabilities,
        };
        return c.json(response);
      }
    }

    const sessionId = generateSessionId();
    const session = options.storage.getOrCreateSession({
      sessionId,
      channel: 'web',
      lang: hint ?? 'en',
    });
    const sessionToken = options.tokenService.issue(sessionId, 'web');

    const response: WidgetSessionResponse = {
      sessionToken,
      sessionId,
      lang: session.lang,
      activeLead: options.storage.getActiveLead(sessionId),
      quickReplies,
      ...capabilities,
    };
    return c.json(response);
  });

  /* ------------------------------- history ------------------------------- */

  router.get('/api/widget/history', (c) => {
    const auth = authenticate(c, options);
    if (!auth) {
      return errorResponse(c, 401, { error: 'unauthorized', message: 'A valid session token is required.' });
    }

    const session = options.storage.getSession(auth.payload.sid);
    if (!session) {
      return errorResponse(c, 401, { error: 'session_expired', message: 'This session no longer exists.' });
    }

    const messages = options.storage
      .getRecentMessages(auth.payload.sid, 60)
      .filter(
        (message) =>
          (message.role === 'user' || message.role === 'assistant') &&
          message.content.trim() !== '' &&
          (message.role !== 'assistant' || (message.toolCalls?.length ?? 0) === 0),
      )
      .map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
      }));

    const response: WidgetHistoryResponse = {
      sessionId: auth.payload.sid,
      lang: session.lang,
      messages,
      activeLead: options.storage.getActiveLead(auth.payload.sid),
    };
    return c.json(response);
  });

  /* ------------------------------- typing ------------------------------- */

  router.post('/api/widget/typing', async (c) => {
    const auth = authenticate(c, options);
    if (!auth) {
      return errorResponse(c, 401, { error: 'unauthorized', message: 'A valid session token is required.' });
    }

    const read = await readJsonBody(c);
    if (!read.ok) {
      return errorResponse(c, 400, { error: 'invalid_body', message: 'Request body must be valid JSON.' });
    }
    const parsed = TypingBodySchema.safeParse(read.value ?? {});
    if (!parsed.success) {
      return errorResponse(c, 400, {
        error: 'invalid_body',
        message: 'Invalid typing payload.',
        issues: validationDetails(parsed.error),
      });
    }

    const result = options.buffer.notifyTyping(auth.payload.sid, parsed.data.typing);
    return c.json({ ok: true, ...result });
  });

  /* ------------------------------- chat (SSE) ------------------------------- */

  router.post('/api/widget/chat', async (c) => {
    const auth = authenticate(c, options);
    if (!auth) {
      return errorResponse(c, 401, { error: 'unauthorized', message: 'A valid session token is required.' });
    }

    const read = await readJsonBody(c);
    if (!read.ok) {
      return errorResponse(c, 400, { error: 'invalid_body', message: 'Request body must be valid JSON.' });
    }
    const parsed = ChatBodySchema.safeParse(read.value ?? {});
    if (!parsed.success) {
      return errorResponse(c, 400, {
        error: 'invalid_body',
        message: 'Invalid chat payload.',
        issues: validationDetails(parsed.error),
      });
    }

    const messageText = typeof parsed.data.message === 'string' ? parsed.data.message.trim() : '';
    const attachments = validateImageAttachments(parsed.data.attachments);
    if (!attachments.ok) {
      return errorResponse(c, 400, { error: 'invalid_attachment', message: attachments.error });
    }
    if (messageText === '' && attachments.items.length === 0) {
      return errorResponse(c, 400, { error: 'invalid_body', message: 'Message text is empty.' });
    }

    const sessionId = auth.payload.sid;
    const existingSession = options.storage.getSession(sessionId);
    const session = existingSession
      ? existingSession
      : options.storage.getOrCreateSession({
          sessionId,
          channel: 'web',
          lang: normalizeHint(parsed.data.lang) ?? 'en',
        });
    const lang = resolveLang(normalizeHint(parsed.data.lang), session.lang);

    if (rateLimiter) {
      const observed = rateLimiter.consume(clientThrottleKey(c, options.trustProxyHeaders === true));
      if (!observed.allowed) {
        const retryAfterMs = Math.max(0, observed.resetAtMs - Date.now());
        c.header('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1_000))));
        return errorResponse(c, 429, {
          error: 'rate_limited',
          message: t(lang, 'system.rate_limited'),
          retryAfterMs,
        });
      }
    }

    const subscription = coordinator.subscribe(sessionId);
    let pushResult;
    try {
      pushResult = await options.buffer.push({
        sessionId,
        channel: 'web',
        text: messageText,
        lang,
        ...(attachments.items.length > 0 ? { attachments: attachments.items } : {}),
        ...(parsed.data.typing !== undefined ? { typing: parsed.data.typing } : {}),
        ...(parsed.data.meta !== undefined ? { meta: parsed.data.meta } : {}),
      });
    } catch (error) {
      subscription.close();
      return errorResponse(c, 500, {
        error: 'buffer_error',
        message: error instanceof Error ? error.message : 'Could not queue the message.',
      });
    }

    if (!pushResult.accepted) {
      subscription.close();
      if (pushResult.reason === 'banned') {
        const bannedUntilMs = pushResult.bannedUntil ? Date.parse(pushResult.bannedUntil) : Number.NaN;
        const minutes = Number.isNaN(bannedUntilMs)
          ? 1
          : Math.max(1, Math.ceil((bannedUntilMs - Date.now()) / 60_000));
        return errorResponse(c, 403, {
          error: 'banned',
          message: t(lang, 'system.banned', { minutes }),
          bannedUntil: pushResult.bannedUntil ?? null,
        });
      }
      if (pushResult.reason === 'daily_limit') {
        const retryAfterMs = msUntilNextUtcMidnight(Date.now());
        c.header('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1_000))));
        return errorResponse(c, 429, {
          error: 'daily_limit',
          message: t(lang, 'system.daily_limit'),
          retryAfterMs,
          used: pushResult.used,
          limit: pushResult.limit,
        });
      }
      return errorResponse(c, 400, {
        error: pushResult.reason,
        message: t(lang, 'system.error'),
      });
    }

    coordinator.supersedeOthers(sessionId, subscription);

    return streamSSE(c, async (stream) => {
      let closed = false;
      stream.onAbort(() => {
        closed = true;
        subscription.close();
      });

      try {
        for await (const event of subscription) {
          if (closed) break;
          await stream.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
          });
        }
      } finally {
        subscription.close();
      }
    });
  });

  /* ------------------------------- interactive lead actions ------------------------------- */

  router.post('/api/widget/lead-action', async (c) => {
    const auth = authenticate(c, options);
    if (!auth) {
      return errorResponse(c, 401, { error: 'unauthorized', message: 'A valid session token is required.' });
    }

    const read = await readJsonBody(c);
    if (!read.ok) {
      return errorResponse(c, 400, { error: 'invalid_body', message: 'Request body must be valid JSON.' });
    }
    const parsed = LeadActionBodySchema.safeParse(read.value ?? {});
    if (!parsed.success) {
      return errorResponse(c, 400, {
        error: 'invalid_body',
        message: 'Invalid lead action payload.',
        issues: validationDetails(parsed.error),
      });
    }

    const sessionId = auth.payload.sid;
    const existingSession = options.storage.getSession(sessionId);
    const session = existingSession
      ? existingSession
      : options.storage.getOrCreateSession({
          sessionId,
          channel: 'web',
          lang: normalizeHint(parsed.data.lang) ?? 'en',
        });
    const lang = resolveLang(normalizeHint(parsed.data.lang), session.lang);

    const body = parsed.data;
    const toolName: ToolName =
      body.action === 'submit_lead'
        ? 'submit_lead'
        : body.action === 'cancel_lead'
          ? 'cancel_lead'
          : 'escalate_to_human';
    const toolArgs =
      body.action === 'submit_lead'
        ? {
            name: body.name ?? '',
            phone: body.phone ?? '',
            request_summary: body.request_summary ?? '',
            ...(body.preferred_time !== undefined ? { preferred_time: body.preferred_time } : {}),
            ...(body.comment !== undefined ? { comment: body.comment } : {}),
          }
        : body.action === 'cancel_lead'
          ? { ...(body.reason !== undefined ? { reason: body.reason } : {}) }
          : {
              reason: body.reason ?? '',
              ...(body.contact !== undefined ? { contact: body.contact } : {}),
            };

    const cards: WidgetCardPayload[] = [];
    const citations: KnowledgeCitation[] = [];
    const toolContext: ToolExecutionContext = {
      sessionId,
      channel: 'web',
      lang,
      storage: options.storage,
      knowledge: options.knowledge,
      validationLimits: options.validationLimits,
      nowMs: () => Date.now(),
      ...(options.onLeadEvent ? { onLeadEvent: options.onLeadEvent } : {}),
      ...(options.onAdminAlert ? { onAdminAlert: options.onAdminAlert } : {}),
      onCard: (card) => cards.push(card),
      onCitations: (items) => citations.push(...items),
    };

    try {
      const result = await executeNativeTool(toolName, toolArgs, toolContext);
      const response: WidgetLeadActionResponse = {
        ok: result.ok,
        lang,
        result,
        ...(cards[0] ? { card: cards[0] } : {}),
        activeLead: options.storage.getActiveLead(sessionId),
        citations,
      };
      return c.json(response);
    } catch (error) {
      return errorResponse(c, 500, {
        error: 'lead_action_failed',
        message: error instanceof Error ? error.message : 'Lead action failed.',
      });
    }
  });

  return router;
}
