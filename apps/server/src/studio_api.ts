/**
 * Studio administration API (`/api/studio`).
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: editing prompts/knowledge/CRM required manual .env edits and a restart; no safe way
 *    to test integrations, and secrets were echoed back in settings UIs.
 * 2. Integration: Studio UI reads/writes the persisted runtime config, hot-reloads knowledge, tests
 *    LLM/CRM connections, and shows overview/audit data.
 * 3. Weaknesses: path traversal in knowledge editors, masked secrets overwriting real ones, and
 *    config changes not reaching the running engine.
 * 4. Design: optional bearer auth, Zod-validated partial patches merged with secret preservation,
 *    `onConfigChanged` live reload, strict knowledge path confinement + extension allowlist, and
 *    sanitized DTOs only.
 * 5. Extras: file size limits, no-store responses, live BM25 search, and per-sink connection tests.
 *
 * v1.0 Studio upgrades:
 * - Ollama discovery probes `<origin>/api/tags` with a hard 3s timeout and always answers with a DTO
 *   (`reachable: false` + clean error instead of a 500 when Ollama is down).
 * - The Dialog Simulator runs the *real* engine against a throwaway `:memory:` storage, a dry-run
 *   lead sink and the live model/knowledge so Studio can replay scenarios without touching CRM data.
 * - Config export redacts every secret preview; import strips all secret paths so a shared template
 *   can never overwrite real credentials.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { MiaEngine, MiaStorage, SttClient, createLLMClient } from '@mia/core';
import type {
  BusinessPersonaConfig,
  KnowledgeBase,
  KnowledgeCitation,
  LLMClient,
  LLMConfig,
  LLMConnectionTestResult,
  SinkDispatchResult,
  SttConnectionTestResult,
  SupportedLanguage,
  ValidationLimitsConfig,
} from '@mia/core';
import type { LeadSinkDispatcher } from '@mia/integrations';
import type {
  ExportedConfigBundle,
  MiaRuntimeConfig,
  OllamaDiscoveredModel,
  OllamaDiscoveryResponse,
  SecretStatus,
  SimulationResponse,
  SimulationToolTrace,
  SimulationTurnTrace,
  StudioOverviewStats,
  StudioSanitizedConfig,
} from './types.js';
import {
  mergeConfigUpdate,
  persistRuntimeConfig,
  sanitizeConfigForStudio,
  stripSecretsFromUpdate,
  type DeepPartial,
  type StudioEnvFlags,
} from './config.js';

const MAX_KNOWLEDGE_FILE_BYTES = 2_000_000;
const ALLOWED_KNOWLEDGE_EXTENSIONS = new Set(['.md', '.txt', '.json']);

/** Hard cap for Studio JSON bodies (simulation transcripts, imported config bundles). */
const MAX_STUDIO_JSON_BYTES = 256_000;
const OLLAMA_TIMEOUT_MS = 3_000;
const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';
const MAX_SIMULATION_TURNS = 10;
const MAX_SIMULATION_MESSAGE_CHARS = 4_000;
const MAX_SIMULATION_TOOL_TRACES = 20;

const OLLAMA_TAG_ENTRY_SCHEMA = z.object({
  name: z.string().max(200).optional(),
  model: z.string().max(200).optional(),
  size: z.number().min(0).max(10_000_000_000_000).optional(),
  modified_at: z.string().max(100).optional(),
  details: z
    .object({
      parameter_size: z.string().max(60).optional(),
      quantization_level: z.string().max(60).optional(),
    })
    .optional(),
});

const OLLAMA_TAGS_PAYLOAD_SCHEMA = z.object({
  models: z.array(z.unknown()).max(1_000).optional(),
});

const SimulationSchema = z.object({
  messages: z
    .array(z.string().trim().min(1).max(MAX_SIMULATION_MESSAGE_CHARS))
    .min(1)
    .max(MAX_SIMULATION_TURNS),
  langHint: z
    .string()
    .trim()
    .min(2)
    .max(35)
    .regex(/^[A-Za-z][A-Za-z0-9_-]*$/u, 'langHint must be a language tag such as "en" or "pt-BR".')
    .optional(),
});

const SecretInputSchema = z.union([
  z.string().max(20_000),
  z.object({ configured: z.boolean(), preview: z.string().max(300) }),
]);

const LlmSchema = z.object({
  provider: z.enum(['ollama', 'llamacpp', 'openrouter', 'openai', 'gemini', 'custom']).optional(),
  presetId: z
    .enum(['recommended_8_16gb', 'weak_cpu_8gb', 'medium_16gb', 'powerful_gpu_24gb', 'cloud_byok'])
    .optional(),
  baseUrl: z
    .string()
    .min(1)
    .max(500)
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'Base URL must be a valid http(s) URL')
    .optional(),
  apiKey: SecretInputSchema.optional(),
  model: z.string().min(1).max(200).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(200_000).optional(),
  requestTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  supportsVision: z.boolean().optional(),
});

const SttLanguageSchema = z
  .string()
  .max(35)
  .refine(
    (value) => {
      const normalized = value.trim();
      return (
        normalized === '' ||
        normalized.toLowerCase() === 'auto' ||
        /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})?$/u.test(normalized)
      );
    },
    'Language must be a tag such as "ru" or "en", or empty for auto-detection',
  )
  .transform((value) => {
    const normalized = value.trim();
    return normalized.toLowerCase() === 'auto' ? '' : normalized;
  });

const SttSchema = z.object({
  enabled: z.boolean().optional(),
  provider: z.enum(['whisper_local', 'openai_compat', 'custom']).optional(),
  baseUrl: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'Base URL must be a valid http(s) URL')
    .optional(),
  apiKey: SecretInputSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  language: SttLanguageSchema.optional(),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  maxAudioBytes: z.number().int().min(1_024).max(52_428_800).optional(),
});

const PersonaSchema = z.object({
  businessName: z.string().max(200).optional(),
  businessDescription: z.string().max(2_000).optional(),
  agentName: z.string().max(80).optional(),
  tone: z.string().max(300).optional(),
  customInstructions: z.string().max(8_000).optional(),
  fallbackContact: z.string().max(300).optional(),
  quickReplies: z.array(z.string().max(120)).max(12).optional(),
});

const WidgetSchema = z.object({
  title: z.string().max(120).optional(),
  subtitle: z.string().max(200).optional(),
  accentColor: z.string().max(40).optional(),
  theme: z.enum(['light', 'dark', 'auto']).optional(),
  position: z.enum(['bottom-right', 'bottom-left']).optional(),
  lang: z.string().max(35).optional(),
  quickReplies: z.array(z.string().max(120)).max(12).optional(),
});

const BufferSchema = z.object({
  baseDebounceMs: z.number().int().min(50).max(60_000).optional(),
  typingExtendMs: z.number().int().min(0).max(60_000).optional(),
  incompleteExtendMs: z.number().int().min(0).max(60_000).optional(),
  fastFlushMs: z.number().int().min(0).max(60_000).optional(),
  maxBatchMessages: z.number().int().min(1).max(100).optional(),
  maxBatchChars: z.number().int().min(1).max(100_000).optional(),
  dailyMessageLimit: z.number().int().min(-1).max(100_000).optional(),
  floodWindowMs: z.number().int().min(1_000).max(3_600_000).optional(),
  floodMaxBatches: z.number().int().min(1).max(100).optional(),
  floodMaxMessagesPerBatch: z.number().int().min(1).max(100).optional(),
  banDurationMs: z.number().int().min(0).max(86_400_000).optional(),
  sessionTtlMs: z.number().int().min(60_000).max(31_536_000_000).optional(),
});

const ValidationSchema = z.object({
  minNameLength: z.number().int().min(1).max(50).optional(),
  minPhoneDigits: z.number().int().min(1).max(30).optional(),
  maxPhoneDigits: z.number().int().min(1).max(30).optional(),
  minRequestLength: z.number().int().min(1).max(2_000).optional(),
  leadCooldownMs: z.number().int().min(0).max(86_400_000).optional(),
  maxDailyEscalations: z.number().int().min(0).max(1_000).optional(),
});

const AmocrmSchema = z.object({
  enabled: z.boolean().optional(),
  subdomainOrUrl: z.string().max(300).optional(),
  accessToken: SecretInputSchema.optional(),
  pipelineId: z.number().int().min(1).optional(),
  statusId: z.number().int().min(1).optional(),
});

const BitrixSchema = z.object({
  enabled: z.boolean().optional(),
  webhookUrl: SecretInputSchema.optional(),
  assignedById: z.number().int().min(1).optional(),
  sourceId: z.string().max(100).optional(),
});

const SheetsSchema = z.object({
  enabled: z.boolean().optional(),
  spreadsheetId: z.string().max(200).optional(),
  sheetName: z.string().max(200).optional(),
  accessToken: SecretInputSchema.optional(),
  serviceAccountEmail: z.string().max(300).optional(),
  privateKey: SecretInputSchema.optional(),
  webhookUrl: z.string().max(2_000).optional(),
});

const TelegramSchema = z.object({
  enabled: z.boolean().optional(),
  botToken: SecretInputSchema.optional(),
  ownerChatIds: z.array(z.string().max(64)).max(50).optional(),
  adminChatIds: z.array(z.string().max(64)).max(50).optional(),
});

const SmtpSchema = z.object({
  enabled: z.boolean().optional(),
  host: z.string().max(300).optional(),
  port: z.number().int().min(1).max(65_535).optional(),
  secure: z.boolean().optional(),
  requireTls: z.boolean().optional(),
  user: z.string().max(300).optional(),
  pass: SecretInputSchema.optional(),
  from: z.string().max(300).optional(),
  ownerRecipients: z.array(z.string().max(300)).max(50).optional(),
  adminRecipients: z.array(z.string().max(300)).max(50).optional(),
});

const WebhookSchema = z.object({
  enabled: z.boolean().optional(),
  url: z.string().max(2_000).optional(),
  secret: SecretInputSchema.optional(),
});

const IntegrationsPatchSchema = z.object({
  amocrm: AmocrmSchema.optional(),
  bitrix24: BitrixSchema.optional(),
  sheets: SheetsSchema.optional(),
  telegram: TelegramSchema.optional(),
  smtp: SmtpSchema.optional(),
  webhook: WebhookSchema.optional(),
});

const ConfigPatchSchema = z.object({
  llm: LlmSchema.optional(),
  stt: SttSchema.optional(),
  persona: PersonaSchema.optional(),
  widget: WidgetSchema.optional(),
  buffer: BufferSchema.optional(),
  validation: ValidationSchema.optional(),
  integrations: IntegrationsPatchSchema.optional(),
  allowedOrigins: z.array(z.string().max(300)).max(50).optional(),
});

const KnowledgeWriteSchema = z.object({
  content: z.string().max(MAX_KNOWLEDGE_FILE_BYTES),
});

const KnowledgeSearchSchema = z.object({
  query: z.string().trim().min(1).max(1_000),
  topK: z.number().int().min(1).max(20).optional(),
});

const TestLlmSchema = z.object({ llm: LlmSchema.optional() });
const TestSttSchema = z.object({ stt: SttSchema.optional() });
const TestIntegrationSchema = z.object({ sinkId: z.string().max(100).optional() });

export interface StudioRouterOptions {
  storage: MiaStorage;
  knowledge: KnowledgeBase;
  knowledgeDir: string;
  getConfig: () => MiaRuntimeConfig;
  onConfigChanged: (config: MiaRuntimeConfig) => void | Promise<void>;
  getDispatcher: () => LeadSinkDispatcher | null;
  /** Live LLM client (reloadable proxy) used by the sandboxed simulator. */
  llm: LLMClient;
  /** Live persona object, mutated in place when Studio saves configuration. */
  persona: BusinessPersonaConfig;
  /** Live validation limits object, mutated in place when Studio saves configuration. */
  validationLimits: ValidationLimitsConfig;
  studioAdminToken?: string;
  envFlags?: StudioEnvFlags;
  /** Inject a fake LLM tester in tests. */
  llmTester?: (config: LLMConfig) => Promise<LLMConnectionTestResult>;
  /** Inject a fake fetch (Ollama discovery) in tests. */
  fetchFn?: typeof fetch;
  nowMs?: () => number;
}

interface ResolvedKnowledgePath {
  fullPath: string;
  name: string;
}

function resolveKnowledgePath(
  knowledgeDir: string,
  rawName: string,
): { ok: true; value: ResolvedKnowledgePath } | { ok: false; status: 400 | 403; message: string } {
  let name = rawName;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return { ok: false, status: 400, message: 'Invalid file name encoding.' };
  }
  name = name.trim();
  if (
    name === '' ||
    name.includes('\0') ||
    name.includes('\\') ||
    name.startsWith('/') ||
    /^[A-Za-z]:/u.test(name)
  ) {
    return { ok: false, status: 400, message: 'Invalid file name.' };
  }

  const normalized = path.posix.normalize(name);
  if (normalized.startsWith('../') || normalized === '..' || normalized.split('/').includes('..')) {
    return { ok: false, status: 403, message: 'Path traversal is not allowed.' };
  }
  const extension = path.posix.extname(normalized).toLowerCase();
  if (!ALLOWED_KNOWLEDGE_EXTENSIONS.has(extension)) {
    return { ok: false, status: 400, message: 'Only .md, .txt and .json files are supported.' };
  }

  const root = path.resolve(knowledgeDir);
  const fullPath = path.resolve(root, ...normalized.split('/'));
  if (fullPath !== root && !fullPath.startsWith(`${root}${path.sep}`)) {
    return { ok: false, status: 403, message: 'Path is outside the knowledge directory.' };
  }
  return { ok: true, value: { fullPath, name: normalized } };
}

async function listKnowledgeFiles(root: string): Promise<Array<{ name: string; sizeBytes: number; updatedAt: string }>> {
  const results: Array<{ name: string; sizeBytes: number; updatedAt: string }> = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        await walk(path.join(directory, entry.name), prefix === '' ? entry.name : `${prefix}/${entry.name}`);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_KNOWLEDGE_EXTENSIONS.has(extension)) continue;
      const fullPath = path.join(directory, entry.name);
      try {
        const info = await stat(fullPath);
        results.push({
          name: prefix === '' ? entry.name : `${prefix}/${entry.name}`,
          sizeBytes: info.size,
          updatedAt: info.mtime.toISOString(),
        });
      } catch {
        // Skip files that disappear during the scan.
      }
    }
  };
  await walk(root, '');
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

function equalTokens(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function noStore(c: Context): void {
  c.header('Cache-Control', 'no-store');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a JSON body with a hard size cap so Studio endpoints cannot be used as a memory sink. */
async function readLimitedJson(
  c: Context,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; message: string }> {
  const declaredLength = Number(c.req.header('content-length') ?? '');
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { ok: false, status: 413, message: 'Request body is too large.' };
  }

  let raw: string;
  try {
    raw = await c.req.text();
  } catch {
    return { ok: false, status: 400, message: 'Request body could not be read.' };
  }
  if (raw.length > maxBytes) {
    return { ok: false, status: 413, message: 'Request body is too large.' };
  }

  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, message: 'Request body must be valid JSON.' };
  }
}

/* -------------------------------------------------------------------------------------------------
 * Ollama discovery
 * ------------------------------------------------------------------------------------------------ */

/** Accepts only `http(s)` URLs and normalises them to the server origin (drops `/v1`). */
function normalizeOllamaBaseUrl(raw: string): { baseUrl: string; apiTagsUrl: string } | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // `origin` drops credentials, paths (`/v1`), query strings and fragments — Ollama serves
  // `/api/tags` at the server root. Credentials are never echoed back in the response DTO.
  return { baseUrl: url.origin, apiTagsUrl: `${url.origin}/api/tags` };
}

function defaultOllamaBaseUrl(config: MiaRuntimeConfig): string {
  if (config.llm.provider === 'ollama' || config.llm.provider === 'llamacpp') {
    const configured = config.llm.baseUrl?.trim() ?? '';
    if (configured !== '') return configured;
  }
  return DEFAULT_OLLAMA_BASE_URL;
}

function mapOllamaModels(payload: unknown): OllamaDiscoveredModel[] | null {
  const parsed = OLLAMA_TAGS_PAYLOAD_SCHEMA.safeParse(payload);
  if (!parsed.success) return null;

  const byName = new Map<string, OllamaDiscoveredModel>();
  for (const entry of parsed.data.models ?? []) {
    const candidate = OLLAMA_TAG_ENTRY_SCHEMA.safeParse(entry);
    if (!candidate.success) continue;
    const name = (candidate.data.name ?? candidate.data.model ?? '').trim();
    if (name === '' || byName.has(name)) continue;

    const size = candidate.data.size;
    byName.set(name, {
      name,
      ...(typeof size === 'number' && Number.isFinite(size) ? { sizeBytes: Math.trunc(size) } : {}),
      ...(candidate.data.modified_at ? { modifiedAt: candidate.data.modified_at } : {}),
      ...(candidate.data.details?.parameter_size
        ? { parameterSize: candidate.data.details.parameter_size }
        : {}),
      ...(candidate.data.details?.quantization_level
        ? { quantization: candidate.data.details.quantization_level }
        : {}),
    });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Clean, non-leaking message: never echoes upstream exceptions or stack traces. */
function describeOllamaFailure(error: unknown, baseUrl: string): string {
  const name = isRecord(error) ? error['name'] : undefined;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return `Ollama did not answer within ${OLLAMA_TIMEOUT_MS} ms at ${baseUrl}.`;
  }
  return `Could not reach Ollama at ${baseUrl}. Start it with "ollama serve" and try again.`;
}

/* -------------------------------------------------------------------------------------------------
 * Config export / import
 * ------------------------------------------------------------------------------------------------ */

function redactSecretStatus(status: SecretStatus): SecretStatus {
  // Keep only the "is it configured" bit: previews contain the last characters of real secrets.
  return { configured: status.configured, preview: '' };
}

/** Drops `user:pass@` userinfo — a base URL must never smuggle credentials into an export. */
function stripUrlCredentials(value: string): string {
  try {
    const url = new URL(value);
    if (url.username === '' && url.password === '') return value;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return value;
  }
}

function toExportableConfig(sanitized: StudioSanitizedConfig): ExportedConfigBundle['config'] {
  const integrations = sanitized.integrations;
  return {
    llm: {
      ...sanitized.llm,
      baseUrl: stripUrlCredentials(sanitized.llm.baseUrl),
      apiKey: redactSecretStatus(sanitized.llm.apiKey),
    },
    stt: {
      ...sanitized.stt,
      baseUrl: stripUrlCredentials(sanitized.stt.baseUrl),
      apiKey: redactSecretStatus(sanitized.stt.apiKey),
    },
    persona: sanitized.persona,
    widget: sanitized.widget,
    buffer: sanitized.buffer,
    validation: sanitized.validation,
    integrations: {
      amocrm: {
        ...integrations.amocrm,
        accessToken: redactSecretStatus(integrations.amocrm.accessToken),
      },
      bitrix24: {
        ...integrations.bitrix24,
        webhookUrl: redactSecretStatus(integrations.bitrix24.webhookUrl),
      },
      sheets: {
        ...integrations.sheets,
        accessToken: redactSecretStatus(integrations.sheets.accessToken),
        privateKey: redactSecretStatus(integrations.sheets.privateKey),
      },
      telegram: {
        ...integrations.telegram,
        botToken: redactSecretStatus(integrations.telegram.botToken),
      },
      smtp: { ...integrations.smtp, pass: redactSecretStatus(integrations.smtp.pass) },
      webhook: {
        ...integrations.webhook,
        secret: redactSecretStatus(integrations.webhook.secret),
      },
    },
  };
}

type ExtractedConfigPatch =
  | { ok: true; patch: DeepPartial<MiaRuntimeConfig> }
  | { ok: false; message: string; issues?: Array<{ path: string; message: string }> };

/** Accepts either an `ExportedConfigBundle` or a bare configuration patch. */
function extractConfigPatch(body: unknown): ExtractedConfigPatch {
  if (!isRecord(body)) {
    return { ok: false, message: 'Import payload must be a JSON object.' };
  }

  let candidate: unknown = body;
  if ('config' in body) {
    if (!isRecord(body['config'])) {
      return { ok: false, message: 'Import bundle "config" must be an object.' };
    }
    const version = body['schemaVersion'];
    if (version !== undefined && version !== 1) {
      return {
        ok: false,
        message: 'Unsupported config schemaVersion; expected 1.',
      };
    }
    candidate = body['config'];
  }

  const parsed = ConfigPatchSchema.safeParse(candidate);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    const primary = issues[0];
    return {
      ok: false,
      message: primary
        ? `Invalid configuration bundle: ${primary.path === '' ? 'value' : primary.path} — ${primary.message}`
        : 'Invalid configuration bundle.',
      issues,
    };
  }
  return { ok: true, patch: parsed.data as DeepPartial<MiaRuntimeConfig> };
}

/* -------------------------------------------------------------------------------------------------
 * Simulation traces
 * ------------------------------------------------------------------------------------------------ */

interface PendingToolTrace {
  name: string;
  status: 'started' | 'completed' | 'failed';
  summary?: string;
}

function finalizeToolTraces(states: readonly PendingToolTrace[]): SimulationToolTrace[] {
  return states.slice(0, MAX_SIMULATION_TOOL_TRACES).map((state) => ({
    name: state.name,
    // A tool that never reported back (LLM error / abort mid-round) is a failure for the user.
    status: state.status === 'completed' ? 'completed' : 'failed',
    ...(state.status === 'started'
      ? { summary: 'Interrupted before completion.' }
      : state.summary
        ? { summary: state.summary }
        : {}),
  }));
}

function mapSimulationCitations(
  citations: readonly KnowledgeCitation[],
): SimulationTurnTrace['citations'] {
  const result: SimulationTurnTrace['citations'] = [];
  const seen = new Set<string>();
  for (const citation of citations) {
    const key = `${citation.source}\u0000${citation.heading}\u0000${citation.chunkId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      source: citation.source,
      heading: citation.heading,
      score: Number.isFinite(citation.score) ? Math.round(citation.score * 1e6) / 1e6 : 0,
    });
    if (result.length >= 8) break;
  }
  return result;
}

function mapSimulationLead(lead: ReturnType<MiaStorage['getActiveLead']>): SimulationTurnTrace['activeLead'] {
  if (!lead) return null;
  return {
    id: lead.id,
    status: lead.status,
    name: lead.name,
    phoneNormalized: lead.phoneNormalized,
    requestSummary: lead.requestSummary,
  };
}

export function createStudioRouter(options: StudioRouterOptions): Hono {
  const router = new Hono();
  const adminToken = options.studioAdminToken?.trim() ?? '';

  router.use('*', async (c, next) => {
    noStore(c);
    if (adminToken === '') return await next();
    const authorization = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/iu.exec(authorization.trim());
    const provided = match?.[1]?.trim() ?? '';
    if (provided === '' || !equalTokens(provided, adminToken)) {
      return c.json({ error: 'unauthorized', message: 'Studio admin token required.' }, 401);
    }
    return await next();
  });

  router.get('/config', (c) => {
    const config = options.getConfig();
    return c.json(sanitizeConfigForStudio(config, options.envFlags));
  });

  const updateConfig = async (c: Context): Promise<Response> => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_body', message: 'Request body must be valid JSON.' }, 400);
    }
    const parsed = ConfigPatchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_config',
          message: 'Invalid configuration patch.',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      );
    }

    const merged = mergeConfigUpdate(options.getConfig(), parsed.data as DeepPartial<MiaRuntimeConfig>);
    persistRuntimeConfig(options.storage, merged);
    try {
      await options.onConfigChanged(merged);
    } catch (error) {
      return c.json(
        {
          error: 'reload_failed',
          message: error instanceof Error ? error.message : 'Configuration was saved but could not be applied.',
        },
        500,
      );
    }
    return c.json(sanitizeConfigForStudio(merged, options.envFlags));
  };

  // `PUT` is the historical Studio contract; `PATCH` is accepted as a semantic alias.
  router.put('/config', updateConfig);
  router.patch('/config', updateConfig);

  /*
   * Sanitized export/import. The export intentionally redacts secret previews too, so a bundle can be
   * committed to a repo or shared as a template without leaking credential fragments.
   */
  router.get('/config/export', (c) => {
    const sanitized = sanitizeConfigForStudio(options.getConfig(), options.envFlags);
    const now = options.nowMs ? options.nowMs() : Date.now();
    const bundle: ExportedConfigBundle = {
      schemaVersion: 1,
      exportedAt: new Date(now).toISOString(),
      config: toExportableConfig(sanitized),
    };
    c.header('Content-Disposition', 'attachment; filename="mia-config.json"');
    return c.json(bundle);
  });

  router.post('/config/import', async (c) => {
    const body = await readLimitedJson(c, MAX_STUDIO_JSON_BYTES);
    if (!body.ok) return c.json({ error: 'invalid_body', message: body.message }, body.status);

    const extracted = extractConfigPatch(body.value);
    if (!extracted.ok) {
      return c.json(
        {
          error: 'invalid_config',
          message: extracted.message,
          ...(extracted.issues ? { issues: extracted.issues } : {}),
        },
        400,
      );
    }

    // Credentials are never part of an import: keep whatever is already configured on this instance.
    const merged = mergeConfigUpdate(options.getConfig(), stripSecretsFromUpdate(extracted.patch));
    persistRuntimeConfig(options.storage, merged);
    try {
      await options.onConfigChanged(merged);
    } catch (error) {
      return c.json(
        {
          error: 'reload_failed',
          message:
            error instanceof Error
              ? error.message
              : 'Configuration was imported but could not be applied.',
        },
        500,
      );
    }
    return c.json(sanitizeConfigForStudio(merged, options.envFlags));
  });

  router.get('/ollama/models', async (c) => {
    const requested = c.req.query('baseUrl')?.trim() ?? '';
    const candidate = requested !== '' ? requested : defaultOllamaBaseUrl(options.getConfig());
    const normalized = normalizeOllamaBaseUrl(candidate);
    if (!normalized) {
      return c.json(
        { error: 'invalid_base_url', message: 'baseUrl must be a valid http(s) URL.' },
        400,
      );
    }

    const fetchFn = options.fetchFn ?? globalThis.fetch;
    try {
      const response = await fetchFn(normalized.apiTagsUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
      });

      if (!response.ok) {
        const discovery: OllamaDiscoveryResponse = {
          reachable: false,
          baseUrl: normalized.baseUrl,
          models: [],
          error: `Ollama answered with HTTP ${response.status}.`,
        };
        return c.json(discovery);
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        const discovery: OllamaDiscoveryResponse = {
          reachable: true,
          baseUrl: normalized.baseUrl,
          models: [],
          error: 'Ollama returned a response that is not valid JSON.',
        };
        return c.json(discovery);
      }

      const models = mapOllamaModels(payload);
      const discovery: OllamaDiscoveryResponse = {
        reachable: true,
        baseUrl: normalized.baseUrl,
        models: models ?? [],
        ...(models === null ? { error: 'Ollama returned an unexpected /api/tags payload.' } : {}),
      };
      return c.json(discovery);
    } catch (error) {
      const discovery: OllamaDiscoveryResponse = {
        reachable: false,
        baseUrl: normalized.baseUrl,
        models: [],
        error: describeOllamaFailure(error, normalized.baseUrl),
      };
      return c.json(discovery);
    }
  });

  router.post('/simulate', async (c) => {
    const body = await readLimitedJson(c, MAX_STUDIO_JSON_BYTES);
    if (!body.ok) return c.json({ error: 'invalid_body', message: body.message }, body.status);

    const parsed = SimulationSchema.safeParse(body.value);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_request',
          message: 'Invalid simulation request.',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      );
    }

    let sandbox: MiaStorage;
    try {
      // Isolated, ephemeral storage: simulator leads/escalations never reach the production DB (or CRM).
      sandbox = new MiaStorage({ path: ':memory:', dailyMessageLimit: -1 });
    } catch {
      return c.json(
        { error: 'simulation_failed', message: 'Could not create the isolated simulation storage.' },
        500,
      );
    }

    const sessionId = `sim_${randomUUID()}`;
    const langHint = parsed.data.langHint as SupportedLanguage | undefined;
    // Stop generating as soon as the Studio tab disconnects (no orphaned LLM work).
    const clientSignal = c.req.raw.signal;

    try {
      if (!options.knowledge.isLoaded) {
        try {
          await options.knowledge.load();
        } catch {
          // A missing knowledge base only means turns come back without citations.
        }
      }

      const engine = new MiaEngine({
        storage: sandbox,
        knowledge: options.knowledge,
        llm: options.llm,
        persona: options.persona,
        validationLimits: options.validationLimits,
        autoLoadKnowledge: false,
        onLeadEvent: async (): Promise<SinkDispatchResult[]> => [
          { sinkId: 'simulator', sinkName: 'Simulator (Dry-Run)', ok: true, attempts: 1, durationMs: 0 },
        ],
        // Never ping the owner/admin during a dry run.
        onAdminAlert: async () => undefined,
        onError: (error, phase) => console.warn(`[MIA][simulator:${phase}]`, error),
      });

      const turns: SimulationTurnTrace[] = [];
      let totalLatencyMs = 0;

      for (const message of parsed.data.messages) {
        if (clientSignal.aborted) break;
        const turnStartedAt = performance.now();
        let reply = '';
        let lang: string = langHint ?? 'en';
        let citations: SimulationTurnTrace['citations'] = [];
        let errorMessage: string | undefined;
        let done: { reply: string; lang: string; citations: KnowledgeCitation[] } | null = null;
        const toolStates: PendingToolTrace[] = [];

        try {
          for await (const event of engine.processMessage({
            sessionId,
            channel: 'web',
            text: message,
            ...(langHint ? { langHint } : {}),
            signal: clientSignal,
          })) {
            if (event.type === 'session') {
              lang = event.lang;
            } else if (event.type === 'token') {
              reply += event.delta;
            } else if (event.type === 'tool') {
              if (event.status === 'started') {
                if (toolStates.length < MAX_SIMULATION_TOOL_TRACES) {
                  toolStates.push({ name: event.name, status: 'started' });
                }
                continue;
              }
              const pending = [...toolStates]
                .reverse()
                .find((state) => state.name === event.name && state.status === 'started');
              if (pending) {
                pending.status = event.status;
                if (event.summary) pending.summary = event.summary;
              } else if (toolStates.length < MAX_SIMULATION_TOOL_TRACES) {
                toolStates.push({
                  name: event.name,
                  status: event.status,
                  ...(event.summary ? { summary: event.summary } : {}),
                });
              }
            } else if (event.type === 'done') {
              done = { reply: event.reply, lang: event.lang, citations: event.citations };
            } else if (event.type === 'error') {
              errorMessage = event.message;
            }
          }
        } catch (error) {
          console.warn('[MIA][simulator:turn]', error);
          errorMessage = 'The simulation turn failed before the assistant could answer.';
        }

        if (done) {
          reply = done.reply;
          lang = done.lang;
          citations = mapSimulationCitations(done.citations);
        } else if (!errorMessage) {
          errorMessage = clientSignal.aborted
            ? 'Simulation aborted by the client.'
            : 'The assistant returned no final answer.';
        }

        const latencyMs = Math.max(0, Math.round(performance.now() - turnStartedAt));
        totalLatencyMs += latencyMs;

        let activeLead: SimulationTurnTrace['activeLead'] = null;
        try {
          activeLead = mapSimulationLead(sandbox.getActiveLead(sessionId));
        } catch {
          // Storage closed / unavailable: the trace simply reports no lead.
        }

        turns.push({
          userMessage: message,
          reply: reply.trim(),
          lang,
          latencyMs,
          citations,
          tools: finalizeToolTraces(toolStates),
          activeLead,
          ...(errorMessage ? { error: errorMessage } : {}),
        });
      }

      const response: SimulationResponse = { sessionId, totalLatencyMs, turns };
      return c.json(response);
    } catch (error) {
      console.warn('[MIA][simulator]', error);
      return c.json(
        { error: 'simulation_failed', message: 'The simulator could not complete this run.' },
        500,
      );
    } finally {
      try {
        sandbox.close();
      } catch {
        // Already closed or never fully opened.
      }
    }
  });

  router.post('/test-llm', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const parsed = TestLlmSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json({ error: 'invalid_config', message: 'Invalid LLM test payload.' }, 400);
    }

    const merged = mergeConfigUpdate(
      options.getConfig(),
      {
        ...(parsed.data.llm ? { llm: parsed.data.llm } : {}),
      } as DeepPartial<MiaRuntimeConfig>,
    );
    const tester =
      options.llmTester ??
      ((config: LLMConfig) => {
        const client = createLLMClient(config);
        return client.testConnection();
      });
    const result = await tester(merged.llm);
    return c.json(result);
  });

  router.post('/test-stt', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const parsed = TestSttSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json({ error: 'invalid_config', message: 'Invalid STT test payload.' }, 400);
    }

    const merged = mergeConfigUpdate(
      options.getConfig(),
      {
        ...(parsed.data.stt ? { stt: parsed.data.stt } : {}),
      } as DeepPartial<MiaRuntimeConfig>,
    );

    let client: SttClient;
    try {
      client = new SttClient(merged.stt);
    } catch (error) {
      const result: SttConnectionTestResult = {
        ok: false,
        message: error instanceof Error ? error.message : 'Invalid STT configuration.',
        latencyMs: 0,
      };
      return c.json(result);
    }

    // `testConnection()` never throws: it reports timeouts/auth failures as `{ ok: false }`.
    const result = await client.testConnection();
    return c.json(result);
  });

  router.post('/test-integration', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }
    const parsed = TestIntegrationSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', message: 'Invalid integration test payload.' }, 400);
    }
    const dispatcher = options.getDispatcher();
    if (!dispatcher) return c.json({ results: [] });

    const results = parsed.data.sinkId
      ? [await dispatcher.testConnection(parsed.data.sinkId)]
      : await dispatcher.testAllConnections();
    return c.json({ results });
  });

  router.get('/knowledge', async (c) => {
    const files = await listKnowledgeFiles(options.knowledgeDir);
    return c.json({ files, stats: options.knowledge.getStats() });
  });

  router.get('/knowledge/:name{.+}', async (c) => {
    const resolved = resolveKnowledgePath(options.knowledgeDir, c.req.param('name'));
    if (!resolved.ok) return c.json({ error: 'invalid_path', message: resolved.message }, resolved.status);

    try {
      const content = await readFile(resolved.value.fullPath, 'utf8');
      const info = await stat(resolved.value.fullPath);
      return c.json({
        name: resolved.value.name,
        content,
        sizeBytes: info.size,
        updatedAt: info.mtime.toISOString(),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return c.json({ error: 'not_found', message: 'Knowledge file not found.' }, 404);
      }
      return c.json({ error: 'read_failed', message: 'Could not read the knowledge file.' }, 500);
    }
  });

  router.put('/knowledge/:name{.+}', async (c) => {
    const resolved = resolveKnowledgePath(options.knowledgeDir, c.req.param('name'));
    if (!resolved.ok) return c.json({ error: 'invalid_path', message: resolved.message }, resolved.status);

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_body', message: 'Request body must be valid JSON.' }, 400);
    }
    const parsed = KnowledgeWriteSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_content',
          message: 'Invalid knowledge file content.',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
        400,
      );
    }

    try {
      await mkdir(path.dirname(resolved.value.fullPath), { recursive: true });
      await writeFile(resolved.value.fullPath, parsed.data.content, 'utf8');
      const stats = await options.knowledge.hotReload();
      const info = await stat(resolved.value.fullPath);
      return c.json({
        ok: true,
        file: {
          name: resolved.value.name,
          sizeBytes: info.size,
          updatedAt: info.mtime.toISOString(),
        },
        stats,
      });
    } catch (error) {
      return c.json(
        {
          error: 'write_failed',
          message: error instanceof Error ? error.message : 'Could not save the knowledge file.',
        },
        500,
      );
    }
  });

  router.delete('/knowledge/:name{.+}', async (c) => {
    const resolved = resolveKnowledgePath(options.knowledgeDir, c.req.param('name'));
    if (!resolved.ok) return c.json({ error: 'invalid_path', message: resolved.message }, resolved.status);

    try {
      await unlink(resolved.value.fullPath);
      const stats = await options.knowledge.hotReload();
      return c.json({ ok: true, stats });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return c.json({ error: 'not_found', message: 'Knowledge file not found.' }, 404);
      }
      return c.json({ error: 'delete_failed', message: 'Could not delete the knowledge file.' }, 500);
    }
  });

  router.post('/knowledge/reload', async (c) => {
    try {
      const stats = await options.knowledge.hotReload();
      return c.json({ ok: true, stats });
    } catch (error) {
      return c.json(
        {
          error: 'reload_failed',
          message: error instanceof Error ? error.message : 'Knowledge reload failed.',
        },
        500,
      );
    }
  });

  router.post('/knowledge/search', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_body', message: 'Request body must be valid JSON.' }, 400);
    }
    const parsed = KnowledgeSearchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'invalid_query',
          message: 'Invalid knowledge search request.',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
        400,
      );
    }
    if (!options.knowledge.isLoaded) await options.knowledge.load();
    return c.json(options.knowledge.search(parsed.data.query, { topK: parsed.data.topK ?? 4 }));
  });

  router.get('/overview', (c) => {
    const db = options.storage.getDatabase();
    const count = (sql: string): number => {
      const row = db.prepare(sql).get() as Record<string, unknown> | undefined;
      return row ? Number(Object.values(row)[0] ?? 0) : 0;
    };
    const filesCount = options.knowledge.getStats()?.files ?? 0;

    const stats: StudioOverviewStats = {
      sessionsCount: count('SELECT COUNT(*) FROM sessions'),
      leadsCount: count('SELECT COUNT(*) FROM leads'),
      activeLeadsCount: count("SELECT COUNT(*) FROM leads WHERE status = 'active'"),
      escalationsCount: count('SELECT COUNT(*) FROM escalations'),
      knowledgeFilesCount: filesCount,
      knowledgeChunksCount: options.knowledge.getStats()?.chunks ?? 0,
    };

    const leadRows = db
      .prepare(
        `SELECT id, name, phone_normalized, request_summary, status, created_at
           FROM leads ORDER BY created_at DESC LIMIT 20`,
      )
      .all() as Array<Record<string, unknown>>;
    const recentLeads = leadRows.map((row) => ({
      id: String(row['id']),
      name: String(row['name']),
      phoneNormalized: String(row['phone_normalized']),
      requestSummary: String(row['request_summary']),
      status: String(row['status']),
      createdAt: String(row['created_at']),
    }));

    return c.json({
      ...stats,
      recentLeads,
      auditLogs: options.storage.getAuditLogs({ limit: 50 }),
    });
  });

  return router;
}
