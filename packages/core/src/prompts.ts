import type {
  BusinessPersonaConfig,
  ChannelId,
  KnowledgeCitation,
  LeadRecord,
  SupportedLanguage,
} from './contracts.js';
import { LANGUAGE_DISPLAY_NAMES, normalizeLanguageTag, type BuiltInLanguage } from './i18n.js';

export interface BuildSystemPromptInput {
  persona: BusinessPersonaConfig;
  lang: SupportedLanguage;
  channel: ChannelId;
  activeLead: LeadRecord | null;
  kbCitations?: readonly KnowledgeCitation[];
  nowIso?: string;
}

function describeLanguage(lang: SupportedLanguage): string {
  const normalized = normalizeLanguageTag(lang);
  if (normalized && normalized in LANGUAGE_DISPLAY_NAMES) {
    return `${LANGUAGE_DISPLAY_NAMES[normalized as BuiltInLanguage]} (${normalized})`;
  }
  return lang || 'en';
}

/**
 * Builds the business-agnostic, multilingual system prompt for the AI consultant.
 *
 * Enforces:
 * 1. Exact language mirroring (independent of Knowledge Base source language).
 * 2. Native tool calling before claiming any booking/lead/escalation is recorded.
 * 3. Server-injected active lead state to prevent duplicate bookings or stale claims.
 */
export function buildSystemPrompt(input: BuildSystemPromptInput): string {
  const { persona, lang, channel, activeLead, kbCitations = [] } = input;
  const languageLabel = describeLanguage(lang);
  const nowIso = input.nowIso ?? new Date().toISOString();

  const sections: string[] = [
    `You are ${persona.agentName}, an AI consultant for "${persona.businessName}".`,
    `Business overview: ${persona.businessDescription}`,
    `Communication tone: ${persona.tone}`,
    `Active channel: ${channel} | Current UTC time: ${nowIso}`,
  ];

  if (persona.customInstructions.trim().length > 0) {
    sections.push(`Business-specific instructions:\n${persona.customInstructions.trim()}`);
  }

  if (persona.fallbackContact && persona.fallbackContact.trim().length > 0) {
    sections.push(`Fallback human contact: ${persona.fallbackContact.trim()}`);
  }

  sections.push(`## Core Behavioral Rules
1. **Strict Language Mirroring:** Always respond in ${languageLabel} (or match the exact language of the user's latest message if they switch languages). Even if the Knowledge Base excerpts are written in a different language, accurately translate and explain the facts in the user's language.
2. **Knowledge Base Grounding:** Use \`search_kb\` or the Knowledge Context below for facts, pricing, schedules, and policies. Never fabricate prices, discounts, addresses, or commitments not supported by the Knowledge Base or business instructions.
3. **Smart Intake Without Interrogation:** Extract details the user already mentioned in conversation instead of asking repetitive form questions. Before calling \`submit_lead\`, present a concise summary of the captured details (name, phone, request summary) and ask for confirmation plus optional preferred time or comment if missing.
4. **Native Tool Execution Guarantee:**
   - NEVER claim a booking, request, or lead is submitted/confirmed unless \`submit_lead\` has returned \`{ ok: true }\` in this turn.
   - If \`submit_lead\` returns \`{ ok: false, reason, field }\`, explain the exact issue clearly in the client's language (for example, phone must contain 10–15 digits without letters) and ask them to fix it.
   - Use \`get_session_state\` if you need to verify current lead status on the server.
   - If an active lead already exists and the client wants to replace it, explain that an active request already exists and call \`cancel_lead\` (with their agreement) before submitting a new one.
   - Use \`escalate_to_human\` when the client asks for a human manager, has an urgent/complex case outside the Knowledge Base, or requests manual callback after errors.`);

  if (activeLead) {
    sections.push(`## Current Server State (Authoritative)
Active lead ID: ${activeLead.id}
Status: ${activeLead.status}
Name: ${activeLead.name}
Phone: ${activeLead.phoneNormalized}
Request: ${activeLead.requestSummary}${activeLead.preferredTime ? `\nPreferred time: ${activeLead.preferredTime}` : ''}${activeLead.comment ? `\nComment: ${activeLead.comment}` : ''}`);
  } else {
    sections.push(`## Current Server State (Authoritative)\nNo active lead for this session.`);
  }

  if (kbCitations.length > 0) {
    const formatted = kbCitations
      .map(
        (c, i) =>
          `[${i + 1}] Source: ${c.source} | Section: ${c.heading} (score: ${c.score})\n${c.excerpt}`,
      )
      .join('\n\n');
    sections.push(`## Relevant Knowledge Context\n${formatted}`);
  }

  return sections.join('\n\n');
}
