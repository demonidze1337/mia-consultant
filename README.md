# MIA Consultant

**A universal, local-first AI sales consultant for any website.**  
Bring your own model (Ollama, llama.cpp, OpenRouter, OpenAI, Gemini or any OpenAI-compatible endpoint), plug in your knowledge base and CRM, and embed a fully isolated Shadow-DOM chat widget with two lines of HTML.

No billing layer. No vendor lock-in. Your data, prompts, knowledge and keys stay on your machine.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  <mia-chat-widget>  (Shadow DOM, SSE, lead cards, quick replies, i18n)       │
└───────────────▲──────────────────────────────────────────────────────────────┘
                │ /api/widget/* (HMAC session tokens, CORS, rate limit)
┌───────────────┴──────────────┐      ┌───────────────────────────────────────┐
│ @mia/channels                │      │  @mia/core                            │
│  web_api · webhook · telegram│◄────►│  engine · buffer · tools · prompts    │
└───────────────▲──────────────┘      │  knowledge (BM25) · storage (SQLite)  │
                │                     │  i18n · validation · security         │
┌───────────────┴──────────────┐      └───────────────▲───────────────────────┘
│ @mia/integrations            │                      │
│  amoCRM · Bitrix24 · Sheets  │      ┌───────────────┴───────────────────────┐
│  Telegram · SMTP · Webhook   │◄────►│  Local Studio (React 19 + Tailwind)   │
└──────────────────────────────┘      └───────────────────────────────────────┘
```

---

## Why MIA

- **One brain, many channels.** Web widget, universal signed webhook, optional Telegram bot — all share the same engine, session store, tool calling and CRM sinks.
- **Native tool calling, one honest answer.** `submit_lead`, `cancel_lead`, `escalate_to_human` and `search_kb` run *before* the final reply. The client never receives a fake “Заявка оформлена” before validation/CRM dispatch.
- **Smart message buffer.** Rapid messages are merged adaptively (typing/incomplete/fast question), the lock is never held during the LLM call, and a newer message aborts/merges an in-flight generation instead of producing two replies.
- **Grounded answers.** Markdown/TXT/JSON knowledge is chunked by heading and ranked with local BM25; citations are rendered as chips in the widget.
- **Security by design.** HMAC-signed session tokens (never IP-derived), strict CORS allowlists, rate limiting, escaped HTML/Spreadsheet cells, HMAC-signed webhooks, path-confined knowledge editor.
- **14 UI languages.** EN, RU, ES, DE, FR, PT, UK, PL, TR, IT, AR, ZH, KO, JA — with automatic client-language detection and mirroring.
- **Local Studio.** Configure models, prompts, knowledge, CRM sinks and test every connection in one place at `http://localhost:3000`.

---

## Quick start (local)

Requirements: **Node.js 22.5+** (Node 24+ recommended; on Node 22.x prefix server commands with `--experimental-sqlite` if `node:sqlite` is still flagged) and npm 10+.

```bash
git clone <your-repo-url> mia-consultant
cd mia-consultant
npm install
cp .env.example .env          # optional; defaults work
npm run build                 # builds core, integrations, channels, widget, studio, server
npm run dev                   # http://localhost:3000
```

Open **http://localhost:3000** — the Local Studio appears. The example knowledge base (`knowledge/example-atelier.md`) is indexed on first boot.

> Development alternative: run `npm run dev --workspace=@mia/studio` on port 5173 (Vite proxies `/api`, `/widget`, `/health` to the server) while the server runs separately.

### Docker

```bash
cp .env.example .env
docker compose up -d --build
# → http://localhost:3000
```

- Persistent SQLite + settings: `./data` → `/app/data`
- Knowledge base is mounted from `./knowledge`
- The server reaches host Ollama via `host.docker.internal`
- Optional bundled Ollama: `docker compose --profile ollama up -d`, then set `MIA_DOCKER_LLM_BASE_URL=http://ollama:11434/v1`

---

## Hardware presets & models

All presets use the OpenAI-compatible `POST /v1/chat/completions` API. Select a preset in Studio → **Models & BYOK** or set `MIA_LLM_PRESET` / `MIA_LLM_*` in `.env`.

| Preset | Hardware | Default model | Alternatives |
| --- | --- | --- | --- |
| `recommended_8_16gb` | 8–16 GB RAM / Apple Silicon | `qwen3.5:4b` | `qwen3:4b`, `gemma4:e4b` |
| `weak_cpu_8gb` | ~8 GB RAM / CPU only | `qwen3:1.7b` | `phi4-mini`, `gemma3:1b` |
| `medium_16gb` | 16 GB RAM | `qwen3.5:4b` | `qwen3:8b`, `gemma4` |
| `powerful_gpu_24gb` | 24–32+ GB RAM/VRAM | `thinkingmachines/inkling-2-mini` | `raon-1-mini`, `qwen3:14b` |
| `cloud_byok` | Any | `thinkingmachines/inkling-2-mini` via OpenRouter | `raon-1-mini`, `openai/gpt-4o-mini`, `google/gemini-2.5-flash` |

Cloud providers:

| Provider | Base URL | Notes |
| --- | --- | --- |
| Ollama | `http://localhost:11434/v1` | Local, no key |
| llama.cpp / LM Studio | `http://localhost:8080/v1` | Any OpenAI-compatible server |
| OpenRouter | `https://openrouter.ai/api/v1` | One key, free and premium models |
| OpenAI | `https://api.openai.com/v1` | Official API |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | OpenAI-compatible endpoint |
| Custom | any | vLLM, LiteLLM, LM Studio, gateways |

Ollama example:

```bash
ollama pull qwen3.5:4b
ollama serve
```

Then use **Test connection** in Studio — it calls the provider's `/models` endpoint and reports latency.

---

## Local Studio

`http://localhost:3000` after `npm run build` (or Vite dev on 5173).

1. **Live Demo & Widget Customizer** — real `<mia-chat-widget>` inside a sandbox iframe; edit title/subtitle/theme/position/accent/language/quick replies, chat with the server, copy the 2-line embed snippet.
2. **Models & Hardware Presets (BYOK)** — five hardware cards, provider selector, masked API key, temperature/maxTokens/timeout, Save + **Test connection**. Changes apply live, no restart.
3. **Knowledge Base & BM25 Lab** — file list, Markdown/TXT/JSON editor, create/save/delete, atomic hot reload, live BM25 search with scores and excerpts.
4. **CRM & Notifications** — amoCRM, Bitrix24, Google Sheets, Telegram (owner/admin split), SMTP, JSON webhook (HMAC). Each card has enable, masked secrets, Save and **Test connection**.
5. **Leads & Audit Logs** — sessions/leads/escalations/active leads, recent leads table, owner/admin audit event viewer.

Optional protection: set `MIA_STUDIO_ADMIN_TOKEN` and send `Authorization: Bearer <token>` to `/api/studio/*`.

---

## 2-line widget embed

```html
<script src="http://localhost:3000/widget/mia-widget.js" defer></script>
<mia-chat-widget api-url="http://localhost:3000" title="Atelier support"></mia-chat-widget>
```

The widget is a **Web Component with an open Shadow DOM** (`:host { all: initial }`), so host CSS/JS (Bootstrap, Tailwind, WordPress, Tilda) cannot break it.

### Attributes

| Attribute | Default | Description |
| --- | --- | --- |
| `api-url` | same origin | Base URL of the MIA server |
| `widget-id` | `default` | Namespace for the localStorage session token |
| `title` / `subtitle` | localized | Header text |
| `accent-color` | `#6d5dfc` | Any CSS color |
| `theme` | `auto` | `light`, `dark`, `auto` (prefers-color-scheme) |
| `position` | `bottom-right` | `bottom-right` / `bottom-left` |
| `lang` | `navigator.language` | UI language hint |
| `quick-replies` | `[]` | JSON array or comma-separated strings |
| `open` | absent | Opens the panel on load |

### Public API

```js
const widget = document.querySelector('mia-chat-widget');
widget.open();
widget.close();
widget.toggle();
await widget.sendMessage('Hello!');
await widget.resetSession();
widget.setConfig({ accentColor: '#0ea5e9', theme: 'dark' });
widget.getConfig();
```

The component restores the HMAC session from `localStorage` (`mia_session:<widgetId>`), loads history + the active lead card, streams SSE tokens, resets an intermediate tool-round draft when the final answer starts, renders citations/quick replies/lead cards, and submits inline lead/escalation forms through the same server tools as the LLM.

---

## CRM & notifications

All sinks implement one `LeadSink` interface and are fanned out with `Promise.allSettled` — one broken CRM cannot block the others. Owner events (`lead_created`, `lead_cancelled`, `escalation_requested`) and admin alerts (`crm_failed`, `llm_error`, spam bans) are routed separately.

| Sink | What it does | Required config |
| --- | --- | --- |
| **amoCRM** | Creates contact + complex lead + manager note; cancellation/escalation notes | Subdomain/URL + OAuth access token; optional pipeline/status |
| **Bitrix24** | `crm.lead.add.json`; timeline comments for cancellation/escalation | Incoming webhook URL |
| **Google Sheets** | Appends escaped rows to `values.append`; OAuth token, service-account JWT or Apps Script webhook | Spreadsheet ID + sheet name + auth |
| **Telegram** | Leads → owner chats only; alerts → admin chats by role | Bot token + owner/admin chat IDs |
| **SMTP** | HTML + text emails; owner/admin recipients | Host, port, from, optional auth, recipients |
| **JSON Webhook** | `{event,timestamp,data}` + `X-MIA-Timestamp` + `X-MIA-Signature: sha256=<hmac>` | URL + optional secret |

### Verifying webhook signatures (receiver side)

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

const timestamp = req.headers['x-mia-timestamp'];
const provided = String(req.headers['x-mia-signature']).replace(/^sha256=/i, '');
const expected = createHmac('sha256', process.env.MIA_WEBHOOK_SECRET)
  .update(`${timestamp}.${rawBody}`)
  .digest('hex');

if (provided.length !== expected.length || !timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
  return res.status(401).end();
}
```

Replay protection: the universal inbound webhook rejects timestamps outside `MIA_WEBHOOK_MAX_SKEW_SECONDS` (default 300s). Sample payloads live in [`examples/crm-webhooks/`](./examples/crm-webhooks/).

---

## Channels & security architecture

### Web widget API

| Endpoint | Purpose |
| --- | --- |
| `POST /api/widget/session` | Restore a valid HMAC session or issue a new random one; returns token, lang, active lead, quick replies |
| `GET /api/widget/history` | Bearer / `X-MIA-Session` token; returns recent user/assistant messages + active lead |
| `POST /api/widget/typing` | Debounced typing signal for the adaptive buffer |
| `POST /api/widget/chat` | Validates, rate-limits by IP (throttle only), pushes into the smart buffer and streams SSE |
| `POST /api/widget/lead-action` | Inline form actions using `executeNativeTool` (same validation + SQLite + CRM path) |

Security invariants:

- **Sessions are HMAC-signed opaque IDs, never IP-derived.** Two clients behind the same NAT get separate chats, histories and leads.
- `Origin` allowlist supports exact values, `*` and `https://*.example.com`; denied origins get `403`, preflights are handled.
- The IP limiter is used **only** to throttle abusive request rates (`429` + `Retry-After`); IPs never identify sessions.
- Daily message limits are reset *before* the limit check inside one SQLite transaction — yesterday cannot block today.
- SQL is fully parameterized, SQLite runs with WAL + `busy_timeout` + foreign keys.
- Master/sub-agent history is sanitized (orphan `tool_calls` are dropped) to prevent provider 400s.
- `MIA_STUDIO_ADMIN_TOKEN`, `MIA_SESSION_SECRET` and `MIA_WEBHOOK_SECRET` are the only required deployment secrets; when the session secret is omitted it is generated once and persisted in SQLite.

### Universal inbound webhook

`POST /api/channels/webhook` — signed JSON for n8n, Make, Zapier, any messenger bridge:

```json
{
  "externalUserId": "crm-customer-42",
  "text": "Hello, can I book a workshop?",
  "langHint": "en",
  "channelName": "n8n",
  "meta": { "source": "instagram" }
}
```

The session is mapped by `(channel='webhook', externalUserId)` to a random opaque ID; the response contains `reply`, `citations`, `activeLead`, `cards`. See [`examples/crm-webhooks/n8n-webhook.json`](./examples/crm-webhooks/n8n-webhook.json).

### Telegram (optional)

Set `TELEGRAM_BOT_TOKEN`; admins are configured via `TELEGRAM_ADMIN_USER_IDS`.

- `/start` — localized greeting
- `/cancel` — cancels the active lead and notifies the owner sink
- `/update` — **admin-only** knowledge hot reload with file/chunk stats
- Any text — buffered/answered via the engine with a typing action and 4096-char-safe splitting

---

## Security summary

| Area | Protection |
| --- | --- |
| Widget XSS | DOM-only Markdown renderer (`createTextNode`, no `innerHTML`); only `http(s)`, `mailto:`, `tel:` links; blocked schemes are inert text |
| Telegram HTML | Every dynamic value escaped (`& < > " '`) before `parse_mode: 'HTML'` |
| Google Sheets | Formula injection escaped (`= + - @ \t \r`, including after leading whitespace) |
| SMTP | HTML body escaped; CR/LF stripped from subjects |
| CRM | JSON payloads, numeric Bitrix IDs, provider error bodies surfaced |
| Webhooks | HMAC-SHA256 over exact timestamp + raw body, constant-time compare, replay window |
| Studio | Optional bearer auth, masked secrets, path-confined knowledge editor, extension allowlist |
| Sessions | HMAC tokens, 30-day TTL, no IP binding |

---

## Knowledge base format

Drop `.md`, `.markdown`, `.txt` or `.json` files into `knowledge/` (nested folders supported). Markdown headings become breadcrumb chunks; paragraphs overlap to preserve context. JSON accepts:

```json
[
  { "title": "Gel manicure", "content": "Costs 40 EUR and takes one hour.", "lang": "en" }
]
```

Hot reload from Studio or via `POST /api/studio/knowledge/reload` — the new index is fully built before it is atomically swapped in.

---

## API / health

```bash
curl http://localhost:3000/health
# { "ok": true, "knowledgeChunks": 12, "uptimeSec": 42 }
```

Studio API (all under `/api/studio`): `GET/PUT config`, `POST test-llm`, `POST test-integration`, `GET/PUT/DELETE knowledge/:name`, `POST knowledge/reload`, `POST knowledge/search`, `GET overview`.

---

## Tests & verification

```bash
npm test          # 258 Vitest tests across core, integrations, channels, widget, server
npm run typecheck # source typecheck (no build needed)
npm run build     # all packages + widget IIFE + Studio dist + server dist
```

Widget bundle gate: `packages/widget/dist/mia-widget.js` must stay **< 70 KB** (currently ~51 KB minified).

---

## Repository layout

```text
packages/
  core/          storage, validation, i18n, knowledge/BM25, buffer, security, llm, engine, tools, prompts
  integrations/  retry helper + amoCRM, Bitrix24, Sheets, Telegram, SMTP, Webhook, dispatcher
  channels/      web widget API/SSE coordinator, universal webhook, Telegram bot
  widget/        <mia-chat-widget> Shadow DOM component (IIFE bundle)
apps/
  server/        config, Studio API, composed Hono app, Node entry
  studio/        React 19 + Tailwind v4 + Framer Motion Local Studio
knowledge/       example-atelier.md (indexed on first boot)
examples/        html-embed, CRM/webhook payload samples
Dockerfile, docker-compose.yml, .env.example
```

---

## Troubleshooting

- **No widget appears** — run `npm run build --workspace=@mia/widget`; the server serves `/widget/mia-widget.js` from `packages/widget/dist`.
- **Studio shows 404** — run `npm run build --workspace=@mia/studio`; the server serves `apps/studio/dist`.
- **Ollama connection fails** — make sure Ollama is running and `MIA_LLM_BASE_URL=http://localhost:11434/v1` (Docker: `http://host.docker.internal:11434/v1` or `http://ollama:11434/v1` with the profile).
- **`node:sqlite` error** — use Node.js 24+ (recommended) or start Node 22.x with `--experimental-sqlite`; the Docker image already passes the flag.
- **Secrets appear configured but tests fail** — Studio never receives raw secrets; enter a fresh key/token in the field to replace the stored one.

---

Built for people who want a capable AI consultant without giving up their data or their stack.
