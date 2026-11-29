import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  BookOpen,
  Bot,
  Database,
  FlaskConical,
  Moon,
  Plug,
  Sparkles,
  Sun,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { api, ApiError, setStudioToken } from './api.js';
import type { StudioConfig, TabId } from './api-types.js';
import { DemoPanel } from './components/DemoPanel.js';
import { IntegrationsPanel } from './components/IntegrationsPanel.js';
import { KnowledgePanel } from './components/KnowledgePanel.js';
import { LeadsPanel } from './components/LeadsPanel.js';
import { ModelsPanel } from './components/ModelsPanel.js';
import { SimulatorPanel } from './components/SimulatorPanel.js';
import { Badge, Button, ErrorNote, Spinner, StatusPill, cn } from './components/ui.js';

interface NavItem {
  id: TabId;
  label: string;
  icon: LucideIcon;
}

const NAV: NavItem[] = [
  { id: 'demo', label: 'Live Demo', icon: Sparkles },
  { id: 'simulator', label: 'Simulator', icon: FlaskConical },
  { id: 'models', label: 'Models & BYOK', icon: Bot },
  { id: 'knowledge', label: 'Knowledge', icon: BookOpen },
  { id: 'integrations', label: 'Integrations', icon: Plug },
  { id: 'leads', label: 'Leads & Audit', icon: Users },
];

export function App() {
  const [tab, setTab] = useState<TabId>('demo');
  const [config, setConfig] = useState<StudioConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [authNeeded, setAuthNeeded] = useState(false);
  const [authToken, setAuthToken] = useState('');
  const [health, setHealth] = useState<{ ok: boolean; knowledgeChunks: number; uptimeSec: number } | null>(
    null,
  );
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('mia_studio_theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // Ignore storage access failures.
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });

  const loadConfig = async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setConfig(await api.getConfig());
      setAuthNeeded(false);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthNeeded(true);
      } else {
        setError(caught instanceof Error ? caught.message : 'Could not load Studio configuration.');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadConfig();
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('mia_studio_theme', theme);
    } catch {
      // Ignore storage access failures.
    }
  }, [theme]);

  useEffect(() => {
    let active = true;
    const loadHealth = async (): Promise<void> => {
      try {
        const data = await api.getHealth();
        if (active) setHealth(data);
      } catch {
        if (active) setHealth({ ok: false, knowledgeChunks: 0, uptimeSec: 0 });
      }
    };
    void loadHealth();
    const timer = window.setInterval(() => void loadHealth(), 20_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const onSaved = (next: StudioConfig): void => setConfig(next);

  const renderPanel = () => {
    if (!config) return null;
    switch (tab) {
      case 'demo':
        return <DemoPanel config={config} onSaved={onSaved} />;
      case 'simulator':
        return <SimulatorPanel config={config} />;
      case 'models':
        return <ModelsPanel config={config} onSaved={onSaved} />;
      case 'knowledge':
        return <KnowledgePanel />;
      case 'integrations':
        return <IntegrationsPanel config={config} onSaved={onSaved} />;
      case 'leads':
        return <LeadsPanel />;
      default:
        return null;
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 transition-colors dark:bg-slate-950 dark:text-slate-100">
      <div className="pointer-events-none fixed inset-0 -z-10 bg-[radial-gradient(60%_50%_at_50%_0%,rgba(99,102,241,0.18),transparent_70%)] dark:bg-[radial-gradient(60%_50%_at_50%_0%,rgba(99,102,241,0.22),transparent_70%)]" />

      <div className="mx-auto flex w-full max-w-[1440px] flex-col lg:flex-row">
        <aside className="lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-64 lg:shrink-0 lg:flex-col lg:border-r lg:border-slate-200 lg:bg-white/70 lg:px-4 lg:py-6 lg:backdrop-blur dark:lg:border-slate-800 dark:lg:bg-slate-950/60">
          <div className="flex items-center justify-between px-4 py-4 lg:px-2 lg:py-0">
            <div className="flex items-center gap-2.5">
              <span className="grid h-9 w-9 place-items-center rounded-xl bg-indigo-600 text-white shadow-lg shadow-indigo-600/30">
                <Database className="h-5 w-5" />
              </span>
              <div>
                <p className="text-sm font-semibold tracking-tight">MIA Studio</p>
                <p className="text-[10.5px] uppercase tracking-[0.16em] text-slate-400">Local control room</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              className="grid h-9 w-9 place-items-center rounded-xl border border-slate-200 text-slate-500 lg:hidden dark:border-slate-700 dark:text-slate-300"
              aria-label="Toggle theme"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>

          <nav className="mt-4 flex gap-1 overflow-x-auto px-3 pb-3 lg:mt-8 lg:flex-col lg:overflow-visible lg:px-0">
            {NAV.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={cn(
                    'flex shrink-0 items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-sm font-medium transition',
                    active
                      ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/20'
                      : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800/70 dark:hover:text-slate-100',
                  )}
                >
                  <Icon className="h-4 w-4" />
                  {item.label}
                </button>
              );
            })}
          </nav>

          <div className="mt-auto hidden px-2 pt-8 lg:block">
            <div className="rounded-2xl border border-slate-200 bg-white/70 p-3 dark:border-slate-800 dark:bg-slate-900/60">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Server</span>
                <StatusPill ok={health?.ok ?? false}>{health?.ok ? 'Online' : 'Offline'}</StatusPill>
              </div>
              <p className="mt-2 text-[11px] text-slate-400">
                {health?.knowledgeChunks ?? 0} KB chunks · uptime {health?.uptimeSec ?? 0}s
              </p>
              <button
                type="button"
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                className="mt-3 inline-flex items-center gap-2 text-xs font-medium text-slate-500 hover:text-indigo-500 dark:text-slate-400"
              >
                {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
                {theme === 'dark' ? 'Light mode' : 'Dark mode'}
              </button>
            </div>
          </div>
        </aside>

        <main className="min-w-0 flex-1 px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Badge tone="indigo">Open source</Badge>
              <Badge>localhost</Badge>
              <Badge>{config?.llm.provider ?? 'ollama'}</Badge>
            </div>
            {health ? <StatusPill ok={health.ok}>{health.ok ? 'API healthy' : 'API offline'}</StatusPill> : null}
          </div>

          {loading ? (
            <div className="flex min-h-[40vh] items-center justify-center">
              <Spinner label="Loading Studio…" />
            </div>
          ) : authNeeded ? (
            <div className="mx-auto mt-10 max-w-md rounded-2xl border border-slate-200 bg-white/90 p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900/70">
              <h2 className="text-lg font-semibold">Studio is protected</h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                Enter the bearer token from <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">MIA_STUDIO_ADMIN_TOKEN</code>.
                It is stored only in this browser.
              </p>
              <input
                type="password"
                autoComplete="off"
                value={authToken}
                onChange={(event) => setAuthToken(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    setStudioToken(authToken);
                    setAuthNeeded(false);
                    void loadConfig();
                  }
                }}
                placeholder="Studio admin token"
                className="mt-4 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950/60"
              />
              <Button
                className="mt-3 w-full"
                onClick={() => {
                  setStudioToken(authToken);
                  setAuthNeeded(false);
                  void loadConfig();
                }}
              >
                Unlock Studio
              </Button>
            </div>
          ) : error ? (
            <div className="space-y-3">
              <ErrorNote message={error} />
              <Button variant="secondary" onClick={() => void loadConfig()}>
                Retry
              </Button>
            </div>
          ) : (
            <AnimatePresence mode="wait">
              <motion.div
                key={tab}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.22 }}
              >
                {renderPanel()}
              </motion.div>
            </AnimatePresence>
          )}

          <footer className="mt-12 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-4 text-[11px] text-slate-400 dark:border-slate-800">
            <span>MIA Consultant · Local Studio · {config?.persona.businessName ?? 'MIA'}</span>
            <span>Keys and tokens are stored server-side and masked in the browser.</span>
          </footer>
        </main>
      </div>
    </div>
  );
}
