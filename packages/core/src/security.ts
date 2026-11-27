import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ChannelId, SessionTokenPayload } from './contracts.js';

const MIN_SECRET_LENGTH = 16;
const VALID_CHANNELS = new Set<ChannelId>(['web', 'telegram', 'webhook']);

export interface SessionSignerOptions {
  secret: string;
  /** Default token TTL in seconds (default: 30 days). Set 0 for non-expiring tokens. */
  ttlSeconds?: number;
}

export type VerifyTokenResult =
  | { valid: true; payload: SessionTokenPayload }
  | { valid: false; reason: 'malformed' | 'invalid_signature' | 'expired' | 'invalid_payload' };

/**
 * Generates a cryptographically random opaque session ID (never derived from client IP or headers).
 */
export function generateSessionId(): string {
  return `mia_${randomBytes(18).toString('base64url')}`;
}

/**
 * Generates a cryptographically random HMAC secret suitable for dev/ephemeral startup.
 */
export function generateEphemeralSecret(): string {
  return randomBytes(32).toString('hex');
}

function assertValidSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`Session HMAC secret must be at least ${MIN_SECRET_LENGTH} characters long.`);
  }
}

function computeSignature(encodedPayload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(encodedPayload, 'utf8').digest();
}

/**
 * Signs a session token using HMAC-SHA256 (`payload_b64url.sig_b64url`).
 */
export class SessionTokenService {
  private readonly secret: string;
  private readonly ttlSeconds: number;

  constructor(options: SessionSignerOptions) {
    assertValidSecret(options.secret);
    this.secret = options.secret;
    this.ttlSeconds = options.ttlSeconds ?? 30 * 24 * 3600;
  }

  issue(sessionId: string, channel: ChannelId, nowMs: number = Date.now()): string {
    if (!sessionId || sessionId.length < 16) {
      throw new Error('sessionId must be at least 16 characters.');
    }
    if (!VALID_CHANNELS.has(channel)) {
      throw new Error(`Unsupported channel: ${String(channel)}`);
    }

    const iat = Math.floor(nowMs / 1000);
    const payload: SessionTokenPayload =
      this.ttlSeconds > 0
        ? { sid: sessionId, ch: channel, iat, exp: iat + this.ttlSeconds }
        : { sid: sessionId, ch: channel, iat };

    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = computeSignature(encodedPayload, this.secret).toString('base64url');
    return `${encodedPayload}.${signature}`;
  }

  verify(token: string, nowMs: number = Date.now()): VerifyTokenResult {
    if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
      return { valid: false, reason: 'malformed' };
    }

    const dotIndex = token.indexOf('.');
    if (dotIndex <= 0 || dotIndex !== token.lastIndexOf('.') || dotIndex === token.length - 1) {
      return { valid: false, reason: 'malformed' };
    }

    const encodedPayload = token.slice(0, dotIndex);
    const encodedSig = token.slice(dotIndex + 1);

    let providedSig: Buffer;
    try {
      providedSig = Buffer.from(encodedSig, 'base64url');
    } catch {
      return { valid: false, reason: 'malformed' };
    }

    // Re-encode check rejects non-canonical base64url characters before timing comparison.
    if (providedSig.length === 0 || providedSig.toString('base64url') !== encodedSig) {
      return { valid: false, reason: 'malformed' };
    }

    const expectedSig = computeSignature(encodedPayload, this.secret);
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
      return { valid: false, reason: 'invalid_signature' };
    }

    let parsed: unknown;
    try {
      const json = Buffer.from(encodedPayload, 'base64url').toString('utf8');
      parsed = JSON.parse(json);
    } catch {
      return { valid: false, reason: 'invalid_payload' };
    }

    if (!parsed || typeof parsed !== 'object') {
      return { valid: false, reason: 'invalid_payload' };
    }

    const record = parsed as Record<string, unknown>;
    if (
      typeof record.sid !== 'string' ||
      record.sid.length < 16 ||
      typeof record.ch !== 'string' ||
      !VALID_CHANNELS.has(record.ch as ChannelId) ||
      typeof record.iat !== 'number' ||
      !Number.isFinite(record.iat)
    ) {
      return { valid: false, reason: 'invalid_payload' };
    }

    if (record.exp !== undefined) {
      if (typeof record.exp !== 'number' || !Number.isFinite(record.exp)) {
        return { valid: false, reason: 'invalid_payload' };
      }
      const nowSec = Math.floor(nowMs / 1000);
      if (nowSec > record.exp) {
        return { valid: false, reason: 'expired' };
      }
    }

    return {
      valid: true,
      payload: {
        sid: record.sid,
        ch: record.ch as ChannelId,
        iat: record.iat,
        ...(record.exp !== undefined ? { exp: record.exp } : {}),
      },
    };
  }
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
}

/**
 * Fixed/sliding-window IP rate limiter strictly for anti-spam throttling.
 * Never used to derive or share user sessions.
 */
export class IpRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private lastPruneMs = 0;

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  consume(key: string, nowMs: number = Date.now()): RateLimitResult {
    const normalizedKey = key.trim() || 'unknown';
    const cutoff = nowMs - this.windowMs;

    if (nowMs - this.lastPruneMs > this.windowMs) {
      this.prune(cutoff);
      this.lastPruneMs = nowMs;
    }

    const existing = this.hits.get(normalizedKey) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= this.maxRequests) {
      this.hits.set(normalizedKey, recent);
      const oldest = recent[0] ?? nowMs;
      return {
        allowed: false,
        remaining: 0,
        resetAtMs: oldest + this.windowMs,
      };
    }

    recent.push(nowMs);
    this.hits.set(normalizedKey, recent);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - recent.length),
      resetAtMs: (recent[0] ?? nowMs) + this.windowMs,
    };
  }

  private prune(cutoffMs: number): void {
    for (const [key, timestamps] of this.hits.entries()) {
      const recent = timestamps.filter((ts) => ts > cutoffMs);
      if (recent.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, recent);
      }
    }
  }

  clear(): void {
    this.hits.clear();
  }
}
