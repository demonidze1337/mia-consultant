/**
 * Local / OpenAI-compatible Speech-to-Text (Whisper) client.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: voice input was a UI stub — the widget offered a microphone that silently uploaded
 *    nothing, and the server had no transcription route at all.
 * 2. Integration: `@mia/channels` exposes `/api/widget/transcribe` and Telegram voice notes; both
 *    call this client. `SttConfig` is the shared persisted contract (Studio / env / server).
 * 3. Weaknesses: blindly assuming one endpoint shape breaks either native `whisper.cpp` HTTP or
 *    OpenAI-compatible servers (`faster-whisper-server`, `speaches`, OpenAI, Groq); unbounded audio
 *    uploads are a memory/DoS hazard; provider errors may echo the API key.
 * 4. Design: one tiny `SttClient` with strict MIME/size validation, endpoint resolution by URL
 *    suffix (`/inference` vs `/audio/transcriptions`), timeout via `AbortController`, provider
 *    error truncation + secret redaction, and JSON/plain-text response tolerance.
 * 5. Extras: `testConnection()` that tolerates 4xx from native servers (they only accept POST),
 *    and a copy-on-read config snapshot so live updates cannot mutate in-flight requests.
 */

import type { SttConfig, SttProviderId, SttTranscriptionResult } from './contracts.js';

/* -------------------------------------------------------------------------------------------------
 * Defaults & constants
 * ------------------------------------------------------------------------------------------------ */

export const DEFAULT_STT_CONFIG: SttConfig = {
  enabled: false,
  provider: 'whisper_local',
  baseUrl: 'http://127.0.0.1:8000/v1',
  model: 'whisper-1',
  timeoutMs: 30_000,
  maxAudioBytes: 10 * 1024 * 1024,
};

/** MIME types accepted from browsers (`MediaRecorder`) and Telegram voice notes. */
export const ALLOWED_AUDIO_MIME_TYPES = [
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/flac',
  'audio/m4a',
  'audio/x-m4a',
] as const;

export type AllowedAudioMimeType = (typeof ALLOWED_AUDIO_MIME_TYPES)[number];

const AUDIO_EXTENSIONS: Record<AllowedAudioMimeType, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
};

const MAX_ERROR_BODY_CHARS = 500;

/* -------------------------------------------------------------------------------------------------
 * Errors
 * ------------------------------------------------------------------------------------------------ */

export type SttErrorCode =
  | 'disabled'
  | 'invalid_config'
  | 'invalid_audio'
  | 'http_error'
  | 'timeout'
  | 'network_error'
  | 'invalid_response';

export class SttError extends Error {
  readonly code: SttErrorCode;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(
    message: string,
    options: { code: SttErrorCode; retryable?: boolean; status?: number; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SttError';
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
  }
}

/* -------------------------------------------------------------------------------------------------
 * Audio validation
 * ------------------------------------------------------------------------------------------------ */

export type AudioUploadValidation =
  | { ok: true; cleanMime: string; extension: string }
  | { ok: false; error: string };

/** `audio/ogg; codecs=opus` -> `audio/ogg` (lower-cased, trimmed). */
export function normalizeAudioMimeType(rawMimeType: string): string {
  if (typeof rawMimeType !== 'string') return '';
  return rawMimeType.split(';')[0]!.trim().toLowerCase();
}

export function isAllowedAudioMimeType(mimeType: string): mimeType is AllowedAudioMimeType {
  return (ALLOWED_AUDIO_MIME_TYPES as readonly string[]).includes(mimeType);
}

function formatMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

/**
 * Validates an audio buffer before it is sent to the STT endpoint.
 * Empty bodies, unknown MIME types and oversized uploads are rejected with actionable messages.
 */
export function validateAudioUpload(
  bytes: Uint8Array,
  mimeType: string,
  maxBytes: number,
): AudioUploadValidation {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return { ok: false, error: 'Audio file is empty.' };
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { ok: false, error: 'Invalid audio size limit.' };
  }
  if (bytes.byteLength > maxBytes) {
    return {
      ok: false,
      error: `Audio file is too large (${formatMegabytes(bytes.byteLength)}). Maximum: ${formatMegabytes(maxBytes)}.`,
    };
  }

  const cleanMime = normalizeAudioMimeType(mimeType);
  if (!isAllowedAudioMimeType(cleanMime)) {
    return {
      ok: false,
      error: cleanMime === ''
        ? 'Audio MIME type is required.'
        : `Unsupported audio type "${cleanMime}". Send WebM, OGG, MP4/M4A, MP3, WAV or FLAC audio.`,
    };
  }

  return { ok: true, cleanMime, extension: AUDIO_EXTENSIONS[cleanMime] };
}

/* -------------------------------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------------------------------ */

function trimToUndefined(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function normalizeConfig(input: SttConfig): SttConfig {
  if (!input || typeof input !== 'object') {
    throw new SttError('STT config is required.', { code: 'invalid_config' });
  }
  const provider: SttProviderId =
    input.provider === 'openai_compat' || input.provider === 'custom' || input.provider === 'whisper_local'
      ? input.provider
      : 'whisper_local';
  const baseUrl = trimToUndefined(input.baseUrl);
  if (!baseUrl) throw new SttError('STT baseUrl is required.', { code: 'invalid_config' });

  const timeoutMs = input.timeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    throw new SttError('STT timeoutMs must be a positive number.', { code: 'invalid_config' });
  }
  const maxAudioBytes = input.maxAudioBytes;
  if (!Number.isFinite(maxAudioBytes) || maxAudioBytes < 1) {
    throw new SttError('STT maxAudioBytes must be a positive number.', { code: 'invalid_config' });
  }

  return {
    enabled: input.enabled === true,
    provider,
    baseUrl,
    ...(trimToUndefined(input.apiKey) ? { apiKey: trimToUndefined(input.apiKey) } : {}),
    model: trimToUndefined(input.model) ?? 'whisper-1',
    ...(trimToUndefined(input.language) ? { language: trimToUndefined(input.language) } : {}),
    timeoutMs,
    maxAudioBytes,
  };
}

function assertHttpUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (error) {
    throw new SttError(`STT baseUrl is not a valid URL: ${baseUrl}`, {
      code: 'invalid_config',
      cause: error,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SttError(`Unsupported STT baseUrl protocol: ${parsed.protocol}`, { code: 'invalid_config' });
  }
  return parsed.toString();
}

function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join('***');
}

function truncate(value: string, max = MAX_ERROR_BODY_CHARS): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function sanitizeFilename(raw: string | undefined, extension: string): string {
  const fallback = `audio.${extension}`;
  if (typeof raw !== 'string') return fallback;
  const base = raw.replace(/\\/gu, '/').split('/').pop() ?? '';
  const cleaned = base
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[^A-Za-z0-9._ -]/gu, '_')
    .replace(/^\.+/u, '')
    .trim()
    .slice(0, 120);
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback;
  return /\.[A-Za-z0-9]{1,8}$/u.test(cleaned) ? cleaned : `${cleaned}.${extension}`;
}

interface ResolvedSttEndpoint {
  /** Full URL that accepts the multipart transcription POST. */
  url: string;
  /** Native `whisper.cpp` HTTP server (`/inference`) has a different payload contract. */
  native: boolean;
  /** Root used for `/models` connection probes. */
  modelsUrl: string;
}

function resolveEndpoint(config: SttConfig): ResolvedSttEndpoint {
  const validated = assertHttpUrl(config.baseUrl.trim()).replace(/\/+$/u, '');
  if (validated.endsWith('/inference')) {
    const root = validated.slice(0, -'/inference'.length);
    return { url: validated, native: true, modelsUrl: `${root}/models` };
  }
  if (validated.endsWith('/audio/transcriptions')) {
    const root = validated.slice(0, -'/audio/transcriptions'.length);
    return { url: validated, native: false, modelsUrl: `${root}/models` };
  }
  return { url: `${validated}/audio/transcriptions`, native: false, modelsUrl: `${validated}/models` };
}

function timeoutSignal(timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
  timedOut: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
    timedOut: () => timedOut,
  };
}

/* -------------------------------------------------------------------------------------------------
 * SttClient
 * ------------------------------------------------------------------------------------------------ */

export interface SttConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

export interface SttTranscribeInput {
  audio: Uint8Array;
  mimeType: string;
  filename?: string;
  language?: string;
}

export class SttClient {
  private config: SttConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: SttConfig = DEFAULT_STT_CONFIG, fetchImpl: typeof fetch = fetch) {
    this.config = normalizeConfig(config);
    if (typeof fetchImpl !== 'function') {
      throw new SttError('No fetch implementation is available for STT.', { code: 'invalid_config' });
    }
    this.fetchImpl = fetchImpl;
  }

  /** Replaces the live config atomically so the next request uses the new endpoint/timeouts. */
  updateConfig(next: SttConfig): void {
    this.config = normalizeConfig(next);
  }

  /** Returns a defensive copy; callers cannot mutate the client's live configuration. */
  getConfig(): SttConfig {
    return { ...this.config };
  }

  async transcribe(input: SttTranscribeInput): Promise<SttTranscriptionResult> {
    const config = this.config;
    if (!config.enabled) {
      throw new SttError('Voice transcription is not enabled.', { code: 'disabled' });
    }

    const validation = validateAudioUpload(input.audio, input.mimeType, config.maxAudioBytes);
    if (!validation.ok) {
      throw new SttError(validation.error, { code: 'invalid_audio' });
    }

    const endpoint = resolveEndpoint(config);
    const startedAt = Date.now();
    const requestedLanguage = trimToUndefined(input.language) ?? config.language;

    const form = new FormData();
    const filename = sanitizeFilename(input.filename, validation.extension);
    form.append('file', new Blob([input.audio as unknown as ArrayBuffer], { type: validation.cleanMime }), filename);
    form.append('response_format', 'json');
    if (!endpoint.native) {
      form.append('model', config.model);
    }
    if (requestedLanguage) {
      form.append('language', requestedLanguage);
    }

    const timeout = timeoutSignal(config.timeoutMs);
    let response: Response;
    try {
      try {
        response = await this.fetchImpl(endpoint.url, {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/plain',
            ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
          },
          body: form,
          signal: timeout.signal,
        });
      } catch (error) {
        if (timeout.timedOut()) {
          throw new SttError(`STT request timed out after ${config.timeoutMs} ms`, {
            code: 'timeout',
            retryable: true,
          });
        }
        throw new SttError(
          `Failed to reach the STT endpoint: ${redactSecret(
            error instanceof Error ? error.message : String(error),
            config.apiKey,
          )}`,
          { code: 'network_error', retryable: true, cause: error },
        );
      }

      let raw = '';
      try {
        raw = truncate(await response.text());
      } catch {
        raw = '';
      }

      if (!response.ok) {
        const details = redactSecret(raw.trim(), config.apiKey);
        throw new SttError(
          `STT endpoint responded with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${
            details ? `: ${details}` : ''
          }`,
          {
            code: 'http_error',
            retryable: response.status === 429 || response.status >= 500,
            status: response.status,
          },
        );
      }

      const text = extractTranscript(raw, response.headers.get('content-type'));
      return {
        text,
        ...(requestedLanguage ? { lang: requestedLanguage } : {}),
        durationMs: Date.now() - startedAt,
        provider: config.provider,
      };
    } finally {
      timeout.cleanup();
    }
  }

  /**
   * Best-effort reachability probe used by the Studio "Test STT" button.
   * Tries `/models` first (OpenAI-compatible) and falls back to the transcription URL; native
   * `whisper.cpp` answers a GET with 4xx, which still proves the server is alive.
   */
  async testConnection(): Promise<SttConnectionTestResult> {
    const startedAt = Date.now();
    const config = this.config;
    const elapsed = (): number => Date.now() - startedAt;

    let endpoint: ResolvedSttEndpoint;
    try {
      endpoint = resolveEndpoint(config);
    } catch (error) {
      return {
        ok: false,
        message: redactSecret(error instanceof Error ? error.message : String(error), config.apiKey),
        latencyMs: elapsed(),
      };
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    };
    const probe = async (url: string): Promise<Response> => {
      const timeout = timeoutSignal(Math.min(config.timeoutMs, 15_000));
      try {
        return await this.fetchImpl(url, { method: 'GET', headers, signal: timeout.signal });
      } finally {
        timeout.cleanup();
      }
    };

    try {
      if (!endpoint.native) {
        try {
          const models = await probe(endpoint.modelsUrl);
          if (models.ok) {
            return { ok: true, message: 'Connected to the transcription endpoint.', latencyMs: elapsed() };
          }
          if (models.status === 401 || models.status === 403) {
            return {
              ok: false,
              message: `Authentication failed (HTTP ${models.status}). Check the API key.`,
              latencyMs: elapsed(),
            };
          }
          // 404/405 means the server simply does not expose /models; probe the real endpoint next.
        } catch {
          // Fall through to the transcription endpoint probe.
        }
      }

      try {
        const response = await probe(endpoint.url);
        if (response.status < 500) {
          return {
            ok: true,
            message: `STT endpoint is reachable (HTTP ${response.status}).`,
            latencyMs: elapsed(),
          };
        }
        return {
          ok: false,
          message: `STT endpoint returned HTTP ${response.status}.`,
          latencyMs: elapsed(),
        };
      } catch (error) {
        return {
          ok: false,
          message: `Connection failed: ${redactSecret(
            error instanceof Error ? error.message : String(error),
            config.apiKey,
          )}`,
          latencyMs: elapsed(),
        };
      }
    } catch (error) {
      return {
        ok: false,
        message: `Connection failed: ${redactSecret(
          error instanceof Error ? error.message : String(error),
          config.apiKey,
        )}`,
        latencyMs: elapsed(),
      };
    }
  }
}

function extractTranscript(raw: string, contentType: string | null): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';

  if (trimmed.startsWith('{')) {
    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch (error) {
      throw new SttError('STT endpoint returned malformed JSON.', { code: 'invalid_response', cause: error });
    }
    if (payload && typeof payload === 'object') {
      const text = (payload as { text?: unknown }).text;
      if (typeof text !== 'string') {
        throw new SttError('STT endpoint response did not contain a text field.', {
          code: 'invalid_response',
        });
      }
      return text.trim();
    }
    throw new SttError('STT endpoint returned an unexpected JSON payload.', { code: 'invalid_response' });
  }

  const normalizedType = (contentType ?? '').toLowerCase();
  if (normalizedType.includes('text/') || normalizedType.includes('application/octet-stream')) {
    return trimmed;
  }

  throw new SttError('STT endpoint returned an unsupported response format.', { code: 'invalid_response' });
}
