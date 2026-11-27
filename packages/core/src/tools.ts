import { z } from 'zod';
import type {
  ChannelId,
  KnowledgeCitation,
  LeadRecord,
  LeadSinkEvent,
  SinkDispatchResult,
  SupportedLanguage,
  SystemAlertEvent,
  ToolExecutionResult,
  ToolName,
  ValidationLimitsConfig,
  WidgetCardPayload,
} from './contracts.js';
import { t } from './i18n.js';
import type { KnowledgeBase } from './knowledge.js';
import type { MiaStorage } from './storage.js';
import { StorageError } from './storage.js';
import {
  canCreateLead,
  canEscalate,
  validateLeadInput,
  validationIssueKey,
  type LeadEligibilityRecord,
  type ValidationIssueCode,
} from './validation.js';

export const SearchKbArgsSchema = z.object({
  query: z.string().trim().min(1, 'Search query must not be empty').max(500),
  topK: z.number().int().min(1).max(8).optional(),
});

export const GetSessionStateArgsSchema = z.object({});

export const SubmitLeadArgsSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  phone: z.string().trim().min(1, 'Phone number is required').max(64),
  request_summary: z.string().trim().min(1, 'Request summary is required').max(2000),
  preferred_time: z.string().trim().max(120).optional(),
  comment: z.string().trim().max(1000).optional(),
});

export const CancelLeadArgsSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export const EscalateToHumanArgsSchema = z.object({
  reason: z.string().trim().min(2, 'Escalation reason is required').max(1000),
  contact: z.string().trim().max(200).optional(),
});

export interface OpenAIToolDefinition {
  type: 'function';
  function: {
    name: ToolName;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export function getOpenAIToolDefinitions(): OpenAIToolDefinition[] {
  return [
    {
      type: 'function',
      function: {
        name: 'search_kb',
        description:
          'Search the business knowledge base for services, pricing, schedules, policies, and FAQ answers.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Concise search query in the knowledge base language or keywords.' },
            topK: { type: 'integer', minimum: 1, maximum: 8, description: 'Number of snippets to return (default 4).' },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_session_state',
        description: 'Inspect the authoritative server state for the current session, including any active lead.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'submit_lead',
        description:
          'Validate and persist a confirmed customer lead/booking and dispatch it to CRM sinks. Never claim success unless this returns ok=true.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Customer full or first name (at least 2 letters).' },
            phone: { type: 'string', description: 'Customer phone number (10-15 digits, no letters).' },
            request_summary: { type: 'string', description: 'Concise summary of requested service or consultation.' },
            preferred_time: { type: 'string', description: 'Optional preferred callback/appointment time.' },
            comment: { type: 'string', description: 'Optional notes for the manager or specialist.' },
          },
          required: ['name', 'phone', 'request_summary'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'cancel_lead',
        description: 'Cancel the currently active lead in this session before creating a replacement or when requested.',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: 'Optional cancellation reason.' },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'escalate_to_human',
        description: 'Escalate the conversation to a human manager/specialist and notify the owner.',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: 'Clear reason why human help is needed.' },
            contact: { type: 'string', description: 'Optional contact handle or phone left by the user.' },
          },
          required: ['reason'],
          additionalProperties: false,
        },
      },
    },
  ];
}

export interface ToolExecutionContext {
  sessionId: string;
  channel: ChannelId;
  lang: SupportedLanguage;
  storage: MiaStorage;
  knowledge: KnowledgeBase;
  validationLimits: ValidationLimitsConfig;
  nowMs?: () => number;
  onLeadEvent?: (event: LeadSinkEvent) => Promise<SinkDispatchResult[]>;
  onAdminAlert?: (alert: SystemAlertEvent) => Promise<void>;
  onCard?: (card: WidgetCardPayload) => void;
  onCitations?: (citations: KnowledgeCitation[]) => void;
  signal?: AbortSignal;
}

function listSessionLeadsForEligibility(storage: MiaStorage, sessionId: string): LeadEligibilityRecord[] {
  const rows = storage
    .getDatabase()
    .prepare('SELECT id, status, created_at, updated_at FROM leads WHERE session_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(sessionId) as Array<{ id: string; status: LeadRecord['status']; created_at: string; updated_at: string }>;

  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

function localizedValidationReason(lang: SupportedLanguage, code: ValidationIssueCode, fallback: string): string {
  const key = validationIssueKey(code);
  const translated = t(lang, key as never);
  return translated === key ? fallback : translated;
}

async function emitAdminAlert(
  ctx: ToolExecutionContext,
  code: string,
  message: string,
  meta: Record<string, unknown>,
): Promise<void> {
  const alert: SystemAlertEvent = {
    role: 'admin',
    level: 'error',
    source: 'core.tools',
    code,
    message,
    meta,
    timestamp: new Date((ctx.nowMs ?? Date.now)()).toISOString(),
  };
  ctx.storage.addAuditLog({
    role: 'admin',
    level: 'error',
    eventType: code,
    message,
    meta,
  });
  if (ctx.onAdminAlert) {
    try {
      await ctx.onAdminAlert(alert);
    } catch {
      // Audit log already persisted; never crash tool loop on alert sink failure.
    }
  }
}

export async function executeNativeTool(
  name: ToolName | string,
  rawArgs: unknown,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  if (ctx.signal?.aborted) {
    return { ok: false, reason: 'Request was superseded or cancelled before tool execution.' };
  }

  const nowMs = (ctx.nowMs ?? Date.now)();

  switch (name) {
    case 'search_kb': {
      const parsed = SearchKbArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          field: 'query',
          reason: parsed.error.issues[0]?.message ?? 'Invalid search_kb arguments.',
        };
      }
      if (!ctx.knowledge.isLoaded) {
        await ctx.knowledge.load();
      }
      const citations = ctx.knowledge.search(parsed.data.query, {
        topK: parsed.data.topK ?? 4,
        langHint: ctx.lang,
      });
      if (citations.length > 0) {
        ctx.onCitations?.(citations);
      }
      return {
        ok: true,
        data: {
          count: citations.length,
          citations,
        },
      };
    }

    case 'get_session_state': {
      const activeLead = ctx.storage.getActiveLead(ctx.sessionId);
      const dailyEscalations = ctx.storage.countDailyEscalations(ctx.sessionId, nowMs);
      return {
        ok: true,
        data: {
          sessionId: ctx.sessionId,
          channel: ctx.channel,
          lang: ctx.lang,
          activeLead,
          dailyEscalations,
        },
      };
    }

    case 'submit_lead': {
      const parsed = SubmitLeadArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return {
          ok: false,
          field: issue?.path.join('.') || 'input',
          reason: issue?.message ?? 'Invalid lead input.',
        };
      }

      const validation = validateLeadInput(
        {
          name: parsed.data.name,
          phone: parsed.data.phone,
          requestSummary: parsed.data.request_summary,
          preferredTime: parsed.data.preferred_time,
          comment: parsed.data.comment,
        },
        ctx.validationLimits,
      );

      if (!validation.ok) {
        const primary = validation.issues[0]!;
        return {
          ok: false,
          field: primary.field,
          reason: localizedValidationReason(ctx.lang, primary.code, primary.message),
          data: { issues: validation.issues },
        };
      }

      const existingLeads = listSessionLeadsForEligibility(ctx.storage, ctx.sessionId);
      const eligibility = canCreateLead(existingLeads, nowMs, ctx.validationLimits);
      if (!eligibility.allowed) {
        if (eligibility.reason === 'active_lead_exists') {
          return {
            ok: false,
            field: 'session',
            reason: `An active lead (${eligibility.activeLeadId}) already exists for this session. Ask the client whether to cancel it via cancel_lead first.`,
            data: { activeLeadId: eligibility.activeLeadId },
          };
        }
        return {
          ok: false,
          field: 'cooldown',
          reason: `Please wait ${Math.ceil((eligibility.retryAfterMs ?? 0) / 1000)} seconds before submitting another request.`,
          data: { retryAfterMs: eligibility.retryAfterMs },
        };
      }

      let created: LeadRecord;
      try {
        created = ctx.storage.createLead({
          sessionId: ctx.sessionId,
          channel: ctx.channel,
          name: validation.value.name,
          phoneNormalized: validation.value.phoneNormalized,
          phoneRaw: validation.value.phoneRaw,
          requestSummary: validation.value.requestSummary,
          preferredTime: validation.value.preferredTime,
          comment: validation.value.comment,
          lang: ctx.lang,
          nowMs,
        });
      } catch (err) {
        if (err instanceof StorageError && err.code === 'active_lead_exists') {
          return {
            ok: false,
            field: 'session',
            reason: 'An active lead already exists for this session. Cancel it first with cancel_lead.',
          };
        }
        throw err;
      }

      if (ctx.signal?.aborted) {
        ctx.storage.getDatabase().prepare('DELETE FROM leads WHERE id = ?').run(created.id);
        return { ok: false, reason: 'Request was aborted before CRM dispatch.' };
      }

      let crmResults: SinkDispatchResult[] = [];
      if (ctx.onLeadEvent) {
        const event: LeadSinkEvent = {
          eventType: 'lead_created',
          lead: created,
          sessionId: ctx.sessionId,
          channel: ctx.channel,
          lang: ctx.lang,
          timestamp: new Date(nowMs).toISOString(),
        };
        crmResults = await ctx.onLeadEvent(event);
        created = ctx.storage.updateLeadCrmResults(created.id, crmResults, nowMs);

        const failedSinks = crmResults.filter((r) => !r.ok);
        if (failedSinks.length > 0) {
          await emitAdminAlert(
            ctx,
            'crm_lead_dispatch_failed',
            `Lead ${created.id} failed in ${failedSinks.length}/${crmResults.length} sink(s)`,
            {
              leadId: created.id,
              failures: failedSinks.map((f) => ({ sinkId: f.sinkId, error: f.error })),
            },
          );
        }

        // If sinks were configured and EVERY single one failed, remove the uncommitted lead row so
        // the client gets ONE honest error reply and is not blocked by duplicate cooldown on retry.
        if (crmResults.length > 0 && failedSinks.length === crmResults.length) {
          ctx.storage.getDatabase().prepare('DELETE FROM leads WHERE id = ?').run(created.id);
          return {
            ok: false,
            field: 'crm',
            reason:
              'Lead validation succeeded, but delivery to all CRM/notification channels failed. Apologize clearly and offer escalation or fallback contact.',
            data: { crmResults },
          };
        }
      }

      ctx.storage.addAuditLog({
        role: 'owner',
        level: 'info',
        eventType: 'lead_created',
        message: `Lead ${created.id} created for ${created.name} (${created.phoneNormalized})`,
        meta: { sessionId: ctx.sessionId, channel: ctx.channel, leadId: created.id },
      });

      ctx.onCard?.({
        type: 'lead_summary',
        lead: {
          id: created.id,
          status: created.status,
          name: created.name,
          phoneNormalized: created.phoneNormalized,
          requestSummary: created.requestSummary,
          preferredTime: created.preferredTime,
          comment: created.comment,
        },
      });

      return {
        ok: true,
        data: {
          leadId: created.id,
          status: created.status,
          name: created.name,
          phoneNormalized: created.phoneNormalized,
          requestSummary: created.requestSummary,
          preferredTime: created.preferredTime,
          comment: created.comment,
          crmResults,
        },
      };
    }

    case 'cancel_lead': {
      const parsed = CancelLeadArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return { ok: false, reason: 'Invalid cancel_lead arguments.' };
      }
      const cancelled = ctx.storage.cancelActiveLead(ctx.sessionId, { nowMs });
      if (!cancelled) {
        return {
          ok: false,
          reason: 'No active lead exists in this session to cancel.',
        };
      }

      if (ctx.onLeadEvent) {
        await ctx.onLeadEvent({
          eventType: 'lead_cancelled',
          lead: cancelled,
          sessionId: ctx.sessionId,
          channel: ctx.channel,
          lang: ctx.lang,
          timestamp: new Date(nowMs).toISOString(),
        });
      }

      ctx.storage.addAuditLog({
        role: 'owner',
        level: 'info',
        eventType: 'lead_cancelled',
        message: `Lead ${cancelled.id} cancelled`,
        meta: { sessionId: ctx.sessionId, reason: parsed.data.reason ?? null },
      });

      ctx.onCard?.({
        type: 'lead_summary',
        lead: {
          id: cancelled.id,
          status: cancelled.status,
          name: cancelled.name,
          phoneNormalized: cancelled.phoneNormalized,
          requestSummary: cancelled.requestSummary,
          preferredTime: cancelled.preferredTime,
          comment: cancelled.comment,
        },
      });

      return {
        ok: true,
        data: {
          leadId: cancelled.id,
          status: cancelled.status,
        },
      };
    }

    case 'escalate_to_human': {
      const parsed = EscalateToHumanArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return {
          ok: false,
          field: issue?.path.join('.') || 'reason',
          reason: issue?.message ?? 'Invalid escalate_to_human arguments.',
        };
      }

      const dailyCount = ctx.storage.countDailyEscalations(ctx.sessionId, nowMs);
      const eligibility = canEscalate(dailyCount, ctx.validationLimits);
      if (!eligibility.allowed) {
        return {
          ok: false,
          reason: `Daily escalation limit (${eligibility.limit}) reached for this session.`,
        };
      }

      const escalation = ctx.storage.createEscalation({
        sessionId: ctx.sessionId,
        channel: ctx.channel,
        reason: parsed.data.reason,
        contact: parsed.data.contact ?? null,
        lang: ctx.lang,
        nowMs,
      });

      if (ctx.onLeadEvent) {
        await ctx.onLeadEvent({
          eventType: 'escalation_requested',
          escalation,
          sessionId: ctx.sessionId,
          channel: ctx.channel,
          lang: ctx.lang,
          timestamp: new Date(nowMs).toISOString(),
        });
      }

      ctx.storage.addAuditLog({
        role: 'owner',
        level: 'info',
        eventType: 'escalation_requested',
        message: `Escalation ${escalation.id}: ${escalation.reason}`,
        meta: { sessionId: ctx.sessionId, contact: escalation.contact },
      });

      ctx.onCard?.({
        type: 'escalation_form',
        reason: escalation.reason,
      });

      return {
        ok: true,
        data: {
          escalationId: escalation.id,
          reason: escalation.reason,
          contact: escalation.contact,
        },
      };
    }

    default:
      return {
        ok: false,
        reason: `Unknown tool: ${String(name)}`,
      };
  }
}
