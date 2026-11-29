/**
 * LLM integration for MIA Consultant.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: a single hardcoded provider, no hardware profiles, and JSON "tool calls" faked by
 *    parsing free text (which produced double, contradictory replies).
 * 2. Integration: `MiaEngine` streams tokens to channels, executes native tools, and the Studio
 *    shows hardware presets + BYOK providers. `LLMConfig` is the shared contract.
 * 3. Weaknesses: no `AbortSignal` support (cancelled generations kept streaming), npm provider SDKs
 *    pulled in heavy deps, SSE tool-call deltas were dropped, and errors hid provider responses.
 * 4. Design: a tiny `LLMClient` interface; one OpenAI-compatible implementation over `fetch` with a
 *    robust SSE/NDJSON line parser, indexed tool-call accumulation (`id` + `name` + `arguments`
 *    fragments), explicit timeout/abort errors, and non-2xx bodies surfaced verbatim.
 * 5. Extras: presets for every hardware tier + cloud BYOK, non-streaming JSON fallback, tolerant
 *    repeated tool-name chunks, `testConnection()` for the Studio, and `createLLMClient()` factory.
 */

import type {
  ChatAttachment,
  HardwarePreset,
  LLMConfig,
  LLMProviderId,
} from './contracts.js';
import type { OpenAIToolDefinition } from './tools.js';

/* -------------------------------------------------------------------------------------------------
 * Presets
 * ------------------------------------------------------------------------------------------------ */

export const HARDWARE_PRESETS: readonly HardwarePreset[] = [
  {
    id: 'recommended_8_16gb',
    label: 'Recommended (8–16 GB RAM / Apple Silicon)',
    description: 'Best balance of speed, multilingual quality and reliable native tool calling.',
    recommendedRam: '8–16 GB',
    provider: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen3.5:4b',
    alternatives: ['qwen3:4b', 'gemma4:e4b'],
  },
  {
    id: 'weak_cpu_8gb',
    label: 'Weak PC / CPU only (~8 GB RAM)',
    description: 'Minimal memory footprint with fast CPU responses; lighter reasoning.',
    recommendedRam: '~8 GB',
    provider: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen3:1.7b',
    alternatives: ['phi4-mini', 'gemma3:1b'],
  },
  {
    id: 'medium_16gb',
    label: 'Medium PC (16 GB RAM)',
    description: 'Higher quality answers with a comfortable memory headroom.',
    recommendedRam: '16 GB',
    provider: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen3.5:4b',
    alternatives: ['qwen3:8b', 'gemma4'],
  },
  {
    id: 'powerful_gpu_24gb',
    label: 'Powerful machine (24–32+ GB RAM / VRAM)',
    description: 'Large local models for complex dialogs and precise tool use.',
    recommendedRam: '24–32+ GB',
    provider: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'thinkingmachines/inkling-2-mini',
    alternatives: ['raon-1-mini', 'qwen3:14b'],
  },
  {
    id: 'cloud_byok',
    label: 'Cloud BYOK (any hardware, your own key)',
    description: 'OpenRouter with free and premium models; no billing layer baked into MIA.',
    recommendedRam: 'Any',
    provider: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'thinkingmachines/inkling-2-mini',
    alternatives: ['raon-1-mini', 'openai/gpt-4o-mini', 'google/gemini-2.5-flash'],
  },
];

export interface CloudProviderPreset {
  id: LLMProviderId;
  label: string;
  description: string;
  baseUrl: string;
  defaultModel: string;
  requiresApiKey: boolean;
}

export const CLOUD_PROVIDER_PRESETS: readonly CloudProviderPreset[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    description: 'One key for many providers, including free models.',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'thinkingmachines/inkling-2-mini',
    requiresApiKey: true,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    description: 'Official OpenAI Chat Completions API.',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    requiresApiKey: true,
  },
  {
    id: 'gemini',
    label: 'Google Gemini (OpenAI-compatible)',
    description: 'Gemini models through the OpenAI-compatible endpoint.',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    requiresApiKey: true,
  },
  {
    id: 'custom',
    label: 'Custom OpenAI-compatible endpoint',
    description: 'Any server exposing /chat/completions (llama.cpp, vLLM, LM Studio, …).',
    baseUrl: '',
    defaultModel: '',
    requiresApiKey: false,
  },
];

export function getHardwarePreset(id: HardwarePreset['id']): HardwarePreset | undefined {
  return HARDWARE_PRESETS.find((preset) => preset.id === id);
}

export function getCloudProviderPreset(id: LLMProviderId): CloudProviderPreset | undefined {
  return CLOUD_PROVIDER_PRESETS.find((preset) => preset.id === id);
}

/* -------------------------------------------------------------------------------------------------
 * Client contract
 * ------------------------------------------------------------------------------------------------ */

export interface LLMToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export type LLMMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LLMMessage {
  role: LLMMessageRole;
  content: string;
  /** Set for assistant messages that requested tools. */
  toolCalls?: LLMToolCall[];
  /** Set for `tool` messages; must match the assistant tool call id. */
  toolCallId?: string;
  /** Optional image parts; serialized as OpenAI-compatible `image_url` content parts for users. */
  attachments?: ChatAttachment[];
}

export interface LLMUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface LLMStreamRequest {
  messages: LLMMessage[];
  tools?: readonly OpenAIToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  model?: string;
  toolChoice?: 'auto' | 'none' | 'required';
}

export type LLMStreamEvent =
  | { type: 'delta'; text: string }
  | {
      type: 'tool_call_delta';
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | {
      type: 'done';
      content: string;
      toolCalls: LLMToolCall[];
      finishReason: string | null;
      usage?: LLMUsage;
    };

export interface LLMConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
  model?: string;
}

export interface LLMClient {
  streamChat(request: LLMStreamRequest, signal?: AbortSignal): AsyncIterable<LLMStreamEvent>;
  testConnection(signal?: AbortSignal): Promise<LLMConnectionTestResult>;
  /** Optional runtime config snapshot; used by the engine to honour `supportsVision`. */
  getConfig?(): LLMConfig;
}

/* -------------------------------------------------------------------------------------------------
 * Errors
 * ------------------------------------------------------------------------------------------------ */

export type LLMErrorCode =
  | 'http_error'
  | 'timeout'
  | 'aborted'
  | 'network_error'
  | 'stream_error'
  | 'provider_error'
  | 'invalid_config';

export class LLMError extends Error {
  readonly code: LLMErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  readonly details?: string;

  constructor(
    message: string,
    options: { code: LLMErrorCode; retryable?: boolean; status?: number; details?: string; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'LLMError';
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.details = options.details;
  }
}

export class LLMHttpError extends LLMError {
  constructor(status: number, statusText: string, details: string) {
    super(`LLM endpoint responded with HTTP ${status}${statusText ? ` ${statusText}` : ''}`, {
      code: 'http_error',
      retryable: status === 429 || status >= 500,
      status,
      details,
    });
    this.name = 'LLMHttpError';
  }
}

export class LLMTimeoutError extends LLMError {
  constructor(timeoutMs: number) {
    super(`LLM request timed out after ${timeoutMs} ms`, { code: 'timeout', retryable: true });
    this.name = 'LLMTimeoutError';
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError')
  );
}

/* -------------------------------------------------------------------------------------------------
 * OpenAI-compatible client
 * ------------------------------------------------------------------------------------------------ */

export interface OpenAICompatibleClientOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  /** Per-request timeout in milliseconds (default: 60_000; 0 disables). */
  requestTimeoutMs?: number;
  /** Whether the model accepts OpenAI-compatible `image_url` parts (default: true). */
  supportsVision?: boolean;
  provider?: LLMProviderId;
  presetId?: HardwarePreset['id'];
  headers?: Record<string, string>;
  fetchFn?: typeof fetch;
}

interface OpenAIChunkToolCall {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChunkChoice {
  delta?: {
    content?: string | null;
    /** Private chain-of-thought (reasoning models). Deliberately never surfaced as user content. */
    reasoning_content?: string | null;
    tool_calls?: OpenAIChunkToolCall[];
  };
  message?: {
    content?: string | null;
    /** Private chain-of-thought (reasoning models). Deliberately never surfaced as user content. */
    reasoning_content?: string | null;
    tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
  };
  finish_reason?: string | null;
}

interface OpenAIChunk {
  choices?: OpenAIChunkChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string; type?: string; code?: string | number } | string;
}

interface AbortContext {
  signal: AbortSignal;
  cleanup: () => void;
  timedOut: () => boolean;
}

function createAbortContext(external: AbortSignal | undefined, timeoutMs: number): AbortContext {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = (): void => controller.abort();

  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
    timedOut: () => timedOut,
  };
}

function mapUsage(raw: OpenAIChunk['usage']): LLMUsage | undefined {
  if (!raw) return undefined;
  return {
    ...(typeof raw.prompt_tokens === 'number' ? { promptTokens: raw.prompt_tokens } : {}),
    ...(typeof raw.completion_tokens === 'number' ? { completionTokens: raw.completion_tokens } : {}),
    ...(typeof raw.total_tokens === 'number' ? { totalTokens: raw.total_tokens } : {}),
  };
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed === '') throw new LLMError('LLM baseUrl is required', { code: 'invalid_config' });
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new LLMError(`LLM baseUrl is not a valid URL: ${baseUrl}`, { code: 'invalid_config', cause: error });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LLMError(`Unsupported LLM baseUrl protocol: ${parsed.protocol}`, { code: 'invalid_config' });
  }
  return trimmed;
}

function extractProviderError(payload: OpenAIChunk): string | null {
  if (!payload.error) return null;
  if (typeof payload.error === 'string') return payload.error;
  return payload.error.message ?? payload.error.code?.toString() ?? 'unknown provider error';
}

function truncate(value: string, max = 2_000): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/* -------------------------------------------------------------------------------------------------
 * Reasoning-token filtering
 * ------------------------------------------------------------------------------------------------ */

const THINK_OPEN_TAGS = ['<think', '<｜dsml｜', '<|dsml|'] as const;
const THINK_CLOSE_TAGS = ['</think', '</｜dsml｜', '</|dsml|'] as const;
/** Upper bound for whitespace/attribute text between `think` and its closing `>`. */
const MAX_TAG_LENGTH = 512;

interface ParsedThinkTag {
  kind: 'open' | 'close';
  length: number;
}

/**
 * Streaming filter that removes ` thinking...</think>` reasoning blocks from model output.
 *
 * Reasoning models (DeepSeek R1/V4, Qwen3, …) may inline their chain of thought in
 * `delta.content`. Those tokens must never reach the end user, yet SSE chunks split tags at
 * arbitrary boundaries. This incremental parser therefore keeps a tiny carry buffer until it can
 * decide whether `<` begins a think tag, supports multiple and nested blocks, tolerates
 * attributes/case/whitespace, and drops unclosed reasoning entirely on `flush()`.
 *
 * Normal comparisons such as `a < b` pass through untouched.
 */
export class ThinkTagFilter {
  private buffer = '';
  private depth = 0;

  /** Appends a raw chunk and returns the user-visible text that is now safe to stream. */
  push(chunk: string): string {
    if (typeof chunk !== 'string' || chunk.length === 0) return '';
    this.buffer += chunk;
    return this.drain(false);
  }

  /** Finalizes the stream: emits pending literal text, but never unclosed reasoning. */
  flush(): string {
    const output = this.drain(true);
    this.buffer = '';
    this.depth = 0;
    return output;
  }

  /** True while the filter is inside an unterminated ` thinking` block. */
  get insideThink(): boolean {
    return this.depth > 0;
  }

  private drain(final: boolean): string {
    let output = '';

    for (;;) {
      if (this.depth > 0) {
        if (final) {
          // Unterminated reasoning block: discard everything that is still buffered.
          this.buffer = '';
          break;
        }
        const open = this.buffer.indexOf('<');
        if (open < 0) {
          this.buffer = '';
          break;
        }
        if (open > 0) this.buffer = this.buffer.slice(open);

        const tag = this.matchTag(false);
        if (tag === 'wait') break;
        if (tag) {
          this.buffer = this.buffer.slice(tag.length);
          this.depth += tag.kind === 'open' ? 1 : -1;
          continue;
        }
        // Not a think tag: drop the '<' and keep scanning inside the reasoning block.
        this.buffer = this.buffer.slice(1);
        continue;
      }

      const open = this.buffer.indexOf('<');
      if (open < 0) {
        output += this.buffer;
        this.buffer = '';
        break;
      }
      if (open > 0) {
        output += this.buffer.slice(0, open);
        this.buffer = this.buffer.slice(open);
      }

      const tag = this.matchTag(final);
      if (tag === 'wait') {
        if (!final) break;
        output += this.buffer;
        this.buffer = '';
        break;
      }
      if (tag) {
        // A stray closing tag without an opening one is stripped as well.
        if (tag.kind === 'open') this.depth = 1;
        this.buffer = this.buffer.slice(tag.length);
        continue;
      }

      output += '<';
      this.buffer = this.buffer.slice(1);
    }

    return output;
  }

  /** Parses a think or leaked DSML tag at the start of the buffer, `'wait'` for an incomplete prefix, or null. */
  private matchTag(final: boolean): ParsedThinkTag | 'wait' | null {
    const lower = this.buffer.toLowerCase();
    const candidates: Array<readonly ['open' | 'close', string]> = [
      ...THINK_OPEN_TAGS.map((tag) => ['open', tag] as const),
      ...THINK_CLOSE_TAGS.map((tag) => ['close', tag] as const),
    ];

    for (const [kind, tag] of candidates) {
      if (!lower.startsWith(tag)) {
        if (tag.startsWith(lower)) {
          // The buffer is a strict prefix of a potential tag (`<thi`, `</thi`, `<｜ds`, …).
          return final ? null : 'wait';
        }
        continue;
      }

      let cursor = tag.length;
      if (cursor >= this.buffer.length) return final ? null : 'wait';

      const next = this.buffer[cursor]!;
      if (next === '>') return { kind, length: cursor + 1 };
      const isDsml = tag.includes('dsml');
      if (!isDsml && next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r') return null;

      const close = this.buffer.indexOf('>', cursor);
      if (close < 0) {
        if (this.buffer.length > MAX_TAG_LENGTH) return null;
        return final ? null : 'wait';
      }
      if (close - cursor > MAX_TAG_LENGTH) return null;
      return { kind, length: close + 1 };
    }

    return null;
  }
}

export class OpenAICompatibleLLMClient implements LLMClient {
  readonly baseUrl: string;
  readonly model: string;

  private readonly apiKey?: string;
  private readonly temperature: number;
  private readonly maxTokens: number;
  private readonly requestTimeoutMs: number;
  private readonly supportsVision: boolean;
  private readonly provider: LLMProviderId;
  private readonly presetId: HardwarePreset['id'];
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAICompatibleClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    if (typeof options.model !== 'string' || options.model.trim() === '') {
      throw new LLMError('LLM model is required', { code: 'invalid_config' });
    }
    this.model = options.model.trim();
    this.apiKey = options.apiKey?.trim() || undefined;
    this.temperature = options.temperature ?? 0.4;
    this.maxTokens = options.maxTokens ?? 1_024;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.supportsVision = options.supportsVision !== false;
    this.provider = options.provider ?? 'custom';
    this.presetId = options.presetId ?? 'cloud_byok';
    this.headers = { ...options.headers };
    this.fetchFn = options.fetchFn ?? globalThis.fetch;

    if (typeof this.fetchFn !== 'function') {
      throw new LLMError('No fetch implementation is available', { code: 'invalid_config' });
    }
    if (!Number.isFinite(this.requestTimeoutMs) || this.requestTimeoutMs < 0) {
      throw new LLMError('LLM requestTimeoutMs must be a non-negative number', { code: 'invalid_config' });
    }
  }

  /** Runtime config snapshot (never includes the API key). */
  getConfig(): LLMConfig {
    return {
      provider: this.provider,
      presetId: this.presetId,
      baseUrl: this.baseUrl,
      model: this.model,
      temperature: this.temperature,
      maxTokens: this.maxTokens,
      requestTimeoutMs: this.requestTimeoutMs,
      supportsVision: this.supportsVision,
    };
  }

  async *streamChat(request: LLMStreamRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamEvent> {
    if (!request || !Array.isArray(request.messages) || request.messages.length === 0) {
      throw new LLMError('streamChat requires at least one message', { code: 'invalid_config' });
    }
    if (signal?.aborted) {
      throw new DOMException('LLM request was aborted before it started', 'AbortError');
    }

    const abort = createAbortContext(signal, this.requestTimeoutMs);
    const url = `${this.baseUrl}/chat/completions`;
    const body: Record<string, unknown> = {
      model: request.model?.trim() || this.model,
      messages: request.messages.map((message) => this.toOpenAIMessage(message)),
      temperature: request.temperature ?? this.temperature,
      max_tokens: request.maxTokens ?? this.maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools;
      body.tool_choice = request.toolChoice ?? 'auto';
    }

    try {
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
            ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
            ...this.headers,
          },
          body: JSON.stringify(body),
          signal: abort.signal,
        });
      } catch (error) {
        if (abort.timedOut()) throw new LLMTimeoutError(this.requestTimeoutMs);
        if (signal?.aborted) throw normalizeAbortError(error, signal);
        throw new LLMError(
          `Failed to reach LLM endpoint: ${error instanceof Error ? error.message : String(error)}`,
          { code: 'network_error', retryable: true, cause: error },
        );
      }

      if (!response.ok) {
        let details = '';
        try {
          details = truncate(await response.text());
        } catch {
          details = '<failed to read error body>';
        }
        throw new LLMHttpError(response.status, response.statusText, details);
      }

      if (!response.body) {
        throw new LLMError('LLM endpoint returned an empty response body', {
          code: 'stream_error',
          retryable: true,
        });
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('application/json')) {
        // Some servers ignore `stream: true`; support a complete JSON completion as a fallback.
        let payload: OpenAIChunk;
        try {
          payload = (await response.json()) as OpenAIChunk;
        } catch (error) {
          throw new LLMError('LLM endpoint returned invalid JSON', { code: 'stream_error', cause: error });
        }
        const providerError = extractProviderError(payload);
        if (providerError) throw new LLMError(providerError, { code: 'provider_error' });

        const choice = payload.choices?.[0];
        const thinkFilter = new ThinkTagFilter();
        const content = thinkFilter.push(choice?.message?.content ?? '') + thinkFilter.flush();
        const toolCalls = (choice?.message?.tool_calls ?? []).map((call, index) => ({
          id: call.id?.trim() || `call_${index}`,
          name: call.function?.name ?? '',
          argumentsJson: call.function?.arguments ?? '',
        }));
        if (content.length > 0) yield { type: 'delta', text: content };
        yield {
          type: 'done',
          content,
          toolCalls,
          finishReason: choice?.finish_reason ?? null,
          ...(payload.usage ? { usage: mapUsage(payload.usage) } : {}),
        };
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const toolAccumulators = new Map<number, { id: string; name: string; argumentsJson: string }>();
      const thinkFilter = new ThinkTagFilter();
      let content = '';
      let finishReason: string | null = null;
      let usage: LLMUsage | undefined;
      let lineBuffer = '';

      const consumePayload = function* (data: string): Generator<LLMStreamEvent> {
        const trimmed = data.trim();
        if (trimmed === '' || trimmed === '[DONE]') return;

        let payload: OpenAIChunk;
        try {
          payload = JSON.parse(trimmed) as OpenAIChunk;
        } catch (error) {
          throw new LLMError(`Malformed SSE payload: ${truncate(trimmed, 300)}`, {
            code: 'stream_error',
            cause: error,
          });
        }

        const providerError = extractProviderError(payload);
        if (providerError) throw new LLMError(providerError, { code: 'provider_error' });

        const choice = payload.choices?.[0];
        const deltaContent = choice?.delta?.content;
        if (typeof deltaContent === 'string' && deltaContent.length > 0) {
          // `delta.reasoning_content` is intentionally ignored; inline think blocks are filtered.
          const visible = thinkFilter.push(deltaContent);
          if (visible.length > 0) {
            content += visible;
            yield { type: 'delta', text: visible };
          }
        }

        for (const [position, call] of (choice?.delta?.tool_calls ?? []).entries()) {
          const index = typeof call.index === 'number' ? call.index : position;
          const accumulator = toolAccumulators.get(index) ?? { id: '', name: '', argumentsJson: '' };

          if (typeof call.id === 'string' && call.id.length > 0 && accumulator.id === '') {
            accumulator.id = call.id;
          }
          if (typeof call.function?.name === 'string' && call.function.name.length > 0) {
            // Most providers stream the name once; tolerate servers that repeat the full name.
            if (accumulator.name === '') accumulator.name = call.function.name;
            else if (call.function.name !== accumulator.name && !accumulator.name.endsWith(call.function.name)) {
              accumulator.name += call.function.name;
            }
          }
          if (typeof call.function?.arguments === 'string' && call.function.arguments.length > 0) {
            accumulator.argumentsJson += call.function.arguments;
          }
          toolAccumulators.set(index, accumulator);

          yield {
            type: 'tool_call_delta',
            index,
            ...(typeof call.id === 'string' && call.id.length > 0 ? { id: call.id } : {}),
            ...(typeof call.function?.name === 'string' && call.function.name.length > 0
              ? { name: call.function.name }
              : {}),
            ...(typeof call.function?.arguments === 'string' && call.function.arguments.length > 0
              ? { argumentsDelta: call.function.arguments }
              : {}),
          };
        }

        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const mappedUsage = mapUsage(payload.usage);
        if (mappedUsage) usage = mappedUsage;
      };

      try {
        outer: while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          lineBuffer += decoder.decode(value, { stream: true });

          let newlineIndex = lineBuffer.indexOf('\n');
          while (newlineIndex >= 0) {
            const rawLine = lineBuffer.slice(0, newlineIndex).replace(/\r$/u, '');
            lineBuffer = lineBuffer.slice(newlineIndex + 1);

            if (rawLine.startsWith('data:')) {
              const data = rawLine.slice(5).trim();
              if (data === '[DONE]') {
                break outer;
              }
              yield* consumePayload(data);
            } else if (rawLine.startsWith('{')) {
              // NDJSON fallback (some local servers stream bare JSON objects per line).
              yield* consumePayload(rawLine);
            }
            // Comments (`:`), `event:`, `id:` and `retry:` lines are ignored.

            newlineIndex = lineBuffer.indexOf('\n');
          }
        }

        const trailing = lineBuffer.replace(/\r$/u, '').trim();
        if (trailing.startsWith('data:')) {
          const data = trailing.slice(5).trim();
          if (data !== '[DONE]') yield* consumePayload(data);
        } else if (trailing.startsWith('{')) {
          yield* consumePayload(trailing);
        }
      } catch (error) {
        if (abort.timedOut()) throw new LLMTimeoutError(this.requestTimeoutMs);
        if (signal?.aborted) throw normalizeAbortError(error, signal);
        if (error instanceof LLMError) throw error;
        throw new LLMError(
          `LLM stream failed: ${error instanceof Error ? error.message : String(error)}`,
          { code: 'stream_error', retryable: true, cause: error },
        );
      } finally {
        try {
          await reader.cancel();
        } catch {
          // The stream may already be closed/aborted; nothing to release.
        }
      }

      const tail = thinkFilter.flush();
      if (tail.length > 0) {
        content += tail;
        yield { type: 'delta', text: tail };
      }

      const toolCalls: LLMToolCall[] = [...toolAccumulators.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, accumulator]) => ({
          id: accumulator.id.trim() || `call_${index}`,
          name: accumulator.name.trim(),
          argumentsJson: accumulator.argumentsJson,
        }))
        .filter((call) => call.name !== '');

      yield {
        type: 'done',
        content,
        toolCalls,
        finishReason,
        ...(usage ? { usage } : {}),
      };
    } finally {
      abort.cleanup();
    }
  }

  /** Best-effort connection check using the `/models` endpoint; never throws. */
  async testConnection(signal?: AbortSignal): Promise<LLMConnectionTestResult> {
    const startedAt = Date.now();
    const abort = createAbortContext(signal, Math.min(this.requestTimeoutMs || 15_000, 15_000));
    try {
      const response = await this.fetchFn(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
          ...this.headers,
        },
        signal: abort.signal,
      });

      if (!response.ok) {
        let details = '';
        try {
          details = truncate(await response.text(), 500);
        } catch {
          details = '<failed to read error body>';
        }
        return {
          ok: false,
          message: `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${details ? `: ${details}` : ''}`,
          latencyMs: Date.now() - startedAt,
          model: this.model,
        };
      }

      let modelCount: number | null = null;
      try {
        const payload = (await response.json()) as { data?: unknown[] };
        if (Array.isArray(payload.data)) modelCount = payload.data.length;
      } catch {
        modelCount = null;
      }

      return {
        ok: true,
        message: modelCount === null ? 'Connected' : `Connected (${modelCount} model${modelCount === 1 ? '' : 's'} available)`,
        latencyMs: Date.now() - startedAt,
        model: this.model,
      };
    } catch (error) {
      const message = abort.timedOut()
        ? 'Connection timed out'
        : signal?.aborted
          ? 'Connection check aborted'
          : error instanceof Error
            ? error.message
            : String(error);
      return {
        ok: false,
        message: `Connection failed: ${message}`,
        latencyMs: Date.now() - startedAt,
        model: this.model,
      };
    } finally {
      abort.cleanup();
    }
  }

  /**
   * Serializes one engine message for the Chat Completions API.
   * User messages with attachments become OpenAI-compatible content parts; every other message
   * keeps the legacy plain-string `content` shape (100% backward compatible).
   */
  toOpenAIMessage(message: LLMMessage): Record<string, unknown> {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        content: message.content,
        tool_call_id: message.toolCallId ?? '',
      };
    }
    if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: message.content.length > 0 ? message.content : null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.argumentsJson },
        })),
      };
    }
    if (message.role === 'user' && message.attachments && message.attachments.length > 0) {
      return {
        role: 'user',
        content: [
          { type: 'text', text: message.content || 'Please analyze the attached image(s).' },
          ...message.attachments.map((attachment) => ({
            type: 'image_url',
            image_url: { url: attachment.dataUrl },
          })),
        ],
      };
    }
    return { role: message.role, content: message.content };
  }
}

function normalizeAbortError(error: unknown, signal: AbortSignal): Error {
  if (isAbortError(error)) return error instanceof Error ? error : new DOMException('Aborted', 'AbortError');
  const reason = signal.reason;
  return reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError');
}

/** Builds the default client from a persisted `LLMConfig` (Studio / server startup). */
export function createLLMClient(config: LLMConfig, fetchFn?: typeof fetch): OpenAICompatibleLLMClient {
  return new OpenAICompatibleLLMClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    requestTimeoutMs: config.requestTimeoutMs,
    ...(config.supportsVision !== undefined ? { supportsVision: config.supportsVision } : {}),
    provider: config.provider,
    presetId: config.presetId,
    fetchFn,
  });
}
