/**
 * amoCRM API v4 sink.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: a single un-retried POST to `/api/v4/leads` without a contact/note; any 5xx lost the
 *    lead silently and the client still saw a confirmation before the CRM write.
 * 2. Integration: `LeadSinkDispatcher` fans `LeadSinkEvent`s out to this sink; results (with external
 *    ids) are persisted on the lead and reused for later cancellation/escalation notes.
 * 3. Weaknesses: no contact linking, no notes for managers, no cancellation handling, no timeouts.
 * 4. Design: one `leads/complex` call creates lead + contact atomically, a manager note follows;
 *    cancellations/escalations append notes to the existing external lead id; shared retry helper
 *    with bounded attempts and explicit provider error bodies.
 * 5. Extras: pipeline/status configuration, phone/contact extraction from conversations, safe id
 *    encoding, and a real `/account` connection probe for the Studio.
 */

import type { LeadSink } from './types.js';
import type {
  AmoCrmConfig,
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

const SINK_ID = 'amocrm';
const SINK_NAME = 'amoCRM';

interface AmoCrmLeadResponse {
  _embedded?: { leads?: Array<{ id?: number }> };
}

function resolveBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '');
  if (/^https?:\/\//iu.test(trimmed)) return trimmed;
  return trimmed.includes('.') ? `https://${trimmed}` : `https://${trimmed}.amocrm.ru`;
}

function looksLikePhone(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[+\d][\d\s().-]{6,}$/u.test(value.trim());
}

export class AmoCrmSink implements LeadSink {
  readonly id = SINK_ID;
  readonly name = SINK_NAME;

  constructor(private readonly config: AmoCrmConfig) {}

  isEnabled(): boolean {
    return (
      this.config.enabled === true &&
      typeof this.config.subdomainOrUrl === 'string' &&
      this.config.subdomainOrUrl.trim() !== '' &&
      typeof this.config.accessToken === 'string' &&
      this.config.accessToken.trim() !== ''
    );
  }

  async sendLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'amoCRM sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    let attemptsUsed = 0;
    const send = async (path: string, payload: unknown): Promise<Response> => {
      const url = `${this.baseUrl()}${path}`;
      const { response, attempts } = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: this.headers(),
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
      await assertResponseOk(response, url, 'amoCRM');
      return response;
    };

    try {
      let leadId: string | null = null;

      if (event.eventType === 'lead_created') {
        leadId = await this.createComplexLead(event, send);
        await this.addNote(leadId, this.leadCreatedNote(event), send);
      } else if (event.eventType === 'lead_cancelled') {
        leadId = findSinkExternalId(event, SINK_ID);
        if (leadId === null) {
          throw new Error('No amoCRM lead id available for cancellation (lead was never dispatched)');
        }
        await this.addNote(
          leadId,
          `MIA: request cancelled by the client at ${event.timestamp} (session ${event.sessionId}).`,
          send,
        );
      } else {
        const existingLeadId = findSinkExternalId(event, SINK_ID);
        if (existingLeadId !== null) {
          await this.addNote(
            existingLeadId,
            `MIA: human escalation requested at ${event.timestamp}. Reason: ${event.escalation?.reason ?? 'not specified'}. Contact: ${event.escalation?.contact ?? 'not provided'}.`,
            send,
          );
          leadId = existingLeadId;
        } else {
          leadId = await this.createComplexLead(event, send);
          await this.addNote(leadId, this.escalationNote(event), send);
        }
      }

      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: true,
        ...(leadId !== null ? { externalId: leadId } : {}),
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
      return { sinkId: SINK_ID, ok: false, message: 'amoCRM sink is disabled or not configured', latencyMs: 0 };
    }

    const url = `${this.baseUrl()}/api/v4/account`;
    try {
      const { response } = await fetchWithRetry(
        url,
        { method: 'GET', headers: this.headers() },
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
      let accountName = '';
      try {
        const payload = (await response.json()) as { name?: string; subdomain?: string };
        accountName = payload.name ?? payload.subdomain ?? '';
      } catch {
        accountName = '';
      }
      return {
        sinkId: SINK_ID,
        ok: true,
        message: accountName !== '' ? `Connected to ${accountName}` : 'Connected',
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
    return resolveBaseUrl(this.config.subdomainOrUrl);
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.accessToken.trim()}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  private async createComplexLead(
    event: LeadSinkEvent,
    send: (path: string, payload: unknown) => Promise<Response>,
  ): Promise<string> {
    const lead = event.lead;
    const escalation = event.escalation;
    const phone = lead?.phoneNormalized ?? (looksLikePhone(escalation?.contact) ? escalation.contact : null);

    const contact: Record<string, unknown> = {
      name: lead?.name ?? escalation?.contact ?? 'Website visitor',
    };
    if (phone) {
      contact['custom_fields_values'] = [
        { field_code: 'PHONE', values: [{ value: phone, enum_code: 'WORK' }] },
      ];
    }

    const name =
      lead !== undefined
        ? truncateText(`Website request: ${lead.requestSummary}`, 150)
        : truncateText(`Escalation: ${escalation?.reason ?? 'human handoff'}`, 150);

    const payload = [
      {
        name,
        ...(this.config.pipelineId !== undefined ? { pipeline_id: this.config.pipelineId } : {}),
        ...(this.config.statusId !== undefined ? { status_id: this.config.statusId } : {}),
        _embedded: { contacts: [contact] },
      },
    ];

    const response = await send('/api/v4/leads/complex', payload);
    let parsed: AmoCrmLeadResponse;
    try {
      parsed = (await response.json()) as AmoCrmLeadResponse;
    } catch (error) {
      throw new Error(`amoCRM returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }

    const id = parsed._embedded?.leads?.[0]?.id;
    if (typeof id !== 'number' || !Number.isFinite(id)) {
      throw new Error('amoCRM response did not include a lead id');
    }
    return String(id);
  }

  private async addNote(
    leadId: string,
    text: string,
    send: (path: string, payload: unknown) => Promise<Response>,
  ): Promise<void> {
    const response = await send(`/api/v4/leads/${encodeURIComponent(leadId)}/notes`, [
      { note_type: 'common', params: { text } },
    ]);
    // Drain the response so the keep-alive socket is released.
    try {
      await response.arrayBuffer();
    } catch {
      // Body already consumed/closed; nothing to release.
    }
  }

  private leadCreatedNote(event: LeadSinkEvent): string {
    const lead = event.lead;
    if (!lead) return `MIA: new ${event.eventType} event at ${event.timestamp}.`;
    return [
      'MIA: new request',
      `Name: ${lead.name}`,
      `Phone: ${lead.phoneNormalized}`,
      `Request: ${lead.requestSummary}`,
      lead.preferredTime ? `Preferred time: ${lead.preferredTime}` : null,
      lead.comment ? `Comment: ${lead.comment}` : null,
      `Channel: ${event.channel} | Language: ${event.lang}`,
      `Session: ${event.sessionId} | Lead: ${lead.id}`,
    ]
      .filter((line): line is string => line !== null)
      .join('\n');
  }

  private escalationNote(event: LeadSinkEvent): string {
    return [
      'MIA: human escalation requested',
      `Reason: ${event.escalation?.reason ?? 'not specified'}`,
      `Contact: ${event.escalation?.contact ?? 'not provided'}`,
      `Channel: ${event.channel} | Language: ${event.lang}`,
      `Session: ${event.sessionId}`,
    ].join('\n');
  }
}
