/**
 * Live CoArena integration suite.
 *
 * Opt-in by design: the suite reads the repo-local `.env` only to obtain the CoArena base URL,
 * model and API key, and skips entirely when no key is configured (CI). The key is never logged,
 * echoed into assertions, or copied into the composed app config; it only reaches the injected
 * `OpenAICompatibleLLMClient`. Locally the tests exercise the real `deepseek-v4-1-flash-1017`
 * model through the full composed app: KB grounding, native tool calling + CRM dispatch, and
 * server-side validation.
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  IpRateLimiter,
  LLMError,
  OpenAICompatibleLLMClient,
  detectLanguage,
} from '@mia/core';
import type {
  KnowledgeCitation,
  LeadRecord,
  LLMClient,
  LLMStreamEvent,
  LLMStreamRequest,
  SupportedLanguage,
} from '@mia/core';
import { LeadSinkDispatcher } from '@mia/integrations';
import type {
  LeadSink,
  LeadSinkEvent,
  SinkConnectionTestResult,
  SinkDispatchResult,
} from '@mia/integrations';
import { createMiaApp, type MiaAppHandle } from '../src/app.js';

/* -------------------------------------------------------------------------------------------------
 * Local environment (values are never printed)
 * ------------------------------------------------------------------------------------------------ */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const ENV_FILE = join(REPO_ROOT, '.env');
const KNOWLEDGE_DIR = join(REPO_ROOT, 'knowledge');
const LIVE_TIMEOUT_MS = 60_000;

type LocalEnv = Record<string, string>;

/** Minimal dotenv parser: comments, `export`, quoted values and inline comments. */
function parseDotEnv(raw: string): LocalEnv {
  const values: LocalEnv = {};
  for (const line of raw.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(trimmed);
    if (!match) continue;
    const key = match[1];
    if (!key) continue;

    let value = (match[2] ?? '').trim();
    const first = value.charAt(0);
    const last = value.charAt(value.length - 1);
    const quoted = value.length >= 2 && (first === '"' || first === "'") && last === first;
    if (!quoted) value = value.replace(/\s+#.*$/u, '').trim();
    if (value.length >= 2 && (value.charAt(0) === '"' || value.charAt(0) === "'")) {
      if (value.charAt(value.length - 1) === value.charAt(0)) value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function readDotEnvSafe(filePath: string): LocalEnv {
  try {
    return existsSync(filePath) ? parseDotEnv(readFileSync(filePath, 'utf8')) : {};
  } catch {
    return {};
  }
}

const LOCAL_ENV = readDotEnvSafe(ENV_FILE);

/** Process env wins over `.env`, matching Node's `--env-file` precedence. */
function setting(key: string): string {
  const fromProcess = process.env[key];
  if (typeof fromProcess === 'string' && fromProcess.trim() !== '') return fromProcess.trim();
  return (LOCAL_ENV[key] ?? '').trim();
}

const COARENA_API_KEY = setting('MIA_LLM_API_KEY');
const COARENA_BASE_URL = (setting('MIA_LLM_BASE_URL') || 'https://coarena.ai/api/v1').replace(
  /\/+$/u,
  '',
);
const COARENA_MODEL = setting('MIA_LLM_MODEL') || 'deepseek-v4-1-flash-1017';

/** Skip the whole suite when no local key is available (CI-safe). */
const hasCoArenaKey =
  COARENA_API_KEY.length > 0 && !/^(?:your|replace|placeholder|changeme)/iu.test(COARENA_API_KEY);

/**
 * Intentionally minimal app env: the live key is injected only into the LLM client and never
 * enters the runtime config that the Studio can read back.
 */
const LIVE_ENV: Record<string, string> = {
  MIA_SESSION_SECRET: 'live-coarena-session-secret-0001',
  MIA_ALLOWED_ORIGINS: '*',
  MIA_RATE_LIMIT_MAX: '10000',
  MIA_RATE_LIMIT_WINDOW_MS: '60000',
};

/* -------------------------------------------------------------------------------------------------
 * Rate-limit tolerance
 * ------------------------------------------------------------------------------------------------ */

/**
 * CoArena advertises 10 requests per 60s; rerunning this live suite back-to-back can therefore
 * produce a legitimate HTTP 429. Retrying inside the client boundary (before the engine sees any
 * event) is safe: no assistant/tool message has been persisted yet, so the round is replayed
 * instead of being duplicated. Auth/config/timeouts are never retried, and a partially streamed
 * round is never replayed.
 */
const FALLBACK_RETRY_DELAYS_MS = [4_000, 8_000, 12_000] as const;
const MAX_TOTAL_RETRY_WAIT_MS = 46_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** CoArena's 429 body carries the exact wait (e.g. "Please try again in 37s"). */
function providerRetryDelayMs(error: unknown): number | null {
  if (!(error instanceof LLMError) || typeof error.details !== 'string') return null;
  const match = /(?:try again in|retry after)\s*(\d+(?:\.\d+)?)\s*(?:s\b|sec(?:onds?)?\b)/iu.exec(
    error.details,
  );
  if (!match) return null;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(Math.ceil(seconds * 1_000) + 750, MAX_TOTAL_RETRY_WAIT_MS);
}

function retryDelayMs(error: unknown, attempt: number): number {
  return (
    providerRetryDelayMs(error) ??
    FALLBACK_RETRY_DELAYS_MS[Math.min(attempt, FALLBACK_RETRY_DELAYS_MS.length - 1)]!
  );
}

function isRetryableLiveError(error: unknown): boolean {
  if (!(error instanceof LLMError) || !error.retryable) return false;
  if (error.code === 'timeout' || error.code === 'aborted' || error.code === 'invalid_config') {
    return false;
  }
  return error.status === undefined || error.status === 429 || error.status >= 500;
}

class RetryingLLMClient implements LLMClient {
  constructor(private readonly inner: LLMClient) {}

  async *streamChat(
    request: LLMStreamRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<LLMStreamEvent> {
    let waitedMs = 0;
    for (let attempt = 0; ; attempt += 1) {
      let emitted = false;
      try {
        for await (const event of this.inner.streamChat(request, signal)) {
          emitted = true;
          yield event;
        }
        return;
      } catch (error) {
        const delayMs = retryDelayMs(error, attempt);
        const retry =
          !emitted &&
          !signal?.aborted &&
          attempt < FALLBACK_RETRY_DELAYS_MS.length &&
          waitedMs + delayMs <= MAX_TOTAL_RETRY_WAIT_MS &&
          isRetryableLiveError(error);
        if (!retry) throw error;
        waitedMs += delayMs;
        await sleep(delayMs, signal);
      }
    }
  }

  testConnection(signal?: AbortSignal) {
    return this.inner.testConnection(signal);
  }
}

/* -------------------------------------------------------------------------------------------------
 * Spy CRM sink
 * ------------------------------------------------------------------------------------------------ */

class SpyLeadSink implements LeadSink {
  readonly id = 'live-spy-crm';
  readonly name = 'Live Spy CRM';
  readonly events: LeadSinkEvent[] = [];

  isEnabled(): boolean {
    return true;
  }

  async sendLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult> {
    this.events.push(event);
    return {
      sinkId: this.id,
      sinkName: this.name,
      ok: true,
      externalId: `spy-${this.events.length}`,
      attempts: 1,
      durationMs: 0,
    };
  }

  async testConnection(): Promise<SinkConnectionTestResult> {
    return { sinkId: this.id, ok: true, message: 'spy sink is always connected', latencyMs: 0 };
  }
}

/* -------------------------------------------------------------------------------------------------
 * Live app + turn helpers
 * ------------------------------------------------------------------------------------------------ */

interface LiveApp {
  app: MiaAppHandle;
  sink: SpyLeadSink;
  dispose: () => Promise<void>;
}

async function createLiveApp(): Promise<LiveApp> {
  const dir = await mkdtemp(join(tmpdir(), 'mia-live-coarena-'));
  const sink = new SpyLeadSink();

  let app: MiaAppHandle;
  try {
    app = await createMiaApp({
      env: { ...LIVE_ENV },
      dataDir: join(dir, 'data'),
      knowledgeDir: KNOWLEDGE_DIR,
      widgetScriptPath: join(dir, 'mia-widget.js'),
      studioDistPath: join(dir, 'studio-dist'),
      storagePath: ':memory:',
      llmClient: new RetryingLLMClient(
        new OpenAICompatibleLLMClient({
          baseUrl: COARENA_BASE_URL,
          apiKey: COARENA_API_KEY,
          model: COARENA_MODEL,
          temperature: 0.2,
          maxTokens: 2_048,
          requestTimeoutMs: 15_000,
        }),
      ),
      dispatcher: new LeadSinkDispatcher([sink]),
      rateLimiter: new IpRateLimiter(10_000, 60_000),
    });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }

  let disposed = false;
  return {
    app,
    sink,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      try {
        await app.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

interface LiveToolEvent {
  name: string;
  status: 'started' | 'completed' | 'failed';
}

interface LiveTurn {
  completed: boolean;
  lang: SupportedLanguage;
  reply: string;
  citations: KnowledgeCitation[];
  activeLead: LeadRecord | null;
  tools: LiveToolEvent[];
  error?: { code: string; message: string; retryable: boolean };
}

/** Drives the real engine and surfaces tool events so native tool execution is provable. */
async function runLiveTurn(
  app: MiaAppHandle,
  sessionId: string,
  text: string,
): Promise<LiveTurn> {
  const turn: LiveTurn = {
    completed: false,
    lang: 'en',
    reply: '',
    citations: [],
    activeLead: null,
    tools: [],
  };

  for await (const event of app.engine.processMessage({ sessionId, channel: 'web', text })) {
    if (event.type === 'done') {
      turn.completed = true;
      turn.lang = event.lang;
      turn.reply = event.reply;
      turn.citations = event.citations;
      turn.activeLead = event.activeLead;
    } else if (event.type === 'tool') {
      turn.tools.push({ name: event.name, status: event.status });
    } else if (event.type === 'error') {
      turn.error = {
        code: event.code,
        message: event.message,
        retryable: event.retryable,
      };
    }
  }

  return turn;
}

function expectCompleted(turn: LiveTurn): void {
  const message = turn.error
    ? `live turn failed: ${turn.error.code}: ${turn.error.message}`
    : 'live turn produced no done event';
  expect(turn.error, message).toBeUndefined();
  expect(turn.completed, message).toBe(true);
}

function expectNoThinkTags(reply: string): void {
  expect(reply).not.toMatch(/<\/?think(?:\s[^>]*)?>/iu);
}

function leadCreatedEvents(sink: SpyLeadSink): LeadSinkEvent[] {
  return sink.events.filter((event) => event.eventType === 'lead_created');
}

/* -------------------------------------------------------------------------------------------------
 * Live tests
 * ------------------------------------------------------------------------------------------------ */

describe.skipIf(!hasCoArenaKey)('live CoArena integration (deepseek-v4-1-flash-1017)', () => {
  it(
    'grounds a Spanish pricing answer in the real knowledge base without think tags',
    async () => {
      const live = await createLiveApp();
      try {
        const turn = await runLiveTurn(
          live.app,
          'live-es-kb-grounding',
          'Hola, ¿cuánto cuesta un taller de cerámica y qué servicios ofrecen?',
        );

        expectCompleted(turn);
        expect(turn.lang).toBe('es');
        expect(turn.reply.trim().length).toBeGreaterThan(0);
        expect(detectLanguage(turn.reply)).toBe('es');

        // Grounded facts from knowledge/example-atelier.md, translated into Spanish.
        expect(turn.reply).toMatch(/65(?:[.,]00)?\s*(?:€|EUR\b|euros?\b)/iu);
        expect(turn.reply).toMatch(/(?:taller|cer[áa]mica|esmaltado|taza|servicios)/iu);
        expect(turn.citations.length).toBeGreaterThan(0);

        expectNoThinkTags(turn.reply);
        expect(live.sink.events).toHaveLength(0);
      } finally {
        await live.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    'executes native submit_lead tool calling and dispatches the lead to the CRM sink',
    async () => {
      const live = await createLiveApp();
      const sessionId = 'live-en-confirmed-booking';
      try {
        const turn = await runLiveTurn(
          live.app,
          sessionId,
          'I confirm my booking: name Elena Petrova, phone +34612345678, service pottery wheel workshop, preferred time Saturday 15:00. Please submit my booking now, all details are confirmed.',
        );

        expectCompleted(turn);
        expect(turn.tools).toContainEqual({ name: 'submit_lead', status: 'completed' });

        const lead = live.app.storage.getActiveLead(sessionId);
        expect(lead).not.toBeNull();
        expect(lead?.phoneNormalized).toBe('+34612345678');
        expect(lead?.name ?? '').toMatch(/elena/iu);
        expect(lead?.requestSummary ?? '').toMatch(/(?:workshop|pottery|wheel)/iu);
        expect(turn.activeLead?.phoneNormalized).toBe('+34612345678');

        const created = leadCreatedEvents(live.sink);
        expect(created.length).toBeGreaterThanOrEqual(1);
        expect(created[0]?.lead?.phoneNormalized).toBe('+34612345678');
        expect(created[0]?.sessionId).toBe(sessionId);

        expect(turn.reply.trim().length).toBeGreaterThan(0);
        expectNoThinkTags(turn.reply);
      } finally {
        await live.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    'rejects an invalid phone, persists no lead, dispatches nothing and asks for a fix',
    async () => {
      const live = await createLiveApp();
      const sessionId = 'live-en-invalid-phone';
      try {
        const turn = await runLiveTurn(
          live.app,
          sessionId,
          'Book me for a workshop, name Ivan Smirnov, phone +7abc1234567, confirmed.',
        );

        expectCompleted(turn);
        expect(turn.activeLead).toBeNull();
        expect(live.app.storage.getActiveLead(sessionId)).toBeNull();
        expect(leadCreatedEvents(live.sink)).toHaveLength(0);
        expect(turn.tools).not.toContainEqual({ name: 'submit_lead', status: 'completed' });

        expect(turn.reply.trim().length).toBeGreaterThan(0);
        expect(turn.reply).toMatch(
          /(?:phone|telephone|number|tel[ée]fono|n[úu]mero|телефон|номер)/iu,
        );
        expect(turn.reply).toMatch(
          /(?:valid|invalid|digits?|numeric|format|correct|provide|send|share|check|fix|wrong|error|solo|sólo|correcto|válido|укаж|коррект|провер|цифр)/iu,
        );
        expectNoThinkTags(turn.reply);
      } finally {
        await live.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );
});
