/**
 * Lead sink dispatcher.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: sinks were called in sequence and a single thrown error aborted the rest, so one
 *    broken CRM blocked Telegram and Sheets; technical alert roles were mixed.
 * 2. Integration: `tools.ts` (`submit_lead`/`cancel_lead`/`escalate_to_human`) passes
 *    `onLeadEvent` to the dispatcher; server startup builds sinks from `.env`/`app_settings`;
 *    Studio calls `testConnection(sinkId)` / `testAllConnections()`.
 * 3. Weaknesses: fail-fast fan-out, no per-sink isolation, no reason strings, no disabled filtering.
 * 4. Design: `Promise.allSettled` over enabled sinks, rejected promises converted into structured
 *    `SinkDispatchResult`s, alerts only to sinks that implement `sendSystemAlert` (role routing is
 *    then enforced inside Telegram/Email), and configuration factory for the server.
 * 5. Extras: unknown-sink diagnostics, disabled-sink results for the Studio, and injectable SMTP
 *    transport for tests.
 */

import type { LeadSink } from './types.js';
import type {
  IntegrationsConfig,
  LeadSinkEvent,
  SinkConnectionTestResult,
  SinkDispatchResult,
  SystemAlertEvent,
} from './types.js';
import { AmoCrmSink } from './amocrm.js';
import { Bitrix24Sink } from './bitrix24.js';
import { GoogleSheetsSink } from './sheets.js';
import { TelegramNotifySink } from './telegram_notify.js';
import { SmtpEmailSink, type SmtpTransportFactory } from './smtp_email.js';
import { WebhookSink } from './webhook.js';
import { errorMessage } from './retry.js';

export interface IntegrationsDispatcherOptions {
  /** Inject a fake nodemailer transport in unit tests. */
  transportFactory?: SmtpTransportFactory;
}

function rejectedResult(sink: LeadSink, error: unknown, startedAt: number): SinkDispatchResult {
  return {
    sinkId: sink.id,
    sinkName: sink.name,
    ok: false,
    error: errorMessage(error),
    attempts: 1,
    durationMs: Date.now() - startedAt,
  };
}

export class LeadSinkDispatcher {
  private readonly sinks: LeadSink[];
  private readonly byId: Map<string, LeadSink>;

  constructor(sinks: readonly LeadSink[]) {
    this.sinks = [...sinks];
    this.byId = new Map(this.sinks.map((sink) => [sink.id, sink]));
  }

  getSinks(): readonly LeadSink[] {
    return this.sinks;
  }

  getSink(sinkId: string): LeadSink | undefined {
    return this.byId.get(sinkId);
  }

  /** Fans a lead lifecycle event out to every enabled sink; never rejects. */
  async dispatchLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult[]> {
    const startedAt = Date.now();
    const enabled = this.sinks.filter((sink) => {
      try {
        return sink.isEnabled();
      } catch {
        return false;
      }
    });

    const settled = await Promise.allSettled(
      enabled.map((sink) => Promise.resolve().then(() => sink.sendLeadEvent(event))),
    );

    return settled.map((outcome, index) => {
      const sink = enabled[index]!;
      if (outcome.status === 'fulfilled') {
        return outcome.value;
      }
      return rejectedResult(sink, outcome.reason, startedAt);
    });
  }

  /** Routes a system alert to every sink that supports alerts; role routing happens per sink. */
  async dispatchSystemAlert(alert: SystemAlertEvent): Promise<SinkDispatchResult[]> {
    const startedAt = Date.now();
    const targets = this.sinks.filter((sink) => {
      if (typeof sink.sendSystemAlert !== 'function') return false;
      try {
        return sink.isEnabled();
      } catch {
        return false;
      }
    });

    const settled = await Promise.allSettled(
      targets.map((sink) => Promise.resolve().then(() => sink.sendSystemAlert!(alert))),
    );

    return settled.map((outcome, index) => {
      const sink = targets[index]!;
      if (outcome.status === 'fulfilled') {
        return outcome.value;
      }
      return rejectedResult(sink, outcome.reason, startedAt);
    });
  }

  /**
   * Convenience adapter for `MiaEngineOptions.onAdminAlert` / `ToolExecutionContext.onAdminAlert`
   * (which expect `Promise<void>` while dispatch returns per-sink results).
   */
  asAdminAlertHandler(): (alert: SystemAlertEvent) => Promise<void> {
    return async (alert) => {
      await this.dispatchSystemAlert(alert);
    };
  }

  async testConnection(sinkId: string): Promise<SinkConnectionTestResult> {    const sink = this.byId.get(sinkId);
    if (!sink) {
      return { sinkId, ok: false, message: `Unknown sink: ${sinkId}`, latencyMs: 0 };
    }

    let enabled = false;
    try {
      enabled = sink.isEnabled();
    } catch {
      enabled = false;
    }
    if (!enabled) {
      return { sinkId, ok: false, message: 'Sink is disabled or not configured', latencyMs: 0 };
    }

    try {
      return await sink.testConnection();
    } catch (error) {
      return { sinkId, ok: false, message: errorMessage(error), latencyMs: 0 };
    }
  }

  /** Tests every configured sink in parallel (disabled sinks return a diagnostic, no network call). */
  async testAllConnections(): Promise<SinkConnectionTestResult[]> {
    const results = await Promise.allSettled(this.sinks.map((sink) => this.testConnection(sink.id)));
    return results.map((outcome, index) => {
      const sink = this.sinks[index]!;
      if (outcome.status === 'fulfilled') return outcome.value;
      return { sinkId: sink.id, ok: false, message: errorMessage(outcome.reason), latencyMs: 0 };
    });
  }
}

/** Builds the dispatcher from environment/settings config (server + Studio). */
export function createIntegrationsDispatcher(
  config: IntegrationsConfig,
  options: IntegrationsDispatcherOptions = {},
): LeadSinkDispatcher {
  const sinks: LeadSink[] = [];

  if (config.amocrm) sinks.push(new AmoCrmSink(config.amocrm));
  if (config.bitrix24) sinks.push(new Bitrix24Sink(config.bitrix24));
  if (config.sheets) sinks.push(new GoogleSheetsSink(config.sheets));
  if (config.telegram) sinks.push(new TelegramNotifySink(config.telegram));
  if (config.smtp) {
    sinks.push(
      new SmtpEmailSink(config.smtp, {
        ...(options.transportFactory ? { transportFactory: options.transportFactory } : {}),
      }),
    );
  }
  if (config.webhook) sinks.push(new WebhookSink(config.webhook));

  return new LeadSinkDispatcher(sinks);
}
