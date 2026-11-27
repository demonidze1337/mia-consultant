import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MiaStorage } from '../src/index.js';
import type { CreateLeadInput } from '../src/index.js';

const SESSION_ID = 'ses_storage_test_0000000000000001';
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

function leadInput(overrides: Partial<CreateLeadInput> = {}): CreateLeadInput {
  return {
    sessionId: SESSION_ID,
    channel: 'web',
    name: 'Anna Petrova',
    phoneNormalized: '+79991234567',
    phoneRaw: '+7 (999) 123-45-67',
    requestSummary: 'Wants a manicure on Saturday',
    preferredTime: 'Saturday morning',
    lang: 'ru',
    nowMs: NOW,
    ...overrides,
  };
}

let dir: string;
let dbPath: string;
let storage: MiaStorage;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mia-storage-'));
  dbPath = join(dir, 'test.db');
  storage = new MiaStorage({ path: dbPath });
});

afterEach(async () => {
  try {
    storage.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('MiaStorage configuration & migrations', () => {
  it('enables WAL, busy_timeout and foreign keys', () => {
    expect(String(storage.getPragma('journal_mode')).toLowerCase()).toBe('wal');
    expect(storage.getPragma('busy_timeout')).toBe(5000);
    expect(Number(storage.getPragma('foreign_keys'))).toBe(1);
  });

  it('creates every required table', () => {
    const rows = storage
      .getDatabase()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all();
    const names = rows.map((row) => String(row['name']));
    expect(names).toEqual(
      expect.arrayContaining([
        'sessions',
        'messages',
        'leads',
        'escalations',
        'audit_logs',
        'app_settings',
        'schema_migrations',
      ]),
    );
  });

  it('applies migrations idempotently across reopen', () => {
    expect(storage.getMigrations()).toHaveLength(1);
    expect(storage.getSchemaVersion()).toBe(1);

    storage.close();
    storage = new MiaStorage({ path: dbPath });

    expect(storage.getMigrations()).toHaveLength(1);
    expect(storage.getSchemaVersion()).toBe(1);
  });

  it('runs an in-memory database with the same schema', () => {
    const memory = new MiaStorage({ path: ':memory:' });
    try {
      expect(memory.getSchemaVersion()).toBe(1);
      const session = memory.getOrCreateSession({ sessionId: 'ses_memory_000000000001', channel: 'web' });
      expect(session.sessionId).toBe('ses_memory_000000000001');
    } finally {
      memory.close();
    }
  });

  it('throws StorageError for invalid constructor input and after close', () => {
    expect(() => new MiaStorage({ path: '' })).toThrow(/options.path/);
    const closed = new MiaStorage({ path: ':memory:' });
    closed.close();
    closed.close();
    expect(() => closed.getSession('ses_any_00000000000001')).toThrow(/closed/);
  });
});

describe('sessions', () => {
  it('creates a session once and updates activity on repeat calls', () => {
    const created = storage.getOrCreateSession({
      sessionId: SESSION_ID,
      channel: 'web',
      lang: 'es',
      nowMs: NOW,
    });
    expect(created.lang).toBe('es');
    expect(created.dailyMsgCount).toBe(0);
    expect(created.dailyResetDate).toBe('2026-01-15');
    expect(created.meta).toEqual({});

    const again = storage.getOrCreateSession({
      sessionId: SESSION_ID,
      channel: 'web',
      nowMs: NOW + 60_000,
    });
    expect(again.createdAt).toBe(created.createdAt);
    expect(again.lastActiveAt).toBe(new Date(NOW + 60_000).toISOString());
  });

  it('updates language and metadata', () => {
    storage.getOrCreateSession({ sessionId: SESSION_ID, channel: 'web', nowMs: NOW });
    const updated = storage.updateSessionLang(SESSION_ID, 'de', NOW + 1000);
    expect(updated.lang).toBe('de');

    const withMeta = storage.updateSessionMeta(SESSION_ID, { vip: true }, NOW + 2000);
    expect(withMeta.meta).toEqual({ vip: true });
    const merged = storage.updateSessionMeta(SESSION_ID, { source: 'landing' }, NOW + 3000);
    expect(merged.meta).toEqual({ vip: true, source: 'landing' });
  });

  it('validates session identifiers and returns null for unknown sessions', () => {
    expect(() => storage.getOrCreateSession({ sessionId: '   ', channel: 'web' })).toThrow(/sessionId/);
    expect(storage.getSession('ses_missing_000000000001')).toBeNull();
    expect(() => storage.updateSessionLang('ses_missing_000000000001', 'en')).toThrow(/session not found/);
  });
});

describe('daily usage (midnight UTC bug fix)', () => {
  const limit = 2;
  const sessionId = SESSION_ID;

  it('does not let yesterday’s exhausted limit block the first message after midnight UTC', () => {
    const lateNight = Date.UTC(2026, 0, 1, 23, 50, 0);
    storage.getOrCreateSession({ sessionId, channel: 'web', nowMs: lateNight });

    expect(storage.checkAndResetDailyUsage(sessionId, lateNight, limit).allowed).toBe(true);
    expect(storage.incrementDailyMsgCount(sessionId, lateNight)).toBe(1);
    expect(storage.incrementDailyMsgCount(sessionId, lateNight + 1000)).toBe(2);

    const sameDay = storage.checkAndResetDailyUsage(sessionId, lateNight + 60_000, limit);
    expect(sameDay.allowed).toBe(false);
    expect(sameDay.used).toBe(2);
    expect(sameDay.remaining).toBe(0);
    expect(sameDay.resetDate).toBe('2026-01-01');

    const afterMidnight = storage.checkAndResetDailyUsage(
      sessionId,
      Date.UTC(2026, 0, 2, 0, 5, 0),
      limit,
    );
    expect(afterMidnight.allowed).toBe(true);
    expect(afterMidnight.used).toBe(0);
    expect(afterMidnight.remaining).toBe(2);
    expect(afterMidnight.resetDate).toBe('2026-01-02');
    expect(afterMidnight.resetsAt).toBe(new Date(Date.UTC(2026, 0, 3, 0, 0, 0)).toISOString());

    const session = storage.getSession(sessionId);
    expect(session?.dailyMsgCount).toBe(0);
    expect(session?.dailyResetDate).toBe('2026-01-02');
  });

  it('rolls the counter over inside incrementDailyMsgCount too', () => {
    const dayOne = Date.UTC(2026, 2, 10, 22, 0, 0);
    storage.getOrCreateSession({ sessionId, channel: 'web', nowMs: dayOne });
    storage.incrementDailyMsgCount(sessionId, dayOne);
    storage.incrementDailyMsgCount(sessionId, dayOne);

    const nextDay = Date.UTC(2026, 2, 11, 1, 0, 0);
    expect(storage.incrementDailyMsgCount(sessionId, nextDay)).toBe(1);
    expect(storage.getSession(sessionId)?.dailyResetDate).toBe('2026-03-11');
  });

  it('treats non-positive limits as unlimited and reports remaining as null', () => {
    storage.getOrCreateSession({ sessionId, channel: 'web', nowMs: NOW });
    for (let index = 0; index < 5; index += 1) storage.incrementDailyMsgCount(sessionId, NOW);
    const usage = storage.checkAndResetDailyUsage(sessionId, NOW, 0);
    expect(usage.allowed).toBe(true);
    expect(usage.remaining).toBeNull();
  });

  it('throws for an unknown session', () => {
    expect(() => storage.checkAndResetDailyUsage('ses_missing_000000000001', NOW, limit)).toThrow(
      /session not found/,
    );
    expect(() => storage.incrementDailyMsgCount('ses_missing_000000000001', NOW)).toThrow(/session not found/);
  });
});

describe('messages', () => {
  beforeEach(() => {
    storage.getOrCreateSession({ sessionId: SESSION_ID, channel: 'web', nowMs: NOW });
  });

  it('appends messages and returns the latest ones in chronological order', () => {
    for (let index = 0; index < 5; index += 1) {
      storage.appendMessage({
        sessionId: SESSION_ID,
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `message-${index}`,
        createdAt: NOW + index,
      });
    }

    const recent = storage.getRecentMessages(SESSION_ID, 3);
    expect(recent.map((message) => message.content)).toEqual(['message-2', 'message-3', 'message-4']);
    expect(recent.map((message) => message.id)).toEqual([...recent.map((message) => message.id)].sort((a, b) => a - b));
  });

  it('round-trips tool calls and tool call ids', () => {
    const record = storage.appendMessage({
      sessionId: SESSION_ID,
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'submit_lead', argumentsJson: '{"name":"Anna"}' }],
      createdAt: NOW,
    });

    expect(record.toolCalls).toEqual([{ id: 'call_1', name: 'submit_lead', argumentsJson: '{"name":"Anna"}' }]);

    const toolMessage = storage.appendMessage({
      sessionId: SESSION_ID,
      role: 'tool',
      content: '{"ok":true}',
      toolCallId: 'call_1',
      createdAt: NOW + 1,
    });
    expect(toolMessage.toolCallId).toBe('call_1');

    const [loaded] = storage.getRecentMessages(SESSION_ID, 10);
    expect(loaded?.toolCalls).toHaveLength(1);
  });

  it('rejects messages for unknown sessions and invalid limits', () => {
    expect(() =>
      storage.appendMessage({ sessionId: 'ses_missing_000000000001', role: 'user', content: 'hi' }),
    ).toThrow(/session not found/);
    expect(() => storage.getRecentMessages(SESSION_ID, 0)).toThrow(/between 1 and 500/);
  });
});

describe('leads', () => {
  beforeEach(() => {
    storage.getOrCreateSession({ sessionId: SESSION_ID, channel: 'web', nowMs: NOW });
  });

  it('creates a lead and exposes it as active', () => {
    const lead = storage.createLead(leadInput());
    expect(lead.status).toBe('active');
    expect(lead.phoneNormalized).toBe('+79991234567');
    expect(lead.crmResults).toEqual([]);

    const active = storage.getActiveLead(SESSION_ID);
    expect(active?.id).toBe(lead.id);
  });

  it('enforces a single active lead per session at the database level', () => {
    storage.createLead(leadInput());
    let error: unknown;
    try {
      storage.createLead(leadInput({ name: 'Second Lead' }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ name: 'StorageError', code: 'active_lead_exists' });
    expect(storage.getActiveLead(SESSION_ID)?.name).toBe('Anna Petrova');
  });

  it('cancels the active lead and allows a new one', () => {
    const first = storage.createLead(leadInput());
    const cancelled = storage.cancelActiveLead(SESSION_ID, { nowMs: NOW + 5000 });
    expect(cancelled?.id).toBe(first.id);
    expect(cancelled?.status).toBe('cancelled');
    expect(storage.getActiveLead(SESSION_ID)).toBeNull();
    expect(storage.cancelActiveLead(SESSION_ID)).toBeNull();

    const second = storage.createLead(leadInput({ name: 'New Lead', nowMs: NOW + 6000 }));
    expect(second.status).toBe('active');
  });

  it('cancels a specific lead id only when it belongs to the session', () => {
    const lead = storage.createLead(leadInput());
    expect(storage.cancelActiveLead(SESSION_ID, { leadId: 'other' })).toBeNull();
    const cancelled = storage.cancelActiveLead(SESSION_ID, { leadId: lead.id, nowMs: NOW + 1 });
    expect(cancelled?.id).toBe(lead.id);
  });

  it('stores CRM dispatch results', () => {
    const lead = storage.createLead(leadInput());
    const updated = storage.updateLeadCrmResults(
      lead.id,
      [
        {
          sinkId: 'amocrm',
          sinkName: 'amoCRM',
          ok: true,
          externalId: '42',
          attempts: 1,
          durationMs: 120,
        },
      ],
      NOW + 1000,
    );
    expect(updated.crmResults).toHaveLength(1);
    expect(updated.crmResults[0]?.externalId).toBe('42');
    expect(storage.getLead(lead.id)?.crmResults[0]?.ok).toBe(true);
  });

  it('rejects a lead for an unknown session and surfaces not_found', () => {
    expect(() => storage.createLead(leadInput({ sessionId: 'ses_missing_000000000001' }))).toThrow(
      /session not found/,
    );
  });
});

describe('escalations, audit logs and settings', () => {
  beforeEach(() => {
    storage.getOrCreateSession({ sessionId: SESSION_ID, channel: 'web', nowMs: NOW });
  });

  it('records escalations, marks an active lead escalated and counts per UTC day', () => {
    const lead = storage.createLead(leadInput());
    const escalation = storage.createEscalation({
      sessionId: SESSION_ID,
      channel: 'web',
      reason: 'client asked for a human',
      contact: '+79991234567',
      lang: 'ru',
      nowMs: NOW,
    });

    expect(escalation.reason).toBe('client asked for a human');
    expect(storage.getLead(lead.id)?.status).toBe('escalated');
    expect(storage.getActiveLead(SESSION_ID)).toBeNull();
    expect(storage.countDailyEscalations(SESSION_ID, NOW + 3600_000)).toBe(1);
    expect(storage.countDailyEscalations(SESSION_ID, Date.UTC(2026, 0, 16, 0, 1))).toBe(0);
  });

  it('stores and filters audit logs newest-first', () => {
    storage.addAuditLog({
      role: 'admin',
      level: 'info',
      eventType: 'crm.ok',
      message: 'amoCRM lead created',
      meta: { leadId: 'lead_1' },
      createdAt: NOW,
    });
    storage.addAuditLog({
      role: 'owner',
      level: 'error',
      eventType: 'crm.fail',
      message: 'Bitrix24 rejected a lead',
      createdAt: NOW + 1000,
    });

    const all = storage.getAuditLogs();
    expect(all).toHaveLength(2);
    expect(all[0]?.eventType).toBe('crm.fail');
    expect(all[1]?.meta).toEqual({ leadId: 'lead_1' });

    expect(storage.getAuditLogs({ role: 'admin' })).toHaveLength(1);
    expect(storage.getAuditLogs({ level: 'error' })).toHaveLength(1);
    expect(storage.getAuditLogs({ eventType: 'crm.ok' })).toHaveLength(1);
    expect(storage.getAuditLogs({ limit: 1 })).toHaveLength(1);
  });

  it('stores settings with upsert and delete semantics', () => {
    expect(storage.getSetting('business.name')).toBeNull();
    storage.setSetting('business.name', 'Atelier');
    expect(storage.getSetting('business.name')).toBe('Atelier');
    storage.setSetting('business.name', 'Atelier MIA', NOW + 1000);
    expect(storage.getSetting('business.name')).toBe('Atelier MIA');
    expect(storage.deleteSetting('business.name')).toBe(true);
    expect(storage.deleteSetting('business.name')).toBe(false);
    expect(storage.getSetting('business.name')).toBeNull();
  });
});

describe('bans, pruning and explicit errors', () => {
  it('sets and clears bans while tracking spam strikes', () => {
    storage.getOrCreateSession({ sessionId: SESSION_ID, channel: 'web', nowMs: NOW });
    const banned = storage.setSessionBan(SESSION_ID, new Date(NOW + 60_000).toISOString(), {
      incrementStrikes: true,
      nowMs: NOW,
    });
    expect(banned.bannedUntil).toBe(new Date(NOW + 60_000).toISOString());
    expect(banned.spamStrikes).toBe(1);

    const unbanned = storage.setSessionBan(SESSION_ID, null, { nowMs: NOW + 1000 });
    expect(unbanned.bannedUntil).toBeNull();
    expect(unbanned.spamStrikes).toBe(1);
  });

  it('prunes inactive sessions and cascades messages, leads and escalations', () => {
    const otherId = 'ses_storage_test_0000000000000002';
    storage.getOrCreateSession({ sessionId: SESSION_ID, channel: 'web', nowMs: NOW });
    storage.getOrCreateSession({ sessionId: otherId, channel: 'web', nowMs: NOW + 10 * 60_000 });

    storage.appendMessage({ sessionId: SESSION_ID, role: 'user', content: 'hi', createdAt: NOW });
    storage.createLead(leadInput());
    storage.createEscalation({ sessionId: SESSION_ID, channel: 'web', reason: 'human', nowMs: NOW });

    const removed = storage.pruneInactiveSessions(5 * 60_000, NOW + 10 * 60_000);
    expect(removed).toBe(1);
    expect(storage.getSession(SESSION_ID)).toBeNull();
    expect(storage.getSession(otherId)).not.toBeNull();

    const counts = storage
      .getDatabase()
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM messages) AS messages,
           (SELECT COUNT(*) FROM leads) AS leads,
           (SELECT COUNT(*) FROM escalations) AS escalations`,
      )
      .get();
    expect(Number(counts?.['messages'])).toBe(0);
    expect(Number(counts?.['leads'])).toBe(0);
    expect(Number(counts?.['escalations'])).toBe(0);
  });

  it('never swallows failures: invalid inputs raise StorageError', () => {
    expect(() => storage.pruneInactiveSessions(-1)).toThrow(/non-negative/);
    expect(() => storage.addAuditLog({ role: 'owner', level: 'info', eventType: '', message: 'x' })).toThrow(
      /eventType/,
    );
    expect(() =>
      storage.appendMessage({ sessionId: 'ses_x_000000000000000001', role: 'user', content: 'x' }),
    ).toThrow(/session not found/);
  });
});
