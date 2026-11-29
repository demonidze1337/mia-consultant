import type {
  BufferLimitsConfig,
  BusinessPersonaConfig,
  HardwarePreset,
  LLMConfig,
  SinkConnectionTestResult,
  SttConfig,
  ValidationLimitsConfig,
} from '@mia/core';
import type { IntegrationsConfig } from '@mia/integrations';

export interface WidgetAppearanceConfig {
  title: string;
  subtitle: string;
  accentColor: string;
  theme: 'light' | 'dark' | 'auto';
  position: 'bottom-right' | 'bottom-left';
  lang: string;
  quickReplies: string[];
}

export interface MiaRuntimeConfig {
  llm: LLMConfig;
  /** Speech-to-text (Whisper) settings shared by the widget and Telegram channels. */
  stt: SttConfig;
  persona: BusinessPersonaConfig;
  widget: WidgetAppearanceConfig;
  buffer: BufferLimitsConfig;
  validation: ValidationLimitsConfig;
  integrations: IntegrationsConfig;
  allowedOrigins: string[];
}

export interface SecretStatus {
  configured: boolean;
  preview: string;
}

/**
 * Sanitized configuration DTO sent to Studio UI (never leaks raw API keys, tokens, or passwords).
 */
export interface StudioSanitizedConfig {
  llm: Omit<LLMConfig, 'apiKey'> & { apiKey: SecretStatus };
  stt: Omit<SttConfig, 'apiKey'> & { apiKey: SecretStatus };
  persona: BusinessPersonaConfig;
  widget: WidgetAppearanceConfig;
  buffer: BufferLimitsConfig;
  validation: ValidationLimitsConfig;
  integrations: {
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
  };
  channels: {
    telegramBotConfigured: boolean;
    universalWebhookProtected: boolean;
    allowedOrigins: string[];
  };
  presets: readonly HardwarePreset[];
}

export interface KnowledgeFileEntry {
  name: string;
  sizeBytes: number;
  updatedAt: string;
  content?: string;
}

export interface StudioOverviewStats {
  sessionsCount: number;
  leadsCount: number;
  activeLeadsCount: number;
  escalationsCount: number;
  knowledgeFilesCount: number;
  knowledgeChunksCount: number;
}

export interface TestIntegrationResponse {
  results: SinkConnectionTestResult[];
}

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

export interface ExportedConfigBundle {
  schemaVersion: 1;
  exportedAt: string;
  config: Omit<StudioSanitizedConfig, 'presets' | 'channels'>;
}
