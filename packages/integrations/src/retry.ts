/**
 * Shared HTTP retry helper for CRM/notification sinks.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: CRM calls used a single un-timed `fetch`; a 503 or a dropped connection silently
 *    lost the lead while the client had already been told "заявка оформлена".
 * 2. Integration: every sink (`amocrm`, `bitrix24`, `sheets`, `telegram_notify`, `webhook`) funnels
 *    its network calls through this module so retry/timeout/error semantics are identical.
 * 3. Weaknesses: no timeout (hung sockets), retrying validation errors (400/401/403/404/422 wastes
 *    quota and multiplies side effects), no jitter (thundering herd), no `Retry-After` support.
 * 4. Design: bounded exponential backoff + jitter on network errors, 429 and 5xx only; honour
 *    `Retry-After`; per-attempt `AbortSignal.timeout`; external aborts never retried; final
 *    responses (including non-2xx) are returned to callers for precise per-sink error reporting.
 * 5. Extras: `assertResponseOk` / `errorMessage` helpers, attempt counting for
 *    `SinkDispatchResult.attempts`, and abort-aware sleeping with zero leaked timers.
 */

import type { LeadSinkEvent, RetryOptions } from './types.js';

export interface RetryRequestOptions extends RetryOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

export interface RetryResponse {
  response: Response;
  attempts: number;
  durationMs: number;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 300;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 10_000;
const ERROR_BODY_LIMIT = 2_000;

export class IntegrationRequestError extends Error {
  readonly attempts: number;
  readonly retryable: boolean;

  constructor(message: string, options: { attempts: number; retryable: boolean; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'IntegrationRequestError';
    this.attempts = options.attempts;
    this.retryable = options.retryable;
  }
}

export class IntegrationHttpError extends Error {
  readonly status: number;
  readonly details: string;
  readonly url: string;

  constructor(url: string, status: number, details: string) {
    const safeUrl = redactUrl(url);
    super(`HTTP ${status} from ${safeUrl}${details ? `: ${details}` : ''}`);
    this.name = 'IntegrationHttpError';
    this.status = status;
    this.details = details;
    this.url = safeUrl;
  }
}

/**
 * Redacts credentials embedded in URLs (Bitrix webhook tokens, Telegram bot tokens, Sheets ids,
 * query-string secrets) before they can reach logs, audit rows or API responses.
 */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const pathname = url.pathname
      .split('/')
      .map((segment) => (segment.length >= 20 ? '***' : segment))
      .join('/');
    const query = [...url.searchParams.keys()]
      .map((key) => `${encodeURIComponent(key)}=***`)
      .join('&');
    return `${url.protocol}//${url.host}${pathname}${query ? `?${query}` : ''}`;
  } catch {
    return raw.replace(/[?#].*$/u, '');
  }
}

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function truncate(value: string, max = ERROR_BODY_LIMIT): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Request aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException('Request aborted', 'AbortError'));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfter(header: string | null): number | null {
  if (header === null) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, MAX_BACKOFF_MS);
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) return Math.min(Math.max(0, dateMs - Date.now()), MAX_BACKOFF_MS);
  return null;
}

function backoffDelay(attempt: number, baseDelayMs: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) return retryAfterMs;
  const exponential = baseDelayMs * 2 ** attempt;
  const jitter = Math.random() * baseDelayMs * 0.5;
  return Math.min(exponential + jitter, MAX_BACKOFF_MS);
}

/**
 * Executes an HTTP request with bounded retries on retryable failures.
 * The final response is returned even for 4xx so the sink can report the provider's message.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  options: RetryRequestOptions = {},
): Promise<RetryResponse> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new IntegrationRequestError('No fetch implementation is available', {
      attempts: 0,
      retryable: false,
    });
  }

  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal ?? init.signal ?? undefined;
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      throw new IntegrationRequestError('Request aborted', { attempts: attempt, retryable: false });
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const attemptSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    try {
      const response = await fetchFn(url, {
        ...init,
        method: options.method ?? init.method ?? 'GET',
        headers: { ...(init.headers as Record<string, string> | undefined), ...options.headers },
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal: attemptSignal,
      });
      const attempts = attempt + 1;

      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
        // Drain the retryable body so the socket can be reused by the next attempt.
        try {
          await response.arrayBuffer();
        } catch {
          // Body may already be closed; retry regardless.
        }
        await sleep(backoffDelay(attempt, baseDelayMs, retryAfter), signal);
        continue;
      }

      return { response, attempts, durationMs: Date.now() - startedAt };
    } catch (error) {
      lastError = error;
      if (signal?.aborted) {
        throw new IntegrationRequestError('Request aborted', { attempts: attempt + 1, retryable: false, cause: error });
      }
      if (attempt >= maxRetries) break;
      await sleep(backoffDelay(attempt, baseDelayMs, null), signal);
    }
  }

  const attempts = maxRetries + 1;
  throw new IntegrationRequestError(
    `Request to ${redactUrl(url)} failed after ${attempts} attempt${attempts === 1 ? '' : 's'}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    { attempts, retryable: true, cause: lastError },
  );
}

/** Reads a bounded error body without throwing. */
export async function readResponseBody(response: Response): Promise<string> {
  try {
    return truncate(await response.text());
  } catch {
    return '<failed to read response body>';
  }
}

/** Throws `IntegrationHttpError` for non-2xx responses. */
export async function assertResponseOk(response: Response, url: string, label?: string): Promise<void> {
  if (response.ok) return;
  const details = await readResponseBody(response);
  throw new IntegrationHttpError(url, response.status, `${label ? `${label}: ` : ''}${details}`);
}

/** Human-readable one-line error for `SinkDispatchResult.error`. */
export function errorMessage(error: unknown): string {
  if (error instanceof IntegrationHttpError) {
    return `HTTP ${error.status}: ${error.details || '(empty body)'}`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Attempts carried by an error, when available. */
export function errorAttempts(error: unknown, fallback = 1): number {
  if (error instanceof IntegrationRequestError) return Math.max(1, error.attempts);
  return Math.max(1, fallback);
}

/** Truncates free text for notes/subjects without splitting on multi-byte boundaries. */
export function truncateText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Finds a successfully dispatched external id for a sink on the lead's persisted CRM results.
 * Reused by cancellation/escalation flows that must update the exact remote record.
 */
export function findSinkExternalId(event: LeadSinkEvent, sinkId: string): string | null {
  const hit = (event.lead?.crmResults ?? []).find(
    (result) =>
      result.sinkId === sinkId &&
      result.ok &&
      typeof result.externalId === 'string' &&
      result.externalId.trim() !== '',
  );
  return hit?.externalId?.trim() ?? null;
}
