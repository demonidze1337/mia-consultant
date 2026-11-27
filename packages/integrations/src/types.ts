import type {
  LeadSink,
  LeadSinkEvent,
  NotificationRole,
  SinkConnectionTestResult,
  SinkDispatchResult,
  SystemAlertEvent,
} from '@mia/core';

export type {
  LeadSink,
  LeadSinkEvent,
  NotificationRole,
  SinkConnectionTestResult,
  SinkDispatchResult,
  SystemAlertEvent,
};

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
}

export interface AmoCrmConfig extends RetryOptions {
  enabled: boolean;
  /** Either full base URL (e.g. https://demo.amocrm.ru) or subdomain (`demo`). */
  subdomainOrUrl: string;
  accessToken: string;
  pipelineId?: number;
  statusId?: number;
  fetchFn?: typeof fetch;
}

export interface Bitrix24Config extends RetryOptions {
  enabled: boolean;
  /** Incoming webhook base URL, e.g. https://portal.bitrix24.ru/rest/1/token */
  webhookUrl: string;
  assignedById?: number;
  sourceId?: string;
  fetchFn?: typeof fetch;
}

export interface GoogleSheetsConfig extends RetryOptions {
  enabled: boolean;
  spreadsheetId: string;
  sheetName: string;
  /** Direct OAuth2 bearer token (for tests or external token manager). */
  accessToken?: string;
  /** Service-account JSON credentials for RS256 JWT exchange. */
  serviceAccountEmail?: string;
  privateKey?: string;
  /** Optional Google Apps Script / custom webhook endpoint fallback. */
  webhookUrl?: string;
  apiBaseUrl?: string;
  tokenUrl?: string;
  fetchFn?: typeof fetch;
}

export interface TelegramNotifyConfig extends RetryOptions {
  enabled: boolean;
  botToken: string;
  /** Owner/Manager chats receive leads, cancellations, and human escalations. */
  ownerChatIds: string[];
  /** Admin chats receive technical CRM/LLM errors and spam-ban alerts. */
  adminChatIds: string[];
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export interface SmtpEmailConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure?: boolean;
  requireTls?: boolean;
  user?: string;
  pass?: string;
  from: string;
  ownerRecipients: string[];
  adminRecipients: string[];
  timeoutMs?: number;
}

export interface WebhookSinkConfig extends RetryOptions {
  enabled: boolean;
  url: string;
  /** Optional HMAC-SHA256 signing secret sent via `X-MIA-Signature`. */
  secret?: string;
  headers?: Record<string, string>;
  fetchFn?: typeof fetch;
}

export interface IntegrationsConfig {
  amocrm?: AmoCrmConfig;
  bitrix24?: Bitrix24Config;
  sheets?: GoogleSheetsConfig;
  telegram?: TelegramNotifyConfig;
  smtp?: SmtpEmailConfig;
  webhook?: WebhookSinkConfig;
}
