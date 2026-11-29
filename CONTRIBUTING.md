# Contributing to MIA Consultant

Thanks for helping make MIA better. This guide covers local setup, the workspace layout, the checks
CI runs, and the security rules that keep this project safe to self-host.

## Requirements

- **Node.js 22.5+** (CI runs Node 22 and 24)
- **npm 10+** (the repo uses npm workspaces)
- Optional: a local [Ollama](https://ollama.com) install for zero-cost local models

## Local setup

```bash
git clone <your-repo-url> mia-consultant
cd mia-consultant
npm ci
cp .env.example .env      # optional — defaults work
npm run build
npm run dev               # http://localhost:3000
```

Studio-only development: run the server with `npm run dev --workspace=@mia/server` and the Vite dev
server separately with `npm run dev --workspace=@mia/studio` (port 5173, proxies `/api`, `/widget`
and `/health` to the server).

## Workspace map

| Path | Package | Purpose |
| --- | --- | --- |
| `packages/core` | `@mia/core` | SQLite storage (WAL + `busy_timeout`), conversation engine, smart buffer, native tool calling, prompts, BM25 knowledge base, i18n, validation, security helpers |
| `packages/integrations` | `@mia/integrations` | Lead sinks: amoCRM, Bitrix24, Google Sheets, Telegram, SMTP, HMAC JSON webhook |
| `packages/channels` | `@mia/channels` | Hono routers for the web widget (SSE), universal signed webhook, optional Telegram bot |
| `packages/widget` | `@mia/widget` | `<mia-chat-widget>` Shadow-DOM web component (`dist/mia-widget.js`) |
| `apps/server` | `@mia/server` | Composed Hono app: channels + Studio API + static Studio/widget serving |
| `apps/studio` | `@mia/studio` | Local Studio UI (React 19 + Tailwind + Framer Motion) |

## Commands

| Command | What it does |
| --- | --- |
| `npm test` | Vitest suites for every workspace package |
| `npm run typecheck` | `tsc` for packages, the server, the widget and the Studio |
| `npm run build` | Builds core, integrations, channels, widget, Studio and server |
| `npm run dev` | Starts the server (uses the built Studio + widget) |
| `npm run build --workspace=@mia/widget` | Rebuilds `packages/widget/dist/mia-widget.js` |
| `npm test --workspace=@mia/core` | Runs a single package's tests (same pattern for other workspaces) |

Run the full set before opening a pull request:

```bash
npm test && npm run typecheck && npm run build
```

**Widget size budget:** `packages/widget/dist/mia-widget.js` must stay under **71,680 bytes**
(≈70 KB). CI enforces this with an automated gate, so keep the bundle lean: no new runtime
dependencies in `@mia/widget`, no duplicated helpers, and prefer DOM APIs over libraries.

## Branching and pull requests

- Never commit directly to `main`; create a feature branch (`feat/...`, `fix/...`, `docs/...`).
- Keep PRs focused and include tests for new behaviour plus negative/edge cases.
- Describe the security impact of changes that touch auth, secrets, CRM dispatch, HTML rendering
  or filesystem access.
- Do not commit generated artifacts (`dist/`, `*.db`, logs) — they are gitignored.

## Security hygiene (required)

1. **Never commit secrets.** `.env`, `google-key*.json`, `*.db*`, `*.sqlite` and `*.log` are
   gitignored; keep it that way. Use `.env.example` for documentation only.
2. **Secrets stay server-side.** Studio DTOs expose only `{ configured, preview }`; config exports
   are fully redacted. Imports must never overwrite saved credentials.
3. **Never render untrusted HTML.** The widget renders through `renderSafeMarkdown`/`textContent`;
   do not add `innerHTML`/`dangerouslySetInnerHTML` for model, user or CRM content.
4. **Confine filesystem access.** Knowledge editor paths are resolved and confined to the knowledge
   directory with an extension allowlist — do not bypass it.
5. **Keep auth checks intact.** Session tokens are HMAC-signed (never IP-derived), webhooks are
   HMAC + timestamp verified, and `/api/studio/*` honours `MIA_STUDIO_ADMIN_TOKEN`.
6. **Escape outbound formats.** CRM payloads, spreadsheet cells (formula injection: `= + - @` and
   control characters) and notification text must stay escaped.
7. **Validate at boundaries.** New HTTP input goes through Zod schemas with explicit size limits;
   new SQL goes through prepared statements.
8. **Do not weaken tests.** Fix the code, not the assertion. Security and validation tests are part
   of the contract.
9. **Report vulnerabilities privately.** Do not open a public issue with exploit details; contact the
   maintainers first.

## Code style

- TypeScript strict mode; no `any` unless unavoidable and documented.
- Prefer small, explicit modules and dependency injection over globals (see `createMiaApp` options).
- All public functions get a short comment explaining the "why" when the behaviour is non-obvious.
- Keep user-facing strings in `i18n.ts`/labels, not inline in components.
