/**
 * Dialogue engine: storage + knowledge + native tool calling + streaming.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: the model emitted a textual "draft/confirmed" flag, the server trusted it, sent
 *    "Заявка оформлена" to the client, and only then validated/CRM-dispatched — producing the
 *    infamous double contradictory reply. A fixed mutex also blocked streams and server state was
 *    not re-injected, so a second `submit_lead` could create duplicates.
 * 2. Integration: channels stream `EngineStreamEvent`s, `tools.ts` owns validation/CRM/rollback,
 *    `prompts.ts` owns the system prompt, `KnowledgeBase` supplies citations, `MiaStorage` is the
 *    authoritative state.
 * 3. Weaknesses: partial assistant text persisted on abort, malformed tool JSON crashed the loop,
 *    stale active-lead state in the prompt, and intermediate tool-round text could reach the user.
 * 4. Design: one user turn per call, pre-search citations, per-round system-prompt refresh with
 *    authoritative lead state, tool calls executed *before* any final reply is persisted, safe JSON
 *    parsing that feeds errors back to the model, and a single final assistant message. Aborts stop
 *    immediately without persisting partial text.
 * 5. Extras: history sanitisation drops orphaned tool calls (provider 400 protection), citation
 *    dedupe, admin alerts + audit logs for LLM/tool failures, `maxToolRounds` with a forced final
 *    answer, and `runToCompletion()` for non-streaming channels.
 */

import type {
  ChannelId,
  ChatAttachment,
  ChatMessageRecord,
  EngineStreamEvent,
  KnowledgeCitation,
  LeadRecord,
  LeadSinkEvent,
  SinkDispatchResult,
  SupportedLanguage,
  SystemAlertEvent,
  ToolCallDescriptor,
  ToolExecutionResult,
  ToolName,
  ValidationLimitsConfig,
  WidgetCardPayload,
  BusinessPersonaConfig,
} from './contracts.js';
import { detectLanguage, normalizeLanguageTag, t } from './i18n.js';
import type { KnowledgeBase } from './knowledge.js';
import type { LLMClient, LLMMessage, LLMToolCall } from './llm.js';
import { isAbortError, LLMError } from './llm.js';
import { buildSystemPrompt } from './prompts.js';
import type { MiaStorage } from './storage.js';
import { executeNativeTool, getOpenAIToolDefinitions, type ToolExecutionContext } from './tools.js';
import { validateImageAttachments } from './validation.js';

/* -------------------------------------------------------------------------------------------------
 * Public API
 * ------------------------------------------------------------------------------------------------ */

export interface EngineMessageInput {
  sessionId: string;
  channel: ChannelId;
  text: string;
  /** Validated image attachments (already sanitized by the channel or re-validated here). */
  attachments?: ChatAttachment[];
  langHint?: SupportedLanguage;
  signal?: AbortSignal;
}

export interface MiaEngineOptions {
  storage: MiaStorage;
  knowledge: KnowledgeBase;
  llm: LLMClient;
  persona: BusinessPersonaConfig;
  validationLimits: ValidationLimitsConfig;
  /** Maximum tool-calling rounds before forcing a final answer (default: 5). */
  maxToolRounds?: number;
  /** How many recent stored messages to send to the model (default: 24). */
  recentMessagesLimit?: number;
  /** Number of KB citations pre-injected into the prompt (default: 4). */
  kbTopK?: number;
  /** Load the knowledge base lazily on the first message (default: true). */
  autoLoadKnowledge?: boolean;
  onLeadEvent?: (event: LeadSinkEvent) => Promise<SinkDispatchResult[]>;
  onAdminAlert?: (alert: SystemAlertEvent) => Promise<void>;
  /** Optional internal-error sink; defaults to `console.error`. */
  onError?: (error: unknown, phase: 'knowledge' | 'audit' | 'admin_alert' | 'tool') => void;
  nowMs?: () => number;
}

export interface EngineRunResult {
  completed: boolean;
  sessionId: string;
  lang: SupportedLanguage;
  reply: string;
  citations: KnowledgeCitation[];
  activeLead: LeadRecord | null;
  cards: WidgetCardPayload[];
  error?: { code: string; message: string; retryable: boolean };
}

const DEFAULT_MAX_TOOL_ROUNDS = 5;
const DEFAULT_RECENT_MESSAGES = 24;
const DEFAULT_KB_TOP_K = 4;
const MAX_CITATIONS = 8;
const AUTO_LANGUAGE_SENTINEL = '__mia_auto_detect__' as SupportedLanguage;
/** Compact placeholder persisted instead of megabytes of base64. */
export const IMAGE_ONLY_HISTORY_PLACEHOLDER = '[Image attached]';
const IMAGE_USER_PLACEHOLDER = 'Please analyze the attached image(s).';

/* -------------------------------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------------------------------ */

function mergeCitations(
  existing: readonly KnowledgeCitation[],
  incoming: readonly KnowledgeCitation[],
): KnowledgeCitation[] {
  const byChunk = new Map<string, KnowledgeCitation>();
  for (const citation of [...existing, ...incoming]) {
    const previous = byChunk.get(citation.chunkId);
    if (!previous || citation.score > previous.score) byChunk.set(citation.chunkId, citation);
  }
  return [...byChunk.values()].sort((a, b) => b.score - a.score).slice(0, MAX_CITATIONS);
}

/**
 * Converts persisted records into a provider-safe history.
 * Assistant `tool_calls` without matching tool results are stripped so trimming the history window
 * can never produce the "tool_calls must be followed by tool messages" provider error.
 */
export function buildLLMHistory(records: readonly ChatMessageRecord[]): LLMMessage[] {
  const history: LLMMessage[] = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.role === 'system') continue;

    if (record.role === 'assistant') {
      const calls = record.toolCalls ?? [];
      if (calls.length > 0) {
        const expected = new Set(calls.map((call) => call.id));
        const toolMessages: LLMMessage[] = [];
        let cursor = index + 1;

        while (cursor < records.length && records[cursor]!.role === 'tool') {
          const toolRecord = records[cursor]!;
          if (toolRecord.toolCallId && expected.delete(toolRecord.toolCallId)) {
            toolMessages.push({
              role: 'tool',
              content: toolRecord.content,
              toolCallId: toolRecord.toolCallId,
            });
          }
          cursor += 1;
        }

        if (expected.size === 0 && toolMessages.length === calls.length) {
          history.push({
            role: 'assistant',
            content: record.content,
            toolCalls: calls.map((call) => ({ ...call })),
          });
          history.push(...toolMessages);
        } else if (record.content.trim() !== '') {
          // Orphaned tool call: keep the visible text, drop the dangling call.
          history.push({ role: 'assistant', content: record.content });
        }
        index = cursor - 1;
        continue;
      }

      history.push({ role: 'assistant', content: record.content });
      continue;
    }

    if (record.role === 'tool') {
      // Orphaned tool output (its assistant call fell outside the history window): ignore.
      continue;
    }

    history.push({ role: 'user', content: record.content });
  }

  return history;
}

function parseToolArguments(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function summarizeToolResult(name: string, result: ToolExecutionResult): string | undefined {
  if (!result.ok) return result.reason?.slice(0, 200);
  const data = result.data as Record<string, unknown> | undefined;
  const leadId = data?.['leadId'];
  const escalationId = data?.['escalationId'];
  if (typeof leadId === 'string') return `${name}: ${leadId}`;
  if (typeof escalationId === 'string') return `${name}: ${escalationId}`;
  return undefined;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Detects the classic "HTTP 400: this model does not accept image content" provider rejection. */
function isVisionUnsupportedError(error: unknown): boolean {
  if (!(error instanceof LLMError) || error.status !== 400) return false;
  const haystack = `${error.message} ${error.details ?? ''}`.toLowerCase();
  return /vision|image|multimodal|image_url|content[^.]{0,40}(type|part)|unsupported[^.]{0,20}content/u.test(haystack);
}

function visionFallbackNote(
  count: number,
  lang: SupportedLanguage,
  rejectedByProvider: boolean,
): string {
  const cause = rejectedByProvider
    ? 'the endpoint rejected the image input'
    : 'the active model does not support image input';
  return `[The user attached ${count} image(s), but ${cause}. Explain politely in the user's language (${lang}) that image analysis is currently unavailable for this model and ask them to describe the issue in text instead.]`;
}

/* -------------------------------------------------------------------------------------------------
 * MiaEngine
 * ------------------------------------------------------------------------------------------------ */

export class MiaEngine {
  private readonly storage: MiaStorage;
  private readonly knowledge: KnowledgeBase;
  private readonly llm: LLMClient;
  private readonly persona: BusinessPersonaConfig;
  private readonly validationLimits: ValidationLimitsConfig;
  private readonly maxToolRounds: number;
  private readonly recentMessagesLimit: number;
  private readonly kbTopK: number;
  private readonly autoLoadKnowledge: boolean;
  private readonly onLeadEvent?: (event: LeadSinkEvent) => Promise<SinkDispatchResult[]>;
  private readonly onAdminAlert?: (alert: SystemAlertEvent) => Promise<void>;
  private readonly onError: NonNullable<MiaEngineOptions['onError']>;
  private readonly nowMs: () => number;
  private readonly toolDefinitions = getOpenAIToolDefinitions();

  constructor(options: MiaEngineOptions) {
    if (!options?.storage || !options.knowledge || !options.llm || !options.persona) {
      throw new TypeError('MiaEngine requires storage, knowledge, llm and persona.');
    }
    this.storage = options.storage;
    this.knowledge = options.knowledge;
    this.llm = options.llm;
    this.persona = options.persona;
    this.validationLimits = options.validationLimits;
    this.maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    this.recentMessagesLimit = options.recentMessagesLimit ?? DEFAULT_RECENT_MESSAGES;
    this.kbTopK = options.kbTopK ?? DEFAULT_KB_TOP_K;
    this.autoLoadKnowledge = options.autoLoadKnowledge ?? true;
    this.onLeadEvent = options.onLeadEvent;
    this.onAdminAlert = options.onAdminAlert;
    this.onError = options.onError ?? ((error, phase) => {
      console.error(`[MiaEngine] ${phase} error:`, error);
    });
    this.nowMs = options.nowMs ?? (() => Date.now());

    if (!Number.isInteger(this.maxToolRounds) || this.maxToolRounds < 0 || this.maxToolRounds > 20) {
      throw new TypeError('MiaEngine.maxToolRounds must be an integer between 0 and 20.');
    }
    if (!Number.isInteger(this.recentMessagesLimit) || this.recentMessagesLimit < 1 || this.recentMessagesLimit > 200) {
      throw new TypeError('MiaEngine.recentMessagesLimit must be an integer between 1 and 200.');
    }
    if (!Number.isInteger(this.kbTopK) || this.kbTopK < 1 || this.kbTopK > 20) {
      throw new TypeError('MiaEngine.kbTopK must be an integer between 1 and 20.');
    }
  }

  /**
   * Streams a full turn: session → thinking → citations → tokens/tool events → done.
   * Tool rounds never produce their own final answer; exactly one assistant reply is persisted.
   */
  async *processMessage(input: EngineMessageInput): AsyncGenerator<EngineStreamEvent> {
    if (input.signal?.aborted) return;
    if (!input || typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
      throw new TypeError('processMessage requires a sessionId.');
    }
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    const attachmentCheck = validateImageAttachments(input.attachments);
    if (!attachmentCheck.ok) {
      yield { type: 'error', code: 'invalid_attachment', message: attachmentCheck.error, retryable: false };
      return;
    }
    const attachments = attachmentCheck.items;
    if (text === '' && attachments.length === 0) {
      yield { type: 'error', code: 'empty_message', message: 'Message text is empty.', retryable: false };
      return;
    }

    const sessionId = input.sessionId.trim();
    const now = this.nowMs();
    const session = this.storage.getOrCreateSession({
      sessionId,
      channel: input.channel,
      lang: input.langHint,
      nowMs: now,
    });

    const detected = detectLanguage(text, AUTO_LANGUAGE_SENTINEL);
    const hasLanguageSignal = detected !== AUTO_LANGUAGE_SENTINEL;
    const lang: SupportedLanguage =
      (hasLanguageSignal ? normalizeLanguageTag(detected) : null) ??
      normalizeLanguageTag(input.langHint) ??
      normalizeLanguageTag(session.lang) ??
      'en';

    if (hasLanguageSignal && normalizeLanguageTag(session.lang) !== lang) {
      this.storage.updateSessionLang(sessionId, lang, now);
    }

    yield { type: 'session', sessionId, lang };
    yield { type: 'status', status: 'thinking' };

    if (this.autoLoadKnowledge && !this.knowledge.isLoaded) {
      try {
        await this.knowledge.load();
      } catch (error) {
        this.reportInternalError(error, 'knowledge');
      }
    }

    if (input.signal?.aborted) return;

    // Persist only compact metadata, never base64 image payloads.
    this.storage.appendMessage({
      sessionId,
      role: 'user',
      content: text !== '' ? text : IMAGE_ONLY_HISTORY_PLACEHOLDER,
      createdAt: now,
    });

    let citations: KnowledgeCitation[] = [];
    if (this.knowledge.isLoaded) {
      try {
        citations = this.knowledge.search(text, { topK: this.kbTopK, langHint: lang });
      } catch (error) {
        this.reportInternalError(error, 'knowledge');
      }
    }
    if (citations.length > 0) {
      yield { type: 'citation', citations };
    }

    const history = buildLLMHistory(this.storage.getRecentMessages(sessionId, this.recentMessagesLimit));
    const conversation: LLMMessage[] = [
      {
        role: 'system',
        content: buildSystemPrompt({
          persona: this.persona,
          lang,
          channel: input.channel,
          activeLead: this.storage.getActiveLead(sessionId),
          kbCitations: citations,
          nowIso: new Date(now).toISOString(),
        }),
      },
      ...history,
    ];

    const userTurnText = text !== '' ? text : IMAGE_USER_PLACEHOLDER;
    let supportsVision = true;
    try {
      supportsVision = this.llm.getConfig?.().supportsVision !== false;
    } catch {
      // A capability probe must never break a chat turn; assume the provider's default.
      supportsVision = true;
    }

    let userTurnIndex = conversation.length - 1;
    if (userTurnIndex < 1 || conversation[userTurnIndex]!.role !== 'user') {
      conversation.push({ role: 'user', content: userTurnText });
      userTurnIndex = conversation.length - 1;
    }

    if (attachments.length > 0 && supportsVision) {
      conversation[userTurnIndex] = {
        role: 'user',
        content: userTurnText,
        attachments: attachments.map((attachment) => ({ ...attachment })),
      };
    } else if (attachments.length > 0) {
      // Explicitly text-only model: never send `image_url` parts, but ask the model to explain
      // the limitation gracefully in the user's language.
      conversation[userTurnIndex] = {
        role: 'user',
        content: `${userTurnText}\n\n${visionFallbackNote(attachments.length, lang, false)}`,
      };
    } else {
      conversation[userTurnIndex] = { role: 'user', content: userTurnText };
    }

    /** Removes image parts after a provider 400 and retries the same round as text-only. */
    const replaceAttachmentsWithVisionNote = (rejectedByProvider: boolean): boolean => {
      for (let index = conversation.length - 1; index >= 0; index -= 1) {
        const message = conversation[index]!;
        if (message.role !== 'user') continue;
        if (!message.attachments || message.attachments.length === 0) return false;
        conversation[index] = {
          role: 'user',
          content: `${userTurnText}\n\n${visionFallbackNote(
            message.attachments.length,
            lang,
            rejectedByProvider,
          )}`,
        };
        return true;
      }
      return false;
    };

    const pendingCards: WidgetCardPayload[] = [];
    const pendingCitations: KnowledgeCitation[] = [];
    const toolContext: ToolExecutionContext = {
      sessionId,
      channel: input.channel,
      lang,
      storage: this.storage,
      knowledge: this.knowledge,
      validationLimits: this.validationLimits,
      nowMs: this.nowMs,
      onLeadEvent: this.onLeadEvent,
      onAdminAlert: this.onAdminAlert,
      onCard: (card) => pendingCards.push(card),
      onCitations: (incoming) => pendingCitations.push(...incoming),
      signal: input.signal,
    };

    let visionFallbackApplied = false;

    for (let round = 0; round <= this.maxToolRounds; round += 1) {
      if (input.signal?.aborted) return;
      const allowTools = round < this.maxToolRounds;

      // Refresh authoritative state every round: after `submit_lead` the very next model call must
      // see the active lead instead of the stale "no active lead" snapshot.
      conversation[0] = {
        role: 'system',
        content: buildSystemPrompt({
          persona: this.persona,
          lang,
          channel: input.channel,
          activeLead: this.storage.getActiveLead(sessionId),
          kbCitations: citations,
          nowIso: new Date(this.nowMs()).toISOString(),
        }),
      };

      let roundContent = '';
      let roundToolCalls: LLMToolCall[] = [];

      for (let attempt = 0; ; attempt += 1) {
        roundContent = '';
        roundToolCalls = [];
        let streamedAnyToken = false;

        try {
          for await (const event of this.llm.streamChat(
            {
              messages: conversation,
              ...(allowTools
                ? { tools: this.toolDefinitions, toolChoice: 'auto' as const }
                : { toolChoice: 'none' as const }),
            },
            input.signal,
          )) {
            if (input.signal?.aborted) return;
            if (event.type === 'delta') {
              roundContent += event.text;
              if (event.text.length > 0) streamedAnyToken = true;
              yield { type: 'token', delta: event.text };
            } else if (event.type === 'done') {
              roundContent = event.content.length > 0 ? event.content : roundContent;
              roundToolCalls = event.toolCalls;
            }
          }
          break;
        } catch (error) {
          if (input.signal?.aborted || isAbortError(error)) return;

          // Some OpenAI-compatible providers only reveal "no vision support" via HTTP 400.
          // Retry once as text-only (only when nothing was streamed yet) so the chat never crashes.
          if (
            attempt === 0 &&
            !streamedAnyToken &&
            !visionFallbackApplied &&
            attachments.length > 0 &&
            isVisionUnsupportedError(error) &&
            replaceAttachmentsWithVisionNote(true)
          ) {
            visionFallbackApplied = true;
            continue;
          }

          const llmError = error instanceof LLMError ? error : null;
          const message = describeError(error);
          await this.reportAdminError('llm_request_failed', `LLM request failed: ${message}`, {
            sessionId,
            code: llmError?.code ?? 'llm_error',
            status: llmError?.status,
          });
          yield {
            type: 'error',
            code: llmError?.code ?? 'llm_error',
            message,
            retryable: llmError?.retryable ?? true,
          };
          return;
        }
      }

      if (input.signal?.aborted) return;

      if (!allowTools || roundToolCalls.length === 0) {
        const reply = roundContent.trim() !== '' ? roundContent.trim() : t(lang, 'system.fallback');
        this.storage.appendMessage({ sessionId, role: 'assistant', content: reply, createdAt: this.nowMs() });

        for (const card of pendingCards.splice(0)) {
          yield { type: 'card', card };
        }

        yield {
          type: 'done',
          reply,
          lang,
          citations,
          activeLead: this.storage.getActiveLead(sessionId),
        };
        return;
      }

      // Normalise ids so persisted assistant/tool pairs always match, even from sloppy providers.
      const toolCalls: ToolCallDescriptor[] = roundToolCalls.map((call, index) => ({
        id: call.id.trim() !== '' ? call.id.trim() : `call_${round}_${index}`,
        name: call.name,
        argumentsJson: call.argumentsJson,
      }));

      yield { type: 'status', status: 'tool_running' };

      const toolMessages: LLMMessage[] = [];
      for (const call of toolCalls) {
        if (input.signal?.aborted) return;

        const toolName = call.name as ToolName;
        yield { type: 'tool', name: toolName, status: 'started' };

        const parsedArgs = parseToolArguments(call.argumentsJson);
        let result: ToolExecutionResult;
        if (!parsedArgs.ok) {
          result = {
            ok: false,
            field: 'arguments',
            reason: `Invalid JSON tool arguments for ${call.name}: ${parsedArgs.error}. Please retry with valid JSON.`,
          };
        } else {
          try {
            result = await executeNativeTool(call.name, parsedArgs.value, toolContext);
          } catch (error) {
            const message = describeError(error);
            this.reportInternalError(error, 'tool');
            await this.reportAdminError('tool_execution_failed', `Tool ${call.name} crashed: ${message}`, {
              sessionId,
              tool: call.name,
            });
            result = {
              ok: false,
              reason: `Tool ${call.name} failed unexpectedly (${message}). Apologize and offer a fallback.`,
            };
          }
        }

        if (input.signal?.aborted) return;

        const summary = summarizeToolResult(call.name, result);
        yield {
          type: 'tool',
          name: toolName,
          status: result.ok ? 'completed' : 'failed',
          ...(summary ? { summary } : {}),
        };

        for (const card of pendingCards.splice(0)) {
          yield { type: 'card', card };
        }
        if (pendingCitations.length > 0) {
          const incoming = pendingCitations.splice(0);
          citations = mergeCitations(citations, incoming);
          yield { type: 'citation', citations: incoming };
        }

        toolMessages.push({
          role: 'tool',
          content: JSON.stringify(result),
          toolCallId: call.id,
        });
      }

      if (input.signal?.aborted) return;

      // Persist only after every tool call completed, so an abort cannot leave an assistant
      // `tool_calls` message without its matching tool results (which breaks provider history).
      this.storage.appendMessage({
        sessionId,
        role: 'assistant',
        content: roundContent,
        toolCalls,
        createdAt: this.nowMs(),
      });
      for (const toolMessage of toolMessages) {
        this.storage.appendMessage({
          sessionId,
          role: 'tool',
          content: toolMessage.content,
          toolCallId: toolMessage.toolCallId,
          createdAt: this.nowMs(),
        });
      }

      conversation.push(
        {
          role: 'assistant',
          content: roundContent,
          toolCalls: toolCalls.map((call) => ({ ...call })),
        },
        ...toolMessages,
      );

      // The next round generates the final answer; the widget gets a fresh "thinking" status so it
      // can replace intermediate tool-round text instead of showing two replies.
      yield { type: 'status', status: 'thinking' };
    }

    // Unreachable in practice: the final (no-tools) round always returns above.
    yield {
      type: 'error',
      code: 'tool_round_limit',
      message: 'The assistant could not produce a final answer within the tool round limit.',
      retryable: true,
    };
  }

  /** Non-streaming convenience wrapper used by Telegram / webhook channels. */
  async runToCompletion(input: EngineMessageInput): Promise<EngineRunResult> {
    const cards: WidgetCardPayload[] = [];
    let done: Extract<EngineStreamEvent, { type: 'done' }> | null = null;
    let error: EngineRunResult['error'];

    for await (const event of this.processMessage(input)) {
      if (event.type === 'card') cards.push(event.card);
      else if (event.type === 'done') done = event;
      else if (event.type === 'error') error = { code: event.code, message: event.message, retryable: event.retryable };
    }

    if (done) {
      return {
        completed: true,
        sessionId: input.sessionId,
        lang: done.lang,
        reply: done.reply,
        citations: done.citations,
        activeLead: done.activeLead,
        cards,
      };
    }

    const session = (() => {
      try {
        return this.storage.getSession(input.sessionId);
      } catch {
        return null;
      }
    })();

    return {
      completed: false,
      sessionId: input.sessionId,
      lang: session?.lang ?? normalizeLanguageTag(input.langHint) ?? 'en',
      reply: '',
      citations: [],
      activeLead: session ? this.storage.getActiveLead(input.sessionId) : null,
      cards,
      ...(error ? { error } : {}),
    };
  }

  private reportInternalError(
    error: unknown,
    phase: 'knowledge' | 'audit' | 'admin_alert' | 'tool',
  ): void {
    try {
      this.onError(error, phase);
    } catch (nested) {
      console.error(`[MiaEngine] onError handler failed during ${phase}:`, nested, 'original:', error);
    }
  }

  private async reportAdminError(
    code: string,
    message: string,
    meta: Record<string, unknown>,
  ): Promise<void> {
    const alert: SystemAlertEvent = {
      role: 'admin',
      level: 'error',
      source: 'core.engine',
      code,
      message,
      meta,
      timestamp: new Date(this.nowMs()).toISOString(),
    };

    try {
      this.storage.addAuditLog({
        role: 'admin',
        level: 'error',
        eventType: code,
        message,
        meta,
        createdAt: this.nowMs(),
      });
    } catch (error) {
      this.reportInternalError(error, 'audit');
    }

    if (this.onAdminAlert) {
      try {
        await this.onAdminAlert(alert);
      } catch (error) {
        this.reportInternalError(error, 'admin_alert');
      }
    }
  }
}
