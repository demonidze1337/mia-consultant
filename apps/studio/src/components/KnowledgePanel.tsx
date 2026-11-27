import { useEffect, useState } from 'react';
import { BookOpen, FilePlus2, RefreshCw, Save, Search, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import type { Citation, KnowledgeFile, KnowledgeStats } from '../api-types.js';
import {
  Badge,
  Button,
  Card,
  ErrorNote,
  Field,
  PageHeader,
  SectionTitle,
  Spinner,
  SuccessNote,
  TextArea,
  TextInput,
  cn,
} from './ui.js';

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function KnowledgePanel() {
  const [files, setFiles] = useState<KnowledgeFile[]>([]);
  const [stats, setStats] = useState<KnowledgeStats | null>(null);
  const [selected, setSelected] = useState<string>('');
  const [content, setContent] = useState<string>('');
  const [newName, setNewName] = useState<string>('');
  const [query, setQuery] = useState<string>('');
  const [topK, setTopK] = useState<number>(4);
  const [citations, setCitations] = useState<Citation[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const refresh = async (): Promise<KnowledgeFile[]> => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.listKnowledge();
      setFiles(response.files);
      setStats(response.stats);
      return response.files;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the knowledge base.');
      return [];
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void (async () => {
      const list = await refresh();
      const first = list[0];
      if (!first) return;
      try {
        const file = await api.readKnowledge(first.name);
        setSelected(first.name);
        setContent(file.content ?? '');
      } catch {
        // Selection is optional; the list is still usable.
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openFile = async (name: string): Promise<void> => {
    setBusy(name);
    setError(null);
    setSaved(null);
    try {
      const file = await api.readKnowledge(name);
      setSelected(name);
      setContent(file.content ?? '');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not read the file.');
    } finally {
      setBusy(null);
    }
  };

  const saveFile = async (): Promise<void> => {
    const target = selected || newName.trim();
    if (target === '') {
      setError('Choose an existing file or enter a new file name.');
      return;
    }
    setBusy('save');
    setError(null);
    setSaved(null);
    try {
      await api.saveKnowledge(target, content);
      setSelected(target);
      setNewName('');
      setSaved(`${target} saved and hot-reloaded.`);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the file.');
    } finally {
      setBusy(null);
    }
  };

  const createFile = (): void => {
    setSelected('');
    setContent(`# ${newName.replace(/\.[^.]+$/u, '') || 'New page'}\n\n`);
    setSaved(null);
    setError(null);
  };

  const deleteFile = async (): Promise<void> => {
    if (selected === '') return;
    if (!window.confirm(`Delete ${selected}? This cannot be undone.`)) return;
    setBusy('delete');
    setError(null);
    setSaved(null);
    try {
      await api.deleteKnowledge(selected);
      setSelected('');
      setContent('');
      setSaved(`${selected} deleted and knowledge reloaded.`);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not delete the file.');
    } finally {
      setBusy(null);
    }
  };

  const reload = async (): Promise<void> => {
    setBusy('reload');
    setError(null);
    setSaved(null);
    try {
      await api.reloadKnowledge();
      setSaved('Knowledge index rebuilt.');
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Hot reload failed.');
    } finally {
      setBusy(null);
    }
  };

  const search = async (): Promise<void> => {
    if (query.trim() === '') return;
    setBusy('search');
    setError(null);
    try {
      setCitations(await api.searchKnowledge(query, topK));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Search failed.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Knowledge Base"
        title="Markdown & BM25 lab"
        description="Edit the files the assistant grounds its answers in. Saves trigger an atomic hot reload, no server restart needed."
        actions={
          <>
            <Button variant="secondary" onClick={() => void reload()} loading={busy === 'reload'}>
              <RefreshCw className="h-4 w-4" /> Hot reload
            </Button>
            <Button variant="secondary" onClick={() => void refresh()} loading={loading}>
              <RefreshCw className="h-4 w-4" /> Refresh
            </Button>
          </>
        }
      />

      <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
        <Card className="p-3">
          <div className="mb-2 flex items-center justify-between px-1">
            <SectionTitle hint={`${files.length} files`}>
              <span className="inline-flex items-center gap-2">
                <BookOpen className="h-4 w-4" /> Files
              </span>
            </SectionTitle>
          </div>
          <div className="max-h-[320px] space-y-1 overflow-auto">
            {loading ? (
              <div className="p-3">
                <Spinner label="Loading" />
              </div>
            ) : files.length === 0 ? (
              <p className="p-3 text-xs text-slate-400">No files yet. Create one below.</p>
            ) : (
              files.map((file) => (
                <button
                  key={file.name}
                  type="button"
                  onClick={() => void openFile(file.name)}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs transition',
                    selected === file.name
                      ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-200'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800',
                  )}
                >
                  <span className="truncate font-medium">{file.name}</span>
                  <span className="shrink-0 text-[10px] text-slate-400">{formatBytes(file.sizeBytes)}</span>
                </button>
              ))
            )}
          </div>
          <div className="mt-3 border-t border-slate-200 pt-3 dark:border-slate-800">
            <Field label="New file" hint=".md / .txt / .json">
              <TextInput
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="services.md"
              />
            </Field>
            <Button
              variant="secondary"
              className="mt-2 w-full"
              onClick={createFile}
              disabled={newName.trim() === ''}
            >
              <FilePlus2 className="h-4 w-4" /> New file
            </Button>
          </div>
          {stats ? (
            <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-200 pt-3 dark:border-slate-800">
              <Badge>{stats.chunks} chunks</Badge>
              <Badge>{formatBytes(stats.totalChars)}</Badge>
            </div>
          ) : null}
        </Card>

        <div className="space-y-4">
          <Card className="p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  {selected || newName || 'New file'}
                </p>
                <p className="text-[11px] text-slate-400">Markdown headings become semantic chunks.</p>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="secondary" onClick={() => void saveFile()} loading={busy === 'save'}>
                  <Save className="h-4 w-4" /> Save
                </Button>
                <Button variant="danger" onClick={() => void deleteFile()} disabled={selected === ''}>
                  <Trash2 className="h-4 w-4" /> Delete
                </Button>
              </div>
            </div>
            <TextArea
              value={content}
              onChange={(event) => setContent(event.target.value)}
              className="min-h-[360px] font-mono text-[12.5px] leading-relaxed"
              spellCheck={false}
            />
            <div className="mt-2 space-y-2">
              <ErrorNote message={error} />
              <SuccessNote message={saved} />
            </div>
          </Card>

          <Card className="p-4" delay={0.05}>
            <SectionTitle hint="live">BM25 search tester</SectionTitle>
            <div className="flex flex-wrap items-end gap-2">
              <Field label="Query" className="min-w-[220px] flex-1">
                <TextInput
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void search();
                  }}
                  placeholder="Do you offer volume discounts?"
                />
              </Field>
              <Field label="Top K" className="w-24">
                <TextInput
                  type="number"
                  min={1}
                  max={20}
                  value={topK}
                  onChange={(event) => setTopK(Number(event.target.value))}
                />
              </Field>
              <Button onClick={() => void search()} loading={busy === 'search'} className="mb-0.5">
                <Search className="h-4 w-4" /> Search
              </Button>
            </div>
            <div className="mt-3 space-y-2">
              {citations.length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-200 p-4 text-xs text-slate-400 dark:border-slate-700">
                  Run a query to see ranked citations, scores and excerpts.
                </p>
              ) : (
                citations.map((citation, index) => (
                  <div
                    key={citation.chunkId}
                    className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/40"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                        {index + 1}. {citation.heading || citation.source}
                      </p>
                      <Badge tone="indigo">{citation.score.toFixed(3)}</Badge>
                    </div>
                    <p className="mt-1 text-[11px] text-slate-400">{citation.source}</p>
                    <p className="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                      {citation.excerpt}
                    </p>
                  </div>
                ))
              )}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
