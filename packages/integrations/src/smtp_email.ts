/**
 * SMTP email sink via nodemailer.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: email notifications piped raw user text into an HTML body and sent everything to
 *    one inbox, mixing owner leads with technical admin errors.
 * 2. Integration: dispatcher fan-out; `sendLeadEvent` → owner recipients, `sendSystemAlert` →
 *    owner/admin recipients by role; Studio "Test Connection" via `verify()`.
 * 3. Weaknesses: HTML injection in client names, no STARTTLS/TLS config, no timeouts, real SMTP
 *    servers made unit tests impossible.
 * 4. Design: injectable `transportFactory` (nodemailer by default), strict owner/admin recipient
 *    split, every dynamic field HTML-escaped, plain-text alternative for clients, shared
 *    `escapeHTML` helper (same security invariant as Telegram), explicit error results.
 * 5. Extras: lazy transport creation, TLS/STARTTLS options, connection/socket timeouts, message-id
 *    as externalId, and no swallowed send errors.
 */

import nodemailer from 'nodemailer';
import { t } from '@mia/core';
import type { LeadSink } from './types.js';
import type {
  LeadSinkEvent,
  SinkConnectionTestResult,
  SinkDispatchResult,
  SmtpEmailConfig,
  SystemAlertEvent,
} from './types.js';
import { errorMessage, truncateText } from './retry.js';
import { escapeHTML } from './telegram_notify.js';

const SINK_ID = 'smtp';
const SINK_NAME = 'Email';
const DEFAULT_TIMEOUT_MS = 10_000;

export interface SmtpMailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface SmtpSendResult {
  messageId?: string;
  [key: string]: unknown;
}

/** Minimal structural transport used by the sink; keeps unit tests free of real SMTP. */
export interface SmtpTransportLike {
  sendMail(mail: SmtpMailMessage): Promise<SmtpSendResult>;
  verify(): Promise<boolean>;
}

export type SmtpTransportFactory = (config: SmtpEmailConfig) => SmtpTransportLike;

export interface SmtpEmailSinkOptions {
  transportFactory?: SmtpTransportFactory;
}

function defaultTransportFactory(config: SmtpEmailConfig): SmtpTransportLike {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure ?? config.port === 465,
    requireTLS: config.requireTls ?? false,
    ...(config.user && config.pass ? { auth: { user: config.user, pass: config.pass } } : {}),
    connectionTimeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    greetingTimeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    socketTimeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  return transport as unknown as SmtpTransportLike;
}

function uniqueEmails(recipients: readonly string[]): string[] {
  return [
    ...new Set(
      recipients
        .map((recipient) => recipient.trim())
        .filter((recipient) => recipient !== '' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(recipient)),
    ),
  ];
}

function truncate(value: string, max: number): string {
  return truncateText(value, max);
}

/** Strips CR/LF so a user-supplied name cannot inject SMTP headers. */
function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/gu, ' ').trim();
}

export class SmtpEmailSink implements LeadSink {
  readonly id = SINK_ID;
  readonly name = SINK_NAME;

  private readonly transportFactory: SmtpTransportFactory;
  private transport: SmtpTransportLike | null = null;

  constructor(
    private readonly config: SmtpEmailConfig,
    options: SmtpEmailSinkOptions = {},
  ) {
    this.transportFactory = options.transportFactory ?? defaultTransportFactory;
  }

  isEnabled(): boolean {
    return (
      this.config.enabled === true &&
      typeof this.config.host === 'string' &&
      this.config.host.trim() !== '' &&
      typeof this.config.from === 'string' &&
      this.config.from.trim() !== '' &&
      (this.ownerRecipients().length > 0 || this.adminRecipients().length > 0)
    );
  }

  /** Lead events go exclusively to owner recipients. */
  async sendLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'SMTP sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    const recipients = this.ownerRecipients();
    if (recipients.length === 0) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'No owner email recipients configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    try {
      const mail = this.buildLeadMail(event, recipients);
      const info = await this.getTransport().sendMail(mail);
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: true,
        ...(typeof info.messageId === 'string' && info.messageId !== '' ? { externalId: info.messageId } : {}),
        attempts: 1,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: errorMessage(error),
        attempts: 1,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  async sendSystemAlert(alert: SystemAlertEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'SMTP sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    const recipients = alert.role === 'admin' ? this.adminRecipients() : this.ownerRecipients();
    if (recipients.length === 0) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: `No ${alert.role} email recipients configured`,
        attempts: 0,
        durationMs: 0,
      };
    }

    try {
      const meta = alert.meta ? `\n\n${truncate(JSON.stringify(alert.meta, null, 2), 2_000)}` : '';
      const subject = truncate(sanitizeHeader(`[MIA][${alert.level.toUpperCase()}] ${alert.code}`), 150);
      const plain = `[${alert.level.toUpperCase()}] ${alert.source} / ${alert.code}\n\n${alert.message}${meta}`;
      const html = `
        <h2 style="font-family:sans-serif">MIA ${escapeHTML(alert.level.toUpperCase())} alert</h2>
        <p style="font-family:sans-serif"><strong>${escapeHTML(alert.code)}</strong> · ${escapeHTML(alert.source)}</p>
        <p style="font-family:sans-serif;white-space:pre-wrap">${escapeHTML(alert.message)}</p>
        ${alert.meta ? `<pre style="font-family:monospace;background:#f6f6f6;padding:12px">${escapeHTML(truncate(JSON.stringify(alert.meta, null, 2), 2_000))}</pre>` : ''}
      `.trim();

      const info = await this.getTransport().sendMail({
        from: this.config.from,
        to: recipients.join(', '),
        subject,
        text: plain,
        html,
      });
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: true,
        ...(typeof info.messageId === 'string' && info.messageId !== '' ? { externalId: info.messageId } : {}),
        attempts: 1,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: errorMessage(error),
        attempts: 1,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  async testConnection(): Promise<SinkConnectionTestResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return { sinkId: SINK_ID, ok: false, message: 'SMTP sink is disabled or not configured', latencyMs: 0 };
    }
    try {
      const verified = await this.getTransport().verify();
      return {
        sinkId: SINK_ID,
        ok: verified !== false,
        message: verified !== false ? 'SMTP connection verified' : 'SMTP server rejected verification',
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      return { sinkId: SINK_ID, ok: false, message: errorMessage(error), latencyMs: Date.now() - startedAt };
    }
  }

  private ownerRecipients(): string[] {
    return uniqueEmails(this.config.ownerRecipients ?? []);
  }

  private adminRecipients(): string[] {
    return uniqueEmails(this.config.adminRecipients ?? []);
  }

  private getTransport(): SmtpTransportLike {
    if (this.transport === null) {
      this.transport = this.transportFactory(this.config);
    }
    return this.transport;
  }

  private buildLeadMail(event: LeadSinkEvent, recipients: readonly string[]): SmtpMailMessage {
    const lead = event.lead;
    const escalation = event.escalation;
    const subjectCore =
      event.eventType === 'lead_created'
        ? `New request from ${lead?.name ?? 'client'}`
        : event.eventType === 'lead_cancelled'
          ? `Request cancelled: ${lead?.name ?? 'client'}`
          : `Human escalation: ${escalation?.reason ?? 'requested'}`;
    const subject = truncate(sanitizeHeader(`[MIA] ${subjectCore}`), 150);

    const summaryLines: string[] = [];
    if (event.eventType === 'lead_created' && lead) {
      summaryLines.push(
        t(event.lang, 'notify.lead_created', {
          name: lead.name,
          phone: lead.phoneNormalized,
          summary: lead.requestSummary,
        }),
        `Status: ${lead.status}`,
        `Lead ID: ${lead.id}`,
      );
      if (lead.preferredTime) summaryLines.push(`Preferred time: ${lead.preferredTime}`);
      if (lead.comment) summaryLines.push(`Comment: ${lead.comment}`);
    } else if (event.eventType === 'lead_cancelled' && lead) {
      summaryLines.push(
        t(event.lang, 'notify.lead_cancelled', { name: lead.name, phone: lead.phoneNormalized }),
        `Lead ID: ${lead.id}`,
      );
    } else {
      summaryLines.push(
        t(event.lang, 'notify.escalation', {
          reason: escalation?.reason ?? '',
          contact: escalation?.contact ?? '—',
        }),
        ...(escalation ? [`Escalation ID: ${escalation.id}`] : []),
      );
    }
    summaryLines.push(`Channel: ${event.channel} · Language: ${event.lang}`, `At: ${event.timestamp}`);

    const plain = summaryLines.join('\n');
    const html = `
      <div style="font-family:sans-serif;max-width:640px">
        <h2>${escapeHTML(subjectCore)}</h2>
        ${summaryLines
          .map((line) => `<p style="margin:4px 0;white-space:pre-wrap">${escapeHTML(line)}</p>`)
          .join('\n')}
      </div>
    `.trim();

    return {
      from: this.config.from,
      to: recipients.join(', '),
      subject,
      text: plain,
      html,
    };
  }
}
