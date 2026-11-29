import { useState } from 'react';
import {
  ArrowRight,
  FlaskConical,
  MessageSquarePlus,
  Play,
  ShieldCheck,
  Timer,
  Trash2,
  Wrench,
} from 'lucide-react';
import { api } from '../api.js';
import type {
  SimulationResponse,
  SimulationTurnTrace,
  StudioConfig,
} from '../api-types.js';
import {
  Badge,
  Button,
  Card,
  ErrorNote,
  Field,
  PageHeader,
  SectionTitle,
  StatusPill,
  TextInput,
  cn,
} from './ui.js';

const MAX_TURNS = 10;

interface ScenarioPreset {
  id: string;
  title: string;
  description: string;
  messages: string[];
}

const PRESETS: ScenarioPreset[] = [
  {
    id: 'multilingual',
    title: 'Multilingual KB Q&A',
    description:
      'Spanish and English questions: the reply mirrors the client language and cites knowledge chunks.',
    messages: [
      'Hola, ¿qué talleres creativos ofrecéis?',
      'How much do handmade ceramic mugs cost?',
    ],
  },
  {
    id: 'booking',
    title: 'Valid booking',
    description:
      'A complete lead: the model calls submit_lead and the sandbox captures the resulting lead state.',
    messages: [
      'Hi! I would like to book a table for two tomorrow at 6pm. My name is Anna, phone +7 999 123 45 67.',
    ],
  },
  {
    id: 'invalid-phone',
    title: 'Invalid phone guard',
    description:
      'A bad phone number must be rejected by server-side validation — no fake confirmation.',
    messages: [
      'Please book me for tomorrow at 10. My name is Anna and my phone is +7abc1234567.',
    ],
  },
  {
    id: 'escalation',
    title: 'Escalation',
    description:
      'The client asks for a human: the assistant escalates and the sandbox records the request.',
    messages: [
      'My order arrived broken and I need to talk to a human manager. My number is +7 999 123 45 67.',
    ],
  },
];

function cleanTurns(messages: readonly string[]): string[] {
  const result: string[] = [];
  for (const message of messages) {
    const value = message.trim();
    if (value === '') continue;
    result.push(value);
    if (result.length >= MAX_TURNS) break;
  }
  return result;
}

function TurnCard({ turn, index }: { turn: SimulationTurnTrace; index: number }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white/80 p-4 dark:border-slate-800 dark:bg-slate-950/40">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="indigo">Turn {index + 1}</Badge>
        <Badge>{turn.lang}</Badge>
        <Badge>
          <span className="mr-1 inline-flex">
            <Timer className="h-3 w-3" />
          </span>
          {turn.latencyMs} ms
        </Badge>
        {turn.error ? <Badge tone="red">error</Badge> : null}
        {turn.activeLead ? <Badge tone="green">lead · {turn.activeLead.status}</Badge> : null}
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Client</p>
          <p className="mt-1 whitespace-pre-wrap break-words rounded-xl bg-slate-100/80 px-3 py-2 text-sm text-slate-700 dark:bg-slate-800/70 dark:text-slate-200">
            {turn.userMessage}
          </p>
        </div>
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
            Assistant
          </p>
          <p className="mt-1 whitespace-pre-wrap break-words rounded-xl bg-indigo-50/70 px-3 py-2 text-sm text-slate-800 dark:bg-indigo-950/40 dark:text-slate-100">
            {turn.reply === '' ? '—' : turn.reply}
          </p>
        </div>
      </div>

      {turn.error ? (
        <div className="mt-3">
          <ErrorNote message={turn.error} />
        </div>
      ) : null}

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <div>
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
            BM25 citations
          </p>
          {turn.citations.length === 0 ? (
            <p className="text-xs text-slate-400">No knowledge citations for this turn.</p>
          ) : (
            <ul className="space-y-1.5">
              {turn.citations.map((citation) => (
                <li
                  key={`${citation.source}-${citation.heading}-${citation.score}`}
                  className="flex items-start justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-xs dark:bg-slate-900/60"
                >
                  <span className="min-w-0 break-words text-slate-600 dark:text-slate-300">
                    <span className="font-medium text-slate-800 dark:text-slate-100">
                      {citation.source}
                    </span>{' '}
                    › {citation.heading}
                  </span>
                  <span className="shrink-0 font-mono text-[10.5px] text-slate-400">
                    {citation.score.toFixed(3)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div>
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
            Tool calls
          </p>
          {turn.tools.length === 0 ? (
            <p className="text-xs text-slate-400">No tool calls — direct answer.</p>
          ) : (
            <ul className="space-y-1.5">
              {turn.tools.map((tool, toolIndex) => (
                <li
                  key={`${tool.name}-${toolIndex}`}
                  className="rounded-lg bg-slate-50 px-2.5 py-1.5 text-xs dark:bg-slate-900/60"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-200">
                      <Wrench className="h-3 w-3" /> {tool.name}
                    </span>
                    <StatusPill ok={tool.status === 'completed'}>
                      {tool.status}
                    </StatusPill>
                  </div>
                  {tool.summary ? (
                    <p className="mt-1 break-words font-mono text-[10.5px] text-slate-400">
                      {tool.summary}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="mt-3 rounded-xl border border-dashed border-slate-200 px-3 py-2 dark:border-slate-700">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
          Sandboxed lead state
        </p>
        {turn.activeLead ? (
          <div className="mt-1 grid gap-1 text-xs text-slate-600 sm:grid-cols-2 dark:text-slate-300">
            <span>
              <span className="text-slate-400">Name:</span> {turn.activeLead.name}
            </span>
            <span>
              <span className="text-slate-400">Status:</span> {turn.activeLead.status}
            </span>
            <span>
              <span className="text-slate-400">Phone:</span> {turn.activeLead.phoneNormalized}
            </span>
            <span className="sm:col-span-2">
              <span className="text-slate-400">Request:</span> {turn.activeLead.requestSummary}
            </span>
          </div>
        ) : (
          <p className="mt-1 text-xs text-slate-400">No active lead in this turn.</p>
        )}
      </div>
    </div>
  );
}

export function SimulatorPanel({ config }: { config: StudioConfig }) {
  const [turns, setTurns] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SimulationResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activePreset, setActivePreset] = useState<string | null>(null);

  const addTurn = (): void => {
    const value = draft.trim();
    if (value === '' || turns.length >= MAX_TURNS) return;
    setTurns((current) => [...current, value]);
    setDraft('');
  };

  const removeTurn = (index: number): void => {
    setTurns((current) => current.filter((_, cursor) => cursor !== index));
  };

  const run = async (messages: string[]): Promise<void> => {
    const cleaned = cleanTurns(messages);
    if (cleaned.length === 0 || running) return;
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.simulate(cleaned));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The simulator could not run.');
    } finally {
      setRunning(false);
    }
  };

  const runPreset = (preset: ScenarioPreset): void => {
    setActivePreset(preset.id);
    setTurns(preset.messages);
    void run(preset.messages);
  };

  return (
    <div>
      <PageHeader
        eyebrow="Dialog Simulator"
        title="Replay scenarios safely"
        description="Runs the real engine and live model against throwaway storage. Leads and escalations stay in a sandbox — nothing is sent to CRM or Telegram."
        actions={
          <Button
            onClick={() => void run(turns)}
            loading={running}
            disabled={turns.length === 0}
          >
            <Play className="h-4 w-4" /> Run simulation
          </Button>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Badge tone="green">
          <span className="mr-1 inline-flex">
            <ShieldCheck className="h-3 w-3" />
          </span>
          Sandboxed
        </Badge>
        <Badge>{config.llm.provider}</Badge>
        <Badge>{config.llm.model}</Badge>
        {result ? <Badge tone="indigo">{result.turns.length} turns</Badge> : null}
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,400px)_minmax(0,1fr)]">
        <div className="space-y-4">
          <Card className="p-5">
            <SectionTitle hint="1 click">
              <span className="inline-flex items-center gap-2">
                <FlaskConical className="h-4 w-4" /> Preset scenarios
              </span>
            </SectionTitle>
            <div className="grid gap-2">
              {PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => runPreset(preset)}
                  disabled={running}
                  className={cn(
                    'rounded-xl border p-3 text-left transition disabled:cursor-not-allowed disabled:opacity-60',
                    activePreset === preset.id
                      ? 'border-indigo-300 bg-indigo-50/70 dark:border-indigo-800 dark:bg-indigo-950/40'
                      : 'border-slate-200 bg-white/60 hover:border-indigo-300 hover:bg-indigo-50/40 dark:border-slate-800 dark:bg-slate-950/30 dark:hover:border-indigo-800',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                      {preset.title}
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    {preset.description}
                  </p>
                  <p className="mt-2 text-[11px] text-slate-400">
                    {preset.messages.length} turn{preset.messages.length === 1 ? '' : 's'}
                  </p>
                </button>
              ))}
            </div>
          </Card>

          <Card className="p-5" delay={0.05}>
            <SectionTitle hint={`${turns.length}/${MAX_TURNS}`}>Custom conversation</SectionTitle>
            <div className="space-y-2">
              {turns.length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-200 px-3 py-3 text-xs text-slate-400 dark:border-slate-700">
                  Add 1–10 client messages. They are replayed in order against the live model.
                </p>
              ) : (
                <ol className="space-y-1.5">
                  {turns.map((turn, index) => (
                    <li
                      key={`${turn}-${index}`}
                      className="flex items-start justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-xs dark:bg-slate-900/60"
                    >
                      <span className="min-w-0 break-words text-slate-600 dark:text-slate-300">
                        <span className="mr-1.5 font-mono text-[10.5px] text-slate-400">
                          {index + 1}.
                        </span>
                        {turn}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeTurn(index)}
                        className="shrink-0 rounded-md p-1 text-slate-400 transition hover:bg-rose-50 hover:text-rose-500 dark:hover:bg-rose-950/40"
                        aria-label={`Remove turn ${index + 1}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ol>
              )}

              <Field label="Next client message" hint="Enter to add">
                <div className="flex gap-2">
                  <TextInput
                    value={draft}
                    disabled={turns.length >= MAX_TURNS}
                    placeholder="Hi, I would like to book…"
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        addTurn();
                      }
                    }}
                  />
                  <Button
                    variant="secondary"
                    onClick={addTurn}
                    disabled={draft.trim() === '' || turns.length >= MAX_TURNS}
                  >
                    <MessageSquarePlus className="h-4 w-4" />
                  </Button>
                </div>
              </Field>

              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => void run(turns)} loading={running} disabled={turns.length === 0}>
                  <Play className="h-4 w-4" /> Run
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setTurns([]);
                    setResult(null);
                    setError(null);
                    setActivePreset(null);
                  }}
                  disabled={running || (turns.length === 0 && result === null)}
                >
                  Clear
                </Button>
              </div>
            </div>
          </Card>
        </div>

        <div className="space-y-3">
          <ErrorNote message={error} />

          {result ? (
            <>
              <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white/80 px-4 py-3 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
                <Badge tone="indigo">session {result.sessionId.slice(0, 18)}…</Badge>
                <span>total {result.totalLatencyMs} ms</span>
                <span>·</span>
                <span>dry-run sinks: Simulator (Dry-Run)</span>
              </div>
              {result.turns.map((turn, index) => (
                <TurnCard key={`${result.sessionId}-${index}`} turn={turn} index={index} />
              ))}
            </>
          ) : (
            <Card className="p-8 text-center">
              <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-indigo-50 text-indigo-500 dark:bg-indigo-950/50 dark:text-indigo-300">
                <FlaskConical className="h-6 w-6" />
              </div>
              <h3 className="mt-3 text-sm font-semibold text-slate-800 dark:text-slate-100">
                No simulation yet
              </h3>
              <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                Pick a preset or compose a conversation. Each turn reports latency, detected language,
                BM25 citations, tool calls and the sandboxed lead state.
              </p>
              {running ? (
                <p className="mt-4 text-xs font-medium text-indigo-500">Running simulation…</p>
              ) : null}
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
