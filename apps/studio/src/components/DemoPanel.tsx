import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Code2, Palette, Save, Sparkles } from 'lucide-react';
import { api } from '../api.js';
import type { StudioConfig, WidgetAppearance } from '../api-types.js';
import {
  Button,
  Card,
  CopyButton,
  ErrorNote,
  Field,
  PageHeader,
  SectionTitle,
  SuccessNote,
  TextArea,
  TextInput,
} from './ui.js';

const LANGUAGES = [
  ['en', 'English'],
  ['ru', 'Русский'],
  ['es', 'Español'],
  ['de', 'Deutsch'],
  ['fr', 'Français'],
  ['pt', 'Português'],
  ['uk', 'Українська'],
  ['pl', 'Polski'],
  ['tr', 'Türkçe'],
  ['it', 'Italiano'],
  ['ar', 'العربية'],
  ['zh', '中文'],
  ['ko', '한국어'],
  ['ja', '日本語'],
] as const;

function escapeAttr(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
}

function quickRepliesToText(values: string[]): string {
  return values.join('\n');
}

function textToQuickReplies(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8);
}

export function DemoPanel({
  config,
  onSaved,
}: {
  config: StudioConfig;
  onSaved: (config: StudioConfig) => void;
}) {
  const [appearance, setAppearance] = useState<WidgetAppearance>(config.widget);
  const [quickText, setQuickText] = useState(quickRepliesToText(config.widget.quickReplies));
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const preview = useDeferredValue(appearance);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  useEffect(() => {
    setAppearance(config.widget);
    setQuickText(quickRepliesToText(config.widget.quickReplies));
  }, [config.widget]);

  const patch = (value: Partial<WidgetAppearance>): void => {
    setAppearance((current) => ({ ...current, ...value }));
    setStatus(null);
  };

  const iframeDoc = useMemo(() => {
    const attrs = [
      `open`,
      `theme="${escapeAttr(preview.theme)}"`,
      `position="${escapeAttr(preview.position)}"`,
      `accent-color="${escapeAttr(preview.accentColor)}"`,
      `title="${escapeAttr(preview.title)}"`,
      `subtitle="${escapeAttr(preview.subtitle)}"`,
      `lang="${escapeAttr(preview.lang)}"`,
      `quick-replies="${escapeAttr(JSON.stringify(preview.quickReplies))}"`,
    ].join(' ');
    const dark = preview.theme === 'dark';
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html,body{margin:0;height:100%;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;background:${
    dark ? '#0b1120' : '#f8fafc'
  };color:${dark ? '#e2e8f0' : '#0f172a'};}
  .stage{height:100%;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;}
  .badge{display:inline-flex;align-items:center;gap:8px;border:1px solid ${
    dark ? '#1e293b' : '#e2e8f0'
  };border-radius:999px;padding:8px 16px;font-size:13px;color:${dark ? '#94a3b8' : '#475569'};background:${
    dark ? 'rgba(15,23,42,.7)' : 'rgba(255,255,255,.8)'
  };}
</style>
</head>
<body>
  <div class="stage"><div><div class="badge">Your website preview · click the bubble</div></div></div>
  <script src="/widget/mia-widget.js" defer></script>
  <mia-chat-widget ${attrs}></mia-chat-widget>
</body>
</html>`;
  }, [preview]);

  const embedSnippet = `<script src="${origin}/widget/mia-widget.js" defer></script>
<mia-chat-widget api-url="${origin}" title="${escapeAttr(appearance.title)}" accent-color="${escapeAttr(
    appearance.accentColor,
  )}" theme="${escapeAttr(appearance.theme)}" position="${escapeAttr(appearance.position)}" lang="${escapeAttr(
    appearance.lang,
  )}" quick-replies="${escapeAttr(JSON.stringify(appearance.quickReplies))}"></mia-chat-widget>`;

  const save = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const updated = await api.updateConfig({ widget: { ...appearance, quickReplies: appearance.quickReplies } });
      onSaved(updated);
      setStatus('Widget defaults saved. New embeds pick them up on next session.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save widget defaults.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Live Demo"
        title="Widget customizer"
        description="This is the real <mia-chat-widget> Shadow-DOM component talking to your local server. Change the look, chat with it, then copy the 2-line embed."
        actions={
          <Button onClick={() => void save()} loading={saving}>
            <Save className="h-4 w-4" /> Save defaults
          </Button>
        }
      />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
        <div className="space-y-4">
          <Card className="p-5">
            <SectionTitle hint="live">
              <span className="inline-flex items-center gap-2">
                <Palette className="h-4 w-4" /> Appearance
              </span>
            </SectionTitle>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
              <Field label="Title">
                <TextInput
                  value={appearance.title}
                  onChange={(event) => patch({ title: event.target.value })}
                  placeholder="Chat with us"
                />
              </Field>
              <Field label="Subtitle">
                <TextInput
                  value={appearance.subtitle}
                  onChange={(event) => patch({ subtitle: event.target.value })}
                  placeholder="We usually reply within a few minutes"
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Theme">
                  <select
                    value={appearance.theme}
                    onChange={(event) => patch({ theme: event.target.value as WidgetAppearance['theme'] })}
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950/60"
                  >
                    <option value="auto">Auto</option>
                    <option value="light">Light</option>
                    <option value="dark">Dark</option>
                  </select>
                </Field>
                <Field label="Position">
                  <select
                    value={appearance.position}
                    onChange={(event) =>
                      patch({ position: event.target.value as WidgetAppearance['position'] })
                    }
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950/60"
                  >
                    <option value="bottom-right">Bottom right</option>
                    <option value="bottom-left">Bottom left</option>
                  </select>
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Accent">
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={appearance.accentColor}
                      onChange={(event) => patch({ accentColor: event.target.value })}
                      className="h-9 w-10 cursor-pointer rounded-lg border border-slate-200 bg-transparent p-1 dark:border-slate-700"
                    />
                    <TextInput
                      value={appearance.accentColor}
                      onChange={(event) => patch({ accentColor: event.target.value })}
                    />
                  </div>
                </Field>
                <Field label="Language">
                  <select
                    value={appearance.lang}
                    onChange={(event) => patch({ lang: event.target.value })}
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950/60"
                  >
                    {LANGUAGES.map(([code, label]) => (
                      <option key={code} value={code}>
                        {label}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <Field label="Quick replies" hint="one per line">
                <TextArea
                  value={quickText}
                  onChange={(event) => {
                    setQuickText(event.target.value);
                    patch({ quickReplies: textToQuickReplies(event.target.value) });
                  }}
                />
              </Field>
            </div>
            <div className="mt-3 space-y-2">
              <ErrorNote message={error} />
              <SuccessNote message={status} />
            </div>
          </Card>

          <Card className="p-5">
            <SectionTitle hint="2 lines">
              <span className="inline-flex items-center gap-2">
                <Code2 className="h-4 w-4" /> Embed snippet
              </span>
            </SectionTitle>
            <pre className="max-h-56 overflow-auto rounded-xl bg-slate-950 p-3 text-[11.5px] leading-relaxed text-slate-200">
              <code>{embedSnippet}</code>
            </pre>
            <div className="mt-3 flex items-center justify-between gap-2">
              <p className="text-xs text-slate-400">Paste before &lt;/body&gt; on any site.</p>
              <CopyButton text={embedSnippet} label="Copy snippet" />
            </div>
          </Card>
        </div>

        <Card className="overflow-hidden p-3" delay={0.05}>
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
              <Sparkles className="h-3.5 w-3.5 text-indigo-500" /> Interactive sandbox
            </span>
            <span className="text-[11px] text-slate-400">{preview.theme} · {preview.position}</span>
          </div>
          <iframe
            key={JSON.stringify(preview)}
            title="MIA widget preview"
            srcDoc={iframeDoc}
            sandbox="allow-scripts allow-same-origin allow-forms"
            className="h-[560px] w-full rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950"
          />
        </Card>
      </div>
    </div>
  );
}
