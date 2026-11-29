/**
 * Composed MIA application factory.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: one giant server file created storage, channels, CRM and static serving ad-hoc; tests
 *    could not import it without binding a port.
 * 2. Integration: wires `@mia/core`, `@mia/integrations`, `@mia/channels`, Studio and the built widget
 *    into one Hono app; Studio config changes must reach the running engine without restart.
 * 3. Weaknesses: settings captured by value in routers, no live reload, no explicit shutdown, and
 *    static paths that could escape the dist directory.
 * 4. Design: `createMiaApp` builds every dependency once, passes mutable persona/limits/config
 *    objects into the engine, wraps the LLM in a reloadable proxy, and recreates the dispatcher on
 *    config change. Static serving is confined to `apps/studio/dist` and widget bundle paths.
 * 5. Extras: optional admin token, rate limiter, health endpoint, graceful `close()`, and testable
 *    injection points (storage, LLM, dispatcher, dist paths).
 */

import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import {
  IpRateLimiter,
  KnowledgeBase,
  MiaEngine,
  MiaStorage,
  SessionTokenService,
  SmartMessageBuffer,
  SttClient,
  createLLMClient,
} from '@mia/core';
import type {
  BufferLimitsConfig,
  LLMClient,
  LLMConfig,
  LLMConnectionTestResult,
  ValidationLimitsConfig,
} from '@mia/core';
import {
  LeadSinkDispatcher,
  createIntegrationsDispatcher,
  type SmtpTransportFactory,
} from '@mia/integrations';
import {
  WidgetChatCoordinator,
  createTelegramBot,
  createUniversalWebhookRouter,
  createWidgetRouter,
} from '@mia/channels';
import {
  getStudioEnvFlags,
  loadRuntimeConfig,
  resolveRepoPaths,
  resolveSessionSecret,
  type DeepPartial,
  type EnvLike,
} from './config.js';
import { createStudioRouter } from './studio_api.js';
import type { StudioRouterOptions } from './studio_api.js';
import type { MiaRuntimeConfig } from './types.js';

export interface TelegramBotHandle {
  start(options?: unknown): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateMiaAppOptions {
  env?: EnvLike;
  configOverrides?: DeepPartial<MiaRuntimeConfig>;
  dataDir?: string;
  knowledgeDir?: string;
  widgetScriptPath?: string;
  studioDistPath?: string;
  /** SQLite path; pass ':memory:' for tests. */
  storagePath?: string;
  storage?: MiaStorage;
  llmClient?: LLMClient;
  llmTester?: StudioRouterOptions['llmTester'];
  /** Inject a fake fetch (Ollama discovery in Studio) for tests. */
  fetchFn?: typeof fetch;
  dispatcher?: LeadSinkDispatcher;
  transportFactory?: SmtpTransportFactory;
  rateLimiter?: IpRateLimiter;
  adminUserIds?: readonly (string | number)[];
  nowMs?: () => number;
}

export interface MiaAppHandle extends Hono {
  /** Self-reference for callers that prefer an explicit app property. */
  app: Hono;
  storage: MiaStorage;
  knowledge: KnowledgeBase;
  buffer: SmartMessageBuffer;
  engine: MiaEngine;
  coordinator: WidgetChatCoordinator;
  tokenService: SessionTokenService;
  stt: SttClient;
  getConfig: () => MiaRuntimeConfig;
  getDispatcher: () => LeadSinkDispatcher;
  telegramBot: TelegramBotHandle | null;
  close: () => Promise<void>;
}

class ReloadableLLMClient implements LLMClient {
  constructor(
    public current: LLMClient,
    public config: LLMConfig,
  ) {}

  streamChat(request: Parameters<LLMClient['streamChat']>[0], signal?: AbortSignal) {
    return this.current.streamChat(request, signal);
  }

  testConnection(signal?: AbortSignal): Promise<LLMConnectionTestResult> {
    return this.current.testConnection(signal);
  }

  /**
   * The engine reads `getConfig().supportsVision` on every turn. Without this forwarder the
   * wrapper would hide the capability and every model would be treated as vision-capable.
   */
  getConfig(): LLMConfig {
    return this.current.getConfig?.() ?? this.config;
  }
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

async function serveStaticFile(
  c: Context,
  filePath: string,
  options: { immutable?: boolean } = {},
): Promise<Response | null> {
  try {
    const data = await readFile(filePath);
    const extension = path.extname(filePath).toLowerCase();
    c.header('Content-Type', MIME_TYPES[extension] ?? 'application/octet-stream');
    c.header(
      'Cache-Control',
      options.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    return c.body(data as unknown as ArrayBuffer, 200);
  } catch {
    return null;
  }
}

function csvList(value: string | undefined): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export async function createMiaApp(options: CreateMiaAppOptions = {}): Promise<MiaAppHandle> {
  const env = options.env ?? process.env;
  const defaults = resolveRepoPaths(env);
  const dataDir = path.resolve(options.dataDir ?? defaults.dataDir);
  const knowledgeDir = path.resolve(options.knowledgeDir ?? defaults.knowledgeDir);
  const widgetScriptPath = path.resolve(options.widgetScriptPath ?? defaults.widgetScriptPath);
  const studioDistPath = path.resolve(options.studioDistPath ?? defaults.studioDistPath);
  const now = options.nowMs ?? (() => Date.now());
  const startedAt = now();

  await mkdir(dataDir, { recursive: true });
  await mkdir(knowledgeDir, { recursive: true });

  const storage =
    options.storage ??
    new MiaStorage({
      path: options.storagePath ?? path.join(dataDir, 'mia.sqlite'),
    });

  let currentConfig = loadRuntimeConfig(storage, env, options.configOverrides);
  const tokenService = new SessionTokenService({
    secret: resolveSessionSecret(storage, env),
    ttlSeconds: 30 * 24 * 3_600,
  });

  const knowledge = new KnowledgeBase({ rootDir: knowledgeDir });
  await knowledge.load();

  const llm = new ReloadableLLMClient(
    options.llmClient ?? createLLMClient(currentConfig.llm),
    currentConfig.llm,
  );

  // One long-lived client: `updateConfig` swaps endpoints atomically on Studio saves, so in-flight
  // transcriptions finish with the config they started with.
  const stt = new SttClient(currentConfig.stt);

  let dispatcher =
    options.dispatcher ??
    createIntegrationsDispatcher(currentConfig.integrations, {
      ...(options.transportFactory ? { transportFactory: options.transportFactory } : {}),
    });
  const getDispatcher = (): LeadSinkDispatcher => dispatcher;
  const onLeadEvent = (event: Parameters<LeadSinkDispatcher['dispatchLeadEvent']>[0]) =>
    dispatcher.dispatchLeadEvent(event);
  const onAdminAlert = async (alert: Parameters<LeadSinkDispatcher['dispatchSystemAlert']>[0]): Promise<void> => {
    await dispatcher.dispatchSystemAlert(alert);
  };

  // Mutable proxies: the engine/tools hold these object references and read fields at call time,
  // so Studio config changes apply without rebuilding the engine.
  const persona = { ...currentConfig.persona };
  const validationLimits: ValidationLimitsConfig = { ...currentConfig.validation };
  const bufferLimits: BufferLimitsConfig = { ...currentConfig.buffer };
  const quickReplies = [...currentConfig.widget.quickReplies];
  const allowedOrigins = [...currentConfig.allowedOrigins];

  const engine = new MiaEngine({
    storage,
    knowledge,
    llm,
    persona,
    validationLimits,
    onLeadEvent,
    onAdminAlert,
    autoLoadKnowledge: false,
    onError: (error, phase) => {
      console.error(`[MIA][${phase}]`, error);
    },
  });

  const buffer = new SmartMessageBuffer({
    storage,
    limits: bufferLimits,
    onFlush: async () => undefined,
    onError: (error, context) => {
      console.error(`[MIA][buffer:${context.phase}]`, error);
    },
  });
  const coordinator = new WidgetChatCoordinator({ buffer, engine });

  const rateLimiter =
    options.rateLimiter ??
    new IpRateLimiter(
      Number(env.MIA_RATE_LIMIT_MAX ?? 120) || 120,
      Number(env.MIA_RATE_LIMIT_WINDOW_MS ?? 60_000) || 60_000,
    );

  const widgetRouter = createWidgetRouter({
    storage,
    engine,
    buffer,
    tokenService,
    knowledge,
    validationLimits,
    rateLimiter,
    allowedOrigins,
    defaultQuickReplies: quickReplies,
    stt,
    getMultimodalCapabilities: () => ({
      voiceEnabled: currentConfig.stt.enabled,
      visionEnabled: currentConfig.llm.supportsVision !== false,
    }),
    trustProxyHeaders: env.MIA_TRUST_PROXY_HEADERS === 'true',
    onLeadEvent,
    onAdminAlert,
  });

  const universalWebhookSecret =
    env.MIA_WEBHOOK_SECRET?.trim() || env.MIA_UNIVERSAL_WEBHOOK_SECRET?.trim() || undefined;
  const webhookRouter = createUniversalWebhookRouter({
    storage,
    engine,
    ...(universalWebhookSecret ? { secret: universalWebhookSecret } : {}),
    maxSkewSeconds: Number(env.MIA_WEBHOOK_MAX_SKEW_SECONDS ?? 300) || 300,
    nowMs: now,
  });

  const studioEnvFlags = getStudioEnvFlags(env);
  const studioRouter = createStudioRouter({
    storage,
    knowledge,
    knowledgeDir,
    getConfig: () => currentConfig,
    onConfigChanged: async (next) => {
      currentConfig = next;
      Object.assign(persona, next.persona);
      Object.assign(validationLimits, next.validation);
      Object.assign(bufferLimits, next.buffer);
      quickReplies.splice(0, quickReplies.length, ...next.widget.quickReplies);
      allowedOrigins.splice(0, allowedOrigins.length, ...next.allowedOrigins);
      if (!options.llmClient) llm.current = createLLMClient(next.llm);
      llm.config = next.llm;
      stt.updateConfig(next.stt);
      if (!options.dispatcher) {
        dispatcher = createIntegrationsDispatcher(next.integrations, {
          ...(options.transportFactory ? { transportFactory: options.transportFactory } : {}),
        });
      }
    },
    getDispatcher,
    ...(options.llmTester ? { llmTester: options.llmTester } : {}),
    llm,
    persona,
    validationLimits,
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    studioAdminToken: env.MIA_STUDIO_ADMIN_TOKEN,
    envFlags: studioEnvFlags,
    nowMs: now,
  });

  const telegramToken =
    env.TELEGRAM_BOT_TOKEN?.trim() || env.MIA_TELEGRAM_BOT_TOKEN?.trim() || '';
  const telegramAdminIds: Array<string | number> = [
    ...csvList(env.TELEGRAM_ADMIN_USER_IDS),
    ...(currentConfig.integrations.telegram?.adminChatIds ?? []),
    ...(options.adminUserIds ?? []),
  ];
  const telegramBot = telegramToken
    ? createTelegramBot(
        {
          token: telegramToken,
          storage,
          engine,
          buffer,
          knowledge,
          adminUserIds: telegramAdminIds,
          stt,
        },
        { onLeadEvent },
      )
    : null;

  const app = new Hono();

  app.get('/health', (c) =>
    c.json({
      ok: true,
      knowledgeChunks: knowledge.getStats()?.chunks ?? 0,
      uptimeSec: Math.max(0, Math.floor((now() - startedAt) / 1_000)),
    }),
  );

  app.get('/widget/mia-widget.js', async (c) => {
    try {
      const script = await readFile(widgetScriptPath);
      c.header('Content-Type', 'application/javascript; charset=utf-8');
      c.header('Cache-Control', 'no-cache');
      return c.body(script as unknown as ArrayBuffer, 200);
    } catch {
      return c.text('Widget bundle not built. Run `npm run build --workspace=@mia/widget`.', 404);
    }
  });

  app.route('/', widgetRouter);
  app.route('/', webhookRouter);
  app.route('/api/studio', studioRouter);

  app.get('*', async (c) => {
    const requestPath = c.req.path;
    if (
      requestPath === '/health' ||
      requestPath.startsWith('/api/') ||
      requestPath === '/api' ||
      requestPath.startsWith('/widget/')
    ) {
      return c.notFound();
    }

    let relative: string;
    try {
      const decoded = decodeURIComponent(requestPath);
      relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/u, '');
    } catch {
      return c.text('Bad request', 400);
    }

    const root = path.resolve(studioDistPath);
    const candidate = path.resolve(root, relative);
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
      return c.notFound();
    }

    const served = await serveStaticFile(c, candidate, {
      immutable: relative.includes('/assets/'),
    });
    if (served) return served;

    if (path.extname(relative) === '') {
      const index = await serveStaticFile(c, path.join(root, 'index.html'));
      if (index) return index;
    }
    return c.text('Studio build not found. Run `npm run build --workspace=@mia/studio`.', 404);
  });

  app.onError((error, c) => {
    console.error('[MIA] Unhandled request error:', error);
    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: 'internal_error', message: 'Internal server error.' }, 500);
    }
    return c.text('Internal Server Error', 500);
  });

  const close = async (): Promise<void> => {
    if (telegramBot) {
      try {
        await telegramBot.stop();
      } catch {
        // Bot was never started or polling already stopped.
      }
    }
    buffer.dispose();
    storage.close();
  };

  const handle = app as MiaAppHandle;
  Object.assign(handle, {
    app,
    storage,
    knowledge,
    buffer,
    engine,
    coordinator,
    tokenService,
    stt,
    getConfig: () => currentConfig,
    getDispatcher,
    telegramBot,
    close,
  });
  return handle;
}

/** Marker export to make the runtime config type available to consumers of the server package. */
export type { MiaRuntimeConfig };
