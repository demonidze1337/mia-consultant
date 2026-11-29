/**
 * Shadow-DOM widget styles.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: host-site CSS (Bootstrap/Tailwind/Tilda) broke the chat popup, and mobile layouts
 *    overflowed the viewport.
 * 2. Integration: styles live inside the component's shadow root; the host only supplies CSS vars
 *    (`--mia-accent`) and attributes (`theme`, `position`).
 * 3. Weaknesses: global selectors, `!important` wars, no dark mode, no mobile bottom sheet.
 * 4. Design: `:host { all: initial; … }` resets inheritance, a compact variable-driven theme,
 *    spring-like drawer transition, and a `@media (max-width: 640px)` bottom sheet.
 * 5. Extras: reduced-motion support, visible focus states, accessible contrast, and a fully
 *    self-contained FAB/panel/composer/card/form layout.
 */

export const WIDGET_STYLES = `
:host {
  all: initial;
  position: fixed;
  bottom: 22px;
  right: 22px;
  z-index: 2147483000;
  font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 15px;
  line-height: 1.45;
  color: var(--mia-fg, #111827);
  -webkit-font-smoothing: antialiased;
  --mia-accent: #6d5dfc;
  --mia-accent-fg: #ffffff;
  --mia-bg: #ffffff;
  --mia-fg: #111827;
  --mia-muted: #6b7280;
  --mia-border: #e5e7eb;
  --mia-soft: #f3f4f6;
  --mia-danger: #dc2626;
  --mia-radius: 18px;
  --mia-shadow: 0 24px 60px rgba(15, 23, 42, .22), 0 4px 14px rgba(15, 23, 42, .10);
}
:host([theme="dark"]) {
  --mia-bg: #111827;
  --mia-fg: #f9fafb;
  --mia-muted: #9ca3af;
  --mia-border: #374151;
  --mia-soft: #1f2937;
  --mia-shadow: 0 24px 60px rgba(0, 0, 0, .55), 0 4px 14px rgba(0, 0, 0, .35);
}
@media (prefers-color-scheme: dark) {
  :host([theme="auto"]) {
    --mia-bg: #111827;
    --mia-fg: #f9fafb;
    --mia-muted: #9ca3af;
    --mia-border: #374151;
    --mia-soft: #1f2937;
    --mia-shadow: 0 24px 60px rgba(0, 0, 0, .55), 0 4px 14px rgba(0, 0, 0, .35);
  }
}
*, *::before, *::after { box-sizing: border-box; }
button, textarea, input { font: inherit; color: inherit; }
button { cursor: pointer; }
.mia-hidden { display: none !important; }

/* Launcher */
.mia-fab {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 58px;
  height: 58px;
  border: 0;
  border-radius: 50%;
  background: var(--mia-accent);
  color: var(--mia-accent-fg);
  box-shadow: 0 10px 28px rgba(15, 23, 42, .28);
  display: grid;
  place-items: center;
  font-size: 24px;
  transition: transform .22s cubic-bezier(.22,1.35,.36,1), box-shadow .22s;
}
.mia-fab:hover { transform: translateY(-2px) scale(1.04); }
.mia-fab:focus-visible, .mia-panel button:focus-visible, .mia-panel textarea:focus-visible, .mia-panel input:focus-visible {
  outline: 2px solid var(--mia-accent);
  outline-offset: 2px;
}
:host([position="bottom-left"]) .mia-fab { left: 0; right: auto; }

/* Panel */
.mia-panel {
  position: absolute;
  right: 0;
  bottom: 74px;
  width: 380px;
  height: min(640px, calc(100vh - 116px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--mia-bg);
  color: var(--mia-fg);
  border: 1px solid var(--mia-border);
  border-radius: var(--mia-radius);
  box-shadow: var(--mia-shadow);
  opacity: 0;
  transform: translateY(18px) scale(.96);
  transform-origin: bottom right;
  pointer-events: none;
  transition: opacity .18s ease, transform .34s cubic-bezier(.22,1.25,.36,1);
}
:host([position="bottom-left"]) .mia-panel { left: 0; right: auto; transform-origin: bottom left; }
.mia-panel.mia-open { opacity: 1; transform: none; pointer-events: auto; }

.mia-header {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 16px 16px 14px;
  border-bottom: 1px solid var(--mia-border);
  background: linear-gradient(180deg, color-mix(in srgb, var(--mia-accent) 8%, var(--mia-bg)), var(--mia-bg));
}
.mia-heading { flex: 1; min-width: 0; }
.mia-title { margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -.01em; }
.mia-subtitle { margin: 2px 0 0; font-size: 12.5px; color: var(--mia-muted); }
.mia-icon-button {
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--mia-muted);
  font-size: 19px;
  line-height: 1;
}
.mia-icon-button:hover { background: var(--mia-soft); color: var(--mia-fg); }

/* Messages */
.mia-messages {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  scrollbar-width: thin;
}
.mia-msg { display: flex; flex-direction: column; gap: 6px; max-width: 100%; }
.mia-msg.mia-user { align-items: flex-end; }
.mia-msg.mia-assistant { align-items: flex-start; }
.mia-bubble {
  max-width: 86%;
  padding: 10px 13px;
  border-radius: 16px;
  font-size: 14.5px;
  overflow-wrap: anywhere;
}
.mia-user .mia-bubble { background: var(--mia-accent); color: var(--mia-accent-fg); border-bottom-right-radius: 5px; }
.mia-assistant .mia-bubble { background: var(--mia-soft); border-bottom-left-radius: 5px; }
.mia-bubble p { margin: 0 0 8px; }
.mia-bubble p:last-child { margin-bottom: 0; }
.mia-bubble ul { margin: 6px 0; padding-left: 20px; }
.mia-bubble li { margin: 2px 0; }
.mia-bubble code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: .9em;
  padding: 1px 5px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--mia-fg) 9%, transparent);
}
.mia-bubble a.mia-link { color: var(--mia-accent); text-decoration: underline; }
.mia-user .mia-bubble a.mia-link { color: inherit; }

/* Citations */
.mia-citations { display: flex; flex-wrap: wrap; gap: 5px; max-width: 86%; }
.mia-citation {
  border: 1px solid var(--mia-border);
  background: transparent;
  color: var(--mia-muted);
  border-radius: 999px;
  padding: 3px 9px;
  font-size: 11.5px;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mia-citation:hover { color: var(--mia-fg); border-color: var(--mia-accent); }
.mia-citation-excerpt {
  font-size: 12px;
  color: var(--mia-muted);
  background: var(--mia-soft);
  padding: 7px 10px;
  border-radius: 10px;
  max-width: 86%;
}

/* Quick replies */
.mia-quick { display: flex; flex-wrap: wrap; gap: 7px; padding: 0 16px 10px; }
.mia-quick button {
  border: 1px solid var(--mia-border);
  background: var(--mia-bg);
  color: var(--mia-fg);
  border-radius: 999px;
  padding: 6px 12px;
  font-size: 12.5px;
}
.mia-quick button:hover { border-color: var(--mia-accent); color: var(--mia-accent); }

/* Lead card */
.mia-card {
  border: 1px solid var(--mia-border);
  background: var(--mia-soft);
  border-radius: 14px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.mia-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.mia-card-title { font-weight: 700; font-size: 13px; }
.mia-card-row { display: flex; gap: 6px; }
.mia-card-label { color: var(--mia-muted); min-width: 72px; }
.mia-card-value { font-weight: 600; overflow-wrap: anywhere; }
.mia-badge {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: .05em;
  border-radius: 999px;
  padding: 2px 8px;
  background: color-mix(in srgb, var(--mia-accent) 14%, transparent);
  color: var(--mia-accent);
}
.mia-badge.mia-badge-muted { background: color-mix(in srgb, var(--mia-fg) 10%, transparent); color: var(--mia-muted); }
.mia-button {
  border: 0;
  border-radius: 10px;
  padding: 9px 13px;
  background: var(--mia-accent);
  color: var(--mia-accent-fg);
  font-weight: 600;
  font-size: 13px;
}
.mia-button:disabled { opacity: .55; cursor: default; }
.mia-button-secondary { background: transparent; color: var(--mia-fg); border: 1px solid var(--mia-border); }
.mia-button-danger { background: transparent; color: var(--mia-danger); border: 1px solid color-mix(in srgb, var(--mia-danger) 40%, var(--mia-border)); }
.mia-card-actions { display: flex; gap: 8px; margin-top: 4px; }

/* Forms */
.mia-form {
  border-top: 1px solid var(--mia-border);
  padding: 12px 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 54%;
  overflow-y: auto;
}
.mia-form-title { font-weight: 700; font-size: 14px; margin: 0 0 2px; }
.mia-field { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--mia-muted); }
.mia-field input, .mia-field textarea {
  width: 100%;
  border: 1px solid var(--mia-border);
  border-radius: 10px;
  background: var(--mia-bg);
  color: var(--mia-fg);
  padding: 8px 10px;
  font-size: 13.5px;
  resize: vertical;
}
.mia-field textarea { min-height: 54px; }
.mia-time-slots { display: flex; flex-wrap: wrap; gap: 6px; }
.mia-time-slots button {
  border: 1px solid var(--mia-border);
  background: var(--mia-bg);
  color: var(--mia-fg);
  border-radius: 999px;
  padding: 5px 11px;
  font-size: 12px;
  line-height: 1.2;
}
.mia-time-slots button:hover { border-color: var(--mia-accent); color: var(--mia-accent); }
.mia-time-slots button[aria-pressed="true"] {
  border-color: var(--mia-accent);
  background: color-mix(in srgb, var(--mia-accent) 14%, transparent);
  color: var(--mia-accent);
  font-weight: 600;
}
.mia-form-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 2px; }
.mia-form-error { color: var(--mia-danger); font-size: 12px; min-height: 15px; white-space: pre-wrap; }

/* Typing indicator */
.mia-typing { display: flex; align-items: center; gap: 5px; padding: 2px 18px 8px; color: var(--mia-muted); font-size: 12px; }
.mia-dot { width: 5px; height: 5px; border-radius: 50%; background: currentColor; animation: mia-bounce 1.1s infinite ease-in-out; }
.mia-dot:nth-child(2) { animation-delay: .16s; }
.mia-dot:nth-child(3) { animation-delay: .32s; }
@keyframes mia-bounce { 0%, 80%, 100% { transform: translateY(0); opacity: .45; } 40% { transform: translateY(-4px); opacity: 1; } }

/* Composer */
.mia-composer-wrap { border-top: 1px solid var(--mia-border); }
.mia-composer { display: flex; align-items: flex-end; gap: 8px; padding: 10px 12px 12px; }
.mia-tool {
  width: 34px;
  height: 42px;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 11px;
  background: transparent;
  color: var(--mia-muted);
  font-size: 17px;
  line-height: 1;
}
.mia-tool:hover { color: var(--mia-accent); background: color-mix(in srgb, var(--mia-accent) 10%, transparent); }
.mia-tool[aria-pressed="true"] { color: var(--mia-danger); animation: mia-pulse 1.2s infinite ease-in-out; }
.mia-file { display: none; }
.mia-attachments { display: flex; flex-wrap: wrap; gap: 8px; padding: 8px 12px 0; }
.mia-attachment {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 6px;
  border: 1px solid var(--mia-border);
  border-radius: 11px;
  background: var(--mia-bg);
}
.mia-attachment img { width: 34px; height: 34px; border-radius: 8px; object-fit: cover; }
.mia-attachment button { border: 0; background: transparent; color: var(--mia-muted); font-size: 15px; padding: 0 2px; }
.mia-attachment-name { max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--mia-muted); }
.mia-attachment button:hover { color: var(--mia-danger); }
.mia-bubble-image { display: block; max-width: 200px; max-height: 200px; margin-bottom: 6px; border-radius: 10px; }
@keyframes mia-pulse { 50% { opacity: .4; } }
.mia-input {
  flex: 1;
  min-height: 42px;
  max-height: 118px;
  border: 1px solid var(--mia-border);
  border-radius: 13px;
  background: var(--mia-bg);
  color: var(--mia-fg);
  padding: 10px 12px;
  resize: none;
  font-size: 14px;
}
.mia-send {
  width: 42px;
  height: 42px;
  flex: 0 0 auto;
  border: 0;
  border-radius: 13px;
  background: var(--mia-accent);
  color: var(--mia-accent-fg);
  font-size: 17px;
  display: grid;
  place-items: center;
}
.mia-send:disabled { opacity: .5; cursor: default; }
.mia-request {
  flex: 0 0 auto;
  height: 42px;
  padding: 0 12px;
  border: 1px solid var(--mia-border);
  border-radius: 13px;
  background: transparent;
  color: var(--mia-fg);
  font-size: 12.5px;
  white-space: nowrap;
}
.mia-request:hover { border-color: var(--mia-accent); color: var(--mia-accent); }

@media (max-width: 640px) {
  :host { left: 0; right: 0; bottom: 0; }
  .mia-fab { position: fixed; right: 14px; bottom: 14px; }
  :host([position="bottom-left"]) .mia-fab { left: 14px; right: auto; }
  .mia-panel {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    width: 100%;
    height: min(88vh, 760px);
    border-radius: 22px 22px 0 0;
    border-bottom: 0;
    transform: translateY(105%);
    transform-origin: bottom center;
  }
  .mia-panel.mia-open { transform: translateY(0); }
  .mia-bubble { max-width: 90%; }
}
@media (prefers-reduced-motion: reduce) {
  .mia-panel, .mia-fab { transition: none; }
  .mia-dot { animation: none; }
}
:host([lang="ar"]) .mia-panel,
:host([lang="ar"]) .mia-bubble,
:host([lang="ar"]) .mia-card,
:host([lang="ar"]) .mia-form {
  direction: rtl;
  text-align: right;
}
:host([lang="ar"]) .mia-user { align-items: flex-start; }
:host([lang="ar"]) .mia-assistant { align-items: flex-end; }
`;
