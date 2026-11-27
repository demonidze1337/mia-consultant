/**
 * Bitrix24 incoming-webhook sink.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: raw `curl` to `crm.lead.add` with no retry, no timeline note, and no handling of
 *    Bitrix's "HTTP 200 + {error}" responses — failures looked successful.
 * 2. Integration: dispatcher fan-out; external lead ids from `lead.crmResults` are reused for
 *    cancellation/escalation timeline comments.
 * 3. Weaknesses: silent provider errors, no timeout, no cancellation path, duplicate leads on
 *    escalation after a lead already exists.
 * 4. Design: one `crm.lead.add.json` call for leads/escalations, `crm.timeline.comment.add.json`
 *    for cancellations/escalations of existing leads, explicit `{error}` detection, shared retry.
 * 5. Extras: assigned-by/source configuration, formatted multi-line comments, `/profile.json`
 *    connection probe with the portal user name.
 */

import type { LeadSink } from './types.js';
import type {
  Bitrix24Config,
  LeadSinkEvent,
  SinkConnectionTestResult,
  SinkDispatchResult,
} from './types.js';
import {
  assertResponseOk,
  errorAttempts,
  errorMessage,
  fetchWithRetry,
  findSinkExternalId,
  readResponseBody,
  truncateText,
} from './retry.js';

const SINK_ID = 'bitrix24';
const SINK_NAME = 'Bitrix24';

interface BitrixResponse<T> {
  result?: T;
  error?: string;
  error_description?: string;
}

function requireBitrixId(externalId: string): number {
  const id = Number(externalId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Bitrix24 lead id is not numeric: ${externalId}`);
  }
  return id;
}

export class Bitrix24Sink implements LeadSink {
  readonly id = SINK_ID;
  readonly name = SINK_NAME;

  constructor(private readonly config: Bitrix24Config) {}

  isEnabled(): boolean {
    return (
      this.config.enabled === true &&
      typeof this.config.webhookUrl === 'string' &&
      this.config.webhookUrl.trim() !== ''
    );
  }

  async sendLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'Bitrix24 sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    let attemptsUsed = 0;
    const call = async <T>(path: string, payload: unknown): Promise<T> => {
      const url = `${this.baseUrl()}/${path.replace(/^\/+/u, '')}`;
      const { response, attempts } = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload),
        },
        {
          maxRetries: this.config.maxRetries,
          baseDelayMs: this.config.baseDelayMs,
          timeoutMs: this.config.timeoutMs,
          fetchFn: this.config.fetchFn,
        },
      );
      attemptsUsed += attempts;
      await assertResponseOk(response, url, 'Bitrix24');

      let parsed: BitrixResponse<T>;
      try {
        parsed = (await response.json()) as BitrixResponse<T>;
      } catch (error) {
        throw new Error(`Bitrix24 returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (parsed.error) {
        throw new Error(`Bitrix24 error: ${parsed.error_description ?? parsed.error}`);
      }
      return parsed.result as T;
    };

    try {
      let externalId: string | null = null;
      const existingLeadId = findSinkExternalId(event, SINK_ID);

      if (event.eventType === 'lead_cancelled') {
        if (existingLeadId === null) {
          throw new Error('No Bitrix24 lead id available for cancellation (lead was never dispatched)');
        }
        await call('crm.timeline.comment.add.json', {
          fields: {
            ENTITY_ID: requireBitrixId(existingLeadId),
            ENTITY_TYPE: 'lead',
            COMMENT: `MIA: request cancelled by the client at ${event.timestamp} (session ${event.sessionId}).`,
          },
        });
        externalId = existingLeadId;
      } else if (event.eventType === 'escalation_requested' && existingLeadId !== null) {
        await call('crm.timeline.comment.add.json', {
          fields: {
            ENTITY_ID: requireBitrixId(existingLeadId),
            ENTITY_TYPE: 'lead',
            COMMENT: this.escalationComment(event),
          },
        });
        externalId = existingLeadId;
      } else {
        const result = await call<number | string>('crm.lead.add.json', {
          fields: this.leadFields(event),
          params: { REGISTER_SONET_EVENT: 'Y' },
        });
        if (result === undefined || result === null || String(result).trim() === '') {
          throw new Error('Bitrix24 response did not include a lead id');
        }
        externalId = String(result);
        if (event.eventType === 'escalation_requested') {
          await call('crm.timeline.comment.add.json', {
            fields: {
              ENTITY_ID: requireBitrixId(externalId),
              ENTITY_TYPE: 'lead',
              COMMENT: this.escalationComment(event),
            },
          });
        }
      }

      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: true,
        ...(externalId !== null ? { externalId } : {}),
        attempts: Math.max(1, attemptsUsed),
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: errorMessage(error),
        attempts: errorAttempts(error, attemptsUsed),
        durationMs: Date.now() - startedAt,
      };
    }
  }

  async testConnection(): Promise<SinkConnectionTestResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return { sinkId: SINK_ID, ok: false, message: 'Bitrix24 sink is disabled or not configured', latencyMs: 0 };
    }

    const url = `${this.baseUrl()}/profile.json`;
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

      let payload: BitrixResponse<{ NAME?: string; LAST_NAME?: string; ID?: string }>;
      try {
        payload = (await response.json()) as BitrixResponse<{ NAME?: string; LAST_NAME?: string; ID?: string }>;
      } catch (error) {
        return {
          sinkId: SINK_ID,
          ok: false,
          message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (payload.error) {
        return {
          sinkId: SINK_ID,
          ok: false,
          message: payload.error_description ?? payload.error,
          latencyMs: Date.now() - startedAt,
        };
      }

      const name = [payload.result?.NAME, payload.result?.LAST_NAME].filter(Boolean).join(' ').trim();
      return {
        sinkId: SINK_ID,
        ok: true,
        message: name !== '' ? `Connected as ${name}` : 'Connected',
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        sinkId: SINK_ID,
        ok: false,
        message: errorMessage(error),
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  private baseUrl(): string {
    return this.config.webhookUrl.trim().replace(/\/+$/u, '');
  }

  private leadFields(event: LeadSinkEvent): Record<string, unknown> {
    const lead = event.lead;
    const escalation = event.escalation;

    const title =
      lead !== undefined
        ? truncateText(`Website request: ${lead.requestSummary}`, 150)
        : truncateText(`Escalation: ${escalation?.reason ?? 'human handoff'}`, 150);

    const comments =
      lead !== undefined
        ? [
            `Request: ${lead.requestSummary}`,
            lead.preferredTime ? `Preferred time: ${lead.preferredTime}` : null,
            lead.comment ? `Comment: ${lead.comment}` : null,
            `Channel: ${event.channel} | Language: ${event.lang}`,
            `Session: ${event.sessionId} | MIA lead: ${lead.id}`,
          ]
            .filter((line): line is string => line !== null)
            .join('\n')
        : this.escalationComment(event);

    const fields: Record<string, unknown> = {
      TITLE: title,
      NAME: lead?.name ?? escalation?.contact ?? 'Website visitor',
      COMMENTS: comments,
      ...(lead ? { PHONE: [{ VALUE: lead.phoneNormalized, VALUE_TYPE: 'WORK' }] } : {}),
      ...(this.config.assignedById !== undefined ? { ASSIGNED_BY_ID: this.config.assignedById } : {}),
      ...(this.config.sourceId !== undefined ? { SOURCE_ID: this.config.sourceId } : {}),
    };
    return fields;
  }

  private escalationComment(event: LeadSinkEvent): string {
    return [
      'MIA: human escalation requested',
      `Reason: ${event.escalation?.reason ?? 'not specified'}`,
      `Contact: ${event.escalation?.contact ?? 'not provided'}`,
      `Channel: ${event.channel} | Language: ${event.lang}`,
      `Session: ${event.sessionId}`,
      `At: ${event.timestamp}`,
    ].join('\n');
  }
}
