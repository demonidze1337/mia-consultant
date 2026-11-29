import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Cloud,
  Cpu,
  Download,
  FileText,
  HardDrive,
  Mic,
  RefreshCw,
  Save,
  Sparkles,
  TestTube2,
  Upload,
  Zap,
} from 'lucide-react';
import { api } from '../api.js';
import type {
  LlmPatch,
  OllamaDiscoveryResponse,
  ProviderId,
  SttPatch,
  SttProviderId,
  StudioConfig,
  PresetId,
} from '../api-types.js';
import {
  Badge,
  Button,
  Card,
  CopyButton,
  ErrorNote,
  Field,
  PageHeader,
  SecretField,
  SectionTitle,
  StatusPill,
  SuccessNote,
  TextInput,
  Toggle,
  cn,
} from './ui.js';

const PROVIDERS: Array<{ id: ProviderId; label: string; baseUrl: string; model: string }> = [
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', model: 'qwen3.5:4b' },
  { id: 'llamacpp', label: 'llama.cpp', baseUrl: 'http://localhost:8080/v1', model: 'local-model' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  {
    id: 'gemini',
    label: 'Gemini (OpenAI-compatible)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  { id: 'custom', label: 'Custom Base URL', baseUrl: '', model: '' },
];

const PRESET_ICONS: Record<PresetId, typeof Cpu> = {
  recommended_8_16gb: Sparkles,
  weak_cpu_8gb: Cpu,
  medium_16gb: Cpu,
  powerful_gpu_24gb: Zap,
  cloud_byok: Cloud,
};

interface LlmDraft {
  provider: ProviderId;
  presetId: PresetId;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  requestTimeoutMs: number;
  apiKey: string;
}

function draftFrom(config: StudioConfig): LlmDraft {
  return {
    provider: config.llm.provider,
    presetId: config.llm.presetId,
    baseUrl: config.llm.baseUrl,
    model: config.llm.model,
    temperature: config.llm.temperature,
    maxTokens: config.llm.maxTokens,
    requestTimeoutMs: config.llm.requestTimeoutMs,
    apiKey: '',
  };
}

const STT_PROVIDERS: Array<{ id: SttProviderId; label: string; baseUrl: string }> = [
  {
    id: 'whisper_local',
    label: 'Local Whisper (faster-whisper / whisper.cpp)',
    baseUrl: 'http://127.0.0.1:8000/v1',
  },
  {
    id: 'openai_compat',
    label: 'OpenAI-compatible (OpenAI / Groq)',
    baseUrl: 'https://api.openai.com/v1',
  },
  { id: 'custom', label: 'Custom Base URL', baseUrl: '' },
];

interface SttDraft {
  enabled: boolean;
  provider: SttProviderId;
  baseUrl: string;
  model: string;
  language: string;
  apiKey: string;
}

function sttDraftFrom(config: StudioConfig): SttDraft {
  return {
    enabled: config.stt.enabled,
    provider: config.stt.provider,
    baseUrl: config.stt.baseUrl,
    model: config.stt.model,
    language: config.stt.language ?? '',
    apiKey: '',
  };
}

function formatBytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

/** Discovery hits `/api/tags`; the OpenAI-compatible client needs the `/v1` suffix. */
function ollamaV1Base(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed === '') return 'http://localhost:11434/v1';
  return /\/v1$/u.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function downloadJson(data: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

const MAX_IMPORT_BYTES = 1_000_000;

export function ModelsPanel({
  config,
  onSaved,
}: {
  config: StudioConfig;
  onSaved: (config: StudioConfig) => void;
}) {
  const [draft, setDraft] = useState<LlmDraft>(() => draftFrom(config));
  const [sttDraft, setSttDraft] = useState<SttDraft>(() => sttDraftFrom(config));
  const [visionEnabled, setVisionEnabled] = useState(() => config.llm.supportsVision !== false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string; latencyMs: number } | null>(null);
  const [sttTesting, setSttTesting] = useState(false);
  const [sttResult, setSttResult] = useState<{ ok: boolean; message: string; latencyMs: number } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [ollamaBase, setOllamaBase] = useState(config.llm.baseUrl);
  const [discovery, setDiscovery] = useState<OllamaDiscoveryResponse | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [configNote, setConfigNote] = useState<{ ok: boolean; message: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft((current) => ({ ...draftFrom(config), apiKey: current.apiKey }));
    setSttDraft((current) => ({ ...sttDraftFrom(config), apiKey: current.apiKey }));
    setVisionEnabled(config.llm.supportsVision !== false);
    setOllamaBase(config.llm.baseUrl);
  }, [config]);

  const patch = (value: Partial<LlmDraft>): void => {
    setDraft((current) => ({ ...current, ...value }));
    setResult(null);
    setSaved(null);
  };

  const patchStt = (value: Partial<SttDraft>): void => {
    setSttDraft((current) => ({ ...current, ...value }));
    setSttResult(null);
    setSaved(null);
  };

  const applySttProvider = (provider: SttProviderId): void => {
    const preset = STT_PROVIDERS.find((item) => item.id === provider);
    if (preset && preset.baseUrl !== '') {
      patchStt({ provider, baseUrl: preset.baseUrl });
      return;
    }
    patchStt({ provider });
  };

  const applyPreset = (preset: StudioConfig['presets'][number]): void => {
    patch({
      presetId: preset.id,
      provider: preset.provider,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
    });
  };

  const applyProvider = (provider: ProviderId): void => {
    const preset = PROVIDERS.find((item) => item.id === provider);
    patch({
      provider,
      ...(preset ? { baseUrl: preset.baseUrl, model: preset.model } : {}),
    });
  };

  const payload = (): LlmPatch => ({
    provider: draft.provider,
    presetId: draft.presetId,
    baseUrl: draft.baseUrl,
    model: draft.model,
    temperature: draft.temperature,
    maxTokens: draft.maxTokens,
    requestTimeoutMs: draft.requestTimeoutMs,
    supportsVision: visionEnabled,
    ...(draft.apiKey.trim() !== '' ? { apiKey: draft.apiKey.trim() } : {}),
  });

  const sttPayload = (): SttPatch => ({
    enabled: sttDraft.enabled,
    provider: sttDraft.provider,
    // Empty fields are omitted: a disabled section must never wipe the saved endpoint.
    ...(sttDraft.baseUrl.trim() !== '' ? { baseUrl: sttDraft.baseUrl.trim() } : {}),
    ...(sttDraft.model.trim() !== '' ? { model: sttDraft.model.trim() } : {}),
    language: sttDraft.language.trim(),
    ...(sttDraft.apiKey.trim() !== '' ? { apiKey: sttDraft.apiKey.trim() } : {}),
  });

  const save = async (): Promise<void> => {
    if (sttDraft.enabled && (sttDraft.baseUrl.trim() === '' || sttDraft.model.trim() === '')) {
      setError('Voice input needs a Base URL and a model (for example whisper-1).');
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(null);
    try {
      const updated = await api.updateConfig({ llm: payload(), stt: sttPayload() });
      onSaved(updated);
      setDraft((current) => ({ ...current, apiKey: '' }));
      setSttDraft((current) => ({ ...current, apiKey: '' }));
      setSaved('Model, vision and voice settings saved and applied live.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the model configuration.');
    } finally {
      setSaving(false);
    }
  };

  const testStt = async (): Promise<void> => {
    if (sttDraft.baseUrl.trim() === '') {
      setError('Enter the STT Base URL first (for example http://127.0.0.1:8000/v1).');
      return;
    }
    setSttTesting(true);
    setError(null);
    setSttResult(null);
    try {
      const response = await api.testSttConnection(sttPayload());
      setSttResult({ ok: response.ok, message: response.message, latencyMs: response.latencyMs });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'STT test failed.');
    } finally {
      setSttTesting(false);
    }
  };

  const test = async (): Promise<void> => {
    setTesting(true);
    setError(null);
    setResult(null);
    try {
      const response = await api.testLLM(payload());
      setResult({ ok: response.ok, message: response.message, latencyMs: response.latencyMs });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'LLM test failed.');
    } finally {
      setTesting(false);
    }
  };

  const scanOllama = async (base: string): Promise<void> => {
    setDiscovering(true);
    setDiscoveryError(null);
    try {
      setDiscovery(await api.discoverOllama(base));
    } catch (caught) {
      setDiscovery(null);
      setDiscoveryError(
        caught instanceof Error ? caught.message : 'Could not scan the Ollama server.',
      );
    } finally {
      setDiscovering(false);
    }
  };

  // Auto-discovery on first open for local providers: an offline Ollama only means an empty card.
  useEffect(() => {
    if (config.llm.provider === 'ollama' || config.llm.provider === 'llamacpp') {
      void scanOllama(config.llm.baseUrl);
    }
    // Mount-only: subsequent scans are explicit button clicks.
  }, []);

  const useOllamaModel = (modelName: string): void => {
    const baseUrl = ollamaV1Base(discovery?.baseUrl ?? ollamaBase);
    patch({ provider: 'ollama', baseUrl, model: modelName });
    setOllamaBase(baseUrl);
    setSaved(`Selected ${modelName}. Save to apply it to the live engine.`);
  };

  const exportConfig = async (): Promise<void> => {
    setExporting(true);
    setConfigNote(null);
    try {
      const bundle = await api.exportConfig();
      const stamp = bundle.exportedAt.slice(0, 10);
      downloadJson(bundle, `mia-config-${stamp === '' ? 'export' : stamp}.json`);
      setConfigNote({
        ok: true,
        message: 'Sanitized bundle downloaded. Secrets are never included.',
      });
    } catch (caught) {
      setConfigNote({
        ok: false,
        message: caught instanceof Error ? caught.message : 'Could not export the configuration.',
      });
    } finally {
      setExporting(false);
    }
  };

  const importConfigFile = async (file: File): Promise<void> => {
    setImporting(true);
    setConfigNote(null);
    try {
      if (file.size > MAX_IMPORT_BYTES) {
        throw new Error('That file is too large for a config bundle (max 1 MB).');
      }
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new Error('The selected file is not valid JSON.');
      }
      const updated = await api.importConfig(parsed);
      onSaved(updated);
      setConfigNote({
        ok: true,
        message: 'Configuration imported and applied. Saved API keys and tokens were preserved.',
      });
    } catch (caught) {
      setConfigNote({
        ok: false,
        message: caught instanceof Error ? caught.message : 'Could not import the configuration.',
      });
    } finally {
      setImporting(false);
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Models & BYOK"
        title="Hardware presets"
        description="Pick a profile for your machine or connect your own cloud key. Everything can be tested before saving."
        actions={
          <>
            <Button variant="secondary" onClick={() => void test()} loading={testing}>
              <TestTube2 className="h-4 w-4" /> Test connection
            </Button>
            <Button onClick={() => void save()} loading={saving}>
              <Save className="h-4 w-4" /> Save
            </Button>
          </>
        }
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {config.presets.map((preset, index) => {
          const Icon = PRESET_ICONS[preset.id] ?? Bot;
          const active = draft.presetId === preset.id;
          return (
            <Card key={preset.id} delay={index * 0.03} className={cn('p-4', active && 'ring-2 ring-indigo-500')}>
              <button type="button" onClick={() => applyPreset(preset)} className="w-full text-left">
                <div className="flex items-start justify-between gap-3">
                  <span className="rounded-xl bg-indigo-50 p-2 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-300">
                    <Icon className="h-5 w-5" />
                  </span>
                  {active ? <Badge tone="indigo">Selected</Badge> : <Badge>{preset.recommendedRam}</Badge>}
                </div>
                <h3 className="mt-3 text-sm font-semibold text-slate-900 dark:text-white">{preset.label}</h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                  {preset.description}
                </p>
                <p className="mt-3 truncate rounded-lg bg-slate-100 px-2 py-1 font-mono text-[11px] text-slate-500 dark:bg-slate-800 dark:text-slate-300">
                  {preset.defaultModel}
                </p>
                <div className="mt-2 flex flex-wrap gap-1">
                  {preset.alternatives.slice(0, 2).map((alternative) => (
                    <span key={alternative} className="text-[10.5px] text-slate-400">
                      {alternative}
                    </span>
                  ))}
                </div>
              </button>
            </Card>
          );
        })}
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card className="p-5">
          <SectionTitle hint="OpenAI-compatible">Endpoint</SectionTitle>
          <div className="grid gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Provider">
                <select
                  value={draft.provider}
                  onChange={(event) => applyProvider(event.target.value as ProviderId)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950/60"
                >
                  {PROVIDERS.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Model">
                <TextInput value={draft.model} onChange={(event) => patch({ model: event.target.value })} />
              </Field>
            </div>
            <Field label="Base URL">
              <TextInput
                value={draft.baseUrl}
                onChange={(event) => patch({ baseUrl: event.target.value })}
                placeholder="http://localhost:11434/v1"
              />
            </Field>
            <SecretField
              label="API key"
              status={config.llm.apiKey}
              value={draft.apiKey}
              onChange={(value) => patch({ apiKey: value })}
              hint="Leave blank to keep the saved key"
            />
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Temperature">
                <TextInput
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={draft.temperature}
                  onChange={(event) => patch({ temperature: Number(event.target.value) })}
                />
              </Field>
              <Field label="Max tokens">
                <TextInput
                  type="number"
                  min={1}
                  step={64}
                  value={draft.maxTokens}
                  onChange={(event) => patch({ maxTokens: Number(event.target.value) })}
                />
              </Field>
              <Field label="Timeout (ms)">
                <TextInput
                  type="number"
                  min={1000}
                  step={1000}
                  value={draft.requestTimeoutMs}
                  onChange={(event) => patch({ requestTimeoutMs: Number(event.target.value) })}
                />
              </Field>
            </div>
          </div>
        </Card>

        <Card className="p-5" delay={0.05}>
          <SectionTitle hint="before saving">Connection check</SectionTitle>
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-4 dark:border-slate-700 dark:bg-slate-950/40">
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Sends a lightweight <code className="rounded bg-slate-200 px-1 dark:bg-slate-800">/models</code> request
              with the current endpoint and key.
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {result ? (
                <StatusPill ok={result.ok}>
                  {result.ok ? 'Connected' : 'Failed'} · {result.latencyMs} ms
                </StatusPill>
              ) : (
                <Badge>Not tested</Badge>
              )}
              <Button variant="secondary" onClick={() => void test()} loading={testing}>
                <TestTube2 className="h-4 w-4" /> Run test
              </Button>
            </div>
            {result ? (
              <p className="mt-3 whitespace-pre-wrap text-xs text-slate-500 dark:text-slate-400">{result.message}</p>
            ) : null}
          </div>
          <div className="mt-4 space-y-2">
            <ErrorNote message={error} />
            <SuccessNote message={saved} />
          </div>
          <p className="mt-4 text-[11px] leading-relaxed text-slate-400">
            Local models never leave your machine. Cloud BYOK keys are stored server-side in SQLite and masked in
            every Studio response.
          </p>
        </Card>
      </div>

      <Card className="mt-4 p-5" delay={0.08}>
        <SectionTitle hint="widget mic + image upload">
          <span className="inline-flex items-center gap-2">
            <Mic className="h-4 w-4" /> Vision &amp; Voice (Whisper / STT)
          </span>
        </SectionTitle>
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 bg-white/60 p-3 dark:border-slate-800 dark:bg-slate-950/30">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
                  Supports Vision (image attachments)
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                  Sends photos to the model as OpenAI{' '}
                  <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">image_url</code> parts.
                  Turn this off for text-only models — the widget then hides the photo button instead of
                  sending images the model would reject.
                </p>
              </div>
              <Toggle
                checked={visionEnabled}
                onChange={(value) => {
                  setVisionEnabled(value);
                  setSaved(null);
                  setResult(null);
                }}
                label="Supports vision"
              />
            </div>

            <div className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 bg-white/60 p-3 dark:border-slate-800 dark:bg-slate-950/30">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
                  Enable Voice Input (Whisper / Local STT)
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                  Adds the microphone to the widget and transcribes Telegram voice notes through your
                  own Whisper endpoint. Audio is never stored on the server.
                </p>
              </div>
              <Toggle
                checked={sttDraft.enabled}
                onChange={(value) => patchStt({ enabled: value })}
                label="Enable voice input"
              />
            </div>

            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-3 dark:border-slate-700 dark:bg-slate-950/40">
              <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                Probes the endpoint with the draft settings — no need to save first.
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {sttResult ? (
                  <StatusPill ok={sttResult.ok}>
                    {sttResult.ok ? 'STT reachable' : 'STT failed'} · {sttResult.latencyMs} ms
                  </StatusPill>
                ) : (
                  <Badge>Not tested</Badge>
                )}
                <Button variant="secondary" onClick={() => void testStt()} loading={sttTesting}>
                  <TestTube2 className="h-4 w-4" /> Test STT
                </Button>
              </div>
              {sttResult ? (
                <p className="mt-2 whitespace-pre-wrap text-xs text-slate-500 dark:text-slate-400">
                  {sttResult.message}
                </p>
              ) : null}
            </div>
          </div>

          <div className="grid content-start gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="STT provider">
                <select
                  value={sttDraft.provider}
                  onChange={(event) => applySttProvider(event.target.value as SttProviderId)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950/60"
                >
                  {STT_PROVIDERS.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Model">
                <TextInput
                  value={sttDraft.model}
                  onChange={(event) => patchStt({ model: event.target.value })}
                  placeholder="whisper-1"
                />
              </Field>
            </div>
            <Field label="Base URL" hint="whisper.cpp: /inference · OpenAI-compatible: /v1">
              <TextInput
                value={sttDraft.baseUrl}
                onChange={(event) => patchStt({ baseUrl: event.target.value })}
                placeholder="http://127.0.0.1:8000/v1"
              />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Language hint" hint="empty = auto-detect">
                <TextInput
                  value={sttDraft.language}
                  onChange={(event) => patchStt({ language: event.target.value })}
                  placeholder="ru, en or auto"
                />
              </Field>
              <SecretField
                label="API key (optional)"
                status={config.stt.apiKey}
                value={sttDraft.apiKey}
                onChange={(value) => patchStt({ apiKey: value })}
                hint="Leave blank to keep the saved key"
              />
            </div>
            <p className="text-[11px] leading-relaxed text-slate-400">
              Local servers need no key: faster-whisper-server / speaches at{' '}
              <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">
                http://127.0.0.1:8000/v1
              </code>{' '}
              or native whisper.cpp at{' '}
              <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">
                http://127.0.0.1:8080/inference
              </code>
              . Requests time out after {Math.round(config.stt.timeoutMs / 1_000)}s and accept up to{' '}
              {Math.round(config.stt.maxAudioBytes / (1024 * 1024))} MB of audio.
            </p>
          </div>
        </div>
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card className="p-5" delay={0.1}>
          <SectionTitle hint="http(s) · 3s timeout">
            <span className="inline-flex items-center gap-2">
              <HardDrive className="h-4 w-4" /> Ollama local models
            </span>
          </SectionTitle>
          <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Scans <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">/api/tags</code> on
            your Ollama server — nothing is sent to the cloud.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <Field label="Ollama base URL" className="min-w-[220px] flex-1">
              <TextInput
                value={ollamaBase}
                onChange={(event) => setOllamaBase(event.target.value)}
                placeholder="http://localhost:11434/v1"
              />
            </Field>
            <Button variant="secondary" onClick={() => void scanOllama(ollamaBase)} loading={discovering}>
              <RefreshCw className="h-4 w-4" /> Scan
            </Button>
          </div>

          <div className="mt-3 space-y-2">
            <ErrorNote message={discoveryError} />
            {discovering && !discovery ? (
              <p className="text-xs text-slate-400">Looking for a local Ollama server…</p>
            ) : null}
            {discovery && !discovery.reachable ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-900/60 dark:bg-amber-950/30">
                <StatusPill ok={false}>Ollama not reachable</StatusPill>
                <p className="mt-2 text-xs text-amber-800 dark:text-amber-200">{discovery.error}</p>
                <p className="mt-1 text-[11px] text-amber-700/80 dark:text-amber-300/80">
                  Start it with{' '}
                  <code className="rounded bg-amber-100 px-1 dark:bg-amber-900/60">ollama serve</code>,
                  then scan again.
                </p>
              </div>
            ) : null}
            {discovery && discovery.reachable && discovery.models.length === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 dark:border-slate-700 dark:bg-slate-950/40">
                <StatusPill ok>Ollama online</StatusPill>
                <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                  No models downloaded yet. Pull one first:{' '}
                  <code className="rounded bg-slate-200 px-1 dark:bg-slate-800">
                    ollama pull qwen3.5:4b
                  </code>
                </p>
              </div>
            ) : null}
            {discovery && discovery.reachable && discovery.models.length > 0 ? (
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <StatusPill ok>Ollama online</StatusPill>
                  <span className="text-[11px] text-slate-400">
                    {discovery.models.length} model{discovery.models.length === 1 ? '' : 's'}
                  </span>
                </div>
                <ul className="max-h-72 space-y-2 overflow-y-auto pr-1">
                  {discovery.models.map((model) => (
                    <li
                      key={model.name}
                      className="rounded-xl border border-slate-200 bg-white/60 p-2.5 dark:border-slate-800 dark:bg-slate-950/30"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-mono text-xs font-semibold text-slate-800 dark:text-slate-100">
                            {model.name}
                          </p>
                          <p className="mt-0.5 text-[11px] text-slate-400">
                            {[model.parameterSize, model.quantization, formatBytes(model.sizeBytes)]
                              .filter((value) => value !== undefined && value !== '')
                              .join(' · ') || 'local model'}
                          </p>
                        </div>
                        <Button
                          variant="secondary"
                          className="px-2.5 py-1 text-xs"
                          onClick={() => useOllamaModel(model.name)}
                        >
                          Use
                        </Button>
                      </div>
                      <div className="mt-1.5 flex items-center justify-between gap-2">
                        <code className="min-w-0 truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-500 dark:bg-slate-800 dark:text-slate-300">
                          ollama pull {model.name}
                        </code>
                        <CopyButton text={`ollama pull ${model.name}`} label="Copy" />
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {!discovery && !discovering && !discoveryError ? (
              <p className="text-xs text-slate-400">
                Scan to list models already downloaded on this machine.
              </p>
            ) : null}
          </div>
        </Card>

        <Card className="p-5" delay={0.12}>
          <SectionTitle hint="JSON · secrets-safe">
            <span className="inline-flex items-center gap-2">
              <FileText className="h-4 w-4" /> Configuration template
            </span>
          </SectionTitle>
          <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Export a sanitized bundle for another machine, a repo or the open-source template. Import
            applies persona, widget, model and limit settings — saved API keys and tokens are never
            overwritten.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => void exportConfig()} loading={exporting}>
              <Download className="h-4 w-4" /> Export JSON
            </Button>
            <Button
              variant="secondary"
              onClick={() => fileInputRef.current?.click()}
              loading={importing}
            >
              <Upload className="h-4 w-4" /> Import JSON
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void importConfigFile(file);
              }}
            />
          </div>
          <div className="mt-3 space-y-2">
            {configNote ? (
              configNote.ok ? (
                <SuccessNote message={configNote.message} />
              ) : (
                <ErrorNote message={configNote.message} />
              )
            ) : null}
          </div>
          <p className="mt-3 text-[11px] leading-relaxed text-slate-400">
            Bundle format:{' '}
            <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">
              {'{ schemaVersion: 1, exportedAt, config }'}
            </code>{' '}
            · a bare config patch is accepted too.
          </p>
        </Card>
      </div>
    </div>
  );
}
