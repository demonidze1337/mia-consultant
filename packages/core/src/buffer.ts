/**
 * Adaptive message debounce buffer with anti-flood protection.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: a mutex-guarded buffer merged messages on a fixed 3s/5-message timer and held the
 *    lock across the LLM request, so every other message for that session blocked; a new message
 *    during generation produced a second reply, and yesterday's exhausted daily limit blocked the
 *    first morning message (`GetUser` before `CheckDailyReset`).
 * 2. Integration: every channel pushes inbound text here; the engine consumes `MessageBatch` and
 *    streams replies; daily limits, bans and audit alerts come from `MiaStorage`.
 * 3. Weaknesses: fixed window (no typing/incomplete awareness), lock held during network I/O,
 *    duplicate replies on mid-flight input, no TTL cleanup, timers leaked on shutdown.
 * 4. Design: all queue state is mutated synchronously (the JS event loop is the only lock, so it is
 *    never held across `onFlush`); adaptive delays are recomputed per message and capped by
 *    `maxWaitMs`; an incoming message aborts the in-flight `AbortSignal` and carries the aborted
 *    batch into the next flush (`abort_merge`) so the model sees the full context exactly once;
 *    flood detection uses both message bursts and batch patterns before banning via storage.
 * 5. Extras: `notifyTyping()` extends/shortens the window, fast-flush for complete questions,
 *    immediate flush on batch limits, idle-session GC, `dispose()` with zero open handles, and
 *    structured admin alerts (`role: 'admin'`) for bans.
 */

import type {
  BufferLimitsConfig,
  ChannelId,
  ChatAttachment,
  SessionRecord,
  SupportedLanguage,
  SystemAlertEvent,
} from './contracts.js';
import type { MiaStorage } from './storage.js';
import { MAX_ATTACHMENTS_PER_MESSAGE } from './validation.js';

export type BufferPushRejectionReason = 'banned' | 'daily_limit' | 'empty' | 'too_long';

export interface BufferPushInput {
  sessionId: string;
  channel: ChannelId;
  text: string;
  /** Optional client language hint (browser `navigator.language`). */
  lang?: SupportedLanguage;
  /** Validated image attachments; an image-only message may carry empty text. */
  attachments?: ChatAttachment[];
  /** A typing signal accompanying the message; extends the debounce window. */
  typing?: boolean;
  meta?: Record<string, unknown>;
}

export type BufferPushResult =
  | {
      accepted: true;
      sessionId: string;
      queuedMessages: number;
      queuedChars: number;
      /** Milliseconds until the scheduled flush (0 = started immediately / waiting on in-flight). */
      flushScheduledInMs: number;
      /** True when an in-flight generation was aborted and will be merged into the next batch. */
      abortedInFlight: boolean;
    }
  | {
      accepted: false;
      sessionId: string;
      reason: BufferPushRejectionReason;
      bannedUntil?: string | null;
      used?: number;
      limit?: number;
    };

export interface BufferedMessage {
  text: string;
  /** Epoch milliseconds when the message entered the buffer. */
  at: number;
  typing: boolean;
  /** Attachments travel with the buffered turn and are flattened at flush time. */
  attachments?: ChatAttachment[];
  meta?: Record<string, unknown>;
}

export type FlushReason =
  | 'debounce'
  | 'typing'
  | 'incomplete'
  | 'fast'
  | 'max_messages'
  | 'max_chars'
  | 'manual'
  | 'abort_merge';

export interface MessageBatch {
  sessionId: string;
  channel: ChannelId;
  lang: SupportedLanguage | null;
  messages: BufferedMessage[];
  /** All message texts joined by `\n` (ready for the LLM user turn). */
  text: string;
  reason: FlushReason;
  /** When the first message of this batch was buffered. */
  queuedAt: number;
  /** When the flush started. */
  startedAt: number;
}

export interface BufferErrorContext {
  phase: 'flush' | 'admin_alert' | 'timer';
  sessionId: string;
  batch?: MessageBatch;
}

export interface SmartMessageBufferOptions {
  storage: MiaStorage;
  limits: BufferLimitsConfig;
  /** Downstream LLM/tool pipeline. Must honour `signal` to stop streaming after an abort. */
  onFlush: (batch: MessageBatch, signal: AbortSignal) => void | Promise<void>;
  /** Admin-role notifications (flood bans, alerting failures). */
  onAdminAlert?: (alert: SystemAlertEvent) => void | Promise<void>;
  /**
   * Error reporter. When omitted, errors are logged with `console.error` — they are never
   * silently swallowed (abort-related rejections are expected and not reported).
   */
  onError?: (error: unknown, context: BufferErrorContext) => void;
  now?: () => number;
  /** Hard cap on total debounce wait; defaults to `max(baseDebounceMs * 4, 4000)`. */
  maxWaitMs?: number;
}

export interface TypingUpdateResult {
  sessionId: string;
  scheduled: boolean;
  dueAt: number | null;
  extended: boolean;
}

interface InFlightEntry {
  controller: AbortController;
  batch: MessageBatch;
  promise: Promise<void>;
}

interface SessionState {
  sessionId: string;
  channel: ChannelId;
  lang: SupportedLanguage | null;
  queue: BufferedMessage[];
  /** Messages from an aborted in-flight batch that must be merged into the next flush. */
  carryOver: BufferedMessage[];
  timer: ReturnType<typeof setTimeout> | null;
  timerDueAt: number | null;
  scheduledReason: FlushReason;
  firstQueuedAt: number;
  lastActivityAt: number;
  typing: boolean;
  inFlight: InFlightEntry | null;
  wantsFlush: boolean;
  recentPushes: number[];
  recentBatches: Array<{ at: number; size: number }>;
}

const MAX_SINGLE_MESSAGE_CHARS = 20_000;
const MAX_SESSION_ID_LENGTH = 128;

const INCOMPLETE_ENDINGS = [',', ';', ':', '-', '–', '—', '…', '،', '，', '、'] as const;
const QUESTION_END_RE = /[?？؟]\s*$/u;
const WORD_RE = /[\p{L}\p{N}]+/gu;
/** CJK particles that suggest the thought continues after the last character. */
const CJK_DANGLING_CHARS = new Set(['和', '但', '或', 'と', 'や']);

/** Conjunctions/prepositions that strongly suggest the user is not done typing. */
const DANGLING_WORDS = new Set([
  // en
  'and', 'or', 'but', 'because', 'with', 'for', 'to', 'of', 'the', 'a', 'an',
  // ru
  'и', 'а', 'но', 'или', 'потому', 'что', 'чтобы', 'с', 'в', 'на',
  // uk
  'і', 'й', 'але', 'чи', 'тому', 'щоб', 'з', 'у',
  // es
  'y', 'o', 'pero', 'porque', 'con', 'para', 'de',
  // de
  'und', 'oder', 'aber', 'weil', 'mit', 'für',
  // fr
  'et', 'ou', 'mais', 'parce', 'avec', 'pour',
  // pt
  'e', 'mas', 'com',
  // it
  'ma', 'perché', 'per', 'di',
  // pl
  'ale', 'bo', 'do',
  // tr
  've', 'veya', 'ama', 'çünkü', 'ile',
]);

/** True when the text clearly stops mid-thought (trailing comma/conjunction/ellipsis). */
export function isIncompleteSentence(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  if (trimmed.endsWith('...')) return true;
  const lastChar = trimmed.at(-1) ?? '';
  if ((INCOMPLETE_ENDINGS as readonly string[]).includes(lastChar)) return true;
  const words = trimmed.toLowerCase().match(WORD_RE);
  const lastWord = words?.at(-1) ?? '';
  if (DANGLING_WORDS.has(lastWord)) return true;
  return CJK_DANGLING_CHARS.has(lastChar);
}

/** True for a self-contained question (`Сколько стоит маникюр?`, `¿Cuánto cuesta?`). */
export function isCompleteQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!QUESTION_END_RE.test(trimmed)) return false;
  const words = trimmed.match(WORD_RE) ?? [];
  return trimmed.length >= 8 && words.length >= 2;
}

export class SmartMessageBuffer {
  private readonly storage: MiaStorage;
  private readonly limits: BufferLimitsConfig;
  private onFlush: SmartMessageBufferOptions['onFlush'];
  private readonly onAdminAlert: SmartMessageBufferOptions['onAdminAlert'];
  private readonly onError: SmartMessageBufferOptions['onError'];
  private readonly now: () => number;
  private readonly maxWaitMs: number;

  private readonly states = new Map<string, SessionState>();
  private disposed = false;

  constructor(options: SmartMessageBufferOptions) {
    if (!options || !options.storage) {
      throw new TypeError('SmartMessageBuffer requires a MiaStorage instance.');
    }
    if (typeof options.onFlush !== 'function') {
      throw new TypeError('SmartMessageBuffer requires an onFlush callback.');
    }
    validateLimits(options.limits);

    this.storage = options.storage;
    this.limits = options.limits;
    this.onFlush = options.onFlush;
    this.onAdminAlert = options.onAdminAlert;
    this.onError = options.onError;
    this.now = options.now ?? (() => Date.now());

    const defaultMaxWait = Math.max(options.limits.baseDebounceMs * 4, 4_000);
    this.maxWaitMs = options.maxWaitMs ?? defaultMaxWait;
    if (!Number.isFinite(this.maxWaitMs) || this.maxWaitMs < options.limits.baseDebounceMs) {
      throw new TypeError('SmartMessageBuffer.maxWaitMs must be >= baseDebounceMs.');
    }
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Replaces the downstream flush handler. Used by `WidgetChatCoordinator` so the web SSE layer can
   * own the buffer → engine bridge without a circular constructor dependency.
   */
  setOnFlush(handler: SmartMessageBufferOptions['onFlush']): void {
    if (typeof handler !== 'function') {
      throw new TypeError('SmartMessageBuffer.setOnFlush expects a function.');
    }
    this.onFlush = handler;
  }

  getTrackedSessionCount(): number {
    return this.states.size;
  }

  getPendingMessageCount(sessionId: string): number {
    const state = this.states.get(sessionId);
    if (!state) return 0;
    return state.queue.length + state.carryOver.length;
  }

  isFlushing(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return state !== undefined && state.inFlight !== null;
  }

  /**
   * Buffers an inbound message.
   *
   * All state mutation, daily-limit checks and flood bookkeeping happen synchronously before this
   * returns, so no lock is ever held while `onFlush` awaits the LLM. The returned promise resolves
   * immediately; it is a promise only for API symmetry with channel handlers.
   */
  async push(input: BufferPushInput): Promise<BufferPushResult> {
    if (this.disposed) {
      throw new Error('SmartMessageBuffer has been disposed.');
    }
    if (!input || typeof input !== 'object') {
      throw new TypeError('SmartMessageBuffer.push() expects a BufferPushInput object.');
    }
    if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '' || input.sessionId.length > MAX_SESSION_ID_LENGTH) {
      throw new TypeError('SmartMessageBuffer.push() requires a valid sessionId.');
    }

    const sessionId = input.sessionId.trim();
    const now = this.now();
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    const attachments = Array.isArray(input.attachments)
      ? input.attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE).map((attachment) => ({ ...attachment }))
      : [];

    if (text === '' && attachments.length === 0) {
      return { accepted: false, sessionId, reason: 'empty' };
    }
    if (text.length > MAX_SINGLE_MESSAGE_CHARS) {
      return { accepted: false, sessionId, reason: 'too_long' };
    }

    const session = this.storage.getOrCreateSession({
      sessionId,
      channel: input.channel,
      lang: input.lang,
      nowMs: now,
    });
    const state = this.getOrCreateState(session, now);
    state.lastActivityAt = now;
    state.lang = session.lang;

    // 1. Active ban?
    if (this.isBanned(session, now)) {
      return { accepted: false, sessionId, reason: 'banned', bannedUntil: session.bannedUntil };
    }
    if (session.bannedUntil !== null) {
      // Expired ban: clear it so future rows stay honest.
      this.storage.setSessionBan(sessionId, null, { incrementStrikes: false, nowMs: now });
    }

    // 2. Daily budget — checkAndResetDailyUsage resets the UTC counter *before* evaluating the
    //    limit, fixing yesterday's-limit-blocks-today's-message.
    const usage = this.storage.checkAndResetDailyUsage(sessionId, now, this.limits.dailyMessageLimit);
    if (!usage.allowed) {
      return { accepted: false, sessionId, reason: 'daily_limit', used: usage.used, limit: usage.limit };
    }

    // 3. Flood burst detection (message-count signal) before accepting this message.
    this.pruneFloodWindows(state, now);
    state.recentPushes.push(now);
    const burstThreshold = this.limits.floodMaxMessagesPerBatch * this.limits.floodMaxBatches;
    if (state.recentPushes.length >= burstThreshold) {
      const bannedUntil = this.applyBan(state, now, 'message_burst', {
        messagesInWindow: state.recentPushes.length,
        windowMs: this.limits.floodWindowMs,
      });
      return { accepted: false, sessionId, reason: 'banned', bannedUntil };
    }

    this.storage.incrementDailyMsgCount(sessionId, now);

    // 4. Mid-flight input supersedes generation: abort and carry the batch into the next flush.
    let abortedInFlight = false;
    if (state.inFlight) {
      if (state.carryOver.length === 0) {
        state.carryOver = [...state.inFlight.batch.messages];
      }
      state.inFlight.controller.abort(new Error('superseded_by_new_user_message'));
      state.wantsFlush = true;
      this.clearTimer(state);
      abortedInFlight = true;
    }

    const wasEmpty = state.queue.length === 0 && state.carryOver.length === 0;
    const message: BufferedMessage = {
      text,
      at: now,
      typing: input.typing === true,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(input.meta === undefined ? {} : { meta: { ...input.meta } }),
    };
    state.queue.push(message);
    if (wasEmpty) state.firstQueuedAt = now;
    state.typing = input.typing === true;

    let flushScheduledInMs = 0;
    if (!state.inFlight) {
      if (state.queue.length >= this.limits.maxBatchMessages) {
        this.clearTimer(state);
        this.startFlush(state, 'max_messages');
      } else if (this.queueChars(state) >= this.limits.maxBatchChars) {
        this.clearTimer(state);
        this.startFlush(state, 'max_chars');
      } else {
        const delay = this.computeDelay(text, state.typing);
        flushScheduledInMs = this.scheduleFlush(state, delay, this.reasonForDelay(text, state.typing), now);
      }
    }

    return {
      accepted: true,
      sessionId,
      queuedMessages: state.queue.length + state.carryOver.length,
      queuedChars: this.queueChars(state),
      flushScheduledInMs,
      abortedInFlight,
    };
  }

  /**
   * Updates the typing signal for a pending batch.
   * `typing: true` extends the window (capped by `maxWaitMs`), `typing: false` shortens it back to
   * the base debounce so an explicit "stopped typing" cannot starve the reply.
   */
  notifyTyping(sessionId: string, typing: boolean = true): TypingUpdateResult {
    if (this.disposed) {
      return { sessionId, scheduled: false, dueAt: null, extended: false };
    }
    const state = this.states.get(sessionId);
    if (!state || state.timer === null || state.timerDueAt === null || state.queue.length === 0) {
      return { sessionId, scheduled: false, dueAt: null, extended: false };
    }

    const now = this.now();
    state.lastActivityAt = now;
    state.typing = typing;

    const maxDueAt = state.firstQueuedAt + this.maxWaitMs;
    const currentDueAt = state.timerDueAt;
    const candidate = typing
      ? Math.min(now + this.limits.typingExtendMs, maxDueAt)
      : Math.min(now + this.limits.baseDebounceMs, maxDueAt);

    if (typing && candidate > currentDueAt) {
      this.setTimerAt(state, candidate, 'typing', now);
      return { sessionId, scheduled: true, dueAt: candidate, extended: true };
    }
    if (!typing && candidate < currentDueAt) {
      this.setTimerAt(state, candidate, 'debounce', now);
      return { sessionId, scheduled: true, dueAt: candidate, extended: false };
    }
    return { sessionId, scheduled: true, dueAt: currentDueAt, extended: false };
  }

  /**
   * Flushes the session immediately. Returns `true` when a flush was started (and awaited),
   * `false` when there was nothing to flush or generation was already in flight.
   */
  async flushNow(sessionId: string, reason: FlushReason = 'manual'): Promise<boolean> {
    if (this.disposed) return false;
    const state = this.states.get(sessionId);
    if (!state) return false;
    if (state.inFlight) {
      state.wantsFlush = true;
      return false;
    }
    if (state.queue.length === 0 && state.carryOver.length === 0) return false;

    this.clearTimer(state);
    const entry = this.startFlush(state, reason);
    if (!entry) return false;
    await entry.promise;
    return true;
  }

  /** Drops timers/state for sessions idle longer than `sessionTtlMs`. Returns removed count. */
  cleanupIdleSessions(nowMs: number = this.now()): number {
    if (this.disposed) return 0;
    let removed = 0;
    for (const [sessionId, state] of this.states) {
      if (state.inFlight !== null || state.timer !== null) continue;
      if (state.queue.length > 0 || state.carryOver.length > 0) continue;
      if (nowMs - state.lastActivityAt >= this.limits.sessionTtlMs) {
        this.states.delete(sessionId);
        removed += 1;
      }
    }
    return removed;
  }

  /** Aborts in-flight work, clears every timer and drops all queues. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const state of this.states.values()) {
      this.clearTimer(state);
      state.inFlight?.controller.abort(new Error('buffer_disposed'));
      state.queue = [];
      state.carryOver = [];
      state.wantsFlush = false;
    }
    this.states.clear();
  }

  /* ------------------------------- scheduling ------------------------------- */

  private getOrCreateState(session: SessionRecord, now: number): SessionState {
    const existing = this.states.get(session.sessionId);
    if (existing) {
      existing.channel = session.channel;
      return existing;
    }
    const state: SessionState = {
      sessionId: session.sessionId,
      channel: session.channel,
      lang: session.lang,
      queue: [],
      carryOver: [],
      timer: null,
      timerDueAt: null,
      scheduledReason: 'debounce',
      firstQueuedAt: now,
      lastActivityAt: now,
      typing: false,
      inFlight: null,
      wantsFlush: false,
      recentPushes: [],
      recentBatches: [],
    };
    this.states.set(session.sessionId, state);
    return state;
  }

  private computeDelay(text: string, typing: boolean): number {
    if (typing) return this.limits.typingExtendMs;
    if (isCompleteQuestion(text)) return this.limits.fastFlushMs;
    if (isIncompleteSentence(text)) return this.limits.incompleteExtendMs;
    return this.limits.baseDebounceMs;
  }

  private reasonForDelay(text: string, typing: boolean): FlushReason {
    if (typing) return 'typing';
    if (isCompleteQuestion(text)) return 'fast';
    if (isIncompleteSentence(text)) return 'incomplete';
    return 'debounce';
  }

  private scheduleFlush(state: SessionState, delayMs: number, reason: FlushReason, now: number): number {
    const maxDueAt = state.firstQueuedAt + this.maxWaitMs;
    const dueAt = Math.min(now + Math.max(0, delayMs), maxDueAt);

    if (dueAt <= now) {
      this.clearTimer(state);
      this.startFlush(state, reason);
      return 0;
    }

    this.setTimerAt(state, dueAt, reason, now);
    return dueAt - now;
  }

  private setTimerAt(state: SessionState, dueAt: number, reason: FlushReason, now: number): void {
    this.clearTimer(state);
    state.timerDueAt = dueAt;
    state.scheduledReason = reason;
    const delay = Math.max(0, dueAt - now);
    state.timer = setTimeout(() => {
      state.timer = null;
      state.timerDueAt = null;
      try {
        this.startFlush(state, state.scheduledReason);
      } catch (error) {
        this.reportError(error, { phase: 'timer', sessionId: state.sessionId });
      }
    }, delay);
  }

  private clearTimer(state: SessionState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.timerDueAt = null;
  }

  /* ------------------------------- flushing ------------------------------- */

  private startFlush(state: SessionState, reason: FlushReason): InFlightEntry | null {
    if (this.disposed) return null;
    if (state.inFlight) {
      state.wantsFlush = true;
      return null;
    }
    if (state.queue.length === 0 && state.carryOver.length === 0) {
      state.wantsFlush = false;
      return null;
    }

    const now = this.now();
    this.pruneFloodWindows(state, now);
    const mergedMessages = [...state.carryOver, ...state.queue];

    // Paced spam: already produced the allowed number of batches and this batch is large.
    if (
      state.recentBatches.length >= this.limits.floodMaxBatches &&
      mergedMessages.length >= this.limits.floodMaxMessagesPerBatch
    ) {
      this.applyBan(state, now, 'batch_flood', {
        batchesInWindow: state.recentBatches.length,
        batchSize: mergedMessages.length,
      });
      return null;
    }

    this.clearTimer(state);

    const batch: MessageBatch = {
      sessionId: state.sessionId,
      channel: state.channel,
      lang: state.lang,
      messages: mergedMessages,
      text: mergedMessages.map((message) => message.text).join('\n'),
      reason,
      queuedAt: mergedMessages[0]?.at ?? now,
      startedAt: now,
    };

    state.queue = [];
    state.carryOver = [];
    state.wantsFlush = false;
    state.typing = false;
    state.recentBatches.push({ at: now, size: mergedMessages.length });

    const controller = new AbortController();
    const entry: InFlightEntry = { controller, batch, promise: Promise.resolve() };
    state.inFlight = entry;
    entry.promise = this.invokeFlush(state, entry);
    return entry;
  }

  private async invokeFlush(state: SessionState, entry: InFlightEntry): Promise<void> {
    try {
      await this.onFlush(entry.batch, entry.controller.signal);
    } catch (error) {
      if (!entry.controller.signal.aborted) {
        this.reportError(error, { phase: 'flush', sessionId: state.sessionId, batch: entry.batch });
      }
    } finally {
      if (state.inFlight === entry) state.inFlight = null;
      if (this.disposed) return;

      const now = this.now();
      state.lastActivityAt = now;

      try {
        if (state.carryOver.length > 0) {
          // Aborted batch + new input: one merged flush, no duplicate reply.
          this.startFlush(state, 'abort_merge');
        } else if (state.queue.length > 0) {
          const last = state.queue.at(-1);
          const delay = last ? this.computeDelay(last.text, last.typing) : this.limits.baseDebounceMs;
          const reason = last ? this.reasonForDelay(last.text, last.typing) : 'debounce';
          this.scheduleFlush(state, delay, reason, now);
        } else {
          state.wantsFlush = false;
          state.typing = false;
        }
      } catch (error) {
        this.reportError(error, { phase: 'flush', sessionId: state.sessionId });
      }
    }
  }

  /* ------------------------------- flood & ban ------------------------------- */

  private pruneFloodWindows(state: SessionState, now: number): void {
    const cutoff = now - this.limits.floodWindowMs;
    state.recentPushes = state.recentPushes.filter((timestamp) => timestamp > cutoff);
    state.recentBatches = state.recentBatches.filter((batch) => batch.at > cutoff);
  }

  private isBanned(session: SessionRecord, now: number): boolean {
    if (session.bannedUntil === null) return false;
    const bannedUntilMs = Date.parse(session.bannedUntil);
    return !Number.isNaN(bannedUntilMs) && bannedUntilMs > now;
  }

  private applyBan(
    state: SessionState,
    now: number,
    trigger: 'message_burst' | 'batch_flood',
    meta: Record<string, unknown>,
  ): string {
    const bannedUntil = new Date(now + this.limits.banDurationMs).toISOString();
    const session = this.storage.setSessionBan(state.sessionId, bannedUntil, {
      incrementStrikes: true,
      nowMs: now,
    });

    this.clearTimer(state);
    state.inFlight?.controller.abort(new Error('session_banned_for_flooding'));
    state.queue = [];
    state.carryOver = [];
    state.typing = false;
    state.wantsFlush = false;
    state.recentPushes = [];
    state.recentBatches = [];

    this.emitAlert(
      {
        role: 'admin',
        level: 'warn',
        source: 'core.buffer',
        code: 'flood_ban',
        message: `Session ${state.sessionId} banned for flooding`,
        meta: {
          trigger,
          bannedUntil,
          spamStrikes: session.spamStrikes,
          ...meta,
        },
        timestamp: new Date(now).toISOString(),
      },
      state.sessionId,
    );

    return bannedUntil;
  }

  private emitAlert(alert: SystemAlertEvent, sessionId: string): void {
    const handler = this.onAdminAlert;
    if (!handler) return;
    try {
      const result = handler(alert);
      if (result !== undefined && typeof (result as Promise<unknown>).then === 'function') {
        void (result as Promise<unknown>).catch((error: unknown) => {
          this.reportError(error, { phase: 'admin_alert', sessionId });
        });
      }
    } catch (error) {
      this.reportError(error, { phase: 'admin_alert', sessionId });
    }
  }

  private reportError(error: unknown, context: BufferErrorContext): void {
    if (this.onError) {
      try {
        this.onError(error, context);
        return;
      } catch (nestedError) {
        console.error('[SmartMessageBuffer] onError handler threw:', nestedError, 'original:', error);
        return;
      }
    }
    // Explicit fallback: never swallow.
    console.error(`[SmartMessageBuffer] ${context.phase} error (session ${context.sessionId}):`, error);
  }

  private queueChars(state: SessionState): number {
    let total = 0;
    for (const message of state.carryOver) total += message.text.length;
    for (const message of state.queue) total += message.text.length;
    return total;
  }
}

function validateLimits(limits: BufferLimitsConfig): void {
  if (!limits || typeof limits !== 'object') {
    throw new TypeError('SmartMessageBuffer requires a BufferLimitsConfig object.');
  }
  const nonNegative = [
    'typingExtendMs',
    'incompleteExtendMs',
    'fastFlushMs',
    'banDurationMs',
    'sessionTtlMs',
  ] as const;
  for (const key of nonNegative) {
    if (!Number.isFinite(limits[key]) || limits[key] < 0) {
      throw new TypeError(`BufferLimitsConfig.${key} must be a non-negative finite number.`);
    }
  }
  if (!Number.isFinite(limits.baseDebounceMs) || limits.baseDebounceMs <= 0) {
    throw new TypeError('BufferLimitsConfig.baseDebounceMs must be a positive number.');
  }
  if (!Number.isInteger(limits.maxBatchMessages) || limits.maxBatchMessages < 1) {
    throw new TypeError('BufferLimitsConfig.maxBatchMessages must be a positive integer.');
  }
  if (!Number.isFinite(limits.maxBatchChars) || limits.maxBatchChars < 1) {
    throw new TypeError('BufferLimitsConfig.maxBatchChars must be a positive number.');
  }
  if (!Number.isInteger(limits.dailyMessageLimit)) {
    throw new TypeError('BufferLimitsConfig.dailyMessageLimit must be an integer.');
  }
  if (!Number.isFinite(limits.floodWindowMs) || limits.floodWindowMs <= 0) {
    throw new TypeError('BufferLimitsConfig.floodWindowMs must be a positive number.');
  }
  if (!Number.isInteger(limits.floodMaxBatches) || limits.floodMaxBatches < 1) {
    throw new TypeError('BufferLimitsConfig.floodMaxBatches must be a positive integer.');
  }
  if (!Number.isInteger(limits.floodMaxMessagesPerBatch) || limits.floodMaxMessagesPerBatch < 1) {
    throw new TypeError('BufferLimitsConfig.floodMaxMessagesPerBatch must be a positive integer.');
  }
}
