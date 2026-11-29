/**
 * Runtime configuration for the MIA server.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: settings lived only in env/.env, so Studio changes required a restart and secrets
 *    could leak back to the browser.
 * 2. Integration: `MiaStorage.app_settings` persists a full runtime config; env provides first-boot
 *    defaults; sanitized DTOs feed Studio; live updates rebuild the LLM client/dispatcher and mutate
 *    the persona/limit objects the engine already references.
 * 3. Weaknesses: env-only config, raw secrets in API responses, masked placeholders overwriting
 *    real keys on save, and no persisted HMAC secret.
 * 4. Design: defaults → env → persisted JSON → runtime overrides; a persisted `session_secret` when
 *    `MIA_SESSION_SECRET` is absent; deep merge with masked-secret preservation; sanitized DTOs that
 *    only expose `{ configured, preview }`.
 * 5. Extras: preset-aware defaults, list parsing, safe parsing of persisted corrupt JSON, and
 *    configurable widget/buffer/validation values for Studio.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_STT_CONFIG,
  HARDWARE_PRESETS,
  generateEphemeralSecret,
  getHardwarePreset,
} from '@mia/core';
import type {
  BufferLimitsConfig,
  BusinessPersonaConfig,
  HardwarePresetId,
  LLMConfig,
  LLMProviderId,
  SttConfig,
  SttProviderId,
  ValidationLimitsConfig,
} from '@mia/core';
import type { IntegrationsConfig } from '@mia/integrations';
import type { MiaRuntimeConfig, SecretStatus, StudioSanitizedConfig } from './types.js';
import type { MiaStorage } from '@mia/core';

export const RUNTIME_CONFIG_KEY = 'runtime_config';
export const SESSION_SECRET_KEY = 'session_secret';

export const DEFAULT_PERSONA: BusinessPersonaConfig = {
  businessName: 'MIA Atelier',
  businessDescription:
    'A friendly local studio for handmade ceramics, custom tableware, and creative workshops.',
  agentName: 'Mia',
  tone: 'warm, concise, and helpful',
  customInstructions: '',
  fallbackContact: '',
  quickReplies: ['What do you offer?', 'Pricing', 'Book a visit'],
};

export const DEFAULT_WIDGET = {
  title: 'Chat with us',
  subtitle: 'We usually reply within a few minutes',
  accentColor: '#6d5dfc',
  theme: 'auto' as const,
  position: 'bottom-right' as const,
  lang: 'en',
  quickReplies: ['What do you offer?', 'Pricing', 'Book a visit'],
};

export const DEFAULT_BUFFER_LIMITS: BufferLimitsConfig = {
  baseDebounceMs: 2_500,
  typingExtendMs: 3_000,
  incompleteExtendMs: 2_500,
  fastFlushMs: 600,
  maxBatchMessages: 8,
  maxBatchChars: 2_000,
  dailyMessageLimit: 200,
  floodWindowMs: 60_000,
  floodMaxBatches: 3,
  floodMaxMessagesPerBatch: 5,
  banDurationMs: 10 * 60_000,
  sessionTtlMs: 24 * 60 * 60_000,
};

export const DEFAULT_VALIDATION_LIMITS: ValidationLimitsConfig = {
  minNameLength: 2,
  minPhoneDigits: 10,
  maxPhoneDigits: 15,
  minRequestLength: 5,
  leadCooldownMs: 60_000,
  maxDailyEscalations: 3,
};

export const DEFAULT_LLM_CONFIG: LLMConfig = {
  provider: 'ollama',
  presetId: 'recommended_8_16gb',
  baseUrl: 'http://localhost:11434/v1',
  apiKey: '',
  model: 'qwen3.5:4b',
  temperature: 0.4,
  maxTokens: 1_024,
  requestTimeoutMs: 60_000,
};

export const DEFAULT_INTEGRATIONS: IntegrationsConfig = {
  amocrm: { enabled: false, subdomainOrUrl: '', accessToken: '' },
  bitrix24: { enabled: false, webhookUrl: '' },
  sheets: {
    enabled: false,
    spreadsheetId: '',
    sheetName: 'Leads',
    accessToken: '',
    serviceAccountEmail: '',
    privateKey: '',
    webhookUrl: '',
  },
  telegram: { enabled: false, botToken: '', ownerChatIds: [], adminChatIds: [] },
  smtp: {
    enabled: false,
    host: '',
    port: 587,
    secure: false,
    requireTls: true,
    user: '',
    pass: '',
    from: '',
    ownerRecipients: [],
    adminRecipients: [],
  },
  webhook: { enabled: false, url: '', secret: '' },
};

export function createDefaultRuntimeConfig(): MiaRuntimeConfig {
  return {
    llm: { ...DEFAULT_LLM_CONFIG },
    stt: { ...DEFAULT_STT_CONFIG },
    persona: { ...DEFAULT_PERSONA, quickReplies: [...(DEFAULT_PERSONA.quickReplies ?? [])] },
    widget: { ...DEFAULT_WIDGET, quickReplies: [...DEFAULT_WIDGET.quickReplies] },
    buffer: { ...DEFAULT_BUFFER_LIMITS },
    validation: { ...DEFAULT_VALIDATION_LIMITS },
    integrations: structuredClone(DEFAULT_INTEGRATIONS),
    allowedOrigins: ['*'],
  };
}

/* -------------------------------------------------------------------------------------------------
 * Env parsing
 * ------------------------------------------------------------------------------------------------ */

export type EnvLike = Record<string, string | undefined>;

function envString(env: EnvLike, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function envBool(env: EnvLike, key: string): boolean | undefined {
  const value = envString(env, key)?.toLowerCase();
  if (value === undefined) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return undefined;
}

function envInt(env: EnvLike, key: string): number | undefined {
  const value = envString(env, key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
}

function envNumber(env: EnvLike, key: string): number | undefined {
  const value = envString(env, key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function envList(env: EnvLike, key: string): string[] | undefined {
  const value = envString(env, key);
  if (value === undefined) return undefined;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

const PROVIDERS: readonly LLMProviderId[] = [
  'ollama',
  'llamacpp',
  'openrouter',
  'openai',
  'gemini',
  'custom',
];

const PRESET_IDS: readonly HardwarePresetId[] = [
  'recommended_8_16gb',
  'weak_cpu_8gb',
  'medium_16gb',
  'powerful_gpu_24gb',
  'cloud_byok',
];

const STT_PROVIDERS: readonly SttProviderId[] = ['whisper_local', 'openai_compat', 'custom'];

/** `"auto"`, `"none"` and blanks all mean "let Whisper detect the language". */
function normalizeLanguageHint(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '' || normalized === 'auto' || normalized === 'none') return undefined;
  return value.trim();
}

function configFromEnv(env: EnvLike): MiaRuntimeConfig {
  const config = createDefaultRuntimeConfig();

  const presetId = envString(env, 'MIA_LLM_PRESET');
  if (presetId && (PRESET_IDS as readonly string[]).includes(presetId)) {
    const preset = getHardwarePreset(presetId as HardwarePresetId);
    if (preset) {
      config.llm.presetId = preset.id;
      config.llm.provider = preset.provider;
      config.llm.baseUrl = preset.baseUrl;
      config.llm.model = preset.defaultModel;
    }
  }

  const provider = envString(env, 'MIA_LLM_PROVIDER');
  if (provider && (PROVIDERS as readonly string[]).includes(provider)) {
    config.llm.provider = provider as LLMProviderId;
  }
  config.llm.baseUrl = envString(env, 'MIA_LLM_BASE_URL') ?? config.llm.baseUrl;
  config.llm.model = envString(env, 'MIA_LLM_MODEL') ?? config.llm.model;
  config.llm.apiKey = envString(env, 'MIA_LLM_API_KEY') ?? config.llm.apiKey;
  config.llm.temperature = envNumber(env, 'MIA_LLM_TEMPERATURE') ?? config.llm.temperature;
  config.llm.maxTokens = envInt(env, 'MIA_LLM_MAX_TOKENS') ?? config.llm.maxTokens;
  config.llm.requestTimeoutMs = envInt(env, 'MIA_LLM_TIMEOUT_MS') ?? config.llm.requestTimeoutMs;
  const supportsVision = envBool(env, 'MIA_LLM_SUPPORTS_VISION');
  if (supportsVision !== undefined) config.llm.supportsVision = supportsVision;

  config.stt.enabled = envBool(env, 'MIA_STT_ENABLED') ?? config.stt.enabled;
  const sttProvider = envString(env, 'MIA_STT_PROVIDER');
  if (sttProvider && (STT_PROVIDERS as readonly string[]).includes(sttProvider)) {
    config.stt.provider = sttProvider as SttProviderId;
  }
  config.stt.baseUrl = envString(env, 'MIA_STT_BASE_URL') ?? config.stt.baseUrl;
  config.stt.apiKey = envString(env, 'MIA_STT_API_KEY') ?? config.stt.apiKey;
  config.stt.model = envString(env, 'MIA_STT_MODEL') ?? config.stt.model;
  const sttLanguage = normalizeLanguageHint(envString(env, 'MIA_STT_LANGUAGE'));
  if (sttLanguage) config.stt.language = sttLanguage;
  const sttTimeoutMs = envInt(env, 'MIA_STT_TIMEOUT_MS');
  if (sttTimeoutMs !== undefined && sttTimeoutMs > 0) config.stt.timeoutMs = sttTimeoutMs;
  const sttMaxAudioBytes = envInt(env, 'MIA_STT_MAX_AUDIO_BYTES');
  if (sttMaxAudioBytes !== undefined && sttMaxAudioBytes > 0) {
    config.stt.maxAudioBytes = sttMaxAudioBytes;
  }

  config.persona.businessName = envString(env, 'MIA_BUSINESS_NAME') ?? config.persona.businessName;
  config.persona.businessDescription =
    envString(env, 'MIA_BUSINESS_DESCRIPTION') ?? config.persona.businessDescription;
  config.persona.agentName = envString(env, 'MIA_AGENT_NAME') ?? config.persona.agentName;
  config.persona.tone = envString(env, 'MIA_TONE') ?? config.persona.tone;
  config.persona.customInstructions =
    envString(env, 'MIA_CUSTOM_INSTRUCTIONS') ?? config.persona.customInstructions;
  config.persona.fallbackContact = envString(env, 'MIA_FALLBACK_CONTACT') ?? config.persona.fallbackContact;
  const personaQuickReplies = envList(env, 'MIA_PERSONA_QUICK_REPLIES');
  if (personaQuickReplies) config.persona.quickReplies = personaQuickReplies;

  config.widget.title = envString(env, 'MIA_WIDGET_TITLE') ?? config.widget.title;
  config.widget.subtitle = envString(env, 'MIA_WIDGET_SUBTITLE') ?? config.widget.subtitle;
  config.widget.accentColor = envString(env, 'MIA_WIDGET_ACCENT') ?? config.widget.accentColor;
  const theme = envString(env, 'MIA_WIDGET_THEME');
  if (theme === 'light' || theme === 'dark' || theme === 'auto') config.widget.theme = theme;
  const position = envString(env, 'MIA_WIDGET_POSITION');
  if (position === 'bottom-left' || position === 'bottom-right') config.widget.position = position;
  config.widget.lang = envString(env, 'MIA_WIDGET_LANG') ?? config.widget.lang;
  const widgetQuickReplies = envList(env, 'MIA_WIDGET_QUICK_REPLIES');
  if (widgetQuickReplies) config.widget.quickReplies = widgetQuickReplies;

  config.allowedOrigins = envList(env, 'MIA_ALLOWED_ORIGINS') ?? config.allowedOrigins;
  config.buffer.dailyMessageLimit =
    envInt(env, 'MIA_DAILY_MESSAGE_LIMIT') ?? config.buffer.dailyMessageLimit;

  const integrations = config.integrations;

  if (integrations.amocrm) {
    integrations.amocrm.enabled = envBool(env, 'AMOCRM_ENABLED') ?? integrations.amocrm.enabled;
    integrations.amocrm.subdomainOrUrl =
      envString(env, 'AMOCRM_SUBDOMAIN_OR_URL') ?? integrations.amocrm.subdomainOrUrl;
    integrations.amocrm.accessToken =
      envString(env, 'AMOCRM_ACCESS_TOKEN') ?? integrations.amocrm.accessToken;
    integrations.amocrm.pipelineId = envInt(env, 'AMOCRM_PIPELINE_ID') ?? integrations.amocrm.pipelineId;
    integrations.amocrm.statusId = envInt(env, 'AMOCRM_STATUS_ID') ?? integrations.amocrm.statusId;
  }

  if (integrations.bitrix24) {
    integrations.bitrix24.enabled = envBool(env, 'BITRIX24_ENABLED') ?? integrations.bitrix24.enabled;
    integrations.bitrix24.webhookUrl =
      envString(env, 'BITRIX24_WEBHOOK_URL') ?? integrations.bitrix24.webhookUrl;
    integrations.bitrix24.assignedById =
      envInt(env, 'BITRIX24_ASSIGNED_BY_ID') ?? integrations.bitrix24.assignedById;
    integrations.bitrix24.sourceId = envString(env, 'BITRIX24_SOURCE_ID') ?? integrations.bitrix24.sourceId;
  }

  if (integrations.sheets) {
    integrations.sheets.enabled = envBool(env, 'SHEETS_ENABLED') ?? integrations.sheets.enabled;
    integrations.sheets.spreadsheetId =
      envString(env, 'SHEETS_SPREADSHEET_ID') ?? integrations.sheets.spreadsheetId;
    integrations.sheets.sheetName = envString(env, 'SHEETS_SHEET_NAME') ?? integrations.sheets.sheetName;
    integrations.sheets.accessToken =
      envString(env, 'SHEETS_ACCESS_TOKEN') ?? integrations.sheets.accessToken;
    integrations.sheets.serviceAccountEmail =
      envString(env, 'SHEETS_SERVICE_ACCOUNT_EMAIL') ?? integrations.sheets.serviceAccountEmail;
    const privateKey = envString(env, 'SHEETS_PRIVATE_KEY');
    if (privateKey) integrations.sheets.privateKey = privateKey.replace(/\\n/gu, '\n');
    integrations.sheets.webhookUrl = envString(env, 'SHEETS_WEBHOOK_URL') ?? integrations.sheets.webhookUrl;
  }

  if (integrations.telegram) {
    const botToken = envString(env, 'TELEGRAM_BOT_TOKEN') ?? envString(env, 'MIA_TELEGRAM_BOT_TOKEN');
    if (botToken) {
      integrations.telegram.botToken = botToken;
      integrations.telegram.enabled = true;
    }
    integrations.telegram.enabled = envBool(env, 'TELEGRAM_ENABLED') ?? integrations.telegram.enabled;
    const owners = envList(env, 'TELEGRAM_OWNER_CHAT_IDS');
    if (owners) integrations.telegram.ownerChatIds = owners;
    const admins = envList(env, 'TELEGRAM_ADMIN_CHAT_IDS');
    if (admins) integrations.telegram.adminChatIds = admins;
  }

  if (integrations.smtp) {
    integrations.smtp.enabled = envBool(env, 'SMTP_ENABLED') ?? integrations.smtp.enabled;
    integrations.smtp.host = envString(env, 'SMTP_HOST') ?? integrations.smtp.host;
    integrations.smtp.port = envInt(env, 'SMTP_PORT') ?? integrations.smtp.port;
    integrations.smtp.secure = envBool(env, 'SMTP_SECURE') ?? integrations.smtp.secure ?? false;
    integrations.smtp.requireTls = envBool(env, 'SMTP_REQUIRE_TLS') ?? integrations.smtp.requireTls ?? true;
    integrations.smtp.user = envString(env, 'SMTP_USER') ?? integrations.smtp.user;
    integrations.smtp.pass = envString(env, 'SMTP_PASS') ?? integrations.smtp.pass;
    integrations.smtp.from = envString(env, 'SMTP_FROM') ?? integrations.smtp.from;
    const owners = envList(env, 'SMTP_OWNER_RECIPIENTS');
    if (owners) integrations.smtp.ownerRecipients = owners;
    const admins = envList(env, 'SMTP_ADMIN_RECIPIENTS');
    if (admins) integrations.smtp.adminRecipients = admins;
  }

  if (integrations.webhook) {
    integrations.webhook.enabled = envBool(env, 'WEBHOOK_ENABLED') ?? integrations.webhook.enabled;
    integrations.webhook.url = envString(env, 'WEBHOOK_URL') ?? integrations.webhook.url;
    integrations.webhook.secret = envString(env, 'WEBHOOK_SECRET') ?? integrations.webhook.secret;
  }

  return config;
}

/* -------------------------------------------------------------------------------------------------
 * Deep merge + secret preservation
 * ------------------------------------------------------------------------------------------------ */

export type DeepPartial<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends (...args: never[]) => unknown
    ? T[K]
    : NonNullable<T[K]> extends readonly unknown[]
      ? T[K]
      : NonNullable<T[K]> extends object
        ? DeepPartial<NonNullable<T[K]>>
        : T[K];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined || patch === null) return base;
  if (Array.isArray(patch)) return patch as unknown as T;
  if (isPlainObject(base) && isPlainObject(patch)) {
    const result: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || value === null) continue;
      result[key] = deepMerge((base as Record<string, unknown>)[key], value);
    }
    return result as T;
  }
  return patch as T;
}

/** Placeholder values the Studio may echo back unchanged; they must never overwrite real secrets. */
export function isMaskedSecret(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (trimmed === '') return true;
  if (trimmed === '[configured]' || trimmed === '********' || trimmed === '***') return true;
  return /^•+/u.test(trimmed);
}

const SECRET_PATHS: ReadonlyArray<readonly string[]> = [
  ['llm', 'apiKey'],
  ['stt', 'apiKey'],
  ['integrations', 'amocrm', 'accessToken'],
  ['integrations', 'bitrix24', 'webhookUrl'],
  ['integrations', 'sheets', 'accessToken'],
  ['integrations', 'sheets', 'privateKey'],
  ['integrations', 'telegram', 'botToken'],
  ['integrations', 'smtp', 'pass'],
  ['integrations', 'webhook', 'secret'],
];

function readPath(target: unknown, segments: readonly string[]): unknown {
  let current: unknown = target;
  for (const segment of segments) {
    if (!isPlainObject(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function deletePath(target: unknown, segments: readonly string[]): void {
  let current: unknown = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (!isPlainObject(current)) return;
    current = current[segments[index] as string];
  }
  if (isPlainObject(current)) delete current[segments[segments.length - 1] as string];
}

/** Merges a Studio patch, ignoring empty/masked secret placeholders. */
export function mergeConfigUpdate(
  current: MiaRuntimeConfig,
  patch: DeepPartial<MiaRuntimeConfig>,
): MiaRuntimeConfig {
  const clone = structuredClone(patch) as Record<string, unknown>;
  for (const secretPath of SECRET_PATHS) {
    const value = readPath(clone, secretPath);
    if (value !== undefined && isMaskedSecret(value)) deletePath(clone, secretPath);
  }
  return deepMerge(current, clone);
}

/**
 * Removes every secret-bearing path from an incoming update.
 *
 * Config import accepts bundles produced by another instance, so this must drop *all* secret values
 * (masked placeholders and raw strings alike): an imported template can never overwrite the real
 * credentials already stored on this deployment. Credentials stay Studio/env-owned.
 */
export function stripSecretsFromUpdate(
  patch: DeepPartial<MiaRuntimeConfig>,
): DeepPartial<MiaRuntimeConfig> {
  const clone = structuredClone(patch) as Record<string, unknown>;
  for (const secretPath of SECRET_PATHS) deletePath(clone, secretPath);
  return clone as DeepPartial<MiaRuntimeConfig>;
}

/* -------------------------------------------------------------------------------------------------
 * Loader / secret / sanitizer
 * ------------------------------------------------------------------------------------------------ */

export function loadPersistedConfig(storage: MiaStorage): DeepPartial<MiaRuntimeConfig> | null {
  const raw = storage.getSetting(RUNTIME_CONFIG_KEY);
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? (parsed as DeepPartial<MiaRuntimeConfig>) : null;
  } catch {
    return null;
  }
}

export function loadRuntimeConfig(
  storage: MiaStorage,
  env: EnvLike = process.env,
  overrides?: DeepPartial<MiaRuntimeConfig>,
): MiaRuntimeConfig {
  const fromEnv = configFromEnv(env);
  const persisted = loadPersistedConfig(storage);
  const withPersisted = persisted ? deepMerge(fromEnv, persisted) : fromEnv;
  return overrides ? deepMerge(withPersisted, overrides) : withPersisted;
}

export function persistRuntimeConfig(storage: MiaStorage, config: MiaRuntimeConfig): void {
  storage.setSetting(RUNTIME_CONFIG_KEY, JSON.stringify(config));
}

/** Returns `MIA_SESSION_SECRET` when usable, otherwise a persisted-generated secret. */
export function resolveSessionSecret(storage: MiaStorage, env: EnvLike = process.env): string {
  const fromEnv = envString(env, 'MIA_SESSION_SECRET');
  if (fromEnv && fromEnv.length >= 16) return fromEnv;

  const stored = storage.getSetting(SESSION_SECRET_KEY);
  if (stored && stored.length >= 16) return stored;

  const generated = generateEphemeralSecret();
  storage.setSetting(SESSION_SECRET_KEY, generated);
  return generated;
}

export interface StudioEnvFlags {
  telegramBotConfigured: boolean;
  universalWebhookProtected: boolean;
}

export function getStudioEnvFlags(env: EnvLike = process.env): StudioEnvFlags {
  return {
    telegramBotConfigured: Boolean(
      envString(env, 'TELEGRAM_BOT_TOKEN') ?? envString(env, 'MIA_TELEGRAM_BOT_TOKEN'),
    ),
    universalWebhookProtected: Boolean(
      envString(env, 'MIA_WEBHOOK_SECRET') ?? envString(env, 'MIA_UNIVERSAL_WEBHOOK_SECRET'),
    ),
  };
}

function secretStatus(value: string | undefined): SecretStatus {
  if (typeof value !== 'string' || value.trim() === '') return { configured: false, preview: '' };
  const trimmed = value.trim();
  const tail = trimmed.length > 4 ? trimmed.slice(-4) : '';
  return { configured: true, preview: tail === '' ? '••••' : `••••${tail}` };
}

export function sanitizeConfigForStudio(
  config: MiaRuntimeConfig,
  envFlags: StudioEnvFlags = { telegramBotConfigured: false, universalWebhookProtected: false },
): StudioSanitizedConfig {
  const integrations = config.integrations;
  const stt = config.stt ?? DEFAULT_STT_CONFIG;
  return {
    llm: { ...config.llm, apiKey: secretStatus(config.llm.apiKey) },
    stt: { ...stt, apiKey: secretStatus(stt.apiKey) },
    persona: { ...config.persona, quickReplies: [...(config.persona.quickReplies ?? [])] },
    widget: { ...config.widget, quickReplies: [...config.widget.quickReplies] },
    buffer: { ...config.buffer },
    validation: { ...config.validation },
    integrations: {
      amocrm: {
        enabled: integrations.amocrm?.enabled ?? false,
        subdomainOrUrl: integrations.amocrm?.subdomainOrUrl ?? '',
        ...(integrations.amocrm?.pipelineId !== undefined
          ? { pipelineId: integrations.amocrm.pipelineId }
          : {}),
        ...(integrations.amocrm?.statusId !== undefined ? { statusId: integrations.amocrm.statusId } : {}),
        accessToken: secretStatus(integrations.amocrm?.accessToken),
      },
      bitrix24: {
        enabled: integrations.bitrix24?.enabled ?? false,
        ...(integrations.bitrix24?.assignedById !== undefined
          ? { assignedById: integrations.bitrix24.assignedById }
          : {}),
        ...(integrations.bitrix24?.sourceId !== undefined
          ? { sourceId: integrations.bitrix24.sourceId }
          : {}),
        webhookUrl: secretStatus(integrations.bitrix24?.webhookUrl),
      },
      sheets: {
        enabled: integrations.sheets?.enabled ?? false,
        spreadsheetId: integrations.sheets?.spreadsheetId ?? '',
        sheetName: integrations.sheets?.sheetName ?? '',
        ...(integrations.sheets?.serviceAccountEmail
          ? { serviceAccountEmail: integrations.sheets.serviceAccountEmail }
          : {}),
        ...(integrations.sheets?.webhookUrl ? { webhookUrl: integrations.sheets.webhookUrl } : {}),
        accessToken: secretStatus(integrations.sheets?.accessToken),
        privateKey: secretStatus(integrations.sheets?.privateKey),
      },
      telegram: {
        enabled: integrations.telegram?.enabled ?? false,
        ownerChatIds: [...(integrations.telegram?.ownerChatIds ?? [])],
        adminChatIds: [...(integrations.telegram?.adminChatIds ?? [])],
        botToken: secretStatus(integrations.telegram?.botToken),
      },
      smtp: {
        enabled: integrations.smtp?.enabled ?? false,
        host: integrations.smtp?.host ?? '',
        port: integrations.smtp?.port ?? 587,
        secure: integrations.smtp?.secure ?? false,
        requireTls: integrations.smtp?.requireTls ?? false,
        user: integrations.smtp?.user ?? '',
        from: integrations.smtp?.from ?? '',
        ownerRecipients: [...(integrations.smtp?.ownerRecipients ?? [])],
        adminRecipients: [...(integrations.smtp?.adminRecipients ?? [])],
        pass: secretStatus(integrations.smtp?.pass),
      },
      webhook: {
        enabled: integrations.webhook?.enabled ?? false,
        url: integrations.webhook?.url ?? '',
        secret: secretStatus(integrations.webhook?.secret),
      },
    },
    channels: {
      telegramBotConfigured: envFlags.telegramBotConfigured,
      universalWebhookProtected: envFlags.universalWebhookProtected,
      allowedOrigins: [...config.allowedOrigins],
    },
    presets: HARDWARE_PRESETS,
  };
}

/** Default paths used by the server binary and tests. */
export function resolveRepoPaths(env: EnvLike = process.env): {
  dataDir: string;
  knowledgeDir: string;
  widgetScriptPath: string;
  studioDistPath: string;
} {
  // Works from both `apps/server/src` (tsx) and `apps/server/dist` (built): ../../.. is the repo root.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const dataDir = path.resolve(envString(env, 'MIA_DATA_DIR') ?? path.join(repoRoot, 'data'));
  return {
    dataDir,
    knowledgeDir: path.resolve(
      envString(env, 'MIA_KNOWLEDGE_DIR') ?? path.join(repoRoot, 'knowledge'),
    ),
    widgetScriptPath: path.resolve(
      envString(env, 'MIA_WIDGET_SCRIPT') ??
        path.join(repoRoot, 'packages', 'widget', 'dist', 'mia-widget.js'),
    ),
    studioDistPath: path.resolve(
      envString(env, 'MIA_STUDIO_DIST') ?? path.join(repoRoot, 'apps', 'studio', 'dist'),
    ),
  };
}
