/**
 * Google Sheets sink with formula-injection protection.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: client names/requests were written to Sheets verbatim, so `=IMPORTXML(...)` or
 *    `+7999…` was executed as a formula (CSV/formula injection). Auth was a single static token.
 * 2. Integration: dispatcher fan-out; Studio "Test Connection"; service-account deployments.
 * 3. Weaknesses: no escaping, no token refresh, no webhook fallback, no timeout/retry.
 * 4. Design: every cell passes `escapeSpreadsheetCell` (prefix `'` when raw or trimmed-start begins
 *    with `= + - @ \t \r`); RS256 service-account JWT → OAuth exchange with cached token; direct
 *    bearer or Apps Script webhook fallback; shared retry/timeout.
 * 5. Extras: fixed 11-column layout for easy filtering, metadata connection probe, and escaped
 *    values in every mode (API and webhook) so the fallback cannot reintroduce injection.
 */

import { createSign } from 'node:crypto';
import type { LeadSink } from './types.js';
import type {
  GoogleSheetsConfig,
  LeadSinkEvent,
  SinkConnectionTestResult,
  SinkDispatchResult,
} from './types.js';
import {
  assertResponseOk,
  errorAttempts,
  errorMessage,
  fetchWithRetry,
  readResponseBody,
  truncateText,
} from './retry.js';

const SINK_ID = 'sheets';
const SINK_NAME = 'Google Sheets';
const DEFAULT_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const DANGEROUS_PREFIX = /^[=+\-@\t\r]/u;

/**
 * CRITICAL: prevents spreadsheet formula injection. A leading apostrophe forces Sheets to treat the
 * cell as literal text even if the value starts with `=`, `+`, `-`, `@`, tab or carriage return
 * (including when the dangerous character follows leading whitespace).
 */
export function escapeSpreadsheetCell(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  if (DANGEROUS_PREFIX.test(value) || DANGEROUS_PREFIX.test(value.trimStart())) {
    return `'${value}`;
  }
  return value;
}

function normalizeBaseUrl(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? fallback).trim().replace(/\/+$/u, '');
  return trimmed === '' ? fallback : trimmed;
}

function jsonBase64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface SheetsAppendResponse {
  updates?: { updatedRange?: string; updatedRows?: number };
}

export class GoogleSheetsSink implements LeadSink {
  readonly id = SINK_ID;
  readonly name = SINK_NAME;

  private cachedToken: { value: string; expiresAtMs: number } | null = null;

  constructor(private readonly config: GoogleSheetsConfig) {}

  isEnabled(): boolean {
    if (this.config.enabled !== true) return false;
    const hasWebhook = typeof this.config.webhookUrl === 'string' && this.config.webhookUrl.trim() !== '';
    const hasAuth =
      (typeof this.config.accessToken === 'string' && this.config.accessToken.trim() !== '') ||
      (typeof this.config.serviceAccountEmail === 'string' &&
        this.config.serviceAccountEmail.trim() !== '' &&
        typeof this.config.privateKey === 'string' &&
        this.config.privateKey.trim() !== '');
    const hasSheet =
      typeof this.config.spreadsheetId === 'string' &&
      this.config.spreadsheetId.trim() !== '' &&
      typeof this.config.sheetName === 'string' &&
      this.config.sheetName.trim() !== '';
    return hasWebhook || (hasSheet && hasAuth);
  }

  async sendLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult> {
    const startedAt = Date.now();
    if (!this.isEnabled()) {
      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: false,
        error: 'Google Sheets sink is disabled or not configured',
        attempts: 0,
        durationMs: 0,
      };
    }

    let attemptsUsed = 0;
    try {
      const row = this.buildRow(event);
      let externalId: string | undefined;

      if (this.hasDirectApiConfig()) {
        const token = await this.getAccessToken();
        const range = `${encodeURIComponent(this.config.sheetName)}!A:K`;
        const url = `${this.apiBaseUrl()}/${encodeURIComponent(this.config.spreadsheetId)}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
        const { response, attempts } = await fetchWithRetry(
          url,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({ values: [row] }),
          },
          {
            maxRetries: this.config.maxRetries,
            baseDelayMs: this.config.baseDelayMs,
            timeoutMs: this.config.timeoutMs,
            fetchFn: this.config.fetchFn,
          },
        );
        attemptsUsed += attempts;
        await assertResponseOk(response, url, 'Google Sheets');
        try {
          const parsed = (await response.json()) as SheetsAppendResponse;
          externalId = parsed.updates?.updatedRange;
        } catch {
          externalId = undefined;
        }
      } else {
        const url = (this.config.webhookUrl ?? '').trim();
        const { response, attempts } = await fetchWithRetry(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              spreadsheetId: this.config.spreadsheetId,
              sheetName: this.config.sheetName,
              values: [row],
            }),
          },
          {
            maxRetries: this.config.maxRetries,
            baseDelayMs: this.config.baseDelayMs,
            timeoutMs: this.config.timeoutMs,
            fetchFn: this.config.fetchFn,
          },
        );
        attemptsUsed += attempts;
        await assertResponseOk(response, url, 'Google Sheets webhook');
        try {
          const parsed = (await response.json()) as { id?: string | number; updatedRange?: string };
          externalId = parsed.updatedRange ?? (parsed.id !== undefined ? String(parsed.id) : undefined);
        } catch {
          externalId = undefined;
        }
      }

      return {
        sinkId: SINK_ID,
        sinkName: SINK_NAME,
        ok: true,
        ...(externalId ? { externalId } : {}),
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
      return { sinkId: SINK_ID, ok: false, message: 'Google Sheets sink is disabled or not configured', latencyMs: 0 };
    }

    try {
      if (this.hasDirectApiConfig()) {
        const token = await this.getAccessToken();
        const url = `${this.apiBaseUrl()}/${encodeURIComponent(this.config.spreadsheetId)}?fields=spreadsheetId,properties.title`;
        const { response } = await fetchWithRetry(
          url,
          { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } },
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
        let title = '';
        try {
          const parsed = (await response.json()) as { properties?: { title?: string } };
          title = parsed.properties?.title ?? '';
        } catch {
          title = '';
        }
        return {
          sinkId: SINK_ID,
          ok: true,
          message: title !== '' ? `Connected to “${title}”` : 'Connected',
          latencyMs: Date.now() - startedAt,
        };
      }

      const url = (this.config.webhookUrl ?? '').trim();
      const { response } = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: 'ping',
            spreadsheetId: this.config.spreadsheetId,
            sheetName: this.config.sheetName,
          }),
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
      return { sinkId: SINK_ID, ok: true, message: 'Webhook responded successfully', latencyMs: Date.now() - startedAt };
    } catch (error) {
      return { sinkId: SINK_ID, ok: false, message: errorMessage(error), latencyMs: Date.now() - startedAt };
    }
  }

  private hasDirectApiConfig(): boolean {
    return (
      (typeof this.config.accessToken === 'string' && this.config.accessToken.trim() !== '') ||
      (typeof this.config.serviceAccountEmail === 'string' &&
        this.config.serviceAccountEmail.trim() !== '' &&
        typeof this.config.privateKey === 'string' &&
        this.config.privateKey.trim() !== '')
    );
  }

  private apiBaseUrl(): string {
    return normalizeBaseUrl(this.config.apiBaseUrl, DEFAULT_API_BASE);
  }

  private tokenUrl(): string {
    return normalizeBaseUrl(this.config.tokenUrl, DEFAULT_TOKEN_URL);
  }

  private buildRow(event: LeadSinkEvent): string[] {
    const lead = event.lead;
    const escalation = event.escalation;
    const cells = [
      event.timestamp,
      event.eventType,
      lead?.id ?? escalation?.id ?? '',
      lead?.status ?? (escalation ? 'escalated' : ''),
      lead?.name ?? escalation?.contact ?? '',
      lead?.phoneNormalized ?? '',
      lead?.requestSummary ?? escalation?.reason ?? '',
      lead?.preferredTime ?? '',
      lead?.comment ?? '',
      event.lang,
      event.channel,
    ];
    return cells.map((cell) => escapeSpreadsheetCell(truncateText(String(cell ?? ''), 1_000)));
  }

  private async getAccessToken(): Promise<string> {
    const accessToken = this.config.accessToken?.trim();
    if (accessToken) return accessToken;

    if (this.cachedToken && this.cachedToken.expiresAtMs > Date.now() + 5_000) {
      return this.cachedToken.value;
    }

    const assertion = this.createServiceAccountAssertion();
    const url = this.tokenUrl();
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString();

    const { response } = await fetchWithRetry(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
      },
      {
        maxRetries: this.config.maxRetries,
        baseDelayMs: this.config.baseDelayMs,
        timeoutMs: this.config.timeoutMs,
        fetchFn: this.config.fetchFn,
      },
    );
    await assertResponseOk(response, url, 'Google OAuth token');

    let parsed: GoogleTokenResponse;
    try {
      parsed = (await response.json()) as GoogleTokenResponse;
    } catch (error) {
      throw new Error(`Google OAuth returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof parsed.access_token !== 'string' || parsed.access_token === '') {
      throw new Error(`Google OAuth error: ${parsed.error_description ?? parsed.error ?? 'missing access_token'}`);
    }

    const expiresInSeconds = typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3_600;
    this.cachedToken = {
      value: parsed.access_token,
      expiresAtMs: Date.now() + expiresInSeconds * 1_000,
    };
    return parsed.access_token;
  }

  private createServiceAccountAssertion(): string {
    const email = this.config.serviceAccountEmail?.trim();
    const privateKey = this.config.privateKey?.replace(/\\n/gu, '\n').trim();
    if (!email || !privateKey) {
      throw new Error('Google service account email and private key are required');
    }

    const nowSeconds = Math.floor(Date.now() / 1_000);
    const header = jsonBase64Url({ alg: 'RS256', typ: 'JWT' });
    const claims = jsonBase64Url({
      iss: email,
      scope: SHEETS_SCOPE,
      aud: this.tokenUrl(),
      iat: nowSeconds,
      exp: nowSeconds + 3_600,
    });
    const signingInput = `${header}.${claims}`;

    const signer = createSign('RSA-SHA256');
    signer.update(signingInput, 'utf8');
    signer.end();
    const signature = signer.sign(privateKey).toString('base64url');
    return `${signingInput}.${signature}`;
  }
}
