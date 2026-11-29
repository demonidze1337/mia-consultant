/**
 * Shared domain contracts across MIA Consultant monorepo packages:
 * `@mia/core`, `@mia/integrations`, `@mia/channels`, `@mia/widget`, `apps/server`, `apps/studio`.
 */

export type ChannelId = 'web' | 'telegram' | 'webhook';

export type SupportedLanguage =
  | 'en'
  | 'ru'
  | 'es'
  | 'de'
  | 'fr'
  | 'pt'
  | 'uk'
  | 'pl'
  | 'tr'
  | 'it'
  | 'ar'
  | 'zh'
  | 'ko'
  | 'ja'
  | (string & {});

export interface SessionTokenPayload {
  /** Cryptographically random session identifier (never derived from IP). */
  sid: string;
  /** Origin channel of the session. */
  ch: ChannelId;
  /** Issued-at timestamp in Unix seconds. */
  iat: number;
  /** Optional expiration timestamp in Unix seconds. */
  exp?: number;
}

export interface SessionRecord {
  sessionId: string;
  channel: ChannelId;
  externalUserId: string | null;
  lang: SupportedLanguage;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string;
  dailyMsgCount: number;
  dailyResetDate: string; // YYYY-MM-DD (UTC)
  spamStrikes: number;
  bannedUntil: string | null;
  meta: Record<string, unknown>;
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCallDescriptor {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface ChatMessageRecord {
  id: number;
  sessionId: string;
  role: MessageRole;
  content: string;
  toolCalls?: ToolCallDescriptor[];
  toolCallId?: string;
  createdAt: string;
}

export type LeadStatus = 'active' | 'cancelled' | 'escalated';

export interface LeadInput {
  name: string;
  phone: string;
  requestSummary: string;
  preferredTime?: string;
  comment?: string;
}

export interface LeadRecord {
  id: string;
  sessionId: string;
  channel: ChannelId;
  status: LeadStatus;
  name: string;
  phoneNormalized: string;
  phoneRaw: string;
  requestSummary: string;
  preferredTime: string | null;
  comment: string | null;
  lang: SupportedLanguage;
  extra: Record<string, unknown>;
  crmResults: SinkDispatchResult[];
  createdAt: string;
  updatedAt: string;
}

export interface EscalationRecord {
  id: string;
  sessionId: string;
  channel: ChannelId;
  reason: string;
  contact: string | null;
  lang: SupportedLanguage;
  createdAt: string;
}

export interface KnowledgeChunk {
  id: string;
  source: string;
  title: string;
  heading: string;
  content: string;
  langHint?: string;
  tokens: string[];
}

export interface KnowledgeCitation {
  chunkId: string;
  source: string;
  heading: string;
  excerpt: string;
  score: number;
}

export type LLMProviderId =
  | 'ollama'
  | 'llamacpp'
  | 'openrouter'
  | 'openai'
  | 'gemini'
  | 'custom';

export type HardwarePresetId =
  | 'recommended_8_16gb'
  | 'weak_cpu_8gb'
  | 'medium_16gb'
  | 'powerful_gpu_24gb'
  | 'cloud_byok';

export interface LLMConfig {
  provider: LLMProviderId;
  presetId: HardwarePresetId;
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature: number;
  maxTokens: number;
  requestTimeoutMs: number;
  /** Whether the active model accepts OpenAI-compatible `image_url` vision parts. */
  supportsVision?: boolean;
}

export type ImageMimeType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

export interface ChatAttachment {
  kind: 'image';
  mimeType: ImageMimeType;
  /** Strictly validated base64 data URL (`data:image/(jpeg|png|webp|gif);base64,...`). */
  dataUrl: string;
  name?: string;
  sizeBytes?: number;
}

export type SttProviderId = 'whisper_local' | 'openai_compat' | 'custom';

export interface SttConfig {
  enabled: boolean;
  provider: SttProviderId;
  /**
   * OpenAI-compatible transcription endpoint or local whisper.cpp / faster-whisper-server / speaches base URL.
   * Examples:
   * - Local whisper.cpp server: `http://127.0.0.1:8080/inference` or `http://127.0.0.1:8000/v1`
   * - faster-whisper-server / speaches: `http://127.0.0.1:8000/v1`
   * - OpenAI / Groq / cloud Whisper: `https://api.openai.com/v1`
   */
  baseUrl: string;
  apiKey?: string;
  model: string;
  language?: string;
  timeoutMs: number;
  maxAudioBytes: number;
}

export interface SttTranscriptionResult {
  text: string;
  lang?: string;
  durationMs?: number;
  provider: SttProviderId;
}

export interface HardwarePreset {
  id: HardwarePresetId;
  label: string;
  description: string;
  recommendedRam: string;
  provider: LLMProviderId;
  baseUrl: string;
  defaultModel: string;
  alternatives: string[];
}

export type ToolName =
  | 'search_kb'
  | 'get_session_state'
  | 'submit_lead'
  | 'cancel_lead'
  | 'escalate_to_human';

export interface ToolExecutionResult<T = Record<string, unknown>> {
  ok: boolean;
  reason?: string;
  field?: string;
  data?: T;
}

export type WidgetCardPayload =
  | {
      type: 'lead_summary';
      lead: Pick<
        LeadRecord,
        | 'id'
        | 'status'
        | 'name'
        | 'phoneNormalized'
        | 'requestSummary'
        | 'preferredTime'
        | 'comment'
      >;
    }
  | {
      type: 'escalation_form';
      reason?: string;
    }
  | {
      type: 'quick_replies';
      items: string[];
    };

export type EngineStreamEvent =
  | {
      type: 'session';
      sessionToken?: string;
      sessionId: string;
      lang: SupportedLanguage;
    }
  | {
      type: 'status';
      status: 'buffering' | 'thinking' | 'tool_running';
    }
  | {
      type: 'token';
      delta: string;
    }
  | {
      type: 'tool';
      name: ToolName;
      status: 'started' | 'completed' | 'failed';
      summary?: string;
    }
  | {
      type: 'citation';
      citations: KnowledgeCitation[];
    }
  | {
      type: 'card';
      card: WidgetCardPayload;
    }
  | {
      type: 'done';
      reply: string;
      lang: SupportedLanguage;
      citations: KnowledgeCitation[];
      activeLead: LeadRecord | null;
    }
  | {
      type: 'error';
      code: string;
      message: string;
      retryable: boolean;
    };

export type NotificationRole = 'owner' | 'admin';

export interface LeadSinkEvent {
  eventType: 'lead_created' | 'lead_cancelled' | 'escalation_requested';
  lead?: LeadRecord;
  escalation?: EscalationRecord;
  sessionId: string;
  channel: ChannelId;
  lang: SupportedLanguage;
  timestamp: string;
}

export interface SystemAlertEvent {
  role: NotificationRole;
  level: 'info' | 'warn' | 'error';
  source: string;
  code: string;
  message: string;
  meta?: Record<string, unknown>;
  timestamp: string;
}

export interface SinkDispatchResult {
  sinkId: string;
  sinkName: string;
  ok: boolean;
  externalId?: string;
  error?: string;
  attempts: number;
  durationMs: number;
}

export interface SinkConnectionTestResult {
  sinkId: string;
  ok: boolean;
  message: string;
  latencyMs: number;
}

export interface LeadSink {
  readonly id: string;
  readonly name: string;
  isEnabled(): boolean;
  sendLeadEvent(event: LeadSinkEvent): Promise<SinkDispatchResult>;
  sendSystemAlert?(alert: SystemAlertEvent): Promise<SinkDispatchResult>;
  testConnection(): Promise<SinkConnectionTestResult>;
}

export interface AuditLogRecord {
  id: number;
  role: NotificationRole;
  level: 'info' | 'warn' | 'error';
  eventType: string;
  message: string;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface InboundChatRequest {
  sessionId: string;
  channel: ChannelId;
  externalUserId?: string;
  text: string;
  attachments?: ChatAttachment[];
  langHint?: SupportedLanguage;
  typing?: boolean;
  /** Used strictly for rate-limiting, NEVER for session identity or sharing. */
  clientIp?: string;
  meta?: Record<string, unknown>;
}

export interface BusinessPersonaConfig {
  businessName: string;
  businessDescription: string;
  agentName: string;
  tone: string;
  customInstructions: string;
  fallbackContact?: string;
  quickReplies?: string[];
}

export interface BufferLimitsConfig {
  baseDebounceMs: number;
  typingExtendMs: number;
  incompleteExtendMs: number;
  fastFlushMs: number;
  maxBatchMessages: number;
  maxBatchChars: number;
  dailyMessageLimit: number;
  floodWindowMs: number;
  floodMaxBatches: number;
  floodMaxMessagesPerBatch: number;
  banDurationMs: number;
  sessionTtlMs: number;
}

export interface ValidationLimitsConfig {
  minNameLength: number;
  minPhoneDigits: number;
  maxPhoneDigits: number;
  minRequestLength: number;
  leadCooldownMs: number;
  maxDailyEscalations: number;
}
