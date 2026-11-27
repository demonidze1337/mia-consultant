import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MiaStorage, SmartMessageBuffer } from '../src/index.js';
import type {
  BufferLimitsConfig,
  MessageBatch,
  SmartMessageBufferOptions,
  SystemAlertEvent,
} from '../src/index.js';

const SESSION = 'ses_buffer_0000000000000001';
const SESSION_B = 'ses_buffer_0000000000000002';

const BASE_LIMITS: BufferLimitsConfig = {
  baseDebounceMs: 40,
  typingExtendMs: 80,
  incompleteExtendMs: 60,
  fastFlushMs: 5,
  maxBatchMessages: 6,
  maxBatchChars: 500,
  dailyMessageLimit: 100,
  floodWindowMs: 2_000,
  floodMaxBatches: 3,
  floodMaxMessagesPerBatch: 5,
  banDurationMs: 60_000,
  sessionTtlMs: 60_000,
};

let storage: MiaStorage;
let buffer: SmartMessageBuffer;
let flushes: MessageBatch[];

interface CreateBufferOptions {
  limits?: Partial<BufferLimitsConfig>;
  maxWaitMs?: number;
  onFlush?: SmartMessageBufferOptions['onFlush'];
  onAdminAlert?: SmartMessageBufferOptions['onAdminAlert'];
  onError?: SmartMessageBufferOptions['onError'];
}

function createBuffer(options: CreateBufferOptions = {}): SmartMessageBuffer {
  const limits: BufferLimitsConfig = { ...BASE_LIMITS, ...options.limits };
  flushes = [];
  buffer = new SmartMessageBuffer({
    storage,
    limits,
    maxWaitMs: options.maxWaitMs ?? 5_000,
    onFlush: options.onFlush ?? ((batch) => {
      flushes.push(batch);
    }),
    onAdminAlert: options.onAdminAlert,
    onError: options.onError,
  });
  return buffer;
}

beforeEach(() => {
  vi.useFakeTimers();
  storage = new MiaStorage({ path: ':memory:', dailyMessageLimit: 1_000 });
  flushes = [];
});

afterEach(() => {
  try {
    buffer?.dispose();
  } finally {
    storage.close();
    vi.useRealTimers();
  }
});

describe('debounce merging', () => {
  it('merges three rapid messages into one batch', async () => {
    createBuffer();

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Здравствуйте' });
    await vi.advanceTimersByTimeAsync(10);
    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'хочу записаться' });
    await vi.advanceTimersByTimeAsync(10);
    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'на маникюр' });

    expect(flushes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(45);

    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.messages.map((message) => message.text)).toEqual([
      'Здравствуйте',
      'хочу записаться',
      'на маникюр',
    ]);
    expect(flushes[0]?.text).toBe('Здравствуйте\nхочу записаться\nна маникюр');
    expect(flushes[0]?.sessionId).toBe(SESSION);
    expect(buffer.getPendingMessageCount(SESSION)).toBe(0);
  });

  it('flushes immediately when maxBatchMessages is reached', async () => {
    createBuffer({ limits: { maxBatchMessages: 3, baseDebounceMs: 500 } });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'one' });
    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'two' });
    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'three' });

    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.reason).toBe('max_messages');
    expect(flushes[0]?.messages).toHaveLength(3);
  });

  it('flushes immediately when maxBatchChars is reached', async () => {
    createBuffer({ limits: { maxBatchChars: 20, maxBatchMessages: 10, baseDebounceMs: 500 } });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'abcdefghijkl' });
    expect(flushes).toHaveLength(0);
    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'mnopqrstuvwx' });

    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.reason).toBe('max_chars');
    expect(flushes[0]?.messages).toHaveLength(2);
  });
});

describe('adaptive windows', () => {
  it('extends the window while the client is typing (bounded by maxWaitMs)', async () => {
    createBuffer();

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Здравствуйте' });
    await vi.advanceTimersByTimeAsync(20);

    const typing = buffer.notifyTyping(SESSION, true);
    expect(typing.scheduled).toBe(true);
    expect(typing.extended).toBe(true);
    expect((typing.dueAt ?? 0) - Date.now()).toBe(BASE_LIMITS.typingExtendMs);

    await vi.advanceTimersByTimeAsync(60);
    expect(flushes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(30);
    expect(flushes).toHaveLength(1);
  });

  it('shortens the window when the client stops typing', async () => {
    createBuffer();

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Здравствуйте' }); // due +40
    await vi.advanceTimersByTimeAsync(10);
    buffer.notifyTyping(SESSION, true); // due +80
    await vi.advanceTimersByTimeAsync(10);

    const stopped = buffer.notifyTyping(SESSION, false); // due +40 from now
    expect(stopped.extended).toBe(false);
    expect((stopped.dueAt ?? 0) - Date.now()).toBe(BASE_LIMITS.baseDebounceMs);

    await vi.advanceTimersByTimeAsync(25);
    expect(flushes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(flushes).toHaveLength(1);
  });

  it('extends for an incomplete sentence', async () => {
    createBuffer();

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Я хочу записаться,' });
    await vi.advanceTimersByTimeAsync(50);
    expect(flushes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(15);
    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.reason).toBe('incomplete');
  });

  it('treats CJK trailing particles as incomplete too', async () => {
    createBuffer();

    await buffer.push({ sessionId: SESSION, channel: 'web', text: '我想要和' });
    await vi.advanceTimersByTimeAsync(50);
    expect(flushes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(15);
    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.reason).toBe('incomplete');
  });

  it('fast-flushes a complete self-contained question', async () => {
    createBuffer();

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Сколько стоит маникюр?' });
    await vi.advanceTimersByTimeAsync(4);
    expect(flushes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(2);
    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.reason).toBe('fast');
  });

  it('never starves the batch: wait is capped by maxWaitMs', async () => {
    createBuffer({ maxWaitMs: 120 });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Здравствуйте' }); // due +40
    for (let index = 0; index < 10; index += 1) {
      await vi.advanceTimersByTimeAsync(10);
      buffer.notifyTyping(SESSION, true);
    }
    // Cap is 120ms from the first message, so the batch must have flushed well before ~200ms.
    await vi.advanceTimersByTimeAsync(30);
    expect(flushes).toHaveLength(1);
  });

  it('ignores typing signals for unknown or idle sessions', () => {
    createBuffer();
    expect(buffer.notifyTyping('ses_unknown_000000000001', true)).toEqual({
      sessionId: 'ses_unknown_000000000001',
      scheduled: false,
      dueAt: null,
      extended: false,
    });
  });
});

describe('locking and in-flight concurrency', () => {
  it('never holds a lock across a slow onFlush (other sessions proceed)', async () => {
    let releaseFirst: (() => void) | null = null;
    let firstFinished = false;
    const started: string[] = [];

    createBuffer({
      onFlush: async (batch) => {
        started.push(batch.sessionId);
        if (batch.sessionId === SESSION) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          firstFinished = true;
        }
      },
    });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Сколько стоит маникюр?' });
    await buffer.push({ sessionId: SESSION_B, channel: 'web', text: 'Сколько стоит маникюр?' });

    await vi.advanceTimersByTimeAsync(6);
    expect(started).toEqual([SESSION, SESSION_B]);
    expect(firstFinished).toBe(false);
    expect(buffer.isFlushing(SESSION)).toBe(true);

    releaseFirst!();
    await vi.advanceTimersByTimeAsync(1);
    expect(firstFinished).toBe(true);
    expect(buffer.isFlushing(SESSION)).toBe(false);
  });

  it('accepts new messages while an LLM call is in flight', async () => {
    let releaseFirst: (() => void) | null = null;
    let calls = 0;
    createBuffer({
      onFlush: async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
    });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'first' });
    await vi.advanceTimersByTimeAsync(45);
    expect(buffer.isFlushing(SESSION)).toBe(true);

    const result = await buffer.push({ sessionId: SESSION, channel: 'web', text: 'second' });
    expect(result.accepted).toBe(true);
    if (result.accepted) {
      expect(result.abortedInFlight).toBe(true);
      expect(result.queuedMessages).toBe(2);
    }

    releaseFirst!();
    await vi.advanceTimersByTimeAsync(1);
  });

  it('aborts the in-flight generation and merges the batch exactly once', async () => {
    const batches: MessageBatch[] = [];
    const signals: AbortSignal[] = [];
    let releaseFirst: (() => void) | null = null;

    createBuffer({
      onFlush: async (batch, signal) => {
        batches.push(batch);
        signals.push(signal);
        if (batches.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
    });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Сколько стоит маникюр?' });
    await vi.advanceTimersByTimeAsync(6);
    expect(batches).toHaveLength(1);
    expect(buffer.isFlushing(SESSION)).toBe(true);

    const second = await buffer.push({
      sessionId: SESSION,
      channel: 'web',
      text: 'И есть ли свободное время завтра?',
    });
    expect(second.accepted).toBe(true);
    if (second.accepted) expect(second.abortedInFlight).toBe(true);
    expect(signals[0]?.aborted).toBe(true);

    releaseFirst!();
    await vi.advanceTimersByTimeAsync(1);

    expect(batches).toHaveLength(2);
    expect(batches[1]?.reason).toBe('abort_merge');
    expect(batches[1]?.messages.map((message) => message.text)).toEqual([
      'Сколько стоит маникюр?',
      'И есть ли свободное время завтра?',
    ]);
    expect(batches[1]?.text).toBe('Сколько стоит маникюр?\nИ есть ли свободное время завтра?');
    expect(signals[1]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    expect(batches).toHaveLength(2);
  });

  it('reports flush failures and keeps the session usable', async () => {
    const errors: Array<{ error: unknown; phase: string }> = [];
    createBuffer({
      limits: { baseDebounceMs: 10 },
      onFlush: async () => {
        throw new Error('llm endpoint down');
      },
      onError: (error, context) => {
        errors.push({ error, phase: context.phase });
      },
    });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'hello' });
    await vi.advanceTimersByTimeAsync(15);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.phase).toBe('flush');
    expect(String(errors[0]?.error)).toContain('llm endpoint down');
    expect(buffer.isFlushing(SESSION)).toBe(false);

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'again' });
    await vi.advanceTimersByTimeAsync(15);
    expect(errors).toHaveLength(2);
  });
});

describe('flood protection', () => {
  it('bans a message burst, persists the ban and alerts the admin role', async () => {
    const alerts: SystemAlertEvent[] = [];
    createBuffer({
      limits: {
        floodMaxBatches: 2,
        floodMaxMessagesPerBatch: 3,
        floodWindowMs: 5_000,
        baseDebounceMs: 500,
        maxBatchMessages: 10,
        maxBatchChars: 10_000,
      },
      onAdminAlert: (alert) => {
        alerts.push(alert);
      },
    });

    for (let index = 0; index < 5; index += 1) {
      const result = await buffer.push({ sessionId: SESSION, channel: 'web', text: `spam ${index}` });
      expect(result.accepted).toBe(true);
    }

    const sixth = await buffer.push({ sessionId: SESSION, channel: 'web', text: 'spam 5' });
    expect(sixth.accepted).toBe(false);
    if (!sixth.accepted) {
      expect(sixth.reason).toBe('banned');
      expect(sixth.bannedUntil).toBe(new Date(Date.now() + BASE_LIMITS.banDurationMs).toISOString());
    }

    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.role).toBe('admin');
    expect(alerts[0]?.code).toBe('flood_ban');
    expect(alerts[0]?.level).toBe('warn');
    expect(alerts[0]?.meta?.['trigger']).toBe('message_burst');

    const session = storage.getSession(SESSION);
    expect(session?.bannedUntil).not.toBeNull();
    expect(session?.spamStrikes).toBe(1);

    const seventh = await buffer.push({ sessionId: SESSION, channel: 'web', text: 'spam 6' });
    expect(seventh.accepted).toBe(false);
    if (!seventh.accepted) expect(seventh.reason).toBe('banned');
    expect(alerts).toHaveLength(1);
  });

  it('does not ban a normal conversation spread over the window', async () => {
    createBuffer({
      limits: { floodMaxBatches: 2, floodMaxMessagesPerBatch: 3, floodWindowMs: 1_000, baseDebounceMs: 10 },
    });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'hello' });
    await vi.advanceTimersByTimeAsync(20); // one batch flushed

    await vi.advanceTimersByTimeAsync(1_500); // window resets
    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'again' });
    await vi.advanceTimersByTimeAsync(20);

    const session = storage.getSession(SESSION);
    expect(session?.bannedUntil).toBeNull();
  });
});

describe('daily limits at the buffer boundary', () => {
  it('rejects messages after the daily limit without blocking other checks', async () => {
    createBuffer({ limits: { dailyMessageLimit: 2, baseDebounceMs: 500 } });

    expect((await buffer.push({ sessionId: SESSION, channel: 'web', text: 'one' })).accepted).toBe(true);
    expect((await buffer.push({ sessionId: SESSION, channel: 'web', text: 'two' })).accepted).toBe(true);

    const third = await buffer.push({ sessionId: SESSION, channel: 'web', text: 'three' });
    expect(third.accepted).toBe(false);
    if (!third.accepted) {
      expect(third.reason).toBe('daily_limit');
      expect(third.used).toBe(2);
      expect(third.limit).toBe(2);
    }
  });

  it('rejects empty and oversized messages', async () => {
    createBuffer();
    expect(await buffer.push({ sessionId: SESSION, channel: 'web', text: '   ' })).toMatchObject({
      accepted: false,
      reason: 'empty',
    });
    expect(
      await buffer.push({ sessionId: SESSION, channel: 'web', text: 'x'.repeat(20_001) }),
    ).toMatchObject({ accepted: false, reason: 'too_long' });
  });
});

describe('lifecycle', () => {
  it('dispose() clears all timers and aborts in-flight work', async () => {
    let capturedSignal: AbortSignal | null = null;
    createBuffer({
      onFlush: (_batch, signal) =>
        new Promise<void>((_resolve, reject) => {
          capturedSignal = signal;
          signal.addEventListener('abort', () => reject(new Error('aborted by dispose')));
        }),
    });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'Сколько стоит маникюр?' });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(6);
    expect(capturedSignal).not.toBeNull();

    buffer.dispose();
    expect(buffer.isDisposed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(capturedSignal!.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(flushes).toHaveLength(0);
    await expect(buffer.push({ sessionId: SESSION, channel: 'web', text: 'after' })).rejects.toThrow(
      /disposed/,
    );
  });

  it('cleans up idle sessions after the TTL', async () => {
    createBuffer({ limits: { sessionTtlMs: 1_000, baseDebounceMs: 10 } });

    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'hello' });
    await vi.advanceTimersByTimeAsync(20);
    expect(flushes).toHaveLength(1);
    expect(buffer.getTrackedSessionCount()).toBe(1);
    expect(buffer.cleanupIdleSessions()).toBe(0);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(buffer.cleanupIdleSessions()).toBe(1);
    expect(buffer.getTrackedSessionCount()).toBe(0);
  });

  it('validates limits and constructor arguments', () => {
    createBuffer();
    expect(() => new SmartMessageBuffer({ storage, limits: { ...BASE_LIMITS, baseDebounceMs: 0 }, onFlush: () => undefined })).toThrow(
      /baseDebounceMs/,
    );
    expect(() => new SmartMessageBuffer({ storage, limits: { ...BASE_LIMITS, maxBatchMessages: 0 }, onFlush: () => undefined })).toThrow(
      /maxBatchMessages/,
    );
    expect(
      () =>
        new SmartMessageBuffer({
          storage,
          limits: BASE_LIMITS,
          onFlush: () => undefined,
          maxWaitMs: 1,
        }),
    ).toThrow(/maxWaitMs/);
    expect(() => new SmartMessageBuffer({ storage, limits: BASE_LIMITS, onFlush: null as never })).toThrow(/onFlush/);
  });

  it('treats an expired ban as inactive and clears it on the next message', async () => {
    createBuffer();
    await buffer.push({ sessionId: SESSION, channel: 'web', text: 'hello' });
    storage.setSessionBan(SESSION, new Date(Date.now() - 1_000).toISOString(), { incrementStrikes: false });

    const result = await buffer.push({ sessionId: SESSION, channel: 'web', text: 'hello again' });
    expect(result.accepted).toBe(true);
    expect(storage.getSession(SESSION)?.bannedUntil).toBeNull();
  });
});
