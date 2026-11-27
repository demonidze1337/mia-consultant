import { useEffect, useState, type ReactNode } from 'react';
import {
  Braces,
  Mail,
  MessageCircle,
  PlugZap,
  Sheet,
  TestTube2,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../api.js';
import type { ConfigPatch, SecretStatus, SinkConnectionResult, StudioConfig, StudioIntegrations } from '../api-types.js';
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
  TextArea,
  TextInput,
  Toggle,
  cn,
} from './ui.js';

type SinkId = keyof StudioIntegrations;
type SinkResult = SinkConnectionResult | null;

const SINK_META: Record<SinkId, { title: string; description: string; icon: LucideIcon }> = {
  amocrm: {
    title: 'amoCRM',
    description: 'Creates a contact + complex lead, then manager notes for cancellations and escalations.',
    icon: PlugZap,
  },
  bitrix24: {
    title: 'Bitrix24',
    description: 'Adds leads through the incoming webhook and timeline comments for updates.',
    icon: Braces,
  },
  sheets: {
    title: 'Google Sheets',
    description: 'Appends escaped rows via OAuth/JWT or an Apps Script webhook fallback.',
    icon: Sheet,
  },
  telegram: {
    title: 'Telegram Notify',
    description: 'Owner chat receives leads; admin chats receive technical and spam alerts.',
    icon: MessageCircle,
  },
  smtp: {
    title: 'SMTP Email',
    description: 'HTML + plain-text notifications with strict owner/admin recipient routing.',
    icon: Mail,
  },
  webhook: {
    title: 'JSON Webhook',
    description: 'Signed HMAC payloads for n8n, Make, Zapier or any custom endpoint.',
    icon: Webhook,
  },
};

function IntegrationCard({
  id,
  enabled,
  onToggle,
  onSave,
  onTest,
  saving,
  testing,
  result,
  children,
  delay,
}: {
  id: SinkId;
  enabled: boolean;
  onToggle: (value: boolean) => void;
  onSave: () => void;
  onTest: () => void;
  saving: boolean;
  testing: boolean;
  result: SinkResult;
  children: ReactNode;
  delay: number;
}) {
  const meta = SINK_META[id];
  const Icon = meta.icon;
  return (
    <Card className="p-5" delay={delay}>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="rounded-xl bg-indigo-50 p-2 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-300">
            <Icon className="h-5 w-5" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{meta.title}</h3>
            <p className="mt-0.5 max-w-xl text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              {meta.description}
            </p>
          </div>
        </div>
        <div className="flex flex-col items-end gap-2">
          <Toggle checked={enabled} onChange={onToggle} label={`Enable ${meta.title}`} />
          <Badge tone={enabled ? 'green' : 'slate'}>{enabled ? 'Enabled' : 'Off'}</Badge>
        </div>
      </div>
      <div className={cn('grid gap-3 transition', !enabled && 'opacity-60')}>{children}</div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button variant="secondary" onClick={onTest} loading={testing}>
          <TestTube2 className="h-4 w-4" /> Test connection
        </Button>
        <Button onClick={onSave} loading={saving}>
          Save
        </Button>
        {result ? <StatusPill ok={result.ok}>{result.ok ? 'Connected' : 'Failed'} · {result.latencyMs} ms</StatusPill> : null}
      </div>
      {result && !result.ok ? (
        <p className="mt-2 whitespace-pre-wrap text-xs text-rose-500">{result.message}</p>
      ) : null}
      {result && result.ok ? (
        <p className="mt-2 whitespace-pre-wrap text-xs text-emerald-600 dark:text-emerald-400">{result.message}</p>
      ) : null}
    </Card>
  );
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function IntegrationsPanel({
  config,
  onSaved,
}: {
  config: StudioConfig;
  onSaved: (config: StudioConfig) => void;
}) {
  const [integrations, setIntegrations] = useState<StudioIntegrations>(config.integrations);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [telegramOwners, setTelegramOwners] = useState(
    config.integrations.telegram.ownerChatIds.join(', '),
  );
  const [telegramAdmins, setTelegramAdmins] = useState(
    config.integrations.telegram.adminChatIds.join(', '),
  );
  const [smtpOwners, setSmtpOwners] = useState(config.integrations.smtp.ownerRecipients.join(', '));
  const [smtpAdmins, setSmtpAdmins] = useState(config.integrations.smtp.adminRecipients.join(', '));
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Partial<Record<SinkId, SinkResult>>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    setIntegrations(config.integrations);
    setTelegramOwners(config.integrations.telegram.ownerChatIds.join(', '));
    setTelegramAdmins(config.integrations.telegram.adminChatIds.join(', '));
    setSmtpOwners(config.integrations.smtp.ownerRecipients.join(', '));
    setSmtpAdmins(config.integrations.smtp.adminRecipients.join(', '));
    setSecrets({});
  }, [config]);

  const update = (id: SinkId, patch: Record<string, unknown>): void => {
    setIntegrations((current) => ({
      ...current,
      [id]: { ...current[id], ...patch },
    }) as StudioIntegrations);
    setSaved(null);
    setError(null);
  };

  const secret = (id: SinkId, field: string): string => secrets[`${id}.${field}`] ?? '';
  const setSecret = (id: SinkId, field: string, value: string): void => {
    setSecrets((current) => ({ ...current, [`${id}.${field}`]: value }));
  };
  const secretStatus = (id: SinkId, field: string): SecretStatus => {
    const sink = config.integrations[id] as unknown as Record<string, SecretStatus>;
    return sink[field] ?? { configured: false, preview: '' };
  };

  const buildPatch = (id: SinkId): Record<string, unknown> => {
    const base = { ...integrations[id] } as unknown as Record<string, unknown>;
    // Sanitized secret objects must never be sent back; replace them with real drafts or drop them.
    const secretFields: Record<SinkId, string[]> = {
      amocrm: ['accessToken'],
      bitrix24: ['webhookUrl'],
      sheets: ['accessToken', 'privateKey'],
      telegram: ['botToken'],
      smtp: ['pass'],
      webhook: ['secret'],
    };
    for (const field of secretFields[id]) {
      const value = secret(id, field).trim();
      delete base[field];
      if (value !== '') base[field] = value;
    }
    if (id === 'telegram') {
      base['ownerChatIds'] = splitList(telegramOwners);
      base['adminChatIds'] = splitList(telegramAdmins);
    }
    if (id === 'smtp') {
      base['ownerRecipients'] = splitList(smtpOwners);
      base['adminRecipients'] = splitList(smtpAdmins);
    }
    return base;
  };

  const save = async (id: SinkId): Promise<void> => {
    setBusy(`save:${id}`);
    setError(null);
    setSaved(null);
    try {
      const patch: ConfigPatch = { integrations: { [id]: buildPatch(id) } as ConfigPatch['integrations'] };
      const updated = await api.updateConfig(patch);
      onSaved(updated);
      setBusy(null);
      setSaved(`${SINK_META[id].title} settings saved and applied live.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `Could not save ${SINK_META[id].title}.`);
      setBusy(null);
    }
  };

  const test = async (id: SinkId): Promise<void> => {
    setBusy(`test:${id}`);
    setError(null);
    try {
      const response = await api.testIntegration(id);
      const hit = response.results.find((item) => item.sinkId === id) ?? response.results[0] ?? null;
      setResults((current) => ({ ...current, [id]: hit }));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `Could not test ${SINK_META[id].title}.`);
    } finally {
      setBusy(null);
    }
  };

  const card = (id: SinkId, delay: number, children: ReactNode) => (
    <IntegrationCard
      id={id}
      delay={delay}
      enabled={integrations[id].enabled}
      onToggle={(value) => update(id, { enabled: value })}
      onSave={() => void save(id)}
      onTest={() => void test(id)}
      saving={busy === `save:${id}`}
      testing={busy === `test:${id}`}
      result={results[id] ?? null}
    >
      {children}
    </IntegrationCard>
  );

  return (
    <div>
      <PageHeader
        eyebrow="Integrations"
        title="CRM & notifications"
        description="Every sink runs through the same validated LeadSink pipeline. Test with one click; changes apply without restarting the server."
      />
      <div className="mb-4 space-y-2">
        <ErrorNote message={error} />
        <SuccessNote message={saved} />
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        {card(
          'amocrm',
          0,
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Subdomain or URL">
                <TextInput
                  value={integrations.amocrm.subdomainOrUrl}
                  onChange={(event) => update('amocrm', { subdomainOrUrl: event.target.value })}
                  placeholder="demo or https://demo.amocrm.ru"
                />
              </Field>
              <Field label="Pipeline ID" hint="optional">
                <TextInput
                  type="number"
                  value={integrations.amocrm.pipelineId ?? ''}
                  onChange={(event) =>
                    update('amocrm', {
                      pipelineId: event.target.value === '' ? undefined : Number(event.target.value),
                    })
                  }
                />
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Status ID" hint="optional">
                <TextInput
                  type="number"
                  value={integrations.amocrm.statusId ?? ''}
                  onChange={(event) =>
                    update('amocrm', {
                      statusId: event.target.value === '' ? undefined : Number(event.target.value),
                    })
                  }
                />
              </Field>
              <SecretField
                label="Access token"
                status={secretStatus('amocrm', 'accessToken')}
                value={secret('amocrm', 'accessToken')}
                onChange={(value) => setSecret('amocrm', 'accessToken', value)}
              />
            </div>
          </>,
        )}

        {card(
          'bitrix24',
          0.03,
          <>
            <SecretField
              label="Incoming webhook URL"
              status={secretStatus('bitrix24', 'webhookUrl')}
              value={secret('bitrix24', 'webhookUrl')}
              onChange={(value) => setSecret('bitrix24', 'webhookUrl', value)}
              hint="Contains the portal token; stored as a secret"
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Assigned user ID" hint="optional">
                <TextInput
                  type="number"
                  value={integrations.bitrix24.assignedById ?? ''}
                  onChange={(event) =>
                    update('bitrix24', {
                      assignedById: event.target.value === '' ? undefined : Number(event.target.value),
                    })
                  }
                />
              </Field>
              <Field label="Source ID" hint="optional">
                <TextInput
                  value={integrations.bitrix24.sourceId ?? ''}
                  onChange={(event) => update('bitrix24', { sourceId: event.target.value })}
                />
              </Field>
            </div>
          </>,
        )}

        {card(
          'sheets',
          0.06,
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Spreadsheet ID">
                <TextInput
                  value={integrations.sheets.spreadsheetId}
                  onChange={(event) => update('sheets', { spreadsheetId: event.target.value })}
                />
              </Field>
              <Field label="Sheet name">
                <TextInput
                  value={integrations.sheets.sheetName}
                  onChange={(event) => update('sheets', { sheetName: event.target.value })}
                />
              </Field>
            </div>
            <Field label="Service account email" hint="optional">
              <TextInput
                value={integrations.sheets.serviceAccountEmail ?? ''}
                onChange={(event) => update('sheets', { serviceAccountEmail: event.target.value })}
              />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <SecretField
                label="OAuth access token"
                status={secretStatus('sheets', 'accessToken')}
                value={secret('sheets', 'accessToken')}
                onChange={(value) => setSecret('sheets', 'accessToken', value)}
              />
              <SecretField
                label="Private key"
                status={secretStatus('sheets', 'privateKey')}
                value={secret('sheets', 'privateKey')}
                onChange={(value) => setSecret('sheets', 'privateKey', value)}
              />
            </div>
            <Field label="Apps Script webhook fallback" hint="optional">
              <TextInput
                value={integrations.sheets.webhookUrl ?? ''}
                onChange={(event) => update('sheets', { webhookUrl: event.target.value })}
              />
            </Field>
          </>,
        )}

        {card(
          'telegram',
          0.09,
          <>
            <SecretField
              label="Bot token"
              status={secretStatus('telegram', 'botToken')}
              value={secret('telegram', 'botToken')}
              onChange={(value) => setSecret('telegram', 'botToken', value)}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Owner chat IDs" hint="comma separated">
                <TextInput value={telegramOwners} onChange={(event) => setTelegramOwners(event.target.value)} />
              </Field>
              <Field label="Admin chat IDs" hint="comma separated">
                <TextInput value={telegramAdmins} onChange={(event) => setTelegramAdmins(event.target.value)} />
              </Field>
            </div>
          </>,
        )}

        {card(
          'smtp',
          0.12,
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Host">
                <TextInput
                  value={integrations.smtp.host}
                  onChange={(event) => update('smtp', { host: event.target.value })}
                  placeholder="smtp.example.com"
                />
              </Field>
              <Field label="Port">
                <TextInput
                  type="number"
                  value={integrations.smtp.port}
                  onChange={(event) => update('smtp', { port: Number(event.target.value) })}
                />
              </Field>
              <Field label="From">
                <TextInput
                  value={integrations.smtp.from}
                  onChange={(event) => update('smtp', { from: event.target.value })}
                  placeholder="noreply@example.com"
                />
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="User" hint="optional">
                <TextInput
                  value={integrations.smtp.user}
                  onChange={(event) => update('smtp', { user: event.target.value })}
                />
              </Field>
              <SecretField
                label="Password"
                status={secretStatus('smtp', 'pass')}
                value={secret('smtp', 'pass')}
                onChange={(value) => setSecret('smtp', 'pass', value)}
              />
              <div className="flex items-end gap-4 pb-2">
                <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={integrations.smtp.secure}
                    onChange={(event) => update('smtp', { secure: event.target.checked })}
                  />
                  TLS
                </label>
                <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={integrations.smtp.requireTls}
                    onChange={(event) => update('smtp', { requireTls: event.target.checked })}
                  />
                  STARTTLS
                </label>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Owner recipients" hint="comma separated">
                <TextInput value={smtpOwners} onChange={(event) => setSmtpOwners(event.target.value)} />
              </Field>
              <Field label="Admin recipients" hint="comma separated">
                <TextInput value={smtpAdmins} onChange={(event) => setSmtpAdmins(event.target.value)} />
              </Field>
            </div>
          </>,
        )}

        {card(
          'webhook',
          0.15,
          <>
            <Field label="Webhook URL">
              <TextInput
                value={integrations.webhook.url}
                onChange={(event) => update('webhook', { url: event.target.value })}
                placeholder="https://hooks.example.com/mia"
              />
            </Field>
            <SecretField
              label="HMAC secret"
              status={secretStatus('webhook', 'secret')}
              value={secret('webhook', 'secret')}
              onChange={(value) => setSecret('webhook', 'secret', value)}
              hint="Signs X-MIA-Timestamp + X-MIA-Signature"
            />
          </>,
        )}
      </div>
    </div>
  );
}
