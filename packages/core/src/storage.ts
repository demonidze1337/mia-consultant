/**
 * SQLite persistence for MIA Consultant core.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: SQLite without WAL, ignored statement errors, and a `GetUser` -> `CheckDailyReset`
 *    ordering race where yesterday's exhausted limit blocked the first message of the new day.
 * 2. Integration: every channel + the smart buffer + tool-calling engine share this store for
 *    sessions, messages, leads, escalations, audit trails and settings.
 * 3. Weaknesses: no migrations, JSON stored unvalidated, active leads could be duplicated, and
 *    midnight rollover was not atomic with the limit check.
 * 4. Design: `node:sqlite` (zero native deps), WAL + busy_timeout + foreign keys, versioned
 *    migrations recorded in `schema_migrations`, a single `BEGIN IMMEDIATE` transaction for the
 *    *reset-then-check* daily usage path, DB-level partial unique index for one active lead per
 *    session, and every failure surfaced as a `StorageError` with operation context + cause.
 * 5. Extras: nested transactions via savepoints, metadata sanitisation on write, audit helpers
 *    for owner/admin roles, and a TTL prune that cascades through messages/leads/escalations.
 */

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type {
  AuditLogRecord,
  ChannelId,
  ChatMessageRecord,
  EscalationRecord,
  LeadRecord,
  LeadStatus,
  MessageRole,
  NotificationRole,
  SessionRecord,
  SinkDispatchResult,
  SupportedLanguage,
  ToolCallDescriptor,
} from './contracts.js';

/* -------------------------------------------------------------------------------------------------
 * Errors
 * ------------------------------------------------------------------------------------------------ */

export type StorageErrorCode =
  | 'not_found'
  | 'invalid_input'
  | 'active_lead_exists'
  | 'constraint'
  | 'closed'
  | 'transaction'
  | 'unexpected';

/** Explicit, non-swallowed storage failure with operation context and the original cause. */
export class StorageError extends Error {
  readonly operation: string;
  readonly code: StorageErrorCode;

  constructor(operation: string, message: string, code: StorageErrorCode = 'unexpected', cause?: unknown) {
    super(`[MiaStorage:${operation}] ${message}`, cause === undefined ? undefined : { cause });
    this.name = 'StorageError';
    this.operation = operation;
    this.code = code;
  }
}

/* -------------------------------------------------------------------------------------------------
 * Public input/result shapes
 * ------------------------------------------------------------------------------------------------ */

export interface MiaStorageOptions {
  /** SQLite file path, or `':memory:'` for an ephemeral database. */
  path: string;
  /** Daily per-session message budget used when callers do not pass an explicit limit. */
  dailyMessageLimit?: number;
  /** SQLite busy timeout in milliseconds (default: 5000). */
  busyTimeoutMs?: number;
  /** Run schema migrations on construction (default: true). */
  autoMigrate?: boolean;
}

export interface CreateSessionInput {
  sessionId: string;
  channel: ChannelId;
  externalUserId?: string | null;
  lang?: SupportedLanguage;
  nowMs?: number;
}

export interface DailyUsageCheck {
  sessionId: string;
  /** Whether another message may be sent today. */
  allowed: boolean;
  /** Messages already counted for the current UTC day. */
  used: number;
  /** Configured daily limit (0 or negative means unlimited). */
  limit: number;
  /** Remaining budget, or `null` when unlimited. */
  remaining: number | null;
  /** UTC calendar day the counter belongs to (`YYYY-MM-DD`). */
  resetDate: string;
  /** ISO timestamp of the next UTC midnight. */
  resetsAt: string;
}

export interface AppendMessageInput {
  sessionId: string;
  role: MessageRole;
  content: string;
  toolCalls?: ToolCallDescriptor[];
  toolCallId?: string | null;
  /** ISO timestamp or epoch milliseconds; defaults to now. */
  createdAt?: string | number;
}

export interface CreateLeadInput {
  /** Optional stable id; generated when omitted. */
  id?: string;
  sessionId: string;
  channel: ChannelId;
  name: string;
  phoneNormalized: string;
  phoneRaw: string;
  requestSummary: string;
  preferredTime?: string | null;
  comment?: string | null;
  lang?: SupportedLanguage;
  extra?: Record<string, unknown>;
  crmResults?: SinkDispatchResult[];
  nowMs?: number;
}

export interface CancelLeadOptions {
  /** Cancel this specific lead instead of the session's currently active lead. */
  leadId?: string;
  nowMs?: number;
}

export interface CreateEscalationInput {
  sessionId: string;
  channel: ChannelId;
  reason: string;
  contact?: string | null;
  lang?: SupportedLanguage;
  nowMs?: number;
}

export interface AddAuditLogInput {
  role: NotificationRole;
  level: 'info' | 'warn' | 'error';
  eventType: string;
  message: string;
  meta?: Record<string, unknown>;
  /** ISO timestamp or epoch milliseconds; defaults to now. */
  createdAt?: string | number;
}

export interface AuditLogQuery {
  role?: NotificationRole;
  level?: 'info' | 'warn' | 'error';
  eventType?: string;
  limit?: number;
}

export interface BanOptions {
  /** Increment the session's spam strike counter (default: true when banning). */
  incrementStrikes?: boolean;
  nowMs?: number;
}

export interface SchemaMigrationRecord {
  version: number;
  name: string;
  appliedAt: string;
}

/* -------------------------------------------------------------------------------------------------
 * Internal helpers
 * ------------------------------------------------------------------------------------------------ */

const MAX_SESSION_ID_LENGTH = 128;
const MAX_META_JSON_CHARS = 16_384;
const MAX_MESSAGE_CHARS = 100_000;
const MAX_AUDIT_META_CHARS = 16_384;
const DEFAULT_DAILY_MESSAGE_LIMIT = 100;

const VALID_CHANNELS: readonly ChannelId[] = ['web', 'telegram', 'webhook'];
const VALID_ROLES: readonly MessageRole[] = ['system', 'user', 'assistant', 'tool'];
const VALID_LEAD_STATUSES: readonly LeadStatus[] = ['active', 'cancelled', 'escalated'];
const VALID_NOTIFICATION_ROLES: readonly NotificationRole[] = ['owner', 'admin'];
const VALID_LEVELS = ['info', 'warn', 'error'] as const;

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS sessions (
        session_id       TEXT PRIMARY KEY,
        channel          TEXT NOT NULL CHECK (channel IN ('web', 'telegram', 'webhook')),
        external_user_id TEXT,
        lang             TEXT NOT NULL DEFAULT 'en',
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        last_active_at   TEXT NOT NULL,
        daily_msg_count  INTEGER NOT NULL DEFAULT 0 CHECK (daily_msg_count >= 0),
        daily_reset_date TEXT NOT NULL,
        spam_strikes     INTEGER NOT NULL DEFAULT 0 CHECK (spam_strikes >= 0),
        banned_until     TEXT,
        meta             TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_last_active ON sessions(last_active_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_external_user ON sessions(channel, external_user_id);

      CREATE TABLE IF NOT EXISTS messages (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id   TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        role         TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content      TEXT NOT NULL,
        tool_calls   TEXT,
        tool_call_id TEXT,
        created_at   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);

      CREATE TABLE IF NOT EXISTS leads (
        id               TEXT PRIMARY KEY,
        session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        channel          TEXT NOT NULL CHECK (channel IN ('web', 'telegram', 'webhook')),
        status           TEXT NOT NULL CHECK (status IN ('active', 'cancelled', 'escalated')),
        name             TEXT NOT NULL,
        phone_normalized TEXT NOT NULL,
        phone_raw        TEXT NOT NULL,
        request_summary  TEXT NOT NULL,
        preferred_time   TEXT,
        comment          TEXT,
        lang             TEXT NOT NULL DEFAULT 'en',
        extra            TEXT NOT NULL DEFAULT '{}',
        crm_results      TEXT NOT NULL DEFAULT '[]',
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_leads_session ON leads(session_id, status);
      CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_one_active ON leads(session_id) WHERE status = 'active';

      CREATE TABLE IF NOT EXISTS escalations (
        id         TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        channel    TEXT NOT NULL CHECK (channel IN ('web', 'telegram', 'webhook')),
        reason     TEXT NOT NULL,
        contact    TEXT,
        lang       TEXT NOT NULL DEFAULT 'en',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_escalations_session_created ON escalations(session_id, created_at);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        role       TEXT NOT NULL CHECK (role IN ('owner', 'admin')),
        level      TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
        event_type TEXT NOT NULL,
        message    TEXT NOT NULL,
        meta       TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_role ON audit_logs(role, id);

      CREATE TABLE IF NOT EXISTS app_settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
];

function toIso(nowMs: number, field: string): string {
  if (!Number.isFinite(nowMs)) {
    throw new StorageError(field, `expected a finite epoch timestamp, received ${String(nowMs)}`, 'invalid_input');
  }
  return new Date(nowMs).toISOString();
}

function parseTimestamp(value: string | number | undefined, field: string): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value === 'number') return toIso(value, field);
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new StorageError(field, `expected an ISO timestamp, received "${value}"`, 'invalid_input');
  }
  return new Date(parsed).toISOString();
}

function utcDateString(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function nextUtcMidnightIso(nowMs: number): string {
  const now = new Date(nowMs);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

function assertNonEmptyString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageError(field, `${field} must be a non-empty string`, 'invalid_input');
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new StorageError(field, `${field} exceeds the maximum length of ${maxLength} characters`, 'invalid_input');
  }
  return trimmed;
}

function assertEnumValue<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new StorageError(field, `${field} must be one of: ${allowed.join(', ')}`, 'invalid_input');
  }
  return value as T;
}

function serializeJson(value: Record<string, unknown>, field: string, maxChars: number): string {
  let json: string;
  try {
    json = JSON.stringify(value ?? {});
  } catch (error) {
    throw new StorageError(field, `${field} is not JSON-serialisable`, 'invalid_input', error);
  }
  if (json.length > maxChars) {
    throw new StorageError(field, `${field} exceeds the maximum serialised size of ${maxChars} characters`, 'invalid_input');
  }
  return json;
}

function parseJsonObject(raw: string | null, field: string): Record<string, unknown> {
  if (raw === null || raw === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new StorageError(field, 'stored JSON is corrupted', 'unexpected', error);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StorageError(field, 'stored JSON must be an object', 'unexpected');
  }
  return parsed as Record<string, unknown>;
}

function parseJsonArray<T>(raw: string | null, field: string): T[] {
  if (raw === null || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new StorageError(field, 'stored JSON is corrupted', 'unexpected', error);
  }
  if (!Array.isArray(parsed)) {
    throw new StorageError(field, 'stored JSON must be an array', 'unexpected');
  }
  return parsed as T[];
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

type Row = Record<string, SQLOutputValue>;

/* -------------------------------------------------------------------------------------------------
 * MiaStorage
 * ------------------------------------------------------------------------------------------------ */

export class MiaStorage {
  private readonly db: DatabaseSync;
  private readonly dailyMessageLimit: number;
  private transactionDepth = 0;
  private closed = false;

  constructor(options: MiaStorageOptions) {
    if (!options || typeof options.path !== 'string' || options.path.length === 0) {
      throw new StorageError('constructor', 'options.path must be a non-empty SQLite path or ":memory:"', 'invalid_input');
    }

    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new StorageError('constructor', 'busyTimeoutMs must be a non-negative integer', 'invalid_input');
    }
    const dailyLimit = options.dailyMessageLimit ?? DEFAULT_DAILY_MESSAGE_LIMIT;
    if (!Number.isInteger(dailyLimit)) {
      throw new StorageError('constructor', 'dailyMessageLimit must be an integer', 'invalid_input');
    }
    this.dailyMessageLimit = dailyLimit;

    try {
      this.db = new DatabaseSync(options.path);
    } catch (error) {
      throw new StorageError('constructor', `failed to open SQLite database at "${options.path}"`, 'unexpected', error);
    }

    try {
      // WAL is a no-op for ':memory:' but mandatory for file-backed deployments.
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    } catch (error) {
      this.db.close();
      throw new StorageError('constructor', 'failed to apply SQLite PRAGMAs', 'unexpected', error);
    }

    if (options.autoMigrate !== false) {
      this.migrate();
    }
  }

  /* ------------------------------- schema ------------------------------- */

  private migrate(): void {
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version    INTEGER PRIMARY KEY,
          name       TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
    } catch (error) {
      throw new StorageError('migrate', 'failed to create schema_migrations table', 'unexpected', error);
    }

    const applied = new Set(this.getAppliedMigrationVersions());

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.tx('migrate', () => {
        this.db.exec(migration.sql);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
      });
    }
  }

  private getAppliedMigrationVersions(): number[] {
    const rows = this.queryAll('migrate', 'SELECT version FROM schema_migrations ORDER BY version ASC');
    return rows.map((row) => Number(row.version));
  }

  /** Returns applied migrations in ascending version order. */
  getMigrations(): SchemaMigrationRecord[] {
    const rows = this.queryAll(
      'getMigrations',
      'SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC',
    );
    return rows.map((row) => ({
      version: Number(row.version),
      name: String(row.name),
      appliedAt: String(row.applied_at),
    }));
  }

  /** Current schema version (0 when no migrations have been applied). */
  getSchemaVersion(): number {
    const versions = this.getAppliedMigrationVersions();
    return versions.length === 0 ? 0 : versions[versions.length - 1]!;
  }

  /* ------------------------------- diagnostics ------------------------------- */

  /**
   * Low-level handle for diagnostics and tests (e.g. reading PRAGMAs).
   * Production code must go through the typed methods on this class.
   */
  getDatabase(): DatabaseSync {
    this.assertOpen();
    return this.db;
  }

  /** Reads a PRAGMA value such as `journal_mode`, `busy_timeout` or `foreign_keys`. */
  getPragma(name: 'journal_mode' | 'busy_timeout' | 'foreign_keys' | 'synchronous'): string | number | null {
    const allowed = new Set(['journal_mode', 'busy_timeout', 'foreign_keys', 'synchronous']);
    if (!allowed.has(name)) {
      throw new StorageError('getPragma', `unsupported PRAGMA "${name}"`, 'invalid_input');
    }
    const row = this.queryOne('getPragma', `PRAGMA ${name}`);
    if (!row) return null;
    const value = Object.values(row)[0];
    if (value === undefined || value === null) return null;
    return typeof value === 'number' || typeof value === 'string' ? value : String(value);
  }

  /* ------------------------------- sessions ------------------------------- */

  /**
   * Returns the session, creating it on first contact. Never derives identity from client IPs.
   */
  getOrCreateSession(input: CreateSessionInput): SessionRecord {
    const sessionId = assertNonEmptyString(input.sessionId, 'getOrCreateSession.sessionId', MAX_SESSION_ID_LENGTH);
    const channel = assertEnumValue(input.channel, VALID_CHANNELS, 'getOrCreateSession.channel');
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = toIso(nowMs, 'getOrCreateSession.nowMs');
    const today = utcDateString(nowMs);
    const lang = typeof input.lang === 'string' && input.lang.trim() !== '' ? input.lang.trim().toLowerCase() : 'en';
    const externalUserId =
      input.externalUserId === undefined || input.externalUserId === null
        ? null
        : assertNonEmptyString(input.externalUserId, 'getOrCreateSession.externalUserId', 256);

    return this.tx('getOrCreateSession', () => {
      this.run(
        'getOrCreateSession',
        `INSERT INTO sessions (
           session_id, channel, external_user_id, lang, created_at, updated_at, last_active_at,
           daily_msg_count, daily_reset_date, spam_strikes, banned_until, meta
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, NULL, '{}')
         ON CONFLICT(session_id) DO NOTHING`,
        sessionId,
        channel,
        externalUserId,
        lang,
        nowIso,
        nowIso,
        nowIso,
        today,
      );

      const existing = this.requireSessionRow('getOrCreateSession', sessionId);
      const patches: string[] = ['last_active_at = ?'];
      const params: SQLInputValue[] = [nowIso];
      if (externalUserId !== null && existing.external_user_id !== externalUserId) {
        patches.push('external_user_id = ?');
        params.push(externalUserId);
      }
      params.push(sessionId);
      this.run('getOrCreateSession', `UPDATE sessions SET ${patches.join(', ')} WHERE session_id = ?`, ...params);

      return this.mapSession(this.requireSessionRow('getOrCreateSession', sessionId));
    });
  }

  getSession(sessionId: string): SessionRecord | null {
    const id = assertNonEmptyString(sessionId, 'getSession.sessionId', MAX_SESSION_ID_LENGTH);
    const row = this.queryOne('getSession', 'SELECT * FROM sessions WHERE session_id = ?', id);
    return row ? this.mapSession(row) : null;
  }

  updateSessionLang(sessionId: string, lang: SupportedLanguage, nowMs: number = Date.now()): SessionRecord {
    const id = assertNonEmptyString(sessionId, 'updateSessionLang.sessionId', MAX_SESSION_ID_LENGTH);
    const normalizedLang = assertNonEmptyString(lang, 'updateSessionLang.lang', 32).toLowerCase();
    const nowIso = toIso(nowMs, 'updateSessionLang.nowMs');

    return this.tx('updateSessionLang', () => {
      this.run(
        'updateSessionLang',
        'UPDATE sessions SET lang = ?, updated_at = ?, last_active_at = ? WHERE session_id = ?',
        normalizedLang,
        nowIso,
        nowIso,
        id,
      );
      return this.mapSession(this.requireSessionRow('updateSessionLang', id));
    });
  }

  /**
   * CRITICAL: rolls the UTC daily counter over *before* evaluating the limit, inside one
   * `BEGIN IMMEDIATE` transaction. This is the fix for the reference bug where the previous
   * day's exhausted limit blocked the first message after midnight.
   */
  checkAndResetDailyUsage(
    sessionId: string,
    nowMs: number = Date.now(),
    dailyLimit: number = this.dailyMessageLimit,
  ): DailyUsageCheck {
    const id = assertNonEmptyString(sessionId, 'checkAndResetDailyUsage.sessionId', MAX_SESSION_ID_LENGTH);
    if (!Number.isInteger(dailyLimit)) {
      throw new StorageError(
        'checkAndResetDailyUsage.dailyLimit',
        'dailyLimit must be an integer',
        'invalid_input',
      );
    }
    const nowIso = toIso(nowMs, 'checkAndResetDailyUsage.nowMs');
    const today = utcDateString(nowMs);
    const resetsAt = nextUtcMidnightIso(nowMs);

    return this.tx('checkAndResetDailyUsage', () => {
      const row = this.requireSessionRow('checkAndResetDailyUsage', id);
      const resetDate = String(row.daily_reset_date);
      let used = Number(row.daily_msg_count);

      if (resetDate !== today) {
        used = 0;
        this.run(
          'checkAndResetDailyUsage',
          `UPDATE sessions
              SET daily_msg_count = 0, daily_reset_date = ?, updated_at = ?, last_active_at = ?
            WHERE session_id = ?`,
          today,
          nowIso,
          nowIso,
          id,
        );
      } else {
        this.run(
          'checkAndResetDailyUsage',
          'UPDATE sessions SET updated_at = ?, last_active_at = ? WHERE session_id = ?',
          nowIso,
          nowIso,
          id,
        );
      }

      const allowed = dailyLimit <= 0 || used < dailyLimit;
      return {
        sessionId: id,
        allowed,
        used,
        limit: dailyLimit,
        remaining: dailyLimit <= 0 ? null : Math.max(0, dailyLimit - used),
        resetDate: today,
        resetsAt,
      };
    });
  }

  /**
   * Increments today's message counter, rolling the UTC day over first when needed.
   * Returns the new counter value.
   */
  incrementDailyMsgCount(sessionId: string, nowMs: number = Date.now()): number {
    const id = assertNonEmptyString(sessionId, 'incrementDailyMsgCount.sessionId', MAX_SESSION_ID_LENGTH);
    const nowIso = toIso(nowMs, 'incrementDailyMsgCount.nowMs');
    const today = utcDateString(nowMs);

    return this.tx('incrementDailyMsgCount', () => {
      const row = this.requireSessionRow('incrementDailyMsgCount', id);
      if (String(row.daily_reset_date) !== today) {
        this.run(
          'incrementDailyMsgCount',
          `UPDATE sessions
              SET daily_msg_count = 1, daily_reset_date = ?, updated_at = ?, last_active_at = ?
            WHERE session_id = ?`,
          today,
          nowIso,
          nowIso,
          id,
        );
        return 1;
      }

      this.run(
        'incrementDailyMsgCount',
        `UPDATE sessions
            SET daily_msg_count = daily_msg_count + 1, updated_at = ?, last_active_at = ?
          WHERE session_id = ?`,
        nowIso,
        nowIso,
        id,
      );
      const updated = this.requireSessionRow('incrementDailyMsgCount', id);
      return Number(updated.daily_msg_count);
    });
  }

  /** Sets or clears a session ban. Banning increments the spam strike counter by default. */
  setSessionBan(
    sessionId: string,
    bannedUntil: string | number | null,
    options: BanOptions = {},
  ): SessionRecord {
    const id = assertNonEmptyString(sessionId, 'setSessionBan.sessionId', MAX_SESSION_ID_LENGTH);
    const nowIso = toIso(options.nowMs ?? Date.now(), 'setSessionBan.nowMs');
    const bannedUntilIso = bannedUntil === null ? null : parseTimestamp(bannedUntil, 'setSessionBan.bannedUntil');
    const incrementStrikes = options.incrementStrikes ?? bannedUntilIso !== null;

    return this.tx('setSessionBan', () => {
      this.run(
        'setSessionBan',
        `UPDATE sessions
            SET banned_until = ?, spam_strikes = spam_strikes + ?, updated_at = ?
          WHERE session_id = ?`,
        bannedUntilIso,
        incrementStrikes && bannedUntilIso !== null ? 1 : 0,
        nowIso,
        id,
      );
      return this.mapSession(this.requireSessionRow('setSessionBan', id));
    });
  }

  /** Updates arbitrary session metadata, merging with the existing object. */
  updateSessionMeta(sessionId: string, patch: Record<string, unknown>, nowMs: number = Date.now()): SessionRecord {
    const id = assertNonEmptyString(sessionId, 'updateSessionMeta.sessionId', MAX_SESSION_ID_LENGTH);
    const nowIso = toIso(nowMs, 'updateSessionMeta.nowMs');

    return this.tx('updateSessionMeta', () => {
      const row = this.requireSessionRow('updateSessionMeta', id);
      const merged = { ...parseJsonObject(String(row.meta), 'sessions.meta'), ...patch };
      const json = serializeJson(merged, 'sessions.meta', MAX_META_JSON_CHARS);
      this.run(
        'updateSessionMeta',
        'UPDATE sessions SET meta = ?, updated_at = ? WHERE session_id = ?',
        json,
        nowIso,
        id,
      );
      return this.mapSession(this.requireSessionRow('updateSessionMeta', id));
    });
  }

  /* ------------------------------- messages ------------------------------- */

  appendMessage(input: AppendMessageInput): ChatMessageRecord {
    const sessionId = assertNonEmptyString(input.sessionId, 'appendMessage.sessionId', MAX_SESSION_ID_LENGTH);
    const role = assertEnumValue(input.role, VALID_ROLES, 'appendMessage.role');
    if (typeof input.content !== 'string') {
      throw new StorageError('appendMessage.content', 'content must be a string', 'invalid_input');
    }
    if (input.content.length > MAX_MESSAGE_CHARS) {
      throw new StorageError(
        'appendMessage.content',
        `content exceeds the maximum length of ${MAX_MESSAGE_CHARS} characters`,
        'invalid_input',
      );
    }
    const createdAt = parseTimestamp(input.createdAt, 'appendMessage.createdAt');
    const toolCallsJson =
      input.toolCalls === undefined ? null : serializeJsonArray(input.toolCalls, 'appendMessage.toolCalls');
    const toolCallId =
      input.toolCallId === undefined || input.toolCallId === null
        ? null
        : assertNonEmptyString(input.toolCallId, 'appendMessage.toolCallId', 256);

    return this.tx('appendMessage', () => {
      this.requireSessionRow('appendMessage', sessionId);
      const result = this.run(
        'appendMessage',
        `INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        sessionId,
        role,
        input.content,
        toolCallsJson,
        toolCallId,
        createdAt,
      );
      this.run(
        'appendMessage',
        'UPDATE sessions SET updated_at = ?, last_active_at = ? WHERE session_id = ?',
        createdAt,
        createdAt,
        sessionId,
      );
      const row = this.queryOne('appendMessage', 'SELECT * FROM messages WHERE id = ?', result.lastInsertRowid);
      if (!row) {
        throw new StorageError('appendMessage', 'inserted message row could not be read back', 'unexpected');
      }
      return this.mapMessage(row);
    });
  }

  /** Returns the latest `limit` messages in chronological (oldest-first) order. */
  getRecentMessages(sessionId: string, limit: number = 20): ChatMessageRecord[] {
    const id = assertNonEmptyString(sessionId, 'getRecentMessages.sessionId', MAX_SESSION_ID_LENGTH);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new StorageError('getRecentMessages.limit', 'limit must be an integer between 1 and 500', 'invalid_input');
    }
    const rows = this.queryAll(
      'getRecentMessages',
      `SELECT * FROM (
         SELECT * FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`,
      id,
      limit,
    );
    return rows.map((row) => this.mapMessage(row));
  }

  /* ------------------------------- leads ------------------------------- */

  /**
   * Creates a lead. A partial unique index guarantees at most one `active` lead per session,
   * so concurrent `submit_lead` tool calls can never double-book a customer.
   */
  createLead(input: CreateLeadInput): LeadRecord {
    const sessionId = assertNonEmptyString(input.sessionId, 'createLead.sessionId', MAX_SESSION_ID_LENGTH);
    const channel = assertEnumValue(input.channel, VALID_CHANNELS, 'createLead.channel');
    const name = assertNonEmptyString(input.name, 'createLead.name', 200);
    const phoneNormalized = assertNonEmptyString(input.phoneNormalized, 'createLead.phoneNormalized', 32);
    const phoneRaw = assertNonEmptyString(input.phoneRaw, 'createLead.phoneRaw', 64);
    const requestSummary = assertNonEmptyString(input.requestSummary, 'createLead.requestSummary', 4_000);
    const preferredTime = optionalString(input.preferredTime, 'createLead.preferredTime', 200);
    const comment = optionalString(input.comment, 'createLead.comment', 2_000);
    const lang = typeof input.lang === 'string' && input.lang.trim() !== '' ? input.lang.trim().toLowerCase() : 'en';
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = toIso(nowMs, 'createLead.nowMs');
    const extraJson = serializeJson(input.extra ?? {}, 'leads.extra', MAX_META_JSON_CHARS);
    const crmJson = serializeJsonArray(input.crmResults ?? [], 'leads.crmResults');
    const id = input.id === undefined ? `lead_${randomUUID()}` : assertNonEmptyString(input.id, 'createLead.id', 64);

    try {
      return this.tx('createLead', () => {
        this.requireSessionRow('createLead', sessionId);
        const active = this.queryOne(
          'createLead',
          "SELECT id FROM leads WHERE session_id = ? AND status = 'active' LIMIT 1",
          sessionId,
        );
        if (active) {
          throw new StorageError(
            'createLead',
            `session ${sessionId} already has an active lead (${String(active.id)})`,
            'active_lead_exists',
          );
        }

        this.run(
          'createLead',
          `INSERT INTO leads (
             id, session_id, channel, status, name, phone_normalized, phone_raw, request_summary,
             preferred_time, comment, lang, extra, crm_results, created_at, updated_at
           ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          sessionId,
          channel,
          name,
          phoneNormalized,
          phoneRaw,
          requestSummary,
          preferredTime,
          comment,
          lang,
          extraJson,
          crmJson,
          nowIso,
          nowIso,
        );

        return this.requireLead('createLead', id);
      });
    } catch (error) {
      if (error instanceof StorageError) throw error;
      if (isUniqueViolation(error)) {
        throw new StorageError(
          'createLead',
          `session ${sessionId} already has an active lead`,
          'active_lead_exists',
          error,
        );
      }
      throw new StorageError('createLead', 'failed to insert lead', 'unexpected', error);
    }
  }

  getLead(leadId: string): LeadRecord | null {
    const id = assertNonEmptyString(leadId, 'getLead.leadId', 64);
    const row = this.queryOne('getLead', 'SELECT * FROM leads WHERE id = ?', id);
    return row ? this.mapLead(row) : null;
  }

  getActiveLead(sessionId: string): LeadRecord | null {
    const id = assertNonEmptyString(sessionId, 'getActiveLead.sessionId', MAX_SESSION_ID_LENGTH);
    const row = this.queryOne(
      'getActiveLead',
      "SELECT * FROM leads WHERE session_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1",
      id,
    );
    return row ? this.mapLead(row) : null;
  }

  /**
   * Cancels the session's active lead (or an explicit lead id).
   * Returns `null` when there is nothing to cancel.
   */
  cancelActiveLead(sessionId: string, options: CancelLeadOptions = {}): LeadRecord | null {
    const id = assertNonEmptyString(sessionId, 'cancelActiveLead.sessionId', MAX_SESSION_ID_LENGTH);
    const nowIso = toIso(options.nowMs ?? Date.now(), 'cancelActiveLead.nowMs');

    return this.tx('cancelActiveLead', () => {
      let leadId: string | null;
      if (options.leadId !== undefined) {
        const explicitId = assertNonEmptyString(options.leadId, 'cancelActiveLead.leadId', 64);
        const row = this.queryOne(
          'cancelActiveLead',
          "SELECT id FROM leads WHERE id = ? AND session_id = ? AND status = 'active'",
          explicitId,
          id,
        );
        leadId = row ? String(row.id) : null;
      } else {
        const row = this.queryOne(
          'cancelActiveLead',
          "SELECT id FROM leads WHERE session_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1",
          id,
        );
        leadId = row ? String(row.id) : null;
      }

      if (leadId === null) return null;

      this.run(
        'cancelActiveLead',
        "UPDATE leads SET status = 'cancelled', updated_at = ? WHERE id = ?",
        nowIso,
        leadId,
      );
      return this.requireLead('cancelActiveLead', leadId);
    });
  }

  updateLeadCrmResults(
    leadId: string,
    results: SinkDispatchResult[],
    nowMs: number = Date.now(),
  ): LeadRecord {
    const id = assertNonEmptyString(leadId, 'updateLeadCrmResults.leadId', 64);
    if (!Array.isArray(results)) {
      throw new StorageError('updateLeadCrmResults.results', 'results must be an array', 'invalid_input');
    }
    const json = serializeJsonArray(results, 'leads.crmResults');
    const nowIso = toIso(nowMs, 'updateLeadCrmResults.nowMs');

    return this.tx('updateLeadCrmResults', () => {
      this.run('updateLeadCrmResults', 'UPDATE leads SET crm_results = ?, updated_at = ? WHERE id = ?', json, nowIso, id);
      return this.requireLead('updateLeadCrmResults', id);
    });
  }

  /* ------------------------------- escalations ------------------------------- */

  /**
   * Records a human-handoff request and marks a still-active lead as `escalated` in the
   * same transaction, so CRM notifications never report a cancelled-yet-active lead.
   */
  createEscalation(input: CreateEscalationInput): EscalationRecord {
    const sessionId = assertNonEmptyString(input.sessionId, 'createEscalation.sessionId', MAX_SESSION_ID_LENGTH);
    const channel = assertEnumValue(input.channel, VALID_CHANNELS, 'createEscalation.channel');
    const reason = assertNonEmptyString(input.reason, 'createEscalation.reason', 2_000);
    const contact = optionalString(input.contact, 'createEscalation.contact', 256);
    const lang = typeof input.lang === 'string' && input.lang.trim() !== '' ? input.lang.trim().toLowerCase() : 'en';
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = toIso(nowMs, 'createEscalation.nowMs');
    const id = `esc_${randomUUID()}`;

    return this.tx('createEscalation', () => {
      this.requireSessionRow('createEscalation', sessionId);
      this.run(
        'createEscalation',
        'INSERT INTO escalations (id, session_id, channel, reason, contact, lang, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id,
        sessionId,
        channel,
        reason,
        contact,
        lang,
        nowIso,
      );
      this.run(
        'createEscalation',
        "UPDATE leads SET status = 'escalated', updated_at = ? WHERE session_id = ? AND status = 'active'",
        nowIso,
        sessionId,
      );
      this.run(
        'createEscalation',
        'UPDATE sessions SET updated_at = ?, last_active_at = ? WHERE session_id = ?',
        nowIso,
        nowIso,
        sessionId,
      );
      return this.requireEscalation('createEscalation', id);
    });
  }

  /** Counts escalations created for the session since 00:00 UTC of `nowMs`. */
  countDailyEscalations(sessionId: string, nowMs: number = Date.now()): number {
    const id = assertNonEmptyString(sessionId, 'countDailyEscalations.sessionId', MAX_SESSION_ID_LENGTH);
    const startOfDay = new Date(nowMs);
    const fromIso = new Date(
      Date.UTC(startOfDay.getUTCFullYear(), startOfDay.getUTCMonth(), startOfDay.getUTCDate()),
    ).toISOString();
    const row = this.queryOne(
      'countDailyEscalations',
      'SELECT COUNT(*) AS total FROM escalations WHERE session_id = ? AND created_at >= ?',
      id,
      fromIso,
    );
    return row ? Number(row.total) : 0;
  }

  /* ------------------------------- audit & settings ------------------------------- */

  addAuditLog(input: AddAuditLogInput): AuditLogRecord {
    const role = assertEnumValue(input.role, VALID_NOTIFICATION_ROLES, 'addAuditLog.role');
    const level = assertEnumValue(input.level, VALID_LEVELS, 'addAuditLog.level');
    const eventType = assertNonEmptyString(input.eventType, 'addAuditLog.eventType', 120);
    const message = assertNonEmptyString(input.message, 'addAuditLog.message', 4_000);
    const metaJson = serializeJson(input.meta ?? {}, 'audit_logs.meta', MAX_AUDIT_META_CHARS);
    const createdAt = parseTimestamp(input.createdAt, 'addAuditLog.createdAt');

    return this.tx('addAuditLog', () => {
      const result = this.run(
        'addAuditLog',
        'INSERT INTO audit_logs (role, level, event_type, message, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        role,
        level,
        eventType,
        message,
        metaJson,
        createdAt,
      );
      const row = this.queryOne('addAuditLog', 'SELECT * FROM audit_logs WHERE id = ?', result.lastInsertRowid);
      if (!row) {
        throw new StorageError('addAuditLog', 'inserted audit log row could not be read back', 'unexpected');
      }
      return this.mapAuditLog(row);
    });
  }

  /** Returns audit logs newest-first. */
  getAuditLogs(query: AuditLogQuery = {}): AuditLogRecord[] {
    const limit = query.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new StorageError('getAuditLogs.limit', 'limit must be an integer between 1 and 500', 'invalid_input');
    }

    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.role !== undefined) {
      conditions.push('role = ?');
      params.push(assertEnumValue(query.role, VALID_NOTIFICATION_ROLES, 'getAuditLogs.role'));
    }
    if (query.level !== undefined) {
      conditions.push('level = ?');
      params.push(assertEnumValue(query.level, VALID_LEVELS, 'getAuditLogs.level'));
    }
    if (query.eventType !== undefined) {
      conditions.push('event_type = ?');
      params.push(assertNonEmptyString(query.eventType, 'getAuditLogs.eventType', 120));
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    const rows = this.queryAll(
      'getAuditLogs',
      `SELECT * FROM audit_logs ${where} ORDER BY id DESC LIMIT ?`,
      ...params,
    );
    return rows.map((row) => this.mapAuditLog(row));
  }

  getSetting(key: string): string | null {
    const normalizedKey = assertNonEmptyString(key, 'getSetting.key', 200);
    const row = this.queryOne('getSetting', 'SELECT value FROM app_settings WHERE key = ?', normalizedKey);
    return row ? String(row.value) : null;
  }

  setSetting(key: string, value: string, nowMs: number = Date.now()): void {
    const normalizedKey = assertNonEmptyString(key, 'setSetting.key', 200);
    if (typeof value !== 'string') {
      throw new StorageError('setSetting.value', 'value must be a string', 'invalid_input');
    }
    const nowIso = toIso(nowMs, 'setSetting.nowMs');
    this.run(
      'setSetting',
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      normalizedKey,
      value,
      nowIso,
    );
  }

  deleteSetting(key: string): boolean {
    const normalizedKey = assertNonEmptyString(key, 'deleteSetting.key', 200);
    const result = this.run('deleteSetting', 'DELETE FROM app_settings WHERE key = ?', normalizedKey);
    return result.changes > 0;
  }

  /* ------------------------------- maintenance ------------------------------- */

  /**
   * Deletes sessions whose `last_active_at` is older than `olderThanMs`.
   * Messages, leads and escalations are removed by `ON DELETE CASCADE`.
   * Returns the number of removed sessions.
   */
  pruneInactiveSessions(olderThanMs: number, nowMs: number = Date.now()): number {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new StorageError('pruneInactiveSessions.olderThanMs', 'olderThanMs must be a non-negative number', 'invalid_input');
    }
    const cutoff = toIso(nowMs - olderThanMs, 'pruneInactiveSessions.cutoff');
    const result = this.run('pruneInactiveSessions', 'DELETE FROM sessions WHERE last_active_at < ?', cutoff);
    return result.changes;
  }

  /** Closes the database handle. Safe to call more than once. */
  close(): void {
    if (this.closed) return;
    try {
      this.db.close();
    } catch (error) {
      throw new StorageError('close', 'failed to close SQLite database', 'unexpected', error);
    } finally {
      this.closed = true;
    }
  }

  /* ------------------------------- internals ------------------------------- */

  private assertOpen(): void {
    if (this.closed) {
      throw new StorageError('connection', 'database is closed', 'closed');
    }
  }

  private tx<T>(operation: string, fn: () => T): T {
    this.assertOpen();
    const useSavepoint = this.transactionDepth > 0;
    const savepoint = useSavepoint ? `mia_sp_${this.transactionDepth}` : null;
    try {
      this.db.exec(useSavepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    } catch (error) {
      throw new StorageError(operation, 'failed to open a transaction', 'transaction', error);
    }

    this.transactionDepth += 1;
    try {
      const result = fn();
      this.transactionDepth -= 1;
      this.db.exec(useSavepoint ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      this.transactionDepth -= 1;
      try {
        this.db.exec(useSavepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      } catch (rollbackError) {
        throw new StorageError(
          operation,
          'transaction failed and rollback also failed',
          'transaction',
          new AggregateError([error, rollbackError], 'transaction and rollback failures'),
        );
      }
      if (error instanceof StorageError) throw error;
      throw new StorageError(operation, 'transaction failed', 'transaction', error);
    }
  }

  private queryOne(operation: string, sql: string, ...params: SQLInputValue[]): Row | undefined {
    this.assertOpen();
    try {
      return this.db.prepare(sql).get(...params) as Row | undefined;
    } catch (error) {
      throw new StorageError(operation, `query failed: ${sql}`, 'unexpected', error);
    }
  }

  private queryAll(operation: string, sql: string, ...params: SQLInputValue[]): Row[] {
    this.assertOpen();
    try {
      return this.db.prepare(sql).all(...params) as Row[];
    } catch (error) {
      throw new StorageError(operation, `query failed: ${sql}`, 'unexpected', error);
    }
  }

  private run(
    operation: string,
    sql: string,
    ...params: SQLInputValue[]
  ): { changes: number; lastInsertRowid: number } {
    this.assertOpen();
    try {
      const result = this.db.prepare(sql).run(...params);
      return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError(operation, `statement failed: ${sql}`, 'unexpected', error);
    }
  }

  private requireSessionRow(operation: string, sessionId: string): Row {
    const row = this.queryOne(operation, 'SELECT * FROM sessions WHERE session_id = ?', sessionId);
    if (!row) {
      throw new StorageError(operation, `session not found: ${sessionId}`, 'not_found');
    }
    return row;
  }

  private requireLead(operation: string, leadId: string): LeadRecord {
    const row = this.queryOne(operation, 'SELECT * FROM leads WHERE id = ?', leadId);
    if (!row) {
      throw new StorageError(operation, `lead not found: ${leadId}`, 'not_found');
    }
    return this.mapLead(row);
  }

  private requireEscalation(operation: string, escalationId: string): EscalationRecord {
    const row = this.queryOne(operation, 'SELECT * FROM escalations WHERE id = ?', escalationId);
    if (!row) {
      throw new StorageError(operation, `escalation not found: ${escalationId}`, 'not_found');
    }
    return this.mapEscalation(row);
  }

  private mapSession(row: Row): SessionRecord {
    const bannedUntil = row.banned_until === null ? null : String(row.banned_until);
    return {
      sessionId: String(row.session_id),
      channel: assertEnumValue(row.channel, VALID_CHANNELS, 'sessions.channel'),
      externalUserId: row.external_user_id === null ? null : String(row.external_user_id),
      lang: String(row.lang),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastActiveAt: String(row.last_active_at),
      dailyMsgCount: Number(row.daily_msg_count),
      dailyResetDate: String(row.daily_reset_date),
      spamStrikes: Number(row.spam_strikes),
      bannedUntil,
      meta: parseJsonObject(String(row.meta), 'sessions.meta'),
    };
  }

  private mapMessage(row: Row): ChatMessageRecord {
    const rawToolCalls = row.tool_calls === null ? null : String(row.tool_calls);
    const toolCalls = rawToolCalls === null ? undefined : parseJsonArray<ToolCallDescriptor>(rawToolCalls, 'messages.tool_calls');
    return {
      id: Number(row.id),
      sessionId: String(row.session_id),
      role: assertEnumValue(row.role, VALID_ROLES, 'messages.role'),
      content: String(row.content),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
      ...(row.tool_call_id === null ? {} : { toolCallId: String(row.tool_call_id) }),
      createdAt: String(row.created_at),
    };
  }

  private mapLead(row: Row): LeadRecord {
    const status = assertEnumValue(row.status, VALID_LEAD_STATUSES, 'leads.status');
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      channel: assertEnumValue(row.channel, VALID_CHANNELS, 'leads.channel'),
      status,
      name: String(row.name),
      phoneNormalized: String(row.phone_normalized),
      phoneRaw: String(row.phone_raw),
      requestSummary: String(row.request_summary),
      preferredTime: row.preferred_time === null ? null : String(row.preferred_time),
      comment: row.comment === null ? null : String(row.comment),
      lang: String(row.lang),
      extra: parseJsonObject(String(row.extra), 'leads.extra'),
      crmResults: parseJsonArray<SinkDispatchResult>(String(row.crm_results), 'leads.crmResults'),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapEscalation(row: Row): EscalationRecord {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      channel: assertEnumValue(row.channel, VALID_CHANNELS, 'escalations.channel'),
      reason: String(row.reason),
      contact: row.contact === null ? null : String(row.contact),
      lang: String(row.lang),
      createdAt: String(row.created_at),
    };
  }

  private mapAuditLog(row: Row): AuditLogRecord {
    return {
      id: Number(row.id),
      role: assertEnumValue(row.role, VALID_NOTIFICATION_ROLES, 'audit_logs.role'),
      level: assertEnumValue(row.level, VALID_LEVELS, 'audit_logs.level'),
      eventType: String(row.event_type),
      message: String(row.message),
      meta: parseJsonObject(String(row.meta), 'audit_logs.meta'),
      createdAt: String(row.created_at),
    };
  }
}

function optionalString(value: string | null | undefined, field: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new StorageError(field, `${field} must be a string, null or undefined`, 'invalid_input');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > maxLength) {
    throw new StorageError(field, `${field} exceeds the maximum length of ${maxLength} characters`, 'invalid_input');
  }
  return trimmed;
}

function serializeJsonArray(value: unknown[], field: string): string {
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new StorageError(field, `${field} is not JSON-serialisable`, 'invalid_input', error);
  }
  if (json.length > MAX_META_JSON_CHARS) {
    throw new StorageError(field, `${field} exceeds the maximum serialised size of ${MAX_META_JSON_CHARS} characters`, 'invalid_input');
  }
  return json;
}
