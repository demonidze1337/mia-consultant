/**
 * Server-side validation for lead intake and abuse limits.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: phone was "cleaned" with a loose regex, letters could survive (`+7abc1234567`),
 *    fake numbers like `0000000000` passed, and duplicate active leads were only guarded in the UI.
 * 2. Integration: called by the `submit_lead` / `escalate_to_human` tools and by channel adapters
 *    before anything reaches CRM sinks; issue codes map 1:1 to i18n keys.
 * 3. Weaknesses: raw punctuation stripping before letter rejection, no Unicode-aware checks,
 *    no cooldown/active-lead awareness, and no daily escalation budget.
 * 4. Design: inspect letters *before* stripping separators, scan characters explicitly (only ASCII
 *    digits + a whitelist of separators), canonicalise to `+<digits>`, reject homogeneous numbers,
 *    and return structured issues (`field` + stable `code`) instead of throwing on user input.
 * 5. Extras: `00` international prefix normalisation, Unicode code-point length counting for CJK
 *    names, junk/placeholder detection, and pure eligibility helpers (`canCreateLead`,
 *    `canEscalate`) so tool-calling can answer the model with `{ ok: false, reason }`.
 */

import type { ChatAttachment, ImageMimeType, LeadInput, LeadRecord, ValidationLimitsConfig } from './contracts.js';

export type LeadField = 'name' | 'phone' | 'requestSummary' | 'preferredTime' | 'comment';

export type ValidationIssueCode =
  | 'name_required'
  | 'name_too_short'
  | 'name_too_long'
  | 'name_invalid'
  | 'phone_required'
  | 'phone_letters'
  | 'phone_invalid_chars'
  | 'phone_too_short'
  | 'phone_too_long'
  | 'phone_repeated'
  | 'request_required'
  | 'request_too_short'
  | 'request_too_long'
  | 'request_invalid'
  | 'preferred_time_too_long'
  | 'comment_too_long';

export interface ValidationIssue {
  field: LeadField;
  code: ValidationIssueCode;
  /** English fallback message; channels should prefer the i18n key derived from `code`. */
  message: string;
}

export interface NormalizedLeadInput {
  name: string;
  phoneNormalized: string;
  phoneRaw: string;
  requestSummary: string;
  preferredTime: string | null;
  comment: string | null;
}

export type LeadValidationResult =
  | { ok: true; value: NormalizedLeadInput }
  | { ok: false; issues: ValidationIssue[] };

export type PhoneNormalizationResult =
  | { ok: true; phoneNormalized: string; digits: string; phoneRaw: string }
  | { ok: false; code: ValidationIssueCode; message: string };

export type LeadEligibilityReason = 'active_lead_exists' | 'cooldown' | null;

export interface LeadEligibility {
  allowed: boolean;
  reason: LeadEligibilityReason;
  /** Id of the lead that blocks creation, when `reason === 'active_lead_exists'`. */
  activeLeadId?: string;
  /** Milliseconds until a new lead may be submitted, when `reason === 'cooldown'`. */
  retryAfterMs?: number;
}

export interface EscalationEligibility {
  allowed: boolean;
  reason: 'daily_escalation_limit' | null;
  used: number;
  limit: number;
}

const MAX_NAME_CHARS = 80;
const MAX_REQUEST_CHARS = 2_000;
const MAX_PREFERRED_TIME_CHARS = 120;
const MAX_COMMENT_CHARS = 1_000;

/** Separator characters tolerated inside otherwise numeric phone input. */
const PHONE_SEPARATORS = new Set([
  ' ',
  '\t',
  '\u00a0',
  '\u2009',
  '\u202f',
  '-',
  '\u2010',
  '\u2011',
  '\u2012',
  '\u2013',
  '\u2014',
  '\u2015',
  '(',
  ')',
  '.',
  '/',
  '\\',
  '\u00b7',
]);

const PLACEHOLDER_NAMES = new Set([
  'test',
  'testing',
  'тест',
  'тестовий',
  'asdf',
  'asdfasdf',
  'qwerty',
  'qwertyuiop',
  'none',
  'null',
  'undefined',
  'n/a',
  'na',
  'anonymous',
  'аноним',
  'guest',
  'гость',
  'customer',
  'клиент',
  'user',
  'admin',
  'unknown',
]);

const LETTER_RE = /\p{L}/u;
const DIGIT_RE = /[0-9]/;

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

function issue(field: LeadField, code: ValidationIssueCode, message: string): ValidationIssue {
  return { field, code, message };
}

function assertLimits(limits: ValidationLimitsConfig): void {
  const fields: Array<keyof ValidationLimitsConfig> = [
    'minNameLength',
    'minPhoneDigits',
    'maxPhoneDigits',
    'minRequestLength',
    'leadCooldownMs',
    'maxDailyEscalations',
  ];
  for (const field of fields) {
    const value = limits[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`ValidationLimitsConfig.${field} must be a non-negative finite number.`);
    }
  }
  if (limits.minPhoneDigits < 1) {
    throw new TypeError('ValidationLimitsConfig.minPhoneDigits must be at least 1.');
  }
  if (limits.maxPhoneDigits < limits.minPhoneDigits) {
    throw new TypeError('ValidationLimitsConfig.maxPhoneDigits must be >= minPhoneDigits.');
  }
}

/**
 * Normalises a phone number to canonical `+<digits>` form.
 *
 * Order matters: letters are rejected *before* punctuation is stripped, so `+7abc1234567`
 * can never masquerade as a valid number. Repeated-digit placeholders (`0000000000`) are junk.
 */
export function normalizePhone(rawPhone: string, limits: ValidationLimitsConfig): PhoneNormalizationResult {
  assertLimits(limits);
  const phoneRaw = typeof rawPhone === 'string' ? rawPhone : '';
  const trimmed = phoneRaw.trim();

  if (trimmed.length === 0) {
    return { ok: false, code: 'phone_required', message: 'Phone number is required.' };
  }
  if (LETTER_RE.test(trimmed)) {
    return { ok: false, code: 'phone_letters', message: 'Phone number must not contain letters.' };
  }

  let digits = '';
  let sawPlus = false;

  for (const char of trimmed) {
    if (char === '+') {
      if (sawPlus || digits.length > 0) {
        return {
          ok: false,
          code: 'phone_invalid_chars',
          message: 'The "+" prefix is only allowed once, at the beginning of the number.',
        };
      }
      sawPlus = true;
      continue;
    }
    if (DIGIT_RE.test(char)) {
      digits += char;
      continue;
    }
    if (PHONE_SEPARATORS.has(char)) {
      continue;
    }
    return {
      ok: false,
      code: 'phone_invalid_chars',
      message: `Phone number contains unsupported character "${char}".`,
    };
  }

  // International dialling prefix: 0049... -> +49..., but only when the remainder is still a
  // plausible number (so placeholders like 0000000000 fall through to the repeated-digit check).
  if (!sawPlus && digits.startsWith('00')) {
    const withoutPrefix = digits.slice(2);
    if (withoutPrefix.length >= limits.minPhoneDigits) {
      digits = withoutPrefix;
    }
  }

  if (digits.length < limits.minPhoneDigits) {
    return {
      ok: false,
      code: 'phone_too_short',
      message: `Phone number must contain at least ${limits.minPhoneDigits} digits.`,
    };
  }
  if (digits.length > limits.maxPhoneDigits) {
    return {
      ok: false,
      code: 'phone_too_long',
      message: `Phone number must contain at most ${limits.maxPhoneDigits} digits.`,
    };
  }
  if (new Set(digits).size === 1) {
    return { ok: false, code: 'phone_repeated', message: 'Phone number looks like a placeholder.' };
  }

  return { ok: true, phoneNormalized: `+${digits}`, digits, phoneRaw: trimmed };
}

/** Name checker returning issues (empty array means valid). */
export function validateNameIssues(rawName: string, limits: ValidationLimitsConfig): ValidationIssue[] {
  assertLimits(limits);
  const name = normalizeWhitespace(typeof rawName === 'string' ? rawName : '');
  const issues: ValidationIssue[] = [];

  if (name.length === 0) {
    return [issue('name', 'name_required', 'Name is required.')];
  }
  const length = codePointLength(name);
  if (length < limits.minNameLength) {
    issues.push(issue('name', 'name_too_short', `Name must be at least ${limits.minNameLength} characters.`));
  }
  if (length > MAX_NAME_CHARS) {
    issues.push(issue('name', 'name_too_long', `Name must be at most ${MAX_NAME_CHARS} characters.`));
  }
  if (!LETTER_RE.test(name)) {
    issues.push(issue('name', 'name_invalid', 'Name must contain letters.'));
    return issues;
  }
  if (/[0-9]/u.test(name)) {
    issues.push(issue('name', 'name_invalid', 'Name must not contain digits.'));
  }

  const lower = name.toLowerCase();
  if (PLACEHOLDER_NAMES.has(lower) || new Set(lower).size === 1) {
    issues.push(issue('name', 'name_invalid', 'Please provide a real name.'));
  }

  const letterCount = Array.from(name).filter((char) => LETTER_RE.test(char)).length;
  if (letterCount < limits.minNameLength) {
    issues.push(issue('name', 'name_too_short', `Name must contain at least ${limits.minNameLength} letters.`));
  }

  return dedupeIssues(issues);
}

export function validateRequestSummary(rawSummary: string, limits: ValidationLimitsConfig): ValidationIssue[] {
  assertLimits(limits);
  const summary = normalizeWhitespace(typeof rawSummary === 'string' ? rawSummary : '');
  const issues: ValidationIssue[] = [];

  if (summary.length === 0) {
    return [issue('requestSummary', 'request_required', 'Please describe your request.')];
  }
  const length = codePointLength(summary);
  if (length < limits.minRequestLength) {
    issues.push(
      issue(
        'requestSummary',
        'request_too_short',
        `Please describe your request in at least ${limits.minRequestLength} characters.`,
      ),
    );
  }
  if (length > MAX_REQUEST_CHARS) {
    issues.push(
      issue('requestSummary', 'request_too_long', `Request must be at most ${MAX_REQUEST_CHARS} characters.`),
    );
  }
  if (!LETTER_RE.test(summary)) {
    issues.push(issue('requestSummary', 'request_invalid', 'Request must contain letters.'));
  }
  return dedupeIssues(issues);
}

function dedupeIssues(issues: ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  const result: ValidationIssue[] = [];
  for (const item of issues) {
    const key = `${item.field}:${item.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function optionalText(
  rawValue: string | undefined,
  field: 'preferredTime' | 'comment',
  code: ValidationIssueCode,
  maxChars: number,
): { value: string | null; issues: ValidationIssue[] } {
  if (rawValue === undefined || rawValue === null) return { value: null, issues: [] };
  if (typeof rawValue !== 'string') {
    return {
      value: null,
      issues: [issue(field, code, `${field} must be a string.`)],
    };
  }
  const value = normalizeWhitespace(rawValue);
  if (value.length === 0) return { value: null, issues: [] };
  if (codePointLength(value) > maxChars) {
    return { value, issues: [issue(field, code, `${field} is too long (max ${maxChars} characters).`)] };
  }
  return { value, issues: [] };
}

/** Validates and normalises the complete lead payload in one pass. */
export function validateLeadInput(input: LeadInput, limits: ValidationLimitsConfig): LeadValidationResult {
  assertLimits(limits);
  if (input === null || typeof input !== 'object') {
    throw new TypeError('validateLeadInput expects a LeadInput object.');
  }

  const issues: ValidationIssue[] = [];
  const nameIssues = validateNameIssues(input.name, limits);
  issues.push(...nameIssues);

  const phone = normalizePhone(input.phone, limits);
  if (!phone.ok) {
    issues.push(issue('phone', phone.code, phone.message));
  }

  issues.push(...validateRequestSummary(input.requestSummary, limits));

  const preferredTime = optionalText(input.preferredTime, 'preferredTime', 'preferred_time_too_long', MAX_PREFERRED_TIME_CHARS);
  const comment = optionalText(input.comment, 'comment', 'comment_too_long', MAX_COMMENT_CHARS);
  issues.push(...preferredTime.issues, ...comment.issues);

  const deduped = dedupeIssues(issues);
  if (deduped.length > 0 || !phone.ok) {
    return { ok: false, issues: deduped };
  }

  return {
    ok: true,
    value: {
      name: normalizeWhitespace(input.name),
      phoneNormalized: phone.phoneNormalized,
      phoneRaw: phone.phoneRaw,
      requestSummary: normalizeWhitespace(input.requestSummary),
      preferredTime: preferredTime.value,
      comment: comment.value,
    },
  };
}

export type LeadEligibilityRecord = Pick<LeadRecord, 'id' | 'status' | 'createdAt' | 'updatedAt'>;

function parseLeadTimestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Checks whether a new lead may be created for this session.
 * - An active lead always blocks creation (the model must call `cancel_lead` first).
 * - A cooldown after the last submission throttles accidental duplicates.
 */
export function canCreateLead(
  sessionLeads: readonly LeadEligibilityRecord[],
  nowMs: number,
  limits: ValidationLimitsConfig,
): LeadEligibility {
  assertLimits(limits);
  if (!Number.isFinite(nowMs)) {
    throw new TypeError('canCreateLead expects a finite epoch timestamp.');
  }
  if (!Array.isArray(sessionLeads)) {
    throw new TypeError('canCreateLead expects an array of session leads.');
  }

  const active = sessionLeads.find((lead) => lead.status === 'active');
  if (active) {
    return { allowed: false, reason: 'active_lead_exists', activeLeadId: active.id };
  }

  if (limits.leadCooldownMs <= 0 || sessionLeads.length === 0) {
    return { allowed: true, reason: null };
  }

  let lastSubmittedAt: number | null = null;
  for (const lead of sessionLeads) {
    const updated = parseLeadTimestamp(lead.updatedAt);
    const created = parseLeadTimestamp(lead.createdAt);
    const candidate = updated ?? created;
    if (candidate === null) continue;
    if (lastSubmittedAt === null || candidate > lastSubmittedAt) {
      lastSubmittedAt = candidate;
    }
  }

  if (lastSubmittedAt === null) {
    return { allowed: true, reason: null };
  }

  const elapsed = nowMs - lastSubmittedAt;
  if (elapsed < limits.leadCooldownMs) {
    return {
      allowed: false,
      reason: 'cooldown',
      retryAfterMs: Math.max(0, limits.leadCooldownMs - elapsed),
    };
  }

  return { allowed: true, reason: null };
}

/** Daily escalation budget check. `maxDailyEscalations <= 0` disables the limit. */
export function canEscalate(dailyCount: number, limits: ValidationLimitsConfig): EscalationEligibility {
  assertLimits(limits);
  if (!Number.isInteger(dailyCount) || dailyCount < 0) {
    throw new TypeError('canEscalate expects a non-negative integer daily count.');
  }
  if (limits.maxDailyEscalations <= 0) {
    return { allowed: true, reason: null, used: dailyCount, limit: limits.maxDailyEscalations };
  }
  if (dailyCount >= limits.maxDailyEscalations) {
    return {
      allowed: false,
      reason: 'daily_escalation_limit',
      used: dailyCount,
      limit: limits.maxDailyEscalations,
    };
  }
  return { allowed: true, reason: null, used: dailyCount, limit: limits.maxDailyEscalations };
}

/* -------------------------------------------------------------------------------------------------
 * Image attachments (multimodal)
 * ------------------------------------------------------------------------------------------------ */

/** Maximum decoded image size accepted from a single message (4 MB). */
export const MAX_IMAGE_ATTACHMENT_BYTES = 4 * 1024 * 1024;
/** Maximum number of images accepted per message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 3;

const ALLOWED_IMAGE_MIME_TYPES: readonly ImageMimeType[] = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const IMAGE_DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/u;
const MAX_ATTACHMENT_NAME_CHARS = 120;

export type ImageAttachmentsValidation =
  | { ok: true; items: ChatAttachment[] }
  | { ok: false; error: string };

function isAllowedImageMimeType(value: string): value is ImageMimeType {
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

/** Strict base64 decoder: rejects misplaced padding and canonicalises to bytes. */
function decodeBase64Payload(payload: string): Uint8Array | null {
  if (payload.length % 4 === 1) return null;
  const firstPadding = payload.indexOf('=');
  if (firstPadding !== -1) {
    if (firstPadding < payload.length - 2) return null;
    if (!/^={1,2}$/u.test(payload.slice(firstPadding))) return null;
  }
  const bytes = Buffer.from(payload, 'base64');
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Verifies image magic bytes so a text/SVG payload cannot masquerade as `image/png`. */
function hasMatchingImageMagic(mime: ImageMimeType, bytes: Uint8Array): boolean {
  const startsWithAscii = (offset: number, value: string): boolean => {
    if (bytes.length < offset + value.length) return false;
    for (let index = 0; index < value.length; index += 1) {
      if (bytes[offset + index] !== value.charCodeAt(index)) return false;
    }
    return true;
  };

  switch (mime) {
    case 'image/png':
      return (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case 'image/jpeg':
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/gif':
      return startsWithAscii(0, 'GIF87a') || startsWithAscii(0, 'GIF89a');
    case 'image/webp':
      return startsWithAscii(0, 'RIFF') && startsWithAscii(8, 'WEBP');
  }
}

function normalizeAttachmentName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, MAX_ATTACHMENT_NAME_CHARS);
  return cleaned === '' ? undefined : cleaned;
}

/**
 * Validates user-supplied image attachments for `/api/widget/chat`, Telegram photos and any
 * channel that forwards `ChatAttachment`s to the engine.
 *
 * Only base64 data URLs with a raster image MIME type are allowed: `image/svg+xml` (XSS),
 * `http(s)://` URLs (SSRF/privacy), `javascript:` URLs and oversized/invalid payloads are rejected.
 * `sizeBytes` is recomputed server-side to prevent client spoofing.
 */
export function validateImageAttachments(attachments: unknown): ImageAttachmentsValidation {
  if (attachments === undefined || attachments === null) return { ok: true, items: [] };
  if (!Array.isArray(attachments)) {
    return { ok: false, error: 'Attachments must be an array.' };
  }
  if (attachments.length === 0) return { ok: true, items: [] };
  if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      error: `Too many attachments (${attachments.length}). Maximum: ${MAX_ATTACHMENTS_PER_MESSAGE} images per message.`,
    };
  }

  const items: ChatAttachment[] = [];

  for (const [index, raw] of attachments.entries()) {
    const position = index + 1;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `Attachment ${position} must be an object.` };
    }
    const record = raw as Record<string, unknown>;
    if (record.kind !== 'image') {
      return { ok: false, error: `Attachment ${position} must have kind "image".` };
    }

    const mimeType = typeof record.mimeType === 'string' ? record.mimeType.trim().toLowerCase() : '';
    if (!isAllowedImageMimeType(mimeType)) {
      return {
        ok: false,
        error: `Attachment ${position} has an unsupported image type${mimeType ? ` "${mimeType}"` : ''}. Allowed: JPEG, PNG, WebP, GIF.`,
      };
    }

    const dataUrl = typeof record.dataUrl === 'string' ? record.dataUrl.trim() : '';
    const match = IMAGE_DATA_URL_RE.exec(dataUrl);
    if (!match) {
      return {
        ok: false,
        error: `Attachment ${position} must be a base64 data URL (data:image/jpeg|png|webp|gif;base64,...). External URLs are not allowed.`,
      };
    }
    const headerMime = match[1]!;
    if (headerMime !== mimeType) {
      return {
        ok: false,
        error: `Attachment ${position} MIME type "${mimeType}" does not match its data URL header "${headerMime}".`,
      };
    }

    const payload = match[2]!;
    // Quick pre-check to avoid decoding enormously oversized payloads (~4/3 base64 overhead).
    if (payload.length > Math.ceil((MAX_IMAGE_ATTACHMENT_BYTES / 3) * 4) + 4) {
      return {
        ok: false,
        error: `Attachment ${position} exceeds the ${MAX_IMAGE_ATTACHMENT_BYTES / (1024 * 1024)} MB limit.`,
      };
    }

    const bytes = decodeBase64Payload(payload);
    if (!bytes || bytes.byteLength === 0) {
      return { ok: false, error: `Attachment ${position} contains invalid base64 image data.` };
    }
    if (bytes.byteLength > MAX_IMAGE_ATTACHMENT_BYTES) {
      return {
        ok: false,
        error: `Attachment ${position} exceeds the ${MAX_IMAGE_ATTACHMENT_BYTES / (1024 * 1024)} MB limit.`,
      };
    }
    if (!hasMatchingImageMagic(mimeType, bytes)) {
      return {
        ok: false,
        error: `Attachment ${position} content does not match a valid ${mimeType} image.`,
      };
    }

    const name = normalizeAttachmentName(record.name);
    items.push({
      kind: 'image',
      mimeType,
      dataUrl: `data:${mimeType};base64,${payload}`,
      ...(name ? { name } : {}),
      sizeBytes: bytes.byteLength,
    });
  }

  return { ok: true, items };
}

/** Maps a validation issue code to the i18n key used by `t()`. */
export function validationIssueKey(code: ValidationIssueCode): string {
  return `validation.${code}`;
}
