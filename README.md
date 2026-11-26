# MIA Consultant

> Open-source, self-hosted **omnichannel AI Consultant** with a plug-and-play **Shadow-DOM Web Widget**, optional **Telegram Bot**, and unified **CRM & Lead Sinks** (`amoCRM`, `Bitrix24`, `Google Sheets`, `SMTP Email`, `Webhooks`).

*(Full-stack clean rewrite in progress — see [`MASTER_PROMPT.md`](./MASTER_PROMPT.md) and [`REFERENCE_SPEC.md`](./REFERENCE_SPEC.md) for architecture & specification.)*

## Planned Architecture

- **One Modular Core (`TypeScript / Node.js / Hono`)**:
  - **Adaptive Smart Debounce Buffer:** merges bursts of messages before hitting the LLM, without blocking locks or losing context.
  - **Native LLM Tool Calling:** server-validated lead capture, cancellation, and human escalation (eliminating double/contradictory replies).
  - **Hot-Reloadable Knowledge Base:** Markdown/TXT/JSON with lightweight local BM25 chunk retrieval.
  - **Local & BYOK Models:** runs free with **Ollama / llama.cpp** (`qwen3.5:4b`, `qwen3:8b`, `gemma4`) OR user-provided **OpenRouter / OpenAI / Gemini** keys.
- **Embeddable Shadow-DOM Widget (`mia-widget.js`)**:
  - Drops onto any site (HTML, React, Next.js, WordPress, Tilda) with **2 lines of HTML** and **zero CSS/JS conflicts**.
  - SSE token streaming, smooth spring UI, persistent sessions (HMAC-signed tokens, never IP-shared!), inline interactive forms.
- **Channels & CRM Integrations**:
  - **Channels:** Web Widget API (HTTP + SSE), Telegram Bot (optional, just add token), Universal Inbound Webhook.
  - **CRM / Sinks:** `amoCRM`, `Bitrix24`, `Google Sheets`, `Telegram Manager Notify`, `SMTP Email`, `Generic Webhook`.
- **Local Studio & Live Demo (`http://localhost:3000`)**: configure providers, edit knowledge, customize widget appearance, copy embed snippet, and test live in 1 minute.
