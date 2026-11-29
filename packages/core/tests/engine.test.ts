import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_PROVIDER_PRESETS,
  HARDWARE_PRESETS,
  KnowledgeBase,
  MiaEngine,
  MiaStorage,
  OpenAICompatibleLLMClient,
  ThinkTagFilter,
  buildSystemPrompt,
  createLLMClient,
} from '../src/index.js';
import type {
  BusinessPersonaConfig,
  EngineStreamEvent,
  KnowledgeCitation,
  LeadRecord,
  LeadSinkEvent,
  LLMClient,
  LLMConnectionTestResult,
  LLMStreamEvent,
  LLMStreamRequest,
  LLMToolCall,
  SinkDispatchResult,
  ValidationLimitsConfig,
} from '../src/index.js';

const PERSONA: BusinessPersonaConfig = {
  businessName: 'Test Atelier',
  businessDescription: 'Handmade ceramics and workshops',
  agentName: 'Mia',
  tone: 'friendly and concise',
  customInstructions: '',
};

const LIMITS: ValidationLimitsConfig = {
  minNameLength: 2,
  minPhoneDigits: 10,
  maxPhoneDigits: 15,
  minRequestLength: 5,
  leadCooldownMs: 60_000,
  maxDailyEscalations: 3,
};

const SESSION = 'ses_engine_0000000000000001';

function done(content = '', toolCalls: LLMToolCall[] = []): LLMStreamEvent {
  return { type: 'done', content, toolCalls, finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop' };
}

/** A streamed final answer: delta tokens followed by the terminal event. */
function textReply(content: string): LLMStreamEvent[] {
  return [{ type: 'delta', text: content }, done(content)];
}

function toolDone(name: string, args: unknown, id = 'call_1', content = ''): LLMStreamEvent {
  return done(content, [{ id, name, argumentsJson: JSON.stringify(args) }]);
}

class ScriptedLLM implements LLMClient {
  readonly requests: LLMStreamRequest[] = [];
  private cursor = 0;

  constructor(private readonly scripts: Array<LLMStreamEvent[] | ((request: LLMStreamRequest) => LLMStreamEvent[])>) {}

  async *streamChat(request: LLMStreamRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamEvent> {
    this.requests.push(request);
    const script = this.scripts[this.cursor++] ?? textReply('Scripted fallback reply');
    const events = typeof script === 'function' ? script(request) : script;
    for (const event of events) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      yield event;
    }
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'scripted', latencyMs: 1 };
  }
}

class BlockingLLM implements LLMClient {
  readonly requests: LLMStreamRequest[] = [];

  async *streamChat(request: LLMStreamRequest, signal?: AbortSignal): AsyncGenerator<LLMStreamEvent> {
    this.requests.push(request);
    yield { type: 'delta', text: 'Partial ' };
    await new Promise<void>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
    yield done('Partial reply that must not be persisted');
  }

  async testConnection(): Promise<LLMConnectionTestResult> {
    return { ok: true, message: 'blocking', latencyMs: 1 };
  }
}

let storage: MiaStorage;
let knowledgeDir: string;
let knowledge: KnowledgeBase;

function createEngine(
  llm: LLMClient,
  overrides: {
    onLeadEvent?: (event: LeadSinkEvent) => Promise<SinkDispatchResult[]>;
    maxToolRounds?: number;
    persona?: BusinessPersonaConfig;
  } = {},
): MiaEngine {
  return new MiaEngine({
    storage,
    knowledge,
    llm,
    persona: overrides.persona ?? PERSONA,
    validationLimits: LIMITS,
    ...(overrides.maxToolRounds !== undefined ? { maxToolRounds: overrides.maxToolRounds } : {}),
    ...(overrides.onLeadEvent ? { onLeadEvent: overrides.onLeadEvent } : {}),
    autoLoadKnowledge: true,
    onError: () => undefined,
  });
}

async function collect(generator: AsyncGenerator<EngineStreamEvent>): Promise<EngineStreamEvent[]> {
  const events: EngineStreamEvent[] = [];
  for await (const event of generator) events.push(event);
  return events;
}

beforeEach(async () => {
  storage = new MiaStorage({ path: ':memory:' });
  knowledgeDir = await mkdtemp(join(tmpdir(), 'mia-engine-kb-'));
  await writeFile(
    join(knowledgeDir, 'atelier.md'),
    '# Atelier\n\n## Pricing\n\nVolume discounts are available for ceramic mug orders above ten pieces.\n',
    'utf8',
  );
  knowledge = new KnowledgeBase({ rootDir: knowledgeDir });
});

afterEach(async () => {
  storage.close();
  await rm(knowledgeDir, { recursive: true, force: true });
});

describe('buildSystemPrompt', () => {
  const citation: KnowledgeCitation = {
    chunkId: 'atelier.md#0',
    source: 'atelier.md',
    heading: 'Atelier > Pricing',
    excerpt: 'Volume discounts are available for ceramic mug orders above ten pieces.',
    score: 2.5,
  };

  const activeLead: LeadRecord = {
    id: 'lead_1',
    sessionId: SESSION,
    channel: 'web',
    status: 'active',
    name: 'Anna',
    phoneNormalized: '+79991234567',
    phoneRaw: '+7 (999) 123-45-67',
    requestSummary: 'Ceramic mug set',
    preferredTime: 'Saturday',
    comment: null,
    lang: 'ru',
    extra: {},
    crmResults: [],
    createdAt: '2026-01-01T10:00:00.000Z',
    updatedAt: '2026-01-01T10:00:00.000Z',
  };

  it('mirrors the requested language without hardcoding ru/en', () => {
    const russian = buildSystemPrompt({
      persona: PERSONA,
      lang: 'ru',
      channel: 'web',
      activeLead: null,
      nowIso: '2026-01-01T00:00:00.000Z',
    });
    expect(russian).toContain('Русский (ru)');
    expect(russian).toContain('Test Atelier');
    expect(russian).toContain('Mia');
    expect(russian).not.toContain('日本語');

    const japanese = buildSystemPrompt({
      persona: PERSONA,
      lang: 'ja',
      channel: 'telegram',
      activeLead: null,
    });
    expect(japanese).toContain('日本語 (ja)');
    expect(japanese).not.toContain('Русский (ru)');

    const custom = buildSystemPrompt({
      persona: { ...PERSONA, businessName: 'Another Business' },
      lang: 'de',
      channel: 'webhook',
      activeLead: null,
    });
    expect(custom).toContain('Another Business');
    expect(custom).not.toContain('Test Atelier');
  });

  it('injects KB citations and the authoritative active lead', () => {
    const prompt = buildSystemPrompt({
      persona: PERSONA,
      lang: 'en',
      channel: 'web',
      activeLead,
      kbCitations: [citation],
    });

    expect(prompt).toContain('Relevant Knowledge Context');
    expect(prompt).toContain(citation.excerpt);
    expect(prompt).toContain('Active lead ID: lead_1');
    expect(prompt).toContain('+79991234567');
    expect(prompt).toContain('Preferred time: Saturday');
  });

  it('does not leak another business and marks the no-lead state', () => {
    const prompt = buildSystemPrompt({
      persona: PERSONA,
      lang: 'es',
      channel: 'web',
      activeLead: null,
    });
    expect(prompt).toContain('No active lead for this session.');
    expect(prompt).toContain('submit_lead');
    expect(prompt).toContain('Español (es)');
  });
});

describe('hardware and cloud presets', () => {
  it('exposes every hardware tier from the master prompt', () => {
    expect(HARDWARE_PRESETS.map((preset) => preset.id)).toEqual([
      'recommended_8_16gb',
      'weak_cpu_8gb',
      'medium_16gb',
      'powerful_gpu_24gb',
      'cloud_byok',
    ]);

    const recommended = HARDWARE_PRESETS.find((preset) => preset.id === 'recommended_8_16gb')!;
    expect(recommended).toMatchObject({
      provider: 'ollama',
      baseUrl: 'http://localhost:11434/v1',
      defaultModel: 'qwen3.5:4b',
      alternatives: ['qwen3:4b', 'gemma4:e4b'],
    });

    const powerful = HARDWARE_PRESETS.find((preset) => preset.id === 'powerful_gpu_24gb')!;
    expect(powerful.defaultModel).toBe('thinkingmachines/inkling-2-mini');
    expect(powerful.alternatives).toEqual(['raon-1-mini', 'qwen3:14b']);

    const cloud = HARDWARE_PRESETS.find((preset) => preset.id === 'cloud_byok')!;
    expect(cloud).toMatchObject({
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'thinkingmachines/inkling-2-mini',
    });
    expect(cloud.alternatives).toContain('openai/gpt-4o-mini');
    expect(cloud.alternatives).toContain('google/gemini-2.5-flash');

    expect(HARDWARE_PRESETS.every((preset) => preset.label !== '' && preset.description !== '')).toBe(true);
  });

  it('exposes the cloud BYOK providers and builds a client from LLMConfig', () => {
    expect(CLOUD_PROVIDER_PRESETS.map((preset) => preset.id)).toEqual([
      'openrouter',
      'openai',
      'gemini',
      'custom',
    ]);
    expect(CLOUD_PROVIDER_PRESETS.find((preset) => preset.id === 'gemini')?.baseUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai',
    );

    const client = createLLMClient({
      provider: 'ollama',
      presetId: 'recommended_8_16gb',
      baseUrl: 'http://localhost:11434/v1/',
      model: 'qwen3.5:4b',
      temperature: 0.2,
      maxTokens: 512,
      requestTimeoutMs: 10_000,
    });
    expect(client).toBeInstanceOf(OpenAICompatibleLLMClient);
    expect(client.baseUrl).toBe('http://localhost:11434/v1');
    expect(client.model).toBe('qwen3.5:4b');
  });
});

describe('OpenAICompatibleLLMClient', () => {
  function sseResponse(chunks: readonly string[]): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  it('parses chunked SSE content and assembles indexed tool calls', async () => {
    const chunks = [
      ': keep-alive\n\n',
      'data: {"choices":[{"delta":{"content":"Hel',
      'lo"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" there"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"submit_lead","arguments":"{\\"name\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Anna\\",\\"phone\\":\\"+79991234567\\",\\"request_summary\\":\\"Mug\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => sseResponse(chunks));
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'http://localhost:11434/v1/',
      model: 'qwen3.5:4b',
      apiKey: 'test-key',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const events: LLMStreamEvent[] = [];
    for await (const event of client.streamChat({ messages: [{ role: 'user', content: 'hello' }] })) {
      events.push(event);
    }

    const text = events
      .filter((event) => event.type === 'delta')
      .map((event) => (event.type === 'delta' ? event.text : ''))
      .join('');
    expect(text).toBe('Hello there');
    expect(events.some((event) => event.type === 'tool_call_delta')).toBe(true);

    const doneEvent = events.at(-1);
    expect(doneEvent?.type).toBe('done');
    if (doneEvent?.type === 'done') {
      expect(doneEvent.content).toBe('Hello there');
      expect(doneEvent.finishReason).toBe('tool_calls');
      expect(doneEvent.toolCalls).toEqual([
        {
          id: 'call_a',
          name: 'submit_lead',
          argumentsJson: '{"name":"Anna","phone":"+79991234567","request_summary":"Mug"}',
        },
      ]);
      expect(doneEvent.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    }

    const [url, requestInit] = fetchFn.mock.calls[0]!;
    expect(String(url)).toBe('http://localhost:11434/v1/chat/completions');
    expect((requestInit as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-key' });
    const body = JSON.parse(String((requestInit as RequestInit).body)) as Record<string, unknown>;
    expect(body['stream']).toBe(true);
    expect(body['model']).toBe('qwen3.5:4b');
  });

  it('surfaces non-2xx provider errors with status and body', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response('{"error":{"message":"invalid api key"}}', {
          status: 401,
          statusText: 'Unauthorized',
          headers: { 'content-type': 'application/json' },
        }),
    );
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'https://api.test/v1',
      model: 'm',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(
      (async () => {
        for await (const _event of client.streamChat({ messages: [{ role: 'user', content: 'hi' }] })) {
          // consume
        }
      })(),
    ).rejects.toMatchObject({ name: 'LLMHttpError', status: 401, code: 'http_error' });
  });

  it('rejects pre-aborted requests and times out hung connections', async () => {
    const fetchFn = vi.fn(async () => sseResponse(['data: [DONE]\n\n']));
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'https://api.test/v1',
      model: 'm',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      (async () => {
        for await (const _event of client.streamChat(
          { messages: [{ role: 'user', content: 'hi' }] },
          controller.signal,
        )) {
          // consume
        }
      })(),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const hangingFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          });
        }),
    );
    const timeoutClient = new OpenAICompatibleLLMClient({
      baseUrl: 'https://api.test/v1',
      model: 'm',
      requestTimeoutMs: 20,
      fetchFn: hangingFetch as unknown as typeof fetch,
    });

    await expect(
      (async () => {
        for await (const _event of timeoutClient.streamChat({ messages: [{ role: 'user', content: 'hi' }] })) {
          // consume
        }
      })(),
    ).rejects.toMatchObject({ name: 'LLMTimeoutError', code: 'timeout' });
  });

  it('supports non-streaming JSON completions and testConnection', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: 'Full answer',
                  tool_calls: [{ id: 'call_b', function: { name: 'search_kb', arguments: '{"query":"mug"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'https://api.test/v1',
      model: 'm',
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    const events: LLMStreamEvent[] = [];
    for await (const event of client.streamChat({ messages: [{ role: 'user', content: 'hi' }] })) events.push(event);
    const last = events.at(-1);
    expect(last?.type).toBe('done');
    if (last?.type === 'done') {
      expect(last.content).toBe('Full answer');
      expect(last.toolCalls[0]?.name).toBe('search_kb');
    }

    const connection = await client.testConnection();
    expect(connection.ok).toBe(true);
    expect(connection.message).toContain('2 models');
  });

  it('strips split <think > blocks and ignores reasoning_content while streaming', async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"private chain of thought"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"nk >secret plan</th"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ink >Hello! 1 <"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" 2"}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchFn = vi.fn(async () => sseResponse(chunks));
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'https://api.test/v1',
      model: 'deepseek-r1',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const events: LLMStreamEvent[] = [];
    for await (const event of client.streamChat({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(event);
    }

    const text = events
      .filter((event) => event.type === 'delta')
      .map((event) => (event.type === 'delta' ? event.text : ''))
      .join('');
    expect(text).toBe('Hello! 1 < 2');
    expect(text.toLowerCase()).not.toContain('think');
    expect(text).not.toContain('secret');

    const doneEvent = events.at(-1);
    expect(doneEvent?.type === 'done' && doneEvent.content).toBe('Hello! 1 < 2');
  });

  it('strips <think > blocks from non-streaming JSON completions', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '<think type="reasoning">plan</THINK >Final answer',
                  reasoning_content: 'private chain of thought',
                },
                finish_reason: 'stop',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const client = new OpenAICompatibleLLMClient({
      baseUrl: 'https://api.test/v1',
      model: 'deepseek-r1',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const events: LLMStreamEvent[] = [];
    for await (const event of client.streamChat({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(event);
    }

    expect(
      events
        .filter((event) => event.type === 'delta')
        .map((event) => (event.type === 'delta' ? event.text : '')),
    ).toEqual(['Final answer']);
    const doneEvent = events.at(-1);
    expect(doneEvent?.type === 'done' && doneEvent.content).toBe('Final answer');
  });
});

describe('ThinkTagFilter', () => {
  it('strips reasoning blocks split at arbitrary chunk boundaries', () => {
    const filter = new ThinkTagFilter();
    let output = '';
    output += filter.push('<thi');
    output += filter.push('nk>secret</th');
    output += filter.push('ink>Hello!');
    output += filter.flush();
    expect(output).toBe('Hello!');
  });

  it('strips multiple and nested reasoning blocks', () => {
    const filter = new ThinkTagFilter();
    const source = 'Before <think >one</think > middle <think >outer<think >inner</think > more</think > after';
    let output = '';
    for (const char of source) output += filter.push(char);
    output += filter.flush();
    expect(output).toBe('Before  middle  after');
  });

  it('drops unclosed reasoning blocks entirely', () => {
    const filter = new ThinkTagFilter();
    expect(filter.push('Visible <think >private reasoning')).toBe('Visible ');
    expect(filter.insideThink).toBe(true);
    expect(filter.flush()).toBe('');
    expect(filter.insideThink).toBe(false);
  });

  it('preserves comparisons and literal angle brackets', () => {
    const filter = new ThinkTagFilter();
    let output = filter.push('if a < b and c <= d then <thi');
    output += filter.push('s is fine');
    output += filter.flush();
    expect(output).toBe('if a < b and c <= d then <this is fine');
  });

  it('handles attributes, mixed case and stray closing tags', () => {
    const filter = new ThinkTagFilter();
    let output = filter.push('<THINK class="x">hidden</THINK >visible</think > ok');
    output += filter.flush();
    expect(output).toBe('visible ok');
  });
});

describe('MiaEngine + native tools', () => {
  function leadEventCollector(): {
    onLeadEvent: (event: LeadSinkEvent) => Promise<SinkDispatchResult[]>;
    calls: LeadSinkEvent[];
  } {
    const calls: LeadSinkEvent[] = [];
    return {
      calls,
      onLeadEvent: async (event) => {
        calls.push(event);
        return [
          {
            sinkId: 'test-sink',
            sinkName: 'Test Sink',
            ok: true,
            externalId: 'ext-1',
            attempts: 1,
            durationMs: 1,
          },
        ];
      },
    };
  }

  it('executes submit_lead, emits one lead card and one final assistant reply', async () => {
    const sink = leadEventCollector();
    const llm = new ScriptedLLM([
      [
        toolDone(
          'submit_lead',
          {
            name: 'Anna',
            phone: '+7 (999) 123-45-67',
            request_summary: 'Ceramic mug set',
            preferred_time: 'Saturday',
          },
          'call_lead',
        ),
      ],
      textReply('Thank you, Anna! Your request is booked.'),
    ]);
    const engine = createEngine(llm, { onLeadEvent: sink.onLeadEvent });

    const events = await collect(
      engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'I want to book a table' }),
    );

    const doneEvent = events.find((event) => event.type === 'done');
    expect(doneEvent).toBeDefined();
    if (doneEvent?.type === 'done') {
      expect(doneEvent.reply).toBe('Thank you, Anna! Your request is booked.');
      expect(doneEvent.activeLead?.name).toBe('Anna');
      expect(doneEvent.citations).toEqual([]);
    }

    const tokenText = events
      .filter((event) => event.type === 'token')
      .map((event) => (event.type === 'token' ? event.delta : ''))
      .join('');
    expect(tokenText).toBe('Thank you, Anna! Your request is booked.');

    const cards = events.filter((event) => event.type === 'card');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.type === 'card' && cards[0].card.type).toBe('lead_summary');

    const toolStatuses = events.filter((event) => event.type === 'tool');
    expect(toolStatuses.map((event) => (event.type === 'tool' ? `${event.name}:${event.status}` : ''))).toEqual([
      'submit_lead:started',
      'submit_lead:completed',
    ]);

    expect(sink.calls).toHaveLength(1);
    expect(sink.calls[0]?.eventType).toBe('lead_created');
    expect(storage.getActiveLead(SESSION)?.phoneNormalized).toBe('+79991234567');

    const stored = storage.getRecentMessages(SESSION, 20);
    expect(stored.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(stored[1]?.toolCalls?.[0]?.name).toBe('submit_lead');
    expect(stored[2]?.toolCallId).toBe('call_lead');

    // The second LLM request must contain the assistant tool call + tool response.
    expect(llm.requests).toHaveLength(2);
    const secondMessages = llm.requests[1]!.messages;
    expect(secondMessages.some((message) => message.role === 'assistant' && message.toolCalls?.length === 1)).toBe(
      true,
    );
    expect(secondMessages.some((message) => message.role === 'tool' && message.toolCallId === 'call_lead')).toBe(true);
    expect(secondMessages[0]?.content).toContain('Active lead ID:');
  });

  it('prevents a duplicate active lead without cancel_lead', async () => {
    const sink = leadEventCollector();
    const llm = new ScriptedLLM([
      [toolDone('submit_lead', { name: 'Anna', phone: '+79991234567', request_summary: 'Ceramic mug' }, 'call_1')],
      textReply('Booked.'),
      [toolDone('submit_lead', { name: 'Anna', phone: '+79991234567', request_summary: 'Second mug' }, 'call_2')],
      textReply('You already have an active request. Should I cancel it first?'),
    ]);
    const engine = createEngine(llm, { onLeadEvent: sink.onLeadEvent });

    await collect(engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Book a ceramic mug' }));
    const second = await collect(
      engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Book another mug please' }),
    );

    const secondDone = second.find((event) => event.type === 'done');
    expect(secondDone?.type === 'done' && secondDone.reply).toContain('already have an active request');

    const failedTool = second.find(
      (event) => event.type === 'tool' && event.name === 'submit_lead' && event.status === 'failed',
    );
    expect(failedTool).toBeDefined();
    expect(sink.calls).toHaveLength(1);
    expect(storage.getRecentMessages(SESSION, 50).filter((message) => message.role === 'tool')).toHaveLength(2);
  });

  it('returns ONE honest reply when submit_lead validation fails and allows an immediate retry', async () => {
    const sink = leadEventCollector();
    const llm = new ScriptedLLM([
      [
        toolDone(
          'submit_lead',
          { name: 'Anna', phone: '+7abc1234567', request_summary: 'Ceramic mug' },
          'call_bad',
        ),
      ],
      textReply('Please provide a phone number containing 10–15 digits without letters.'),
      [toolDone('submit_lead', { name: 'Anna', phone: '+79991234567', request_summary: 'Ceramic mug' }, 'call_good')],
      textReply('Thank you! Your request is booked.'),
    ]);
    const engine = createEngine(llm, { onLeadEvent: sink.onLeadEvent });

    const first = await collect(
      engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Book with my phone +7abc1234567' }),
    );

    const firstDone = first.find((event) => event.type === 'done');
    expect(firstDone?.type === 'done' && firstDone.reply).toBe(
      'Please provide a phone number containing 10–15 digits without letters.',
    );
    const failedTool = first.find((event) => event.type === 'tool' && event.status === 'failed');
    expect(failedTool?.type === 'tool' && failedTool.summary).toContain('letters');
    expect(storage.getActiveLead(SESSION)).toBeNull();
    expect(sink.calls).toHaveLength(0);

    // The failed validation must not create a lead/cooldown row: an immediate retry must succeed.
    const second = await collect(
      engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Sorry, +7 999 123 45 67' }),
    );
    const secondDone = second.find((event) => event.type === 'done');
    expect(secondDone?.type === 'done' && secondDone.reply).toBe('Thank you! Your request is booked.');
    expect(storage.getActiveLead(SESSION)?.phoneNormalized).toBe('+79991234567');
    expect(sink.calls).toHaveLength(1);
  });

  it('returns ONE honest reply when every CRM sink fails and does not retain the uncommitted lead', async () => {
    let failSinks = true;
    const calls: LeadSinkEvent[] = [];
    const onLeadEvent = async (event: LeadSinkEvent): Promise<SinkDispatchResult[]> => {
      calls.push(event);
      return failSinks
        ? [
            { sinkId: 'amocrm', sinkName: 'amoCRM', ok: false, error: 'HTTP 503', attempts: 3, durationMs: 1 },
            { sinkId: 'webhook', sinkName: 'Webhook', ok: false, error: 'ECONNRESET', attempts: 3, durationMs: 1 },
          ]
        : [
            { sinkId: 'amocrm', sinkName: 'amoCRM', ok: true, externalId: '42', attempts: 1, durationMs: 1 },
            { sinkId: 'webhook', sinkName: 'Webhook', ok: true, attempts: 1, durationMs: 1 },
          ];
    };

    const llm = new ScriptedLLM([
      [toolDone('submit_lead', { name: 'Anna', phone: '+79991234567', request_summary: 'Ceramic mug' }, 'call_1')],
      textReply(
        'Sorry, I could not deliver your request right now. Would you like me to escalate it to a human?',
      ),
      [toolDone('submit_lead', { name: 'Anna', phone: '+79991234567', request_summary: 'Ceramic mug' }, 'call_2')],
      textReply('Your request is booked now.'),
    ]);
    const engine = createEngine(llm, { onLeadEvent });

    const first = await collect(engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Book a mug' }));
    const firstDone = first.find((event) => event.type === 'done');
    expect(firstDone?.type === 'done' && firstDone.reply).toContain('could not deliver');
    const failed = first.find((event) => event.type === 'tool' && event.status === 'failed');
    expect(failed).toBeDefined();
    expect(storage.getActiveLead(SESSION)).toBeNull();
    expect(storage.getAuditLogs({ eventType: 'crm_lead_dispatch_failed' })).toHaveLength(1);

    failSinks = false;
    const second = await collect(
      engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Please try again' }),
    );
    const secondDone = second.find((event) => event.type === 'done');
    expect(secondDone?.type === 'done' && secondDone.reply).toBe('Your request is booked now.');
    expect(storage.getActiveLead(SESSION)).not.toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('feeds malformed tool JSON back to the model without crashing', async () => {
    const llm = new ScriptedLLM([
      [done('', [{ id: 'call_bad_json', name: 'submit_lead', argumentsJson: '{"name": "Anna",' }])],
      textReply('I need to retry that with valid data.'),
    ]);
    const engine = createEngine(llm);

    const events = await collect(engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Book a mug' }));
    const failed = events.find((event) => event.type === 'tool' && event.status === 'failed');
    expect(failed?.type === 'tool' && failed.summary).toContain('Invalid JSON');

    const secondRequest = llm.requests[1]!;
    const toolMessage = secondRequest.messages.find((message) => message.role === 'tool');
    expect(toolMessage?.content).toContain('Invalid JSON tool arguments');

    const doneEvent = events.find((event) => event.type === 'done');
    expect(doneEvent?.type === 'done' && doneEvent.reply).toBe('I need to retry that with valid data.');
    expect(storage.getActiveLead(SESSION)).toBeNull();
  });

  it('pre-searches the knowledge base, emits citations and injects them into the prompt', async () => {
    const llm = new ScriptedLLM([textReply('We offer volume discounts above ten pieces.')]);
    const engine = createEngine(llm);

    const events = await collect(
      engine.processMessage({
        sessionId: SESSION,
        channel: 'web',
        text: 'Do you offer volume discounts on ceramic mug orders?',
      }),
    );

    const citationEvent = events.find((event) => event.type === 'citation');
    expect(citationEvent?.type === 'citation' && citationEvent.citations.length).toBeGreaterThan(0);
    expect(llm.requests[0]?.messages[0]?.content).toContain('Volume discounts');
    expect(llm.requests[0]?.messages[0]?.content).toContain('Relevant Knowledge Context');
  });

  it('detects and persists the client language, emitting it in the session event', async () => {
    const llm = new ScriptedLLM([textReply('Здравствуйте! Могу помочь с заказом.')]);
    const engine = createEngine(llm);

    const events = await collect(
      engine.processMessage({
        sessionId: SESSION,
        channel: 'web',
        text: 'Здравствуйте, сколько стоит керамическая кружка?',
        langHint: 'en',
      }),
    );

    const sessionEvent = events.find((event) => event.type === 'session');
    expect(sessionEvent?.type === 'session' && sessionEvent.lang).toBe('ru');
    expect(storage.getSession(SESSION)?.lang).toBe('ru');
    expect(llm.requests[0]?.messages[0]?.content).toContain('Русский (ru)');
  });

  it('aborts mid-stream without persisting partial assistant text', async () => {
    const llm = new BlockingLLM();
    const engine = createEngine(llm);
    const controller = new AbortController();

    const iterator = engine.processMessage({
      sessionId: SESSION,
      channel: 'web',
      text: 'Hello, I need help',
      signal: controller.signal,
    });

    const observed: EngineStreamEvent[] = [];
    while (!observed.some((event) => event.type === 'token')) {
      const next = await iterator.next();
      if (next.done) break;
      observed.push(next.value);
    }
    expect(observed.some((event) => event.type === 'token')).toBe(true);

    controller.abort();
    const final = await iterator.next();
    expect(final.done).toBe(true);
    expect(observed.some((event) => event.type === 'done')).toBe(false);

    const messages = storage.getRecentMessages(SESSION, 20);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('user');
  });

  it('runToCompletion returns the final reply, cards and active lead', async () => {
    const sink = leadEventCollector();
    const llm = new ScriptedLLM([
      [toolDone('submit_lead', { name: 'Anna', phone: '+79991234567', request_summary: 'Ceramic mug' }, 'call_1')],
      textReply('Booked!'),
    ]);
    const engine = createEngine(llm, { onLeadEvent: sink.onLeadEvent });

    const result = await engine.runToCompletion({ sessionId: SESSION, channel: 'web', text: 'Book a table' });
    expect(result.completed).toBe(true);
    expect(result.reply).toBe('Booked!');
    expect(result.cards).toHaveLength(1);
    expect(result.activeLead?.name).toBe('Anna');
    expect(result.citations).toEqual([]);
  });

  it('emits an error event when the LLM fails and does not persist a fake assistant reply', async () => {
    const failing: LLMClient = {
      async *streamChat() {
        throw new Error('provider unavailable');
      },
      async testConnection() {
        return { ok: false, message: 'down', latencyMs: 1 };
      },
    };
    const engine = createEngine(failing);

    const events = await collect(engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Hello' }));
    const errorEvent = events.find((event) => event.type === 'error');
    expect(errorEvent?.type === 'error' && errorEvent.message).toContain('provider unavailable');
    expect(events.some((event) => event.type === 'done')).toBe(false);
    expect(storage.getRecentMessages(SESSION, 20).map((message) => message.role)).toEqual(['user']);
  });

  it('forces a final no-tools answer when maxToolRounds is exhausted', async () => {
    const llm = new ScriptedLLM([
      [toolDone('get_session_state', {}, 'call_1')],
      [toolDone('get_session_state', {}, 'call_2')],
      textReply('Final answer without tools.'),
    ]);
    const engine = createEngine(llm, { maxToolRounds: 2 });

    const events = await collect(engine.processMessage({ sessionId: SESSION, channel: 'web', text: 'Check state' }));
    const doneEvent = events.find((event) => event.type === 'done');
    expect(doneEvent?.type === 'done' && doneEvent.reply).toBe('Final answer without tools.');
    expect(llm.requests).toHaveLength(3);
    expect(llm.requests[2]?.tools).toBeUndefined();
  });

  it('strips leaked DeepSeek DSML tool-call blocks split across streaming chunks', () => {
    const filter = new ThinkTagFilter();
    const chunks = [
      'Hello! <｜DS',
      'ML｜ calls>\n<｜DSML｜ invoke name="search_kb">\n',
      '<｜DSML｜ parameter name="query">price</｜DSML｜ parameter>\n',
      '</｜DSML｜ invoke>\n</｜DSML｜ calls> Here is the price.',
    ];
    let out = '';
    for (const chunk of chunks) out += filter.push(chunk);
    out += filter.flush();
    expect(out).toBe('Hello!  Here is the price.');
    expect(out).not.toContain('DSML');
    expect(out).not.toContain('search_kb');
  });
});
