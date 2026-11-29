import type {
  ChannelId,
  ChatMessageRecord,
  EngineStreamEvent,
  IpRateLimiter,
  KnowledgeBase,
  KnowledgeCitation,
  LeadRecord,
  LeadSinkEvent,
  MiaEngine,
  MiaStorage,
  SessionTokenService,
  SinkDispatchResult,
  SmartMessageBuffer,
  SttClient,
  SupportedLanguage,
  SystemAlertEvent,
  ValidationLimitsConfig,
  WidgetCardPayload,
} from '@mia/core';

export interface WidgetApiOptions {
  storage: MiaStorage;
  engine: MiaEngine;
  buffer: SmartMessageBuffer;
  tokenService: SessionTokenService;
  knowledge: KnowledgeBase;
  validationLimits: ValidationLimitsConfig;
  rateLimiter?: IpRateLimiter;
  /** Optional speech-to-text client powering `/api/widget/transcribe`. */
  stt?: SttClient;
  /** Reports live multimodal capabilities so the widget can show/hide mic and image buttons. */
  getMultimodalCapabilities?: () => { voiceEnabled: boolean; visionEnabled: boolean };
  /**
   * Allowed CORS origins (`'*'` permits all origins for local dev;
   * otherwise exact origins or wildcard prefixes like `'https://*.example.com'`).
   */
  allowedOrigins?: readonly string[];
  /** Trust X-Forwarded-For / X-Real-IP ONLY when behind a trusted reverse proxy (default: false). */
  trustProxyHeaders?: boolean;
  onLeadEvent?: (event: LeadSinkEvent) => Promise<SinkDispatchResult[]>;
  onAdminAlert?: (alert: SystemAlertEvent) => Promise<void>;
  /** Initial quick-reply chips sent in session bootstrap. */
  defaultQuickReplies?: readonly string[];
}

export interface WidgetSessionResponse {
  sessionToken: string;
  sessionId: string;
  lang: SupportedLanguage;
  activeLead: LeadRecord | null;
  quickReplies: string[];
  /** Live capability flags (also exposed by `GET /api/widget/bootstrap`). */
  voiceEnabled?: boolean;
  visionEnabled?: boolean;
}

export interface WidgetHistoryResponse {
  sessionId: string;
  lang: SupportedLanguage;
  messages: Array<Pick<ChatMessageRecord, 'id' | 'role' | 'content' | 'createdAt'>>;
  activeLead: LeadRecord | null;
}

export type WidgetSseEvent =
  | EngineStreamEvent
  | { type: 'superseded'; reason: string }
  | { type: 'rate_limited'; message: string; retryAfterMs: number };

export interface UniversalWebhookOptions {
  storage: MiaStorage;
  engine: MiaEngine;
  /** Optional HMAC-SHA256 secret; when set, `X-MIA-Signature` & `X-MIA-Timestamp` are mandatory. */
  secret?: string;
  /** Replay tolerance window in seconds (default: 300). */
  maxSkewSeconds?: number;
  nowMs?: () => number;
}

export interface UniversalWebhookInboundPayload {
  externalUserId: string;
  text: string;
  langHint?: SupportedLanguage;
  channelName?: string;
  meta?: Record<string, unknown>;
}

export interface UniversalWebhookResponse {
  ok: boolean;
  sessionId: string;
  channel: ChannelId;
  lang: SupportedLanguage;
  reply: string;
  citations: KnowledgeCitation[];
  activeLead: LeadRecord | null;
  cards: WidgetCardPayload[];
}

export interface TelegramBotOptions {
  /** Optional; when blank/undefined, `createTelegramBot` returns `null` cleanly. */
  token?: string;
  storage: MiaStorage;
  engine: MiaEngine;
  buffer: SmartMessageBuffer;
  knowledge: KnowledgeBase;
  /** Telegram numeric user/chat IDs allowed to execute `/update` knowledge hot-reload. */
  adminUserIds?: readonly (string | number)[];
  /** Optional custom grammY Bot constructor / API root for testing. */
  apiRoot?: string;
  /** Optional speech-to-text client for Telegram voice and audio messages. */
  stt?: SttClient;
  onError?: (error: unknown) => void;
}
