import type {
  Citation,
  ConfigPatch,
  ExportedConfigBundle,
  KnowledgeFile,
  KnowledgeListResponse,
  LlmPatch,
  LlmTestResult,
  OllamaDiscoveryResponse,
  OverviewResponse,
  SimulationResponse,
  SinkConnectionResult,
  SttPatch,
  SttTestResult,
  StudioConfig,
} from './api-types.js';

const TOKEN_KEY = 'mia_studio_token';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function studioToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setStudioToken(token: string): void {
  try {
    if (token.trim() === '') localStorage.removeItem(TOKEN_KEY);
    else localStorage.setItem(TOKEN_KEY, token.trim());
  } catch {
    // Private mode: keep the session in memory only.
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = studioToken();
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token !== '') headers.set('Authorization', `Bearer ${token}`);

  const response = await fetch(path, { ...init, headers });
  if (!response.ok) {
    let message = `Request failed (HTTP ${response.status})`;
    try {
      const payload = (await response.json()) as { message?: string };
      if (typeof payload.message === 'string' && payload.message !== '') message = payload.message;
    } catch {
      // Keep the status message.
    }
    throw new ApiError(response.status, message);
  }
  return (await response.json()) as T;
}

function encodeKnowledgeName(name: string): string {
  return name
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export const api = {
  getHealth: () =>
    request<{ ok: boolean; knowledgeChunks: number; uptimeSec: number }>('/health'),

  getConfig: () => request<StudioConfig>('/api/studio/config'),

  updateConfig: (patch: ConfigPatch) =>
    request<StudioConfig>('/api/studio/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  testLLM: (llm: LlmPatch) =>
    request<LlmTestResult>('/api/studio/test-llm', {
      method: 'POST',
      body: JSON.stringify({ llm }),
    }),

  testSttConnection: (stt: SttPatch) =>
    request<SttTestResult>('/api/studio/test-stt', {
      method: 'POST',
      body: JSON.stringify({ stt }),
    }),

  testIntegration: (sinkId?: string) =>
    request<{ results: SinkConnectionResult[] }>('/api/studio/test-integration', {
      method: 'POST',
      body: JSON.stringify(sinkId ? { sinkId } : {}),
    }),

  listKnowledge: () => request<KnowledgeListResponse>('/api/studio/knowledge'),

  readKnowledge: (name: string) =>
    request<KnowledgeFile>(`/api/studio/knowledge/${encodeKnowledgeName(name)}`),

  saveKnowledge: (name: string, content: string) =>
    request<{ ok: boolean; file: KnowledgeFile; stats: unknown }>(
      `/api/studio/knowledge/${encodeKnowledgeName(name)}`,
      { method: 'PUT', body: JSON.stringify({ content }) },
    ),

  deleteKnowledge: (name: string) =>
    request<{ ok: boolean; stats: unknown }>(`/api/studio/knowledge/${encodeKnowledgeName(name)}`, {
      method: 'DELETE',
    }),

  reloadKnowledge: () =>
    request<{ ok: boolean; stats: unknown }>('/api/studio/knowledge/reload', { method: 'POST' }),

  searchKnowledge: (query: string, topK = 4) =>
    request<Citation[]>('/api/studio/knowledge/search', {
      method: 'POST',
      body: JSON.stringify({ query, topK }),
    }),

  getOverview: () => request<OverviewResponse>('/api/studio/overview'),

  discoverOllama: (baseUrl?: string) =>
    request<OllamaDiscoveryResponse>(
      baseUrl && baseUrl.trim() !== ''
        ? `/api/studio/ollama/models?baseUrl=${encodeURIComponent(baseUrl.trim())}`
        : '/api/studio/ollama/models',
    ),

  simulate: (messages: string[], langHint?: string) =>
    request<SimulationResponse>('/api/studio/simulate', {
      method: 'POST',
      body: JSON.stringify({
        messages,
        ...(langHint && langHint.trim() !== '' ? { langHint: langHint.trim() } : {}),
      }),
    }),

  exportConfig: () => request<ExportedConfigBundle>('/api/studio/config/export'),

  importConfig: (bundle: unknown) =>
    request<StudioConfig>('/api/studio/config/import', {
      method: 'POST',
      body: JSON.stringify(bundle),
    }),
};
