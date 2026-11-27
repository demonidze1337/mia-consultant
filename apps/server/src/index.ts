#!/usr/bin/env node
/**
 * Server entry point. Importing `app.ts` never opens a port; only this CLI entry boots.
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { createMiaApp } from './app.js';

function loadOptionalEnvFile(): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const loadEnv = (process as NodeJS.Process & { loadEnvFile?: (file?: string) => void }).loadEnvFile;
  if (typeof loadEnv !== 'function') return;
  for (const candidate of [path.join(repoRoot, '.env'), path.join(process.cwd(), '.env')]) {
    try {
      loadEnv(candidate);
      return;
    } catch {
      // Try the next location; .env is optional.
    }
  }
}

export async function main(): Promise<void> {
  loadOptionalEnvFile();
  const port = Number(process.env.PORT ?? 3000) || 3000;
  const hostname = process.env.HOST ?? '0.0.0.0';
  const handle = await createMiaApp();
  const server = serve({ fetch: handle.app.fetch, port, hostname }, (info) => {
    console.log(`[MIA] Studio & API ready at http://localhost:${info.port}`);
    console.log(`[MIA] Widget bundle: http://localhost:${info.port}/widget/mia-widget.js`);
  });

  if (handle.telegramBot) {
    void handle.telegramBot.start().catch((error: unknown) => {
      console.error('[MIA] Telegram bot failed to start:', error);
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[MIA] ${signal} received, shutting down…`);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await handle.close();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  void main().catch((error: unknown) => {
    console.error('[MIA] Fatal startup error:', error);
    process.exit(1);
  });
}
