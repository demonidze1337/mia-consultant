import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  IpRateLimiter,
  SessionTokenService,
  generateEphemeralSecret,
  generateSessionId,
} from '../src/index.js';

const SECRET = 'test-secret-that-is-long-enough-1234567890';

describe('SessionTokenService', () => {
  it('issues and verifies a token with the original payload', () => {
    const service = new SessionTokenService({ secret: SECRET, ttlSeconds: 3600 });
    const sessionId = generateSessionId();
    const nowMs = Date.UTC(2026, 0, 15, 10, 0, 0);

    const token = service.issue(sessionId, 'web', nowMs);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    const result = service.verify(token, nowMs + 1000);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.payload.sid).toBe(sessionId);
      expect(result.payload.ch).toBe('web');
      expect(result.payload.iat).toBe(Math.floor(nowMs / 1000));
      expect(result.payload.exp).toBe(Math.floor(nowMs / 1000) + 3600);
    }
  });

  it('rejects a token whose payload was tampered with', () => {
    const service = new SessionTokenService({ secret: SECRET });
    const token = service.issue(generateSessionId(), 'telegram');
    const [encodedPayload, signature] = token.split('.');
    const decoded = JSON.parse(Buffer.from(encodedPayload!, 'base64url').toString('utf8')) as Record<string, unknown>;
    decoded.sid = generateSessionId();
    const forgedPayload = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');
    const forged = `${forgedPayload}.${signature}`;

    expect(service.verify(forged).valid).toBe(false);
    const result = service.verify(forged);
    expect(result.valid === false && result.reason).toBe('invalid_signature');
  });

  it('rejects a token signed with a different secret', () => {
    const issuer = new SessionTokenService({ secret: SECRET });
    const verifier = new SessionTokenService({ secret: `${SECRET}-other` });
    const token = issuer.issue(generateSessionId(), 'web');

    const result = verifier.verify(token);
    expect(result.valid).toBe(false);
    expect(result.valid === false && result.reason).toBe('invalid_signature');
  });

  it('rejects expired tokens but accepts them at the exact expiry second', () => {
    const service = new SessionTokenService({ secret: SECRET, ttlSeconds: 10 });
    const issuedAt = Date.UTC(2026, 0, 1, 0, 0, 0);
    const token = service.issue(generateSessionId(), 'web', issuedAt);

    expect(service.verify(token, issuedAt + 10_999).valid).toBe(true);

    const expired = service.verify(token, issuedAt + 11_000);
    expect(expired.valid).toBe(false);
    expect(expired.valid === false && expired.reason).toBe('expired');
  });

  it('supports non-expiring tokens when ttlSeconds is 0', () => {
    const service = new SessionTokenService({ secret: SECRET, ttlSeconds: 0 });
    const token = service.issue(generateSessionId(), 'webhook', Date.UTC(2020, 0, 1));
    const result = service.verify(token, Date.UTC(2035, 0, 1));
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.payload.exp).toBeUndefined();
  });

  it('rejects malformed tokens without throwing', () => {
    const service = new SessionTokenService({ secret: SECRET });
    const valid = service.issue(generateSessionId(), 'web');
    const [, signature] = valid.split('.');

    const malformed = [
      '',
      'no-dot-here',
      '.',
      `${valid}.`,
      `${valid}.extra`,
      `${valid.split('.')[0]}.`,
      `${valid.split('.')[0]}.not*base64`,
      `${valid.split('.')[0]}.${signature}=`,
      'x'.repeat(4096),
    ];

    for (const token of malformed) {
      const result = service.verify(token);
      expect(result.valid).toBe(false);
      if (!result.valid) expect(['malformed', 'invalid_signature', 'invalid_payload']).toContain(result.reason);
    }
  });

  it('handles timing-safe comparison edge cases: wrong signature length and wrong signature bytes', () => {
    const service = new SessionTokenService({ secret: SECRET });
    const valid = service.issue(generateSessionId(), 'web');
    const [payload, signature] = valid.split('.');

    const shortSignature = signature!.slice(0, 10);
    const shortResult = service.verify(`${payload}.${shortSignature}`);
    expect(shortResult.valid).toBe(false);
    if (!shortResult.valid) {
      expect(['malformed', 'invalid_signature']).toContain(shortResult.reason);
    }

    const flipped = signature!.startsWith('A') ? `B${signature!.slice(1)}` : `A${signature!.slice(1)}`;
    const flippedResult = service.verify(`${payload}.${flipped}`);
    expect(flippedResult.valid).toBe(false);
    expect(flippedResult.valid === false && flippedResult.reason).toBe('invalid_signature');
  });

  it('rejects correctly signed payloads with an invalid shape', () => {
    const service = new SessionTokenService({ secret: SECRET });
    const encode = (payload: Record<string, unknown>): string => {
      const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      const signature = createHmac('sha256', SECRET).update(encodedPayload, 'utf8').digest('base64url');
      return `${encodedPayload}.${signature}`;
    };

    const cases: Array<Record<string, unknown>> = [
      { sid: 'short', ch: 'web', iat: 1 },
      { sid: generateSessionId(), ch: 'fax', iat: 1 },
      { sid: generateSessionId(), ch: 'web', iat: 'now' },
      { sid: generateSessionId(), ch: 'web', iat: 1, exp: 'later' },
      { sid: 42, ch: 'web', iat: 1 },
    ];

    for (const payload of cases) {
      const result = service.verify(encode(payload));
      expect(result.valid).toBe(false);
      expect(result.valid === false && result.reason).toBe('invalid_payload');
    }
  });

  it('validates constructor and issue inputs', () => {
    expect(() => new SessionTokenService({ secret: 'short' })).toThrow(/at least 16/);
    const service = new SessionTokenService({ secret: SECRET });
    expect(() => service.issue('short-id', 'web')).toThrow(/at least 16/);
    expect(() => service.issue(generateSessionId(), 'unknown' as 'web')).toThrow(/Unsupported channel/);
  });
});

describe('session identity', () => {
  it('generates cryptographically random ids that never include request metadata', () => {
    const ids = new Set<string>();
    const ipLike = ['127.0.0.1', '192.168.1.10', '10.0.0.1'];
    for (let index = 0; index < 200; index += 1) {
      const id = generateSessionId();
      expect(id).toMatch(/^mia_[A-Za-z0-9_-]+$/);
      expect(id.length).toBeGreaterThanOrEqual(16);
      for (const ip of ipLike) expect(id.includes(ip)).toBe(false);
      ids.add(id);
    }
    expect(ids.size).toBe(200);
  });

  it('generates ephemeral secrets with sufficient entropy', () => {
    const first = generateEphemeralSecret();
    const second = generateEphemeralSecret();
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('IpRateLimiter', () => {
  it('allows up to the budget and reports remaining/quota reset', () => {
    const limiter = new IpRateLimiter(3, 1000);
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);

    const first = limiter.consume('1.1.1.1', now);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(2);

    const second = limiter.consume('1.1.1.1', now + 10);
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(1);

    const third = limiter.consume('1.1.1.1', now + 20);
    expect(third.allowed).toBe(true);
    expect(third.remaining).toBe(0);

    const fourth = limiter.consume('1.1.1.1', now + 30);
    expect(fourth.allowed).toBe(false);
    expect(fourth.remaining).toBe(0);
    expect(fourth.resetAtMs).toBe(now + 1000);
  });

  it('keeps separate budgets per IP and never shares sessions', () => {
    const limiter = new IpRateLimiter(1, 1000);
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);

    expect(limiter.consume('1.1.1.1', now).allowed).toBe(true);
    expect(limiter.consume('1.1.1.1', now + 1).allowed).toBe(false);
    expect(limiter.consume('2.2.2.2', now + 2).allowed).toBe(true);
  });

  it('slides the window and prunes stale keys', () => {
    const limiter = new IpRateLimiter(1, 1000);
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);

    expect(limiter.consume('1.1.1.1', now).allowed).toBe(true);
    expect(limiter.consume('1.1.1.1', now + 999).allowed).toBe(false);
    expect(limiter.consume('1.1.1.1', now + 1001).allowed).toBe(true);
    // A different key after more than one window triggers pruning of expired entries.
    expect(limiter.consume('3.3.3.3', now + 2500).allowed).toBe(true);
    expect(limiter.consume('1.1.1.1', now + 2501).allowed).toBe(true);
  });

  it('clears all budgets', () => {
    const limiter = new IpRateLimiter(1, 1000);
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    expect(limiter.consume('1.1.1.1', now).allowed).toBe(true);
    expect(limiter.consume('1.1.1.1', now).allowed).toBe(false);
    limiter.clear();
    expect(limiter.consume('1.1.1.1', now).allowed).toBe(true);
  });

  it('normalises blank keys instead of throwing', () => {
    const limiter = new IpRateLimiter(1, 1000);
    expect(limiter.consume('   ').allowed).toBe(true);
    expect(limiter.consume('').allowed).toBe(false);
  });
});
