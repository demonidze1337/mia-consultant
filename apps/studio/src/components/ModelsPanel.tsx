import { useEffect, useState } from 'react';
import { Bot, Cloud, Cpu, Save, Sparkles, TestTube2, Zap } from 'lucide-react';
import { api } from '../api.js';
import type { LlmPatch, ProviderId, StudioConfig, PresetId } from '../api-types.js';
import {
  Badge,
  Button,
  Card,
  ErrorNote,
  Field,
  PageHeader,
  SecretField,
  SectionTitle,
  StatusPill,
  SuccessNote,
  TextInput,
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

export function ModelsPanel({
  config,
  onSaved,
}: {
  config: StudioConfig;
  onSaved: (config: StudioConfig) => void;
}) {
  const [draft, setDraft] = useState<LlmDraft>(() => draftFrom(config));
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string; latencyMs: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    setDraft((current) => ({ ...draftFrom(config), apiKey: current.apiKey }));
  }, [config]);

  const patch = (value: Partial<LlmDraft>): void => {
    setDraft((current) => ({ ...current, ...value }));
    setResult(null);
    setSaved(null);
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
    ...(draft.apiKey.trim() !== '' ? { apiKey: draft.apiKey.trim() } : {}),
  });

  const save = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setSaved(null);
    try {
      const updated = await api.updateConfig({ llm: payload() });
      onSaved(updated);
      setDraft((current) => ({ ...current, apiKey: '' }));
      setSaved('LLM configuration saved and applied live.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the LLM configuration.');
    } finally {
      setSaving(false);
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
    </div>
  );
}
