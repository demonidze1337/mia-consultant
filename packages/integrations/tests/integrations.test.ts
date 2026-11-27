import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AmoCrmSink,
  Bitrix24Sink,
  GoogleSheetsSink,
  LeadSinkDispatcher,
  SmtpEmailSink,
  TelegramNotifySink,
  WebhookSink,
  createIntegrationsDispatcher,
  escapeHTML,
  escapeSpreadsheetCell,
  redactUrl,
} from '../src/index.js';
import type {
  LeadRecord,
  LeadSink,
  LeadSinkEvent,
  SinkConnectionTestResult,
  SinkDispatchResult,
  SmtpMailMessage,
  SmtpTransportLike,
  SystemAlertEvent,
} from '../src/index.js';

const SESSION = 'ses_integrations_000000000001';
const TIMESTAMP = '2026-01-15T10:00:00.000Z';

const LEAD: LeadRecord = {
  id: 'lead_abc',
  sessionId: SESSION,
  channel: 'web',
  status: 'active',
  name: 'Anna Petrova',
  phoneNormalized: '+79991234567',
  phoneRaw: '+7 (999) 123-45-67',
  requestSummary: 'Ceramic mug set',
  preferredTime: 'Saturday morning',
  comment: 'First visit',
  lang: 'en',
  extra: {},
  crmResults: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

function leadEvent(overrides: Partial<LeadSinkEvent> = {}): LeadSinkEvent {
  return {
    eventType: 'lead_created',
    lead: LEAD,
    sessionId: SESSION,
    channel: 'web',
    lang: 'en',
    timestamp: TIMESTAMP,
    ...overrides,
  };
}

function leadWithExternal(sinkId: string, externalId: string): LeadRecord {
  return {
    ...LEAD,
    status: 'cancelled',
    crmResults: [
      { sinkId, sinkName: sinkId, ok: true, externalId, attempts: 1, durationMs: 1 },
    ],
  };
}

function alert(role: 'owner' | 'admin' = 'admin'): SystemAlertEvent {
  return {
    role,
    level: 'error',
    source: 'core.tools',
    code: 'crm_failed',
    message: 'CRM rejected the lead',
    meta: { leadId: 'lead_abc' },
    timestamp: TIMESTAMP,
  };
}

interface RecordedCall {
  url: string;
  init: RequestInit;
  body: string | null;
}

function createFetchMock(handler: (url: string, init: RequestInit, callIndex: number) => Response | Promise<Response>): {
  fetchFn: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({
      url,
      init: requestInit,
      body: typeof requestInit.body === 'string' ? requestInit.body : null,
    });
    return handler(url, requestInit, calls.length - 1);
  });
  return { fetchFn: fn as unknown as typeof fetch, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function headerOf(call: RecordedCall, name: string): string | undefined {
  const headers = call.init.headers as Record<string, string> | undefined;
  if (!headers) return undefined;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

describe('URL redaction', () => {
  it('removes tokens and query secrets from loggable URLs', () => {
    const bitrix = redactUrl(
      'https://portal.bitrix24.ru/rest/1/abcdef0123456789abcdef0123456789/crm.lead.add.json',
    );
    expect(bitrix).not.toContain('abcdef0123456789');
    expect(bitrix).toContain('/rest/1/***/crm.lead.add.json');

    const telegram = redactUrl('https://api.telegram.org/bot123456789:AAHsecretTokenValue/sendMessage');
    expect(telegram).not.toContain('AAHsecretTokenValue');

    const query = redactUrl('https://hooks.test/path?token=supersecret&event=lead');
    expect(query).not.toContain('supersecret');
    expect(query).toContain('token=***');
  });
});

describe('Google Sheets formula injection protection', () => {
  it.each([
    ['=CMD()', "'=CMD()"],
    ['+7999', "'+7999"],
    ['-100', "'-100"],
    ['@SUM(A1:A2)', "'@SUM(A1:A2)"],
    ['\t=1', "'\t=1"],
    ['\r=1', "'\r=1"],
    [' =1', "' =1"],
    ['\u00a0=1', "'\u00a0=1"],
    ['normal text', 'normal text'],
    ['', ''],
  ])('escapes %j', (input, expected) => {
    expect(escapeSpreadsheetCell(input)).toBe(expected);
  });

  it('appends escaped rows through the Sheets API with a bearer token', async () => {
    const mock = createFetchMock(() => json({ updates: { updatedRange: 'Leads!A2:K2' } }));
    const sink = new GoogleSheetsSink({
      enabled: true,
      spreadsheetId: 'sheet123',
      sheetName: 'Leads',
      accessToken: 'token-1',
      fetchFn: mock.fetchFn,
    });

    const maliciousLead: LeadRecord = {
      ...LEAD,
      name: '=HYPERLINK("https://evil.test")',
      requestSummary: '@SUM(1+1)',
    };
    const result = await sink.sendLeadEvent(leadEvent({ lead: maliciousLead }));

    expect(result).toMatchObject({ sinkId: 'sheets', ok: true, externalId: 'Leads!A2:K2', attempts: 1 });
    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0]!;
    expect(call.url).toContain('/spreadsheets/sheet123/values/Leads!A:K:append');
    expect(call.url).toContain('valueInputOption=RAW');
    expect(headerOf(call, 'authorization')).toBe('Bearer token-1');

    const body = JSON.parse(call.body!) as { values: string[][] };
    const row = body.values[0]!;
    expect(row[0]).toBe(TIMESTAMP);
    expect(row[1]).toBe('lead_created');
    expect(row[4]).toBe('\'=HYPERLINK("https://evil.test")');
    expect(row[5]).toBe("'+79991234567");
    expect(row[6]).toBe("'@SUM(1+1)");
  });

  it('exchanges a service-account JWT for an OAuth token and caches it', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2_048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const mock = createFetchMock((url) => {
      if (url.startsWith('https://oauth.test/token')) {
        return json({ access_token: 'fresh-token', expires_in: 3_600 });
      }
      return json({ updates: { updatedRange: 'Leads!A3:K3' } });
    });

    const sink = new GoogleSheetsSink({
      enabled: true,
      spreadsheetId: 'sheet123',
      sheetName: 'Leads',
      serviceAccountEmail: 'svc@test.iam.gserviceaccount.com',
      privateKey,
      tokenUrl: 'https://oauth.test/token',
      apiBaseUrl: 'https://sheets.test/v4/spreadsheets',
      fetchFn: mock.fetchFn,
    });

    const first = await sink.sendLeadEvent(leadEvent());
    const second = await sink.sendLeadEvent(leadEvent({ eventType: 'lead_cancelled', lead: LEAD }));

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(mock.calls).toHaveLength(3); // token once, then two appends (cached token).

    const tokenCall = mock.calls[0]!;
    expect(tokenCall.url).toBe('https://oauth.test/token');
    const tokenBody = new URLSearchParams(tokenCall.body!);
    expect(tokenBody.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = tokenBody.get('assertion') ?? '';
    expect(assertion.split('.')).toHaveLength(3);
    const payload = JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    expect(payload['iss']).toBe('svc@test.iam.gserviceaccount.com');
    expect(payload['aud']).toBe('https://oauth.test/token');
    expect(payload['scope']).toBe('https://www.googleapis.com/auth/spreadsheets');

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${assertion.split('.')[0]}.${assertion.split('.')[1]}`, 'utf8');
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(assertion.split('.')[2]!, 'base64url'))).toBe(true);

    for (const call of mock.calls.slice(1)) {
      expect(headerOf(call, 'authorization')).toBe('Bearer fresh-token');
    }
  });

  it('falls back to a webhook and still escapes every cell', async () => {
    const mock = createFetchMock(() => json({ updatedRange: 'Leads!A2:K2' }));
    const sink = new GoogleSheetsSink({
      enabled: true,
      spreadsheetId: 'sheet123',
      sheetName: 'Leads',
      webhookUrl: 'https://hooks.test/sheets',
      fetchFn: mock.fetchFn,
    });

    const result = await sink.sendLeadEvent(leadEvent({ lead: { ...LEAD, name: '=1+1' } }));
    expect(result.ok).toBe(true);
    expect(result.externalId).toBe('Leads!A2:K2');

    const body = JSON.parse(mock.calls[0]!.body!) as { values: string[][] };
    expect(body.values[0]![4]).toBe("'=1+1");
  });

  it('checks spreadsheet metadata for the connection test', async () => {
    const mock = createFetchMock(() => json({ spreadsheetId: 'sheet123', properties: { title: 'MIA Leads' } }));
    const sink = new GoogleSheetsSink({
      enabled: true,
      spreadsheetId: 'sheet123',
      sheetName: 'Leads',
      accessToken: 'token',
      fetchFn: mock.fetchFn,
    });

    const result = await sink.testConnection();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('MIA Leads');
  });
});

describe('Telegram notifications', () => {
  it('escapes every HTML-sensitive character', () => {
    expect(escapeHTML(`<script>alert("x") & 'y'</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;',
    );
    expect(escapeHTML('&<>\'"')).toBe('&amp;&lt;&gt;&#39;&quot;');
  });

  it('routes lead events only to owner chats and escapes dynamic fields', async () => {
    const mock = createFetchMock((_url, _init, index) => json({ ok: true, result: { message_id: index + 1 } }));
    const sink = new TelegramNotifySink({
      enabled: true,
      botToken: 'bot-token',
      ownerChatIds: ['111'],
      adminChatIds: ['222'],
      fetchFn: mock.fetchFn,
    });

    const result = await sink.sendLeadEvent(
      leadEvent({ lead: { ...LEAD, name: '<Anna>', requestSummary: '=mug & <set>' } }),
    );
    expect(result.ok).toBe(true);
    expect(result.externalId).toBe('1');
    expect(mock.calls).toHaveLength(1);

    const body = JSON.parse(mock.calls[0]!.body!) as Record<string, unknown>;
    expect(body['chat_id']).toBe('111');
    expect(body['parse_mode']).toBe('HTML');
    const text = String(body['text']);
    expect(text).toContain('&lt;Anna&gt;');
    expect(text).toContain('&amp;');
    expect(text).not.toContain('<Anna>');
  });

  it('strictly splits owner vs admin alerts by role', async () => {
    const mock = createFetchMock((_url, _init, index) => json({ ok: true, result: { message_id: index + 1 } }));
    const sink = new TelegramNotifySink({
      enabled: true,
      botToken: 'bot-token',
      ownerChatIds: ['111'],
      adminChatIds: ['222'],
      fetchFn: mock.fetchFn,
    });

    const ownerResult = await sink.sendSystemAlert(alert('owner'));
    expect(ownerResult.ok).toBe(true);
    expect(mock.calls).toHaveLength(1);
    expect(JSON.parse(mock.calls[0]!.body!)['chat_id']).toBe('111');

    const adminResult = await sink.sendSystemAlert(alert('admin'));
    expect(adminResult.ok).toBe(true);
    expect(mock.calls).toHaveLength(2);
    const adminBody = JSON.parse(mock.calls[1]!.body!) as Record<string, unknown>;
    expect(adminBody['chat_id']).toBe('222');
    // The admin alert must not be sent to the owner chat.
    expect(mock.calls.filter((call) => JSON.parse(call.body!)['chat_id'] === '111')).toHaveLength(1);
    expect(String(adminBody['text'])).toContain('CRM rejected the lead');
  });

  it('reports missing admin chat ids without falling back to owners', async () => {
    const mock = createFetchMock(() => json({ ok: true, result: { message_id: 1 } }));
    const sink = new TelegramNotifySink({
      enabled: true,
      botToken: 'bot',
      ownerChatIds: ['111'],
      adminChatIds: [],
      fetchFn: mock.fetchFn,
    });

    const result = await sink.sendSystemAlert(alert('admin'));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('admin');
    expect(mock.calls).toHaveLength(0);
  });

  it('keeps oversized messages within Telegram limits without breaking HTML entities', async () => {
    const mock = createFetchMock(() => json({ ok: true, result: { message_id: 1 } }));
    const sink = new TelegramNotifySink({
      enabled: true,
      botToken: 'bot',
      ownerChatIds: ['111'],
      adminChatIds: [],
      fetchFn: mock.fetchFn,
    });

    await sink.sendLeadEvent(leadEvent({ lead: { ...LEAD, name: '&'.repeat(5_000) } }));
    const body = JSON.parse(mock.calls[0]!.body!) as { text: string };
    expect(body.text.length).toBeLessThanOrEqual(4_001);
    expect(body.text.endsWith('…')).toBe(true);
    expect(body.text).not.toMatch(/&[a-zA-Z#0-9]*$/u);
  });

  it('tests the bot token with getMe', async () => {
    const mock = createFetchMock(() => json({ ok: true, result: { username: 'mia_bot' } }));
    const sink = new TelegramNotifySink({
      enabled: true,
      botToken: 'bot-token',
      ownerChatIds: ['111'],
      adminChatIds: [],
      fetchFn: mock.fetchFn,
    });

    const result = await sink.testConnection();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('@mia_bot');
    expect(mock.calls[0]!.url).toBe('https://api.telegram.org/botbot-token/getMe');
  });
});

describe('amoCRM', () => {
  function createSink(handler: Parameters<typeof createFetchMock>[0], overrides: Record<string, unknown> = {}) {
    const mock = createFetchMock(handler);
    const sink = new AmoCrmSink({
      enabled: true,
      subdomainOrUrl: 'https://demo.amocrm.ru',
      accessToken: 'amo-token',
      fetchFn: mock.fetchFn,
      baseDelayMs: 1,
      ...overrides,
    });
    return { sink, mock };
  }

  it('creates a complex lead with an embedded contact and adds a manager note', async () => {
    const { sink, mock } = createSink((url) => {
      if (url.endsWith('/api/v4/leads/complex')) return json({ _embedded: { leads: [{ id: 101 }] } });
      if (url.includes('/notes')) return json({ _embedded: { notes: [{ id: 1 }] } });
      return json({}, 404);
    });

    const result = await sink.sendLeadEvent(leadEvent());
    expect(result).toMatchObject({ sinkId: 'amocrm', ok: true, externalId: '101', attempts: 2 });
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]!.url).toBe('https://demo.amocrm.ru/api/v4/leads/complex');
    expect(headerOf(mock.calls[0]!, 'authorization')).toBe('Bearer amo-token');

    const payload = JSON.parse(mock.calls[0]!.body!) as Array<Record<string, unknown>>;
    const embedded = payload[0]!['_embedded'] as { contacts: Array<Record<string, unknown>> };
    expect(embedded.contacts[0]!['name']).toBe('Anna Petrova');
    expect(embedded.contacts[0]!['custom_fields_values']).toEqual([
      { field_code: 'PHONE', values: [{ value: '+79991234567', enum_code: 'WORK' }] },
    ]);
    expect(mock.calls[1]!.url).toBe('https://demo.amocrm.ru/api/v4/leads/101/notes');
  });

  it('adds a cancellation note to the previously dispatched lead', async () => {
    const { sink, mock } = createSink(() => json({ _embedded: { notes: [{ id: 2 }] } }));
    const result = await sink.sendLeadEvent(
      leadEvent({ eventType: 'lead_cancelled', lead: leadWithExternal('amocrm', '101') }),
    );

    expect(result.ok).toBe(true);
    expect(result.externalId).toBe('101');
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.url).toBe('https://demo.amocrm.ru/api/v4/leads/101/notes');
    expect(String(JSON.parse(mock.calls[0]!.body!)[0].params.text)).toContain('cancelled');
  });

  it('retries 503/429 and does not retry 400/401', async () => {
    for (const status of [503, 429]) {
      const retry = createSink((_url, _init, index) =>
        index === 0 ? json({ error: 'busy' }, status) : json({ _embedded: { leads: [{ id: 55 }] } }),
      );
      const retried = await retry.sink.sendLeadEvent(leadEvent());
      expect(retried.ok).toBe(true);
      expect(retried.externalId).toBe('55');
      expect(retry.mock.calls).toHaveLength(3); // failed attempt + retried lead + note
      expect(retried.attempts).toBe(3); // complex lead (2 attempts) + note (1 attempt)
    }

    for (const status of [400, 401]) {
      const failing = createSink(() => json({ detail: 'bad credentials' }, status));
      const result = await failing.sink.sendLeadEvent(leadEvent());
      expect(result.ok).toBe(false);
      expect(result.error).toContain(String(status));
      expect(failing.mock.calls).toHaveLength(1);
    }
  });

  it('tests the account endpoint', async () => {
    const { sink } = createSink((url) =>
      url.endsWith('/api/v4/account') ? json({ name: 'Demo Account', subdomain: 'demo' }) : json({}, 404),
    );
    const result = await sink.testConnection();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('Demo Account');
  });
});

describe('Bitrix24', () => {
  function createSink(handler: Parameters<typeof createFetchMock>[0], overrides: Record<string, unknown> = {}) {
    const mock = createFetchMock(handler);
    const sink = new Bitrix24Sink({
      enabled: true,
      webhookUrl: 'https://portal.bitrix24.test/rest/1/token',
      fetchFn: mock.fetchFn,
      baseDelayMs: 1,
      ...overrides,
    });
    return { sink, mock };
  }

  it('creates a lead with phone and comments', async () => {
    const { sink, mock } = createSink(() => json({ result: 77 }));
    const result = await sink.sendLeadEvent(leadEvent());

    expect(result).toMatchObject({ sinkId: 'bitrix24', ok: true, externalId: '77', attempts: 1 });
    expect(mock.calls[0]!.url).toBe('https://portal.bitrix24.test/rest/1/token/crm.lead.add.json');
    const body = JSON.parse(mock.calls[0]!.body!) as {
      fields: Record<string, unknown>;
      params: Record<string, unknown>;
    };
    expect(body.fields['NAME']).toBe('Anna Petrova');
    expect(body.fields['PHONE']).toEqual([{ VALUE: '+79991234567', VALUE_TYPE: 'WORK' }]);
    expect(String(body.fields['TITLE'])).toContain('Ceramic mug set');
    expect(String(body.fields['COMMENTS'])).toContain('Preferred time');
    expect(body.params['REGISTER_SONET_EVENT']).toBe('Y');
  });

  it('adds a timeline comment for cancellation and escalation of an existing lead', async () => {
    const { sink, mock } = createSink(() => json({ result: 1 }));

    const cancelled = await sink.sendLeadEvent(
      leadEvent({ eventType: 'lead_cancelled', lead: leadWithExternal('bitrix24', '77') }),
    );
    expect(cancelled.ok).toBe(true);
    expect(mock.calls[0]!.url).toBe('https://portal.bitrix24.test/rest/1/token/crm.timeline.comment.add.json');
    const cancelBody = JSON.parse(mock.calls[0]!.body!) as { fields: Record<string, unknown> };
    expect(cancelBody.fields['ENTITY_ID']).toBe(77);
    expect(cancelBody.fields['ENTITY_TYPE']).toBe('lead');
    expect(String(cancelBody.fields['COMMENT'])).toContain('cancelled');

    const escalated = await sink.sendLeadEvent(
      leadEvent({
        eventType: 'escalation_requested',
        lead: leadWithExternal('bitrix24', '77'),
        escalation: {
          id: 'esc_1',
          sessionId: SESSION,
          channel: 'web',
          reason: 'wants a human',
          contact: '+79991234567',
          lang: 'en',
          createdAt: TIMESTAMP,
        },
      }),
    );
    expect(escalated.ok).toBe(true);
    expect(mock.calls).toHaveLength(2);
    expect(String(JSON.parse(mock.calls[1]!.body!).fields['COMMENT'])).toContain('wants a human');
  });

  it('detects HTTP 200 + provider error payloads', async () => {
    const { sink } = createSink(() => json({ error: 'INVALID_CREDENTIALS', error_description: 'bad token' }));
    const result = await sink.sendLeadEvent(leadEvent());
    expect(result.ok).toBe(false);
    expect(result.error).toContain('bad token');
  });

  it('retries 503 but not 401', async () => {
    const retry = createSink((_url, _init, index) => (index === 0 ? json({}, 503) : json({ result: 88 })));
    const retried = await retry.sink.sendLeadEvent(leadEvent());
    expect(retried.ok).toBe(true);
    expect(retried.attempts).toBe(2);
    expect(retry.mock.calls).toHaveLength(2);

    const unauthorized = createSink(() => json({ error: 'unauthorized' }, 401));
    const result = await unauthorized.sink.sendLeadEvent(leadEvent());
    expect(result.ok).toBe(false);
    expect(unauthorized.mock.calls).toHaveLength(1);
  });

  it('tests the profile endpoint', async () => {
    const { sink } = createSink((url) =>
      url.endsWith('/profile.json') ? json({ result: { NAME: 'Ivan', LAST_NAME: 'Petrov', ID: '1' } }) : json({}, 404),
    );
    const result = await sink.testConnection();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('Ivan Petrov');
  });
});

describe('Webhook HMAC signing', () => {
  it('signs the exact timestamp + raw body and retries on 5xx', async () => {
    const secret = 'super-secret';
    const mock = createFetchMock((_url, _init, index) =>
      index === 0 ? json({ error: 'retry' }, 503) : json({ accepted: true }, 200, { 'x-request-id': 'req-42' }),
    );
    const sink = new WebhookSink({
      enabled: true,
      url: 'https://hooks.test/mia',
      secret,
      baseDelayMs: 1,
      fetchFn: mock.fetchFn,
    });

    const result = await sink.sendLeadEvent(leadEvent());
    expect(result).toMatchObject({ sinkId: 'webhook', ok: true, externalId: 'req-42' });
    expect(mock.calls).toHaveLength(2);

    const finalCall = mock.calls[1]!;
    const timestamp = headerOf(finalCall, 'x-mia-timestamp');
    expect(timestamp).toMatch(/^\d+$/u);
    const expectedSignature = `sha256=${createHmac('sha256', secret)
      .update(`${timestamp}.${finalCall.body}`, 'utf8')
      .digest('hex')}`;
    expect(headerOf(finalCall, 'x-mia-signature')).toBe(expectedSignature);

    const payload = JSON.parse(finalCall.body!) as { event: string; timestamp: string; data: LeadSinkEvent };
    expect(payload.event).toBe('lead_created');
    expect(payload.timestamp).toBe(TIMESTAMP);
    expect(payload.data.lead?.id).toBe('lead_abc');
  });

  it('omits the signature when no secret is configured', async () => {
    const mock = createFetchMock(() => json({ ok: true }));
    const sink = new WebhookSink({ enabled: true, url: 'https://hooks.test/mia', fetchFn: mock.fetchFn });
    await sink.sendLeadEvent(leadEvent());
    expect(headerOf(mock.calls[0]!, 'x-mia-signature')).toBeUndefined();
  });

  it('sends a signed test ping', async () => {
    const mock = createFetchMock(() => json({ pong: true }));
    const sink = new WebhookSink({
      enabled: true,
      url: 'https://hooks.test/mia',
      secret: 'secret',
      fetchFn: mock.fetchFn,
    });

    const result = await sink.testConnection();
    expect(result.ok).toBe(true);
    const payload = JSON.parse(mock.calls[0]!.body!) as { event: string };
    expect(payload.event).toBe('ping');
    expect(headerOf(mock.calls[0]!, 'x-mia-signature')).toMatch(/^sha256=[a-f0-9]{64}$/u);
  });
});

describe('SMTP email', () => {
  function createTransport(): { transport: SmtpTransportLike; sent: SmtpMailMessage[] } {
    const sent: SmtpMailMessage[] = [];
    const transport: SmtpTransportLike = {
      sendMail: vi.fn(async (mail: SmtpMailMessage) => {
        sent.push(mail);
        return { messageId: '<msg-1@test>' };
      }),
      verify: vi.fn(async () => true),
    };
    return { transport, sent };
  }

  function createSink(transport: SmtpTransportLike): SmtpEmailSink {
    return new SmtpEmailSink(
      {
        enabled: true,
        host: 'smtp.test.ru',
        port: 587,
        from: 'noreply@test.ru',
        ownerRecipients: ['owner@test.ru'],
        adminRecipients: ['admin@test.ru'],
      },
      { transportFactory: () => transport },
    );
  }

  it('sends escaped HTML to owner recipients only', async () => {
    const { transport, sent } = createTransport();
    const sink = createSink(transport);
    const malicious: LeadRecord = {
      ...LEAD,
      name: '<script>alert("x") & \'y\'</script>',
      requestSummary: 'Need <b>urgent</b> help',
    };

    const result = await sink.sendLeadEvent(leadEvent({ lead: malicious }));
    expect(result).toMatchObject({ sinkId: 'smtp', ok: true, externalId: '<msg-1@test>' });
    expect(sent).toHaveLength(1);

    const mail = sent[0]!;
    expect(mail.to).toBe('owner@test.ru');
    expect(mail.to).not.toContain('admin');
    expect(mail.html).toContain('&lt;script&gt;');
    expect(mail.html).toContain('&amp;');
    expect(mail.html).toContain('&quot;');
    expect(mail.html).not.toContain('<script>');
    expect(mail.subject).toContain('New request');
    expect(mail.text).toContain('Need <b>urgent</b> help');
  });

  it('routes alerts by role and escapes the body', async () => {
    const { transport, sent } = createTransport();
    const sink = createSink(transport);

    await sink.sendSystemAlert({ ...alert('owner'), message: 'Owner <alert> & \'note\'' });
    expect(sent[0]!.to).toBe('owner@test.ru');
    expect(sent[0]!.html).toContain('&lt;alert&gt;');
    expect(sent[0]!.html).not.toContain('<alert>');

    await sink.sendSystemAlert({ ...alert('admin'), message: 'Admin error' });
    expect(sent[1]!.to).toBe('admin@test.ru');
    expect(sent[1]!.to).not.toContain('owner');
  });

  it('verifies the transport and reports send failures', async () => {
    const { transport } = createTransport();
    const sink = createSink(transport);
    expect((await sink.testConnection()).ok).toBe(true);

    const failing = createSink({
      sendMail: vi.fn(async () => {
        throw new Error('SMTP 550 mailbox unavailable');
      }),
      verify: vi.fn(async () => false),
    });
    const result = await failing.sendLeadEvent(leadEvent());
    expect(result.ok).toBe(false);
    expect(result.error).toContain('550');
    expect((await failing.testConnection()).ok).toBe(false);
  });
});

describe('LeadSinkDispatcher', () => {
  function fakeSink(
    id: string,
    options: {
      enabled?: boolean;
      result?: SinkDispatchResult;
      throws?: boolean;
      supportsAlerts?: boolean;
      connection?: SinkConnectionTestResult | Error;
    } = {},
  ): LeadSink & { systemAlerts: SystemAlertEvent[] } {
    const systemAlerts: SystemAlertEvent[] = [];
    const base: LeadSink = {
      id,
      name: id,
      isEnabled: () => options.enabled ?? true,
      sendLeadEvent: async (): Promise<SinkDispatchResult> => {
        if (options.throws) throw new Error(`${id} exploded`);
        return (
          options.result ?? {
            sinkId: id,
            sinkName: id,
            ok: true,
            attempts: 1,
            durationMs: 1,
          }
        );
      },
      testConnection: async (): Promise<SinkConnectionTestResult> => {
        if (options.connection instanceof Error) throw options.connection;
        return options.connection ?? { sinkId: id, ok: true, message: 'ok', latencyMs: 1 };
      },
    };
    if (options.supportsAlerts) {
      base.sendSystemAlert = async (event): Promise<SinkDispatchResult> => {
        systemAlerts.push(event);
        return { sinkId: id, sinkName: id, ok: true, attempts: 1, durationMs: 1 };
      };
    }
    return Object.assign(base, { systemAlerts });
  }

  it('isolates partial failures and skips disabled sinks', async () => {
    const good = fakeSink('good');
    const throwing = fakeSink('throwing', { throws: true });
    const failing = fakeSink('failing', {
      result: { sinkId: 'failing', sinkName: 'failing', ok: false, error: 'HTTP 500', attempts: 2, durationMs: 1 },
    });
    const disabled = fakeSink('disabled', { enabled: false });
    const dispatcher = new LeadSinkDispatcher([good, throwing, failing, disabled]);

    const results = await dispatcher.dispatchLeadEvent(leadEvent());
    expect(results).toHaveLength(3);
    expect(results.find((result) => result.sinkId === 'good')?.ok).toBe(true);
    const thrownResult = results.find((result) => result.sinkId === 'throwing');
    expect(thrownResult?.ok).toBe(false);
    expect(thrownResult?.error).toContain('exploded');
    expect(results.find((result) => result.sinkId === 'failing')?.error).toBe('HTTP 500');
    expect(results.some((result) => result.sinkId === 'disabled')).toBe(false);
  });

  it('routes alerts only to sinks that implement sendSystemAlert', async () => {
    const alerting = fakeSink('alerting', { supportsAlerts: true });
    const plain = fakeSink('plain');
    const dispatcher = new LeadSinkDispatcher([alerting, plain]);

    const results = await dispatcher.dispatchSystemAlert(alert('owner'));
    expect(results).toHaveLength(1);
    expect(alerting.systemAlerts[0]?.role).toBe('owner');
    expect(plain).not.toHaveProperty('sendSystemAlert');

    const handler = dispatcher.asAdminAlertHandler();
    await handler(alert('admin'));
    expect(alerting.systemAlerts[1]?.role).toBe('admin');
  });

  it('reports unknown/disabled sinks and isolates connection-test throws', async () => {
    const ok = fakeSink('ok');
    const disabled = fakeSink('disabled', { enabled: false });
    const throwing = fakeSink('throwing', { connection: new Error('boom') });
    const dispatcher = new LeadSinkDispatcher([ok, disabled, throwing]);

    const unknown = await dispatcher.testConnection('nope');
    expect(unknown.ok).toBe(false);
    expect(unknown.message).toContain('Unknown sink');

    const disabledResult = await dispatcher.testConnection('disabled');
    expect(disabledResult.ok).toBe(false);
    expect(disabledResult.message).toContain('disabled');

    const all = await dispatcher.testAllConnections();
    expect(all).toHaveLength(3);
    expect(all.find((result) => result.sinkId === 'ok')?.ok).toBe(true);
    expect(all.find((result) => result.sinkId === 'throwing')?.error ?? all.find((result) => result.sinkId === 'throwing')?.message).toContain(
      'boom',
    );
  });

  it('builds sinks from config and injects the SMTP transport factory', async () => {
    const mock = createFetchMock(() => json({ ok: true }));
    const dispatcher = createIntegrationsDispatcher(
      {
        webhook: { enabled: true, url: 'https://hooks.test/mia', fetchFn: mock.fetchFn },
        smtp: {
          enabled: true,
          host: 'smtp.test.ru',
          port: 587,
          from: 'noreply@test.ru',
          ownerRecipients: ['owner@test.ru'],
          adminRecipients: [],
        },
      },
      {
        transportFactory: () => ({
          sendMail: vi.fn(async () => ({ messageId: '<m1@test>' })),
          verify: vi.fn(async () => true),
        }),
      },
    );

    expect(dispatcher.getSinks().map((sink) => sink.id)).toEqual(['smtp', 'webhook']);

    const results = await dispatcher.dispatchLeadEvent(leadEvent());
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(mock.calls).toHaveLength(1);
  });
});
