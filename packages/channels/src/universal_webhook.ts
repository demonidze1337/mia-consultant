/**
 * Universal inbound webhook channel.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: inbound messengers were mapped to sessions by IP/raw headers, and webhook payloads
 *    were trusted without signatures or replay protection.
 * 2. Integration: external CRMs/messengers POST signed JSON; the engine answers synchronously via
 *    `runToCompletion`; the same SQLite session store keeps per-external-user history.
 * 3. Weaknesses: no HMAC, no replay window, no body validation, no stable session mapping.
 * 4. Design: verify `X-MIA-Timestamp` + `X-MIA-Signature: sha256=<hex>` over `${timestamp}.${rawBody}`
 *    with `timingSafeEqual` and a bounded skew; validate with Zod; map `(channel='webhook',
 *    externalUserId)` to an opaque random session id (never IP-based).
 * 5. Extras: metadata persistence, localized engine replies, no-store responses and explicit 4xx
 *    reasons without leaking the secret.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { generateSessionId, normalizeLanguageTag } from '@mia/core';
import type { SupportedLanguage } from '@mia/core';
import type { UniversalWebhookOptions, UniversalWebhookResponse } from './types.js';

const MAX_BODY_BYTES = 1_000_000;
const DEFAULT_MAX_SKEW_SECONDS = 300;

const InboundSchema = z.object({
  externalUserId: z.string().trim().min(1).max(256),
  text: z.string().trim().min(1).max(20_000),
  langHint: z.string().max(35).optional(),
  channelName: z.string().max(100).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export interface SignatureVerification {
  ok: boolean;
  reason?: 'missing_timestamp' | 'missing_signature' | 'invalid_timestamp' | 'expired' | 'invalid_signature';
}

function parseSignatureHeader(header: string | undefined): string | null {
  if (!header) return null;
  const value = header.trim().replace(/^sha256=/iu, '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/u.test(value) ? value : null;
}

/** Constant-time HMAC verification with a replay window. */
export function verifyWebhookSignature(
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  secret: string,
  nowMs: number,
  maxSkewSeconds: number = DEFAULT_MAX_SKEW_SECONDS,
): SignatureVerification {
  if (!timestampHeader || timestampHeader.trim() === '') return { ok: false, reason: 'missing_timestamp' };
  const timestamp = Number(timestampHeader);
  if (!Number.isFinite(timestamp)) return { ok: false, reason: 'invalid_timestamp' };

  const timestampMs = Math.abs(timestamp) > 1_000_000_000_000 ? timestamp : timestamp * 1_000;
  const skewMs = Math.max(0, maxSkewSeconds) * 1_000;
  if (Math.abs(nowMs - timestampMs) > skewMs) return { ok: false, reason: 'expired' };

  const provided = parseSignatureHeader(signatureHeader);
  if (provided === null) return { ok: false, reason: 'missing_signature' };

  const expected = createHmac('sha256', secret).update(`${timestampHeader}.${rawBody}`, 'utf8').digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const providedBuffer = Buffer.from(provided, 'utf8');
  if (expectedBuffer.length !== providedBuffer.length || !timingSafeEqual(expectedBuffer, providedBuffer)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  return { ok: true };
}

function findWebhookSession(
  storage: UniversalWebhookOptions['storage'],
  externalUserId: string,
): string | null {
  const row = storage
    .getDatabase()
    .prepare(
      "SELECT session_id FROM sessions WHERE channel = 'webhook' AND external_user_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(externalUserId) as { session_id?: unknown } | undefined;
  return typeof row?.session_id === 'string' && row.session_id !== '' ? row.session_id : null;
}

export function createUniversalWebhookRouter(options: UniversalWebhookOptions): Hono {
  if (!options?.storage || !options.engine) {
    throw new TypeError('createUniversalWebhookRouter requires storage and engine.');
  }

  const router = new Hono();
  const now = options.nowMs ?? (() => Date.now());
  const maxSkewSeconds = options.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;

  router.post('/api/channels/webhook', async (c) => {
    c.header('Cache-Control', 'no-store');

    const contentLength = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return c.json({ error: 'payload_too_large', message: 'Webhook payload is too large.' }, 413);
    }

    let rawBody: string;
    try {
      rawBody = await c.req.text();
    } catch {
      return c.json({ error: 'invalid_body', message: 'Could not read the request body.' }, 400);
    }
    if (rawBody.length > MAX_BODY_BYTES) {
      return c.json({ error: 'payload_too_large', message: 'Webhook payload is too large.' }, 413);
    }

    const secret = options.secret?.trim();
    if (secret) {
      const verification = verifyWebhookSignature(
        rawBody,
        c.req.header('x-mia-timestamp'),
        c.req.header('x-mia-signature'),
        secret,
        now(),
        maxSkewSeconds,
      );
      if (!verification.ok) {
        return c.json({ error: 'unauthorized', reason: verification.reason }, 401);
      }
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'invalid_body', message: 'Request body must be valid JSON.' }, 400);
    }

    const parsed = InboundSchema.safeParse(payload);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_payload',
          message: 'Invalid inbound webhook payload.',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      );
    }

    const data = parsed.data;
    const lang: SupportedLanguage = normalizeLanguageTag(data.langHint) ?? 'en';
    const timestampMs = now();

    let sessionId = findWebhookSession(options.storage, data.externalUserId);
    if (sessionId === null) {
      sessionId = generateSessionId();
      options.storage.getOrCreateSession({
        sessionId,
        channel: 'webhook',
        externalUserId: data.externalUserId,
        lang,
        nowMs: timestampMs,
      });
    } else {
      const session = options.storage.getOrCreateSession({
        sessionId,
        channel: 'webhook',
        externalUserId: data.externalUserId,
        lang,
        nowMs: timestampMs,
      });
      if (data.langHint !== undefined && normalizeLanguageTag(session.lang) !== lang) {
        options.storage.updateSessionLang(sessionId, lang, timestampMs);
      }
    }

    if (data.meta !== undefined || data.channelName !== undefined) {
      options.storage.updateSessionMeta(
        sessionId,
        {
          ...(data.channelName !== undefined ? { channelName: data.channelName } : {}),
          ...(data.meta !== undefined ? { webhookMeta: data.meta } : {}),
        },
        timestampMs,
      );
    }

    let result;
    try {
      result = await options.engine.runToCompletion({
        sessionId,
        channel: 'webhook',
        text: data.text,
        ...(data.langHint !== undefined ? { langHint: data.langHint } : {}),
      });
    } catch (error) {
      return c.json(
        {
          error: 'engine_error',
          message: error instanceof Error ? error.message : 'Engine failed to process the message.',
        },
        500,
      );
    }

    const response: UniversalWebhookResponse = {
      ok: result.completed,
      sessionId,
      channel: 'webhook',
      lang: result.lang,
      reply: result.reply,
      citations: result.citations,
      activeLead: result.activeLead,
      cards: result.cards,
    };
    return result.completed ? c.json(response, 200) : c.json(response, 502);
  });

  return router;
}
