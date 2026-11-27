/**
 * Generic JSON webhook sink with HMAC signing.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: webhook delivery was plain JSON with no signature, so receivers could not verify
 *    authenticity; retries were absent and a 500 lost the lead.
 * 2. Integration: dispatcher fan-out; n8n/Make/Zapier receivers verify `X-MIA-Signature` before
 *    acting; `testConnection()` powers the Studio.
 * 3. Weaknesses: no timestamp (replay), no signature, no retry classification, no timeout.
 * 4. Design: canonical `{ event, timestamp, data }` payload; when `secret` is configured send
 *    `X-MIA-Timestamp` + `X-MIA-Signature: sha256=<hmac_hex>` over `${timestamp}.${rawBody}`; retry
 *    only 429/5xx via the shared helper; keep the exact raw body that was signed.
 * 5. Extras: custom headers, request-id external ids, test ping, explicit provider errors.
 */

import { createHmac } from 'node:crypto';
import type { LeadSink } from './types.js';
import type {
  LeadSinkEvent,
  SinkConnectionTestResult,
  SinkDispatchResult,
  SystemAlertEvent,
  WebhookSinkConfig,
} from './types.js';
import {
  assertResponseOk,
  errorAttempts,
  errorMessage,
  fetchWithRetry,
  readResponseBody,
} from './retry.js';

const SINK_ID = 'webhook';
const SINK_NAME = 'Webhook';

export interface WebhookPayload {
  event: string;
  timestamp: string;
  data: unknown;
}

export function signWebhookBody(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')}`;
}

export class WebhookSink implements LeadSink {
  readonly id = SINK_ID;
  readonly name = SINK_NAME;

  constructor(private readonly config: WebhookSinkConfig) {}

  isEnabled(): boolean {
    return (
      this.config.enabled === true &&
      typeof this.config.url === 'string' &&
      /^https?:\/\//iu.test(this.config.url.trim())
    );
  }

  async sendLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'Webhook sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    return this.post(
      {
        event: event.eventType,
        timestamp: event.timestamp,
        data: event,
      },
      startedAt,
    );
  }

  async sendSystemAlert(alert: SystemAlertEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'Webhook sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    return this.post(
      {
        event: 'system_alert',
        timestamp: alert.timestamp,
        data: alert,
      },
      startedAt,
    );
  }

  async testConnection(): Promise<SinkConnectionTestResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return { sinkId: SINK_ID, ok: false, message: 'Webhook sink is disabled or not configured', latencyMs: 0 };
    }

    const timestamp = Date.now().toString();
    const rawBody = JSON.stringify({
      event: 'ping',
      timestamp,
      data: { message: 'MIA Consultant connection test' },
    } satisfies WebhookPayload);

    try {
      const { response } = await fetchWithRetry(
        this.config.url.trim(),
        {
          method: 'POST',
          headers: this.headers(timestamp, rawBody),
          body: rawBody,
        },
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
      try {
        await response.arrayBuffer();
      } catch {
        // Body already closed.
      }
      return { sinkId: SINK_ID, ok: true, message: 'Webhook responded successfully', latencyMs: Date.now() - startedAt };
    } catch (error) {
      return { sinkId: SINK_ID, ok: false, message: errorMessage(error), latencyMs: Date.now() - startedAt };
    }
  }

  private headers(timestamp: string, rawBody: string): Record<string, string> {
    // Config headers come first so they can never override the signed timestamp/body contract.
    const headers: Record<string, string> = {
      ...(this.config.headers ?? {}),
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-MIA-Timestamp': timestamp,
    };
    const secret = this.config.secret?.trim();
    if (secret) {
      headers['X-MIA-Signature'] = signWebhookBody(secret, timestamp, rawBody);
    }
    return headers;
  }

  private async post(payload: WebhookPayload, startedAt: number): Promise<SinkDispatchResult> {
    const url = this.config.url.trim();
    const timestamp = Date.now().toString();
    const rawBody = JSON.stringify(payload);
    const headers = this.headers(timestamp, rawBody);

    let attemptsUsed = 0;
    try {
      const { response, attempts } = await fetchWithRetry(
        url,
        { method: 'POST', headers, body: rawBody },
        {
          maxRetries: this.config.maxRetries,
          baseDelayMs: this.config.baseDelayMs,
          timeoutMs: this.config.timeoutMs,
          fetchFn: this.config.fetchFn,
        },
      );
      attemptsUsed += attempts;
      await assertResponseOk(response, url, 'Webhook');
      // Release the keep-alive socket; the response body is not needed.
      try {
        await response.arrayBuffer();
      } catch {
        // Body already closed.
      }

      const requestId = response.headers.get('x-request-id') ?? response.headers.get('x-mia-request-id');
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: true,
        ...(requestId ? { externalId: requestId } : {}),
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
}
