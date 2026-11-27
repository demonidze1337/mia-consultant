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
 */

import { timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { createLLMClient } from '@mia/core';
import type {
  KnowledgeBase,
  LLMConfig,
  LLMConnectionTestResult,
  MiaStorage,
} from '@mia/core';
import type { LeadSinkDispatcher } from '@mia/integrations';
import type { MiaRuntimeConfig, StudioOverviewStats } from './types.js';
import {
  mergeConfigUpdate,
  persistRuntimeConfig,
  sanitizeConfigForStudio,
  type DeepPartial,
  type StudioEnvFlags,
} from './config.js';

const MAX_KNOWLEDGE_FILE_BYTES = 2_000_000;
const ALLOWED_KNOWLEDGE_EXTENSIONS = new Set(['.md', '.txt', '.json']);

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
const TestIntegrationSchema = z.object({ sinkId: z.string().max(100).optional() });

export interface StudioRouterOptions {
  storage: MiaStorage;
  knowledge: KnowledgeBase;
  knowledgeDir: string;
  getConfig: () => MiaRuntimeConfig;
  onConfigChanged: (config: MiaRuntimeConfig) => void | Promise<void>;
  getDispatcher: () => LeadSinkDispatcher | null;
  studioAdminToken?: string;
  envFlags?: StudioEnvFlags;
  /** Inject a fake LLM tester in tests. */
  llmTester?: (config: LLMConfig) => Promise<LLMConnectionTestResult>;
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

  router.put('/config', async (c) => {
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
