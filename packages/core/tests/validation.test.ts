import { describe, expect, it } from 'vitest';
import {
  canCreateLead,
  canEscalate,
  normalizePhone,
  validateLeadInput,
  validateNameIssues,
  validateRequestSummary,
} from '../src/index.js';
import type { LeadEligibilityRecord, ValidationLimitsConfig } from '../src/index.js';

const limits: ValidationLimitsConfig = {
  minNameLength: 2,
  minPhoneDigits: 10,
  maxPhoneDigits: 15,
  minRequestLength: 10,
  leadCooldownMs: 60_000,
  maxDailyEscalations: 3,
};

describe('normalizePhone', () => {
  it.each([
    ['+7 (999) 123-45-67', '+79991234567'],
    ['8 999 123 45 67', '+89991234567'],
    ['+49 30 123456', '+4930123456'],
    ['0049 30 123456', '+4930123456'],
    ['  +1\u00a0(202)\u00a0555-0143  ', '+12025550143'],
    ['+7-999-123-45-67', '+79991234567'],
    ['+7.999.123.45.67', '+79991234567'],
    ['+7/999/123/45/67', '+79991234567'],
  ])('normalises %s to %s', (input, expected) => {
    const result = normalizePhone(input, limits);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.phoneNormalized).toBe(expected);
      expect(result.phoneRaw).toBe(input.trim());
    }
  });

  it('rejects letters before stripping punctuation', () => {
    const result = normalizePhone('+7abc1234567', limits);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('phone_letters');
  });

  it('rejects letters in any script', () => {
    const result = normalizePhone('+7 999 123 45 67 доб. 12', limits);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('phone_letters');

    const cyrillic = normalizePhone('+7 девятьсот', limits);
    expect(cyrillic.ok).toBe(false);
    if (!cyrillic.ok) expect(cyrillic.code).toBe('phone_letters');
  });

  it('rejects too short numbers', () => {
    const result = normalizePhone('12345', limits);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('phone_too_short');
  });

  it('rejects too long numbers', () => {
    const result = normalizePhone('+1234567890123456', limits);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('phone_too_long');
  });

  it('rejects homogeneous placeholder numbers', () => {
    for (const phone of ['0000000000', '+00000000000', '111 111 11 11']) {
      const result = normalizePhone(phone, limits);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('phone_repeated');
    }
  });

  it('rejects unsupported characters and misplaced plus signs', () => {
    for (const phone of ['+7+9991234567', '7+9991234567', '+7#9991234567', '+7 999 123 45 67 ext', '９９９１２３４５６７']) {
      const result = normalizePhone(phone, limits);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(['phone_invalid_chars', 'phone_letters']).toContain(result.code);
      }
    }
  });

  it('requires a value and enforces the configured digit bounds', () => {
    expect(normalizePhone('', limits)).toMatchObject({ ok: false, code: 'phone_required' });
    expect(normalizePhone('   ', limits)).toMatchObject({ ok: false, code: 'phone_required' });

    const tightLimits: ValidationLimitsConfig = { ...limits, minPhoneDigits: 12, maxPhoneDigits: 12 };
    expect(normalizePhone('+79991234567', tightLimits).ok).toBe(false);
    expect(normalizePhone('+799912345678', tightLimits).ok).toBe(true);
  });

  it('rejects invalid configuration', () => {
    expect(() => normalizePhone('+79991234567', { ...limits, maxPhoneDigits: 5 })).toThrow(/maxPhoneDigits/);
  });
});

describe('name validation', () => {
  it('accepts real names in different scripts', () => {
    for (const name of ['Anna', 'Иван', '李雷', 'Ayşe', 'José', '  Anna   Maria  ']) {
      expect(validateNameIssues(name, limits)).toEqual([]);
    }
  });

  it('rejects empty, short and numeric-only names', () => {
    expect(validateNameIssues('', limits)[0]?.code).toBe('name_required');
    expect(validateNameIssues('A', limits)[0]?.code).toBe('name_too_short');
    expect(validateNameIssues('12345', limits)[0]?.code).toBe('name_invalid');
    expect(validateNameIssues('42', limits)[0]?.code).toBe('name_invalid');
  });

  it('rejects placeholder junk and repeated characters', () => {
    for (const name of ['test', 'Тест', 'asdf', 'qwerty', 'guest', 'aaaa', '!!!!']) {
      const issues = validateNameIssues(name, limits);
      expect(issues.length).toBeGreaterThan(0);
    }
  });

  it('rejects names containing digits', () => {
    const issues = validateNameIssues('John123', limits);
    expect(issues.some((issue) => issue.code === 'name_invalid')).toBe(true);
  });

  it('counts Unicode code points (CJK names are not split by UTF-16 length)', () => {
    expect(validateNameIssues('李雷', { ...limits, minNameLength: 2 })).toEqual([]);
    expect(validateNameIssues('李雷', { ...limits, minNameLength: 3 })[0]?.code).toBe('name_too_short');
  });
});

describe('request summary validation', () => {
  it('accepts a descriptive summary in any language', () => {
    expect(validateRequestSummary('Хочу записаться на маникюр в субботу', limits)).toEqual([]);
    expect(validateRequestSummary('I need a ceramic mug set', limits)).toEqual([]);
  });

  it('rejects empty, short and letterless summaries', () => {
    expect(validateRequestSummary('', limits)[0]?.code).toBe('request_required');
    expect(validateRequestSummary('short', limits)[0]?.code).toBe('request_too_short');
    expect(validateRequestSummary('1234567890', limits)[0]?.code).toBe('request_invalid');
  });

  it('rejects oversized summaries', () => {
    const issues = validateRequestSummary('a'.repeat(2500), limits);
    expect(issues.some((issue) => issue.code === 'request_too_long')).toBe(true);
  });
});

describe('validateLeadInput', () => {
  it('returns normalised values for a valid lead', () => {
    const result = validateLeadInput(
      {
        name: '  Anna   Petrova ',
        phone: '+7 (999) 123-45-67',
        requestSummary: '  Wants a manicure on Saturday morning  ',
        preferredTime: ' Saturday ',
        comment: ' First visit ',
      },
      limits,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.name).toBe('Anna Petrova');
      expect(result.value.phoneNormalized).toBe('+79991234567');
      expect(result.value.requestSummary).toBe('Wants a manicure on Saturday morning');
      expect(result.value.preferredTime).toBe('Saturday');
      expect(result.value.comment).toBe('First visit');
    }
  });

  it('aggregates issues from all fields with stable codes', () => {
    const result = validateLeadInput(
      { name: '1', phone: '+7abc', requestSummary: 'x' },
      limits,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const codes = result.issues.map((issue) => `${issue.field}:${issue.code}`);
      expect(codes).toEqual(
        expect.arrayContaining(['name:name_too_short', 'phone:phone_letters', 'requestSummary:request_too_short']),
      );
    }
  });

  it('treats blank optional fields as null', () => {
    const result = validateLeadInput(
      {
        name: 'Anna',
        phone: '+79991234567',
        requestSummary: 'Wants a ceramic mug',
        preferredTime: '   ',
        comment: '',
      },
      limits,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.preferredTime).toBeNull();
      expect(result.value.comment).toBeNull();
    }
  });

  it('rejects oversized optional fields', () => {
    const result = validateLeadInput(
      {
        name: 'Anna',
        phone: '+79991234567',
        requestSummary: 'Wants a ceramic mug',
        comment: 'x'.repeat(1500),
      },
      limits,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.some((issue) => issue.code === 'comment_too_long')).toBe(true);
  });
});

describe('canCreateLead', () => {
  const now = Date.UTC(2026, 0, 15, 12, 0, 0);
  const iso = (offsetMs: number): string => new Date(now + offsetMs).toISOString();

  const record = (status: 'active' | 'cancelled' | 'escalated', offsetMs: number): LeadEligibilityRecord => ({
    id: `lead_${status}_${offsetMs}`,
    status,
    createdAt: iso(offsetMs),
    updatedAt: iso(offsetMs),
  });

  it('allows a first lead', () => {
    expect(canCreateLead([], now, limits)).toEqual({ allowed: true, reason: null });
  });

  it('blocks while an active lead exists', () => {
    const active = record('active', -10_000);
    const result = canCreateLead([active], now, limits);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('active_lead_exists');
    expect(result.activeLeadId).toBe(active.id);
  });

  it('blocks during the cooldown after the last submission', () => {
    const result = canCreateLead([record('cancelled', -20_000)], now, limits);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('cooldown');
    expect(result.retryAfterMs).toBe(40_000);
  });

  it('allows after the cooldown elapses', () => {
    const result = canCreateLead([record('cancelled', -61_000)], now, limits);
    expect(result).toEqual({ allowed: true, reason: null });
  });

  it('disables the cooldown when configured as zero', () => {
    const result = canCreateLead([record('cancelled', -100)], now, { ...limits, leadCooldownMs: 0 });
    expect(result.allowed).toBe(true);
  });

  it('prefers updatedAt over createdAt for the cooldown anchor', () => {
    const lead: LeadEligibilityRecord = {
      id: 'lead_1',
      status: 'cancelled',
      createdAt: iso(-120_000),
      updatedAt: iso(-5_000),
    };
    const result = canCreateLead([lead], now, limits);
    expect(result.reason).toBe('cooldown');
    expect(result.retryAfterMs).toBe(55_000);
  });

  it('rejects invalid inputs', () => {
    expect(() => canCreateLead([], Number.NaN, limits)).toThrow(/finite/);
    expect(() => canCreateLead(null as unknown as [], now, limits)).toThrow(/array/);
    expect(() => canCreateLead([], now, { ...limits, leadCooldownMs: -1 })).toThrow(/leadCooldownMs/);
  });
});

describe('canEscalate', () => {
  it('enforces the daily escalation budget', () => {
    expect(canEscalate(0, limits)).toEqual({ allowed: true, reason: null, used: 0, limit: 3 });
    expect(canEscalate(2, limits).allowed).toBe(true);

    const blocked = canEscalate(3, limits);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('daily_escalation_limit');
  });

  it('treats a non-positive budget as unlimited', () => {
    const result = canEscalate(100, { ...limits, maxDailyEscalations: 0 });
    expect(result.allowed).toBe(true);
    expect(result.reason).toBeNull();
  });

  it('rejects invalid counters', () => {
    expect(() => canEscalate(-1, limits)).toThrow(/non-negative integer/);
    expect(() => canEscalate(1.5, limits)).toThrow(/non-negative integer/);
  });
});
