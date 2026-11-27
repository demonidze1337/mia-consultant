/**
 * Telegram notification sink with strict owner/admin routing.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: one chat id for everything; a `<` in a client name broke `parse_mode: 'HTML'`, and
 *    technical errors leaked to the owner while lead notifications sometimes reached admins.
 * 2. Integration: dispatcher fan-out; `LeadSinkEvent` → owner chat(s), `SystemAlertEvent` → role
 *    routing; i18n templates keep the message in the client's language.
 * 3. Weaknesses: no escaping, no role separation, no retries/timeouts, no connection test.
 * 4. Design: every dynamic value is HTML-escaped before sending with `parse_mode: 'HTML'`; lead
 *    events go ONLY to `ownerChatIds`; alerts go to owner or admin lists strictly by `alert.role`.
 * 5. Extras: multi-chat fan-out with isolated failures, message-id aggregation, `getMe` probe, and
 *    shared retry/timeout behaviour.
 */

import { t } from '@mia/core';
import type { LeadSink } from './types.js';
import type {
  LeadSinkEvent,
  NotificationRole,
  SinkConnectionTestResult,
  SinkDispatchResult,
  SystemAlertEvent,
  TelegramNotifyConfig,
} from './types.js';
import {
  assertResponseOk,
  errorAttempts,
  errorMessage,
  fetchWithRetry,
  readResponseBody,
} from './retry.js';

const SINK_ID = 'telegram';
const SINK_NAME = 'Telegram';
const DEFAULT_API_BASE = 'https://api.telegram.org';

interface TelegramResponse<T> {
  ok?: boolean;
  result?: T;
  description?: string;
}

/** Escapes every character that has meaning in Telegram's HTML parse mode. */
export function escapeHTML(value: string): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter((id) => id !== ''))];
}

/**
 * Telegram caps messages at 4096 chars. Truncate escaped HTML on a safe boundary so we never emit
 * an unclosed entity (`&amp`) or tag (`<b`).
 */
function fitHtml(text: string, max = 4_000): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const lastAmp = cut.lastIndexOf('&');
  const lastSemi = cut.lastIndexOf(';');
  if (lastAmp > lastSemi) cut = cut.slice(0, lastAmp);
  const lastLt = cut.lastIndexOf('<');
  const lastGt = cut.lastIndexOf('>');
  if (lastLt > lastGt) cut = cut.slice(0, lastLt);
  return `${cut.trimEnd()}…`;
}

export class TelegramNotifySink implements LeadSink {
  readonly id = SINK_ID;
  readonly name = SINK_NAME;

  constructor(private readonly config: TelegramNotifyConfig) {}

  isEnabled(): boolean {
    return (
      this.config.enabled === true &&
      typeof this.config.botToken === 'string' &&
      this.config.botToken.trim() !== '' &&
      (this.ownerChatIds().length > 0 || this.adminChatIds().length > 0)
    );
  }

  /** Lead lifecycle notifications are owner-only by contract. */
  async sendLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'Telegram sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    const chatIds = this.ownerChatIds();
    if (chatIds.length === 0) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'No owner chat ids configured for lead notifications',
        attempts: 0,
        durationMs: 0,
      };
    }

    return this.sendToChats(chatIds, fitHtml(escapeHTML(this.renderLeadEvent(event))), startedAt);
  }

  async sendSystemAlert(alert: SystemAlertEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'Telegram sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    const role: NotificationRole = alert.role === 'admin' ? 'admin' : 'owner';
    const chatIds = role === 'admin' ? this.adminChatIds() : this.ownerChatIds();
    if (chatIds.length === 0) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: `No ${role} chat ids configured for system alerts`,
        attempts: 0,
        durationMs: 0,
      };
    }

    const meta = alert.meta ? `\n${JSON.stringify(alert.meta).slice(0, 500)}` : '';
    const text = fitHtml(
      escapeHTML(`[${alert.level.toUpperCase()}] ${alert.source} / ${alert.code}\n${alert.message}${meta}`),
    );
    return this.sendToChats(chatIds, text, startedAt);
  }

  async testConnection(): Promise<SinkConnectionTestResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return { sinkId: SINK_ID, ok: false, message: 'Telegram sink is disabled or not configured', latencyMs: 0 };
    }

    const url = `${this.apiBase()}/bot${this.config.botToken.trim()}/getMe`;
    try {
      const { response } = await fetchWithRetry(
        url,
        { method: 'GET', headers: { Accept: 'application/json' } },
        {
          maxRetries: this.config.maxRetries,
          baseDelayMs: this.config.baseDelayMs,
          timeoutMs: this.config.timeoutMs,
          fetchFn: this.config.fetchFn,
        },
      );
      if (!response.ok) {
        return {
          sinkId: SINK_ID,
          ok: false,
          message: `HTTP ${response.status}: ${await readResponseBody(response)}`,
          latencyMs: Date.now() - startedAt,
        };
      }

      let payload: TelegramResponse<{ username?: string; first_name?: string }>;
      try {
        payload = (await response.json()) as TelegramResponse<{ username?: string; first_name?: string }>;
      } catch (error) {
        return {
          sinkId: SINK_ID,
          ok: false,
          message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (payload.ok !== true) {
        return {
          sinkId: SINK_ID,
          ok: false,
          message: payload.description ?? 'Telegram rejected the bot token',
          latencyMs: Date.now() - startedAt,
        };
      }

      const name = payload.result?.username ?? payload.result?.first_name ?? '';
      return {
        sinkId: SINK_ID,
        ok: true,
        message: name !== '' ? `Connected as @${name.replace(/^@/u, '')}` : 'Connected',
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      return { sinkId: SINK_ID, ok: false, message: errorMessage(error), latencyMs: Date.now() - startedAt };
    }
  }

  private ownerChatIds(): string[] {
    return uniqueIds(this.config.ownerChatIds ?? []);
  }

  private adminChatIds(): string[] {
    return uniqueIds(this.config.adminChatIds ?? []);
  }

  private apiBase(): string {
    return (this.config.apiBaseUrl ?? DEFAULT_API_BASE).trim().replace(/\/+$/u, '') || DEFAULT_API_BASE;
  }

  private renderLeadEvent(event: LeadSinkEvent): string {
    if (event.eventType === 'lead_created') {
      const lead = event.lead;
      const lines = [
        t(event.lang, 'notify.lead_created', {
          name: lead?.name ?? '',
          phone: lead?.phoneNormalized ?? '',
          summary: lead?.requestSummary ?? '',
        }),
      ];
      if (lead?.preferredTime) lines.push(`⏰ ${lead.preferredTime}`);
      if (lead?.comment) lines.push(`📝 ${lead.comment}`);
      if (lead) lines.push(`#${lead.id} · ${event.channel}`);
      return lines.join('\n');
    }

    if (event.eventType === 'lead_cancelled') {
      const lead = event.lead;
      return [
        t(event.lang, 'notify.lead_cancelled', {
          name: lead?.name ?? '',
          phone: lead?.phoneNormalized ?? '',
        }),
        ...(lead ? [`#${lead.id} · ${event.channel}`] : []),
      ].join('\n');
    }

    const escalation = event.escalation;
    return [
      t(event.lang, 'notify.escalation', {
        reason: escalation?.reason ?? '',
        contact: escalation?.contact ?? '—',
      }),
      ...(escalation ? [`#${escalation.id} · ${event.channel}`] : []),
    ].join('\n');
  }

  private async sendToChats(chatIds: readonly string[], text: string, startedAt: number): Promise<SinkDispatchResult> {
    const url = `${this.apiBase()}/bot${this.config.botToken.trim()}/sendMessage`;

    const outcomes = await Promise.all(
      chatIds.map(async (chatId) => {
        try {
          const { response, attempts } = await fetchWithRetry(
            url,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({
                chat_id: chatId,
                text,
                parse_mode: 'HTML',
                disable_web_page_preview: true,
              }),
            },
            {
              maxRetries: this.config.maxRetries,
              baseDelayMs: this.config.baseDelayMs,
              timeoutMs: this.config.timeoutMs,
              fetchFn: this.config.fetchFn,
            },
          );
          await assertResponseOk(response, url, 'Telegram');

          let payload: TelegramResponse<{ message_id?: number }>;
          try {
            payload = (await response.json()) as TelegramResponse<{ message_id?: number }>;
          } catch (error) {
            throw new Error(`Telegram returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (payload.ok !== true) {
            throw new Error(`Telegram error: ${payload.description ?? 'unknown error'}`);
          }
          return {
            ok: true as const,
            messageId: payload.result?.message_id !== undefined ? String(payload.result.message_id) : undefined,
            attempts,
          };
        } catch (error) {
          return {
            ok: false as const,
            error: `${chatId}: ${errorMessage(error)}`,
            attempts: errorAttempts(error, 1),
          };
        }
      }),
    );

    const successes = outcomes.filter((outcome) => outcome.ok);
    const failures = outcomes.filter((outcome) => !outcome.ok);
    const messageIds = successes
      .map((outcome) => (outcome.ok ? outcome.messageId : undefined))
      .filter((id): id is string => id !== undefined);
    const maxAttempts = Math.max(1, ...outcomes.map((outcome) => outcome.attempts));

    return {
      sinkId: SINK_ID,
      sinkName: SINK_NAME,
      ok: failures.length === 0 && successes.length > 0,
      ...(messageIds.length > 0 ? { externalId: messageIds.join(',') } : {}),
      ...(failures.length > 0
        ? { error: failures.map((failure) => (failure.ok ? '' : failure.error)).join('; ') }
        : {}),
      attempts: maxAttempts,
      durationMs: Date.now() - startedAt,
    };
  }
}
