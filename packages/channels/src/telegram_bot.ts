/**
 * Telegram channel built on grammY.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: the Telegram bot had one hardcoded language, `/update` was available to anyone, and
 *    long replies were truncated by Telegram (400 errors).
 * 2. Integration: grammY long polling/webhook, `MiaEngine.runToCompletion` for answers, SQLite
 *    sessions keyed by chat id, knowledge hot-reload for admins, owner notifications on cancels.
 * 3. Weaknesses: no admin authorization, no safe message splitting, no language mirroring, and
 *    tests required a real Telegram network.
 * 4. Design: `createTelegramBot` returns `null` without a token; commands are explicit; `/update`
 *    is admin-only; text replies are split on line/word boundaries under Telegram's 4096 limit;
 *    the Bot is injectable + supports `apiRoot` so tests can use `bot.api.config.use` transformers.
 * 5. Extras: typing action, localized start/cancel messages, audit logs for cancellations, and
 *    best-effort owner notification without crashing the command handler.
 */

import { Bot, type Context } from 'grammy';
import { normalizeLanguageTag, t } from '@mia/core';
import type { LeadSinkEvent, SinkDispatchResult, SupportedLanguage } from '@mia/core';
import type { TelegramBotOptions } from './types.js';

const TELEGRAM_MAX_MESSAGE = 4_096;

export interface TelegramBotDependencies {
  /** Inject a pre-configured grammY Bot (tests use `api.config.use` transformers). */
  bot?: Bot;
  /** Owner notification hook for `/cancel` (not part of the core options contract). */
  onLeadEvent?: (event: LeadSinkEvent) => Promise<SinkDispatchResult[]>;
}

function sessionIdFor(chatId: number | string): string {
  return `telegram_${chatId}`;
}

function languageOf(ctx: Context): SupportedLanguage {
  return normalizeLanguageTag(ctx.from?.language_code ?? null) ?? 'en';
}

/**
 * Splits text into Telegram-safe chunks without breaking surrogate pairs or words. Prefers line
 * boundaries, then spaces, then a hard code-point cut as a last resort.
 */
export function splitMessage(text: string, maxLength: number = TELEGRAM_MAX_MESSAGE): string[] {
  const normalized = text.replace(/\r\n?/gu, '\n');
  if (normalized === '') return [];
  if (normalized.length <= maxLength) return [normalized];

  const chunks: string[] = [];
  let current = '';

  const flush = (): void => {
    if (current !== '') chunks.push(current);
    current = '';
  };

  for (const line of normalized.split('\n')) {
    const candidate = current === '' ? line : `${current}\n${line}`;
    if (candidate.length <= maxLength) {
      current = candidate;
      continue;
    }
    flush();
    if (line.length <= maxLength) {
      current = line;
      continue;
    }

    let remaining = line;
    while (remaining.length > maxLength) {
      let cut = remaining.lastIndexOf(' ', maxLength);
      if (cut <= 0) cut = maxLength;
      // Never split a UTF-16 surrogate pair.
      if (cut > 0 && /[\uD800-\uDBFF]$/u.test(remaining.slice(0, cut))) cut -= 1;
      // Guarantee forward progress even for tiny custom limits.
      if (cut <= 0) cut = Math.min(2, remaining.length);
      chunks.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    current = remaining;
  }

  flush();
  return chunks.filter((chunk) => chunk.trim() !== '');
}

export function createTelegramBot(
  options: TelegramBotOptions,
  dependencies: TelegramBotDependencies = {},
): Bot | null {
  if (!options?.token || options.token.trim() === '') {
    return null;
  }
  if (!options.storage || !options.engine || !options.knowledge) {
    throw new TypeError('createTelegramBot requires storage, engine and knowledge.');
  }

  const bot =
    dependencies.bot ??
    (options as TelegramBotOptions & { bot?: Bot }).bot ??
    new Bot(options.token, {
      ...(options.apiRoot
        ? { client: { apiRoot: options.apiRoot.trim().replace(/\/+$/u, '') } }
        : {}),
    });

  const onLeadEvent =
    dependencies.onLeadEvent ??
    (options as TelegramBotOptions & { onLeadEvent?: TelegramBotDependencies['onLeadEvent'] }).onLeadEvent;
  const adminIds = new Set((options.adminUserIds ?? []).map((id) => String(id)));
  const isAdmin = (userId: number | string | undefined): boolean =>
    userId !== undefined && adminIds.has(String(userId));

  const reportError = (error: unknown): void => {
    if (options.onError) options.onError(error);
    else console.error('[MiaTelegram]', error);
  };

  const ensureSession = (chatId: number, lang: SupportedLanguage) => {
    const sessionId = sessionIdFor(chatId);
    const session = options.storage.getOrCreateSession({
      sessionId,
      channel: 'telegram',
      externalUserId: String(chatId),
      lang,
      nowMs: Date.now(),
    });
    if (normalizeLanguageTag(session.lang) !== lang) {
      return options.storage.updateSessionLang(sessionId, lang);
    }
    return session;
  };

  bot.command('start', async (ctx) => {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    const lang = languageOf(ctx);
    ensureSession(chatId, lang);
    await ctx.reply(t(lang, 'system.greeting', { name: 'MIA' }));
  });

  bot.command('cancel', async (ctx) => {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    const lang = languageOf(ctx);
    const sessionId = sessionIdFor(chatId);
    ensureSession(chatId, lang);

    const cancelled = options.storage.cancelActiveLead(sessionId, { nowMs: Date.now() });
    if (!cancelled) {
      await ctx.reply(t(lang, 'system.no_active_lead'));
      return;
    }

    try {
      options.storage.addAuditLog({
        role: 'owner',
        level: 'info',
        eventType: 'lead_cancelled',
        message: `Lead ${cancelled.id} cancelled via Telegram`,
        meta: { sessionId, channel: 'telegram', chatId },
      });
    } catch (error) {
      reportError(error);
    }

    if (onLeadEvent) {
      const event: LeadSinkEvent = {
        eventType: 'lead_cancelled',
        lead: cancelled,
        sessionId,
        channel: 'telegram',
        lang,
        timestamp: new Date().toISOString(),
      };
      try {
        await onLeadEvent(event);
      } catch (error) {
        reportError(error);
      }
    }

    await ctx.reply(t(lang, 'system.lead_cancelled'));
  });

  bot.command('update', async (ctx) => {
    if (!isAdmin(ctx.from?.id)) {
      await ctx.reply('Sorry, this command is restricted to administrators.');
      return;
    }
    try {
      const stats = await options.knowledge.hotReload();
      await ctx.reply(
        `Knowledge updated: ${stats.files} file${stats.files === 1 ? '' : 's'}, ${stats.chunks} chunk${stats.chunks === 1 ? '' : 's'}.`,
      );
    } catch (error) {
      reportError(error);
      await ctx.reply('Knowledge reload failed. Please check the server logs.');
    }
  });

  bot.on('message:text', async (ctx) => {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    const text = ctx.message.text.trim();
    if (text === '' || text.startsWith('/')) return;

    const lang = languageOf(ctx);
    const sessionId = sessionIdFor(chatId);
    ensureSession(chatId, lang);

    await ctx.api.sendChatAction(chatId, 'typing').catch(reportError);

    try {
      const result = await options.engine.runToCompletion({
        sessionId,
        channel: 'telegram',
        text,
        langHint: lang,
      });

      if (!result.completed) {
        await ctx.reply(t(lang, 'system.error'));
        return;
      }

      const reply = result.reply.trim() !== '' ? result.reply : t(lang, 'system.error');
      for (const chunk of splitMessage(reply)) {
        await ctx.reply(chunk);
      }
    } catch (error) {
      reportError(error);
      await ctx.reply(t(lang, 'system.error'));
    }
  });

  bot.catch((error) => {
    reportError((error as { error?: unknown }).error ?? error);
  });

  return bot;
}
