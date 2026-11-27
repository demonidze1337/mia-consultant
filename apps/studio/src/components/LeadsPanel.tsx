import { useEffect, useState } from 'react';
import { BookOpen, FileText, RefreshCw, ShieldAlert, Users, Workflow } from 'lucide-react';
import { api } from '../api.js';
import type { OverviewResponse } from '../api-types.js';
import {
  Badge,
  Button,
  Card,
  ErrorNote,
  PageHeader,
  SectionTitle,
  Spinner,
  StatCard,
  cn,
} from './ui.js';

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function statusTone(status: string): 'green' | 'slate' | 'amber' | 'red' {
  if (status === 'active') return 'green';
  if (status === 'escalated') return 'amber';
  if (status === 'cancelled') return 'red';
  return 'slate';
}

export function LeadsPanel() {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setOverview(await api.getOverview());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load overview data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <div>
      <PageHeader
        eyebrow="Operations"
        title="Leads & audit"
        description="A quick read on conversation volume, leads, human handoffs and the owner/admin audit trail."
        actions={
          <Button variant="secondary" onClick={() => void refresh()} loading={loading}>
            <RefreshCw className="h-4 w-4" /> Refresh
          </Button>
        }
      />
      <ErrorNote message={error} />

      <div className="mb-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Sessions" value={overview?.sessionsCount ?? '—'} icon={<Users className="h-4 w-4" />} />
        <StatCard label="Leads" value={overview?.leadsCount ?? '—'} icon={<Workflow className="h-4 w-4" />} />
        <StatCard label="Active leads" value={overview?.activeLeadsCount ?? '—'} icon={<FileText className="h-4 w-4" />} />
        <StatCard
          label="Escalations"
          value={overview?.escalationsCount ?? '—'}
          icon={<ShieldAlert className="h-4 w-4" />}
        />
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <Card className="p-4">
          <SectionTitle hint={`${overview?.knowledgeChunksCount ?? 0} chunks indexed`}>
            <span className="inline-flex items-center gap-2">
              <FileText className="h-4 w-4" /> Recent leads
            </span>
          </SectionTitle>
          {loading && !overview ? (
            <div className="p-6">
              <Spinner label="Loading leads" />
            </div>
          ) : (overview?.recentLeads.length ?? 0) === 0 ? (
            <p className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400 dark:border-slate-700">
              No leads yet. Chat with the widget and submit a request.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[520px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-[10.5px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
                    <th className="py-2 pr-3 font-medium">Client</th>
                    <th className="py-2 pr-3 font-medium">Phone</th>
                    <th className="py-2 pr-3 font-medium">Request</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 font-medium">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {overview?.recentLeads.map((lead) => (
                    <tr
                      key={lead.id}
                      className="border-b border-slate-100 last:border-0 dark:border-slate-800/70"
                    >
                      <td className="py-2.5 pr-3 font-medium text-slate-700 dark:text-slate-200">{lead.name}</td>
                      <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {lead.phoneNormalized}
                      </td>
                      <td className="max-w-[220px] truncate py-2.5 pr-3 text-slate-500 dark:text-slate-400">
                        {lead.requestSummary}
                      </td>
                      <td className="py-2.5 pr-3">
                        <Badge tone={statusTone(lead.status)}>{lead.status}</Badge>
                      </td>
                      <td className="whitespace-nowrap py-2.5 text-[11px] text-slate-400">
                        {formatDate(lead.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card className="p-4" delay={0.05}>
          <SectionTitle hint={`${overview?.auditLogs.length ?? 0} recent`}>
            <span className="inline-flex items-center gap-2">
              <BookOpen className="h-4 w-4" /> Audit log
            </span>
          </SectionTitle>
          <div className="max-h-[430px] space-y-2 overflow-auto pr-1">
            {(overview?.auditLogs.length ?? 0) === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400 dark:border-slate-700">
                No audit entries yet.
              </p>
            ) : (
              overview?.auditLogs.map((log) => (
                <div
                  key={log.id}
                  className={cn(
                    'rounded-xl border p-3',
                    log.level === 'error'
                      ? 'border-rose-200 bg-rose-50/60 dark:border-rose-900/50 dark:bg-rose-950/20'
                      : log.level === 'warn'
                        ? 'border-amber-200 bg-amber-50/60 dark:border-amber-900/50 dark:bg-amber-950/20'
                        : 'border-slate-200 bg-slate-50/60 dark:border-slate-800 dark:bg-slate-950/30',
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Badge tone={log.role === 'admin' ? 'indigo' : 'slate'}>{log.role}</Badge>
                      <Badge tone={log.level === 'error' ? 'red' : log.level === 'warn' ? 'amber' : 'green'}>
                        {log.level}
                      </Badge>
                      <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                        {log.eventType}
                      </span>
                    </div>
                    <span className="text-[10.5px] text-slate-400">{formatDate(log.createdAt)}</span>
                  </div>
                  <p className="mt-1.5 whitespace-pre-wrap text-xs text-slate-500 dark:text-slate-400">
                    {log.message}
                  </p>
                </div>
              ))
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
