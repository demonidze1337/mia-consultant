export interface SecretStatus {
  configured: boolean;
  preview: string;
}

export type ProviderId = 'ollama' | 'llamacpp' | 'openrouter' | 'openai' | 'gemini' | 'custom';
export type PresetId =
  | 'recommended_8_16gb'
  | 'weak_cpu_8gb'
  | 'medium_16gb'
  | 'powerful_gpu_24gb'
  | 'cloud_byok';

export interface LlmConfig {
  provider: ProviderId;
  presetId: PresetId;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  requestTimeoutMs: number;
  /** `false` marks a text-only model: the widget hides image uploads. */
  supportsVision?: boolean;
  apiKey: SecretStatus;
}

export type SttProviderId = 'whisper_local' | 'openai_compat' | 'custom';

export interface SttConfig {
  enabled: boolean;
  provider: SttProviderId;
  baseUrl: string;
  model: string;
  language?: string;
  timeoutMs: number;
  maxAudioBytes: number;
  apiKey: SecretStatus;
}

export interface HardwarePreset {
  id: PresetId;
  label: string;
  description: string;
  recommendedRam: string;
  provider: ProviderId;
  baseUrl: string;
  defaultModel: string;
  alternatives: string[];
}

export interface PersonaConfig {
  businessName: string;
  businessDescription: string;
  agentName: string;
  tone: string;
  customInstructions: string;
  fallbackContact?: string;
  quickReplies?: string[];
}

export interface WidgetAppearance {
  title: string;
  subtitle: string;
  accentColor: string;
  theme: 'light' | 'dark' | 'auto';
  position: 'bottom-right' | 'bottom-left';
  lang: string;
  quickReplies: string[];
}

export interface BufferLimits {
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

export interface ValidationLimits {
  minNameLength: number;
  minPhoneDigits: number;
  maxPhoneDigits: number;
  minRequestLength: number;
  leadCooldownMs: number;
  maxDailyEscalations: number;
}

export interface StudioIntegrations {
  amocrm: {
    enabled: boolean;
    subdomainOrUrl: string;
    pipelineId?: number;
    statusId?: number;
    accessToken: SecretStatus;
  };
  bitrix24: {
    enabled: boolean;
    assignedById?: number;
    sourceId?: string;
    webhookUrl: SecretStatus;
  };
  sheets: {
    enabled: boolean;
    spreadsheetId: string;
    sheetName: string;
    serviceAccountEmail?: string;
    webhookUrl?: string;
    accessToken: SecretStatus;
    privateKey: SecretStatus;
  };
  telegram: {
    enabled: boolean;
    ownerChatIds: string[];
    adminChatIds: string[];
    botToken: SecretStatus;
  };
  smtp: {
    enabled: boolean;
    host: string;
    port: number;
    secure: boolean;
    requireTls: boolean;
    user: string;
    from: string;
    ownerRecipients: string[];
    adminRecipients: string[];
    pass: SecretStatus;
  };
  webhook: {
    enabled: boolean;
    url: string;
    secret: SecretStatus;
  };
}

export interface StudioConfig {
  llm: LlmConfig;
  stt: SttConfig;
  persona: PersonaConfig;
  widget: WidgetAppearance;
  buffer: BufferLimits;
  validation: ValidationLimits;
  integrations: StudioIntegrations;
  channels: {
    telegramBotConfigured: boolean;
    universalWebhookProtected: boolean;
    allowedOrigins: string[];
  };
  presets: HardwarePreset[];
}

export interface LlmPatch {
  provider?: ProviderId;
  presetId?: PresetId;
  baseUrl?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  requestTimeoutMs?: number;
  supportsVision?: boolean;
  apiKey?: string;
}

export interface SttPatch {
  enabled?: boolean;
  provider?: SttProviderId;
  baseUrl?: string;
  model?: string;
  language?: string;
  timeoutMs?: number;
  maxAudioBytes?: number;
  apiKey?: string;
}

export interface ConfigPatch {
  llm?: LlmPatch;
  stt?: SttPatch;
  persona?: Partial<PersonaConfig>;
  widget?: Partial<WidgetAppearance>;
  buffer?: Partial<BufferLimits>;
  validation?: Partial<ValidationLimits>;
  integrations?: {
    [K in keyof StudioIntegrations]?: Partial<StudioIntegrations[K]> & { [key: string]: unknown };
  };
  allowedOrigins?: string[];
}

export interface LlmTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
  model?: string;
}

export interface SttTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

export interface SinkConnectionResult {
  sinkId: string;
  ok: boolean;
  message: string;
  latencyMs: number;
}

export interface KnowledgeStats {
  rootDir: string;
  files: number;
  chunks: number;
  totalChars: number;
  byExtension: Record<string, number>;
  skipped: Array<{ source: string; reason: string }>;
  loadedAt: string;
}

export interface KnowledgeFile {
  name: string;
  sizeBytes: number;
  updatedAt: string;
  content?: string;
}

export interface KnowledgeListResponse {
  files: KnowledgeFile[];
  stats: KnowledgeStats | null;
}

export interface Citation {
  chunkId: string;
  source: string;
  heading: string;
  excerpt: string;
  score: number;
}

export interface RecentLead {
  id: string;
  name: string;
  phoneNormalized: string;
  requestSummary: string;
  status: string;
  createdAt: string;
}

export interface AuditLog {
  id: number;
  role: 'owner' | 'admin';
  level: 'info' | 'warn' | 'error';
  eventType: string;
  message: string;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface OverviewResponse {
  sessionsCount: number;
  leadsCount: number;
  activeLeadsCount: number;
  escalationsCount: number;
  knowledgeFilesCount: number;
  knowledgeChunksCount: number;
  recentLeads: RecentLead[];
  auditLogs: AuditLog[];
}

/* -------------------------------------------------------------------------------------------------
 * v1.0 Studio upgrades
 * ------------------------------------------------------------------------------------------------ */

export interface OllamaDiscoveredModel {
  name: string;
  sizeBytes?: number;
  modifiedAt?: string;
  parameterSize?: string;
  quantization?: string;
}

export interface OllamaDiscoveryResponse {
  reachable: boolean;
  baseUrl: string;
  models: OllamaDiscoveredModel[];
  error?: string;
}

export interface SimulationToolTrace {
  name: string;
  status: 'completed' | 'failed';
  summary?: string;
}

export interface SimulationTurnTrace {
  userMessage: string;
  reply: string;
  lang: string;
  latencyMs: number;
  citations: Array<{ source: string; heading: string; score: number }>;
  tools: SimulationToolTrace[];
  activeLead: {
    id: string;
    status: string;
    name: string;
    phoneNormalized: string;
    requestSummary: string;
  } | null;
  error?: string;
}

export interface SimulationResponse {
  sessionId: string;
  totalLatencyMs: number;
  turns: SimulationTurnTrace[];
}

/** Sanitized, shareable config template (never contains raw secrets or secret previews). */
export interface ExportedConfigBundle {
  schemaVersion: 1;
  exportedAt: string;
  config: Omit<StudioConfig, 'presets' | 'channels'>;
}

export type TabId = 'demo' | 'simulator' | 'models' | 'knowledge' | 'integrations' | 'leads';
