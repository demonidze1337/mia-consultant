/**
 * `<mia-chat-widget>` Shadow DOM Web Component.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: an iframe/`test.html` widget that inherited host CSS, lost chat history on reload,
 *    and rendered assistant HTML directly (XSS).
 * 2. Integration: talks to `@mia/channels` session/history/typing/chat/lead-action endpoints, streams
 *    SSE tokens, renders cards/citations/quick replies, and restores HMAC sessions from
 *    `localStorage`.
 * 3. Weaknesses: global CSS collisions, no mobile layout, no session persistence, conflicting
 *    replies when a second message superseded the first.
 * 4. Design: open shadow root with `all: initial`, DOM-only rendering through `renderSafeMarkdown`,
 *    one SSE reader per turn with server `superseded` handling, and interactive forms that call the
 *    same lead-action endpoint as the assistant tools.
 * 5. Extras: attribute/method API, spring drawer, dark mode, tool-status draft reset, citation
 *    chips, quick replies, and an accessible keyboard flow.
 */

import { getWidgetLabels, normalizeWidgetLanguage, type MiaWidgetLabels } from './i18n.js';
import { renderSafeMarkdown } from './markdown.js';
import { WIDGET_STYLES } from './styles.js';
import type {
  MiaWidgetConfig,
  WidgetCitationItem,
  WidgetLeadSummary,
  WidgetMessageItem,
} from './types.js';

const DEFAULT_ACCENT = '#6d5dfc';
const TYPING_DEBOUNCE_MS = 450;
const TYPING_THROTTLE_MS = 1_500;

interface UiMessage extends WidgetMessageItem {
  retry?: boolean;
}

interface SessionResponse {
  sessionToken?: string;
  sessionId?: string;
  lang?: string;
  activeLead?: unknown;
  quickReplies?: unknown;
}

interface HistoryResponse {
  lang?: string;
  messages?: Array<{ id?: number | string; role?: string; content?: string; createdAt?: string }>;
  activeLead?: unknown;
}

interface LeadActionResponse {
  ok?: boolean;
  lang?: string;
  result?: { ok?: boolean; reason?: string; field?: string };
  card?: { type?: string; lead?: unknown; reason?: string; items?: unknown };
  activeLead?: unknown;
  message?: string;
}

interface WidgetSsePayload {
  type?: string;
  [key: string]: unknown;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function parseQuickReplies(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 8);
    }
  } catch {
    // Fall through to the comma-separated form.
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 8);
}

const MAX_TIME_SLOTS = 8;
const MAX_TIME_SLOT_CHARS = 40;

/** Normalises time-slot chips: strings only, trimmed, deduped, capped and length-limited. */
function normalizeTimeSlots(items: readonly unknown[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const slot = item.trim().slice(0, MAX_TIME_SLOT_CHARS);
    if (slot === '' || seen.has(slot)) continue;
    seen.add(slot);
    result.push(slot);
    if (result.length >= MAX_TIME_SLOTS) break;
  }
  return result;
}

/** Accepts a JSON array (`["Mon 10:00", "Mon 14:00"]`) or a comma-separated attribute value. */
function parseTimeSlots(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return normalizeTimeSlots(parsed);
  } catch {
    // Fall through to the comma-separated form.
  }
  return normalizeTimeSlots(raw.split(','));
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function toLeadSummary(value: unknown): WidgetLeadSummary | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id === '') return null;
  const status =
    record.status === 'cancelled' || record.status === 'escalated' ? record.status : 'active';
  return {
    id: record.id,
    status,
    name: stringValue(record.name),
    phoneNormalized: stringValue(record.phoneNormalized),
    requestSummary: stringValue(record.requestSummary),
    preferredTime: typeof record.preferredTime === 'string' ? record.preferredTime : null,
    comment: typeof record.comment === 'string' ? record.comment : null,
  };
}

function toCitation(value: unknown): WidgetCitationItem | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.chunkId !== 'string') return null;
  return {
    chunkId: record.chunkId,
    source: stringValue(record.source),
    heading: stringValue(record.heading),
    excerpt: stringValue(record.excerpt),
    score: typeof record.score === 'number' ? record.score : 0,
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export class MiaChatWidget extends HTMLElement {
  static get observedAttributes(): string[] {
    return [
      'api-url',
      'widget-id',
      'title',
      'subtitle',
      'accent-color',
      'theme',
      'position',
      'lang',
      'quick-replies',
      'time-slots',
      'open',
    ];
  }

  /** Resolves after the initial session bootstrap (and history restore) settles. */
  ready: Promise<void> = Promise.resolve();

  private readonly shadow: ShadowRoot;
  private readonly styleEl: HTMLStyleElement;
  private readonly fabEl: HTMLButtonElement;
  private readonly panelEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly subtitleEl: HTMLElement;
  private readonly messagesEl: HTMLElement;
  private readonly quickEl: HTMLElement;
  private readonly timeSlotEl: HTMLElement;
  private readonly typingEl: HTMLElement;
  private readonly inputEl: HTMLTextAreaElement;
  private readonly sendEl: HTMLButtonElement;
  private readonly requestEl: HTMLButtonElement;
  private readonly leadFormEl: HTMLFormElement;
  private readonly escalationFormEl: HTMLFormElement;
  private readonly leadErrorEl: HTMLElement;
  private readonly escalationErrorEl: HTMLElement;
  private readonly leadFields: Record<string, HTMLInputElement | HTMLTextAreaElement> = {};
  private readonly escalationFields: Record<string, HTMLInputElement | HTMLTextAreaElement> = {};

  private config: MiaWidgetConfig;
  private labels: MiaWidgetLabels;
  private messages: UiMessage[] = [];
  private activeLead: WidgetLeadSummary | null = null;
  private sessionToken: string | null = null;
  private sessionId: string | null = null;
  private connected = false;
  private initialised = false;
  private applyingConfig = false;
  private titleFromLabel = true;
  private subtitleFromLabel = true;
  private preConfig: Partial<MiaWidgetConfig> = {};
  private streaming = false;
  private streamGeneration = 0;
  private abortController: AbortController | null = null;
  private draft: { message: UiMessage; bubble: HTMLElement } | null = null;
  private lastUserText = '';
  private typingTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTypingSentAt = 0;
  private toolStatusSeen = false;
  private localMessageId = 0;
  private connectGeneration = 0;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
    this.labels = getWidgetLabels('en');
    this.config = {
      apiUrl: '',
      widgetId: 'default',
      title: this.labels.title,
      subtitle: this.labels.subtitle,
      accentColor: DEFAULT_ACCENT,
      theme: 'auto',
      position: 'bottom-right',
      lang: 'en',
      quickReplies: [],
      timeSlots: [],
      open: false,
    };

    this.styleEl = element('style');
    this.styleEl.textContent = WIDGET_STYLES;
    this.shadow.appendChild(this.styleEl);

    this.fabEl = element('button', 'mia-fab', '💬');
    this.fabEl.type = 'button';
    this.fabEl.setAttribute('aria-label', this.labels.title);

    this.panelEl = element('section', 'mia-panel');
    this.panelEl.setAttribute('role', 'dialog');
    this.panelEl.setAttribute('aria-modal', 'false');
    this.panelEl.setAttribute('aria-hidden', 'true');
    this.fabEl.setAttribute('aria-expanded', 'false');

    const header = element('header', 'mia-header');
    const heading = element('div', 'mia-heading');
    this.titleEl = element('h2', 'mia-title', this.labels.title);
    this.subtitleEl = element('p', 'mia-subtitle', this.labels.subtitle);
    heading.append(this.titleEl, this.subtitleEl);

    const resetButton = element('button', 'mia-icon-button mia-new-chat', '↺');
    resetButton.type = 'button';
    resetButton.dataset.action = 'reset-session';
    resetButton.setAttribute('aria-label', this.labels.newChat);
    resetButton.title = this.labels.newChat;

    const closeButton = element('button', 'mia-icon-button mia-close', '×');
    closeButton.type = 'button';
    closeButton.dataset.action = 'close';
    closeButton.setAttribute('aria-label', this.labels.close);
    closeButton.title = this.labels.close;
    header.append(heading, resetButton, closeButton);

    this.messagesEl = element('div', 'mia-messages');
    this.messagesEl.setAttribute('role', 'log');
    this.messagesEl.setAttribute('aria-live', 'polite');

    this.quickEl = element('div', 'mia-quick mia-hidden');

    this.leadFormEl = element('form', 'mia-form mia-lead-form mia-hidden');
    this.leadFormEl.dataset.form = 'lead';
    const leadTitle = element('h3', 'mia-form-title', this.labels.leadTitle);
    leadTitle.dataset.labelKey = 'leadTitle';
    this.leadFormEl.appendChild(leadTitle);
    this.leadFields['name'] = this.addField(this.leadFormEl, 'name', 'name', 'text');
    this.leadFields['phone'] = this.addField(this.leadFormEl, 'phone', 'phone', 'tel');
    this.leadFields['request_summary'] = this.addField(this.leadFormEl, 'request', 'request_summary', 'textarea');
    this.leadFields['preferred_time'] = this.addField(
      this.leadFormEl,
      'preferredTime',
      'preferred_time',
      'text',
    );
    this.timeSlotEl = element('div', 'mia-time-slots mia-hidden');
    this.timeSlotEl.dataset.role = 'time-slots';
    this.leadFormEl.appendChild(this.timeSlotEl);
    this.leadFields['comment'] = this.addField(this.leadFormEl, 'comment', 'comment', 'textarea');
    this.leadErrorEl = element('div', 'mia-form-error');
    this.leadFormEl.appendChild(this.leadErrorEl);
    this.leadFormEl.appendChild(this.buildFormActions('lead'));

    this.escalationFormEl = element('form', 'mia-form mia-escalation-form mia-hidden');
    this.escalationFormEl.dataset.form = 'escalation';
    const escalationTitle = element('h3', 'mia-form-title', this.labels.escalationTitle);
    escalationTitle.dataset.labelKey = 'escalationTitle';
    this.escalationFormEl.appendChild(escalationTitle);
    this.escalationFields['reason'] = this.addField(this.escalationFormEl, 'reason', 'reason', 'textarea');
    this.escalationFields['contact'] = this.addField(this.escalationFormEl, 'contact', 'contact', 'text');
    this.escalationErrorEl = element('div', 'mia-form-error');
    this.escalationFormEl.appendChild(this.escalationErrorEl);
    this.escalationFormEl.appendChild(this.buildFormActions('escalation'));

    this.typingEl = element('div', 'mia-typing mia-hidden');
    const typingLabel = element('span', undefined, this.labels.typing);
    typingLabel.dataset.labelKey = 'typing';
    this.typingEl.append(
      typingLabel,
      element('span', 'mia-dot'),
      element('span', 'mia-dot'),
      element('span', 'mia-dot'),
    );
    this.typingEl.setAttribute('aria-live', 'polite');

    const composer = element('footer', 'mia-composer');
    this.requestEl = element('button', 'mia-request', this.labels.leaveRequest);
    this.requestEl.type = 'button';
    this.requestEl.dataset.action = 'open-lead-form';
    this.inputEl = element('textarea', 'mia-input');
    this.inputEl.rows = 1;
    this.inputEl.placeholder = this.labels.placeholder;
    this.inputEl.setAttribute('aria-label', this.labels.placeholder);
    this.sendEl = element('button', 'mia-send', '➤');
    this.sendEl.type = 'button';
    this.sendEl.dataset.action = 'send';
    this.sendEl.setAttribute('aria-label', this.labels.send);
    this.sendEl.title = this.labels.send;
    composer.append(this.requestEl, this.inputEl, this.sendEl);

    this.panelEl.append(
      header,
      this.messagesEl,
      this.quickEl,
      this.leadFormEl,
      this.escalationFormEl,
      this.typingEl,
      composer,
    );
    this.shadow.append(this.fabEl, this.panelEl);

    this.bindEvents();
    this.renderMessages();
  }

  /* ------------------------------- public API ------------------------------- */

  open(): void {
    this.panelEl.classList.add('mia-open');
    this.panelEl.setAttribute('aria-hidden', 'false');
    this.fabEl.setAttribute('aria-expanded', 'true');
    this.config.open = true;
    this.inputEl.focus();
  }

  close(): void {
    this.panelEl.classList.remove('mia-open');
    this.panelEl.setAttribute('aria-hidden', 'true');
    this.fabEl.setAttribute('aria-expanded', 'false');
    this.config.open = false;
  }

  toggle(): void {
    if (this.panelEl.classList.contains('mia-open')) this.close();
    else this.open();
  }

  async sendMessage(text: string): Promise<void> {
    const value = typeof text === 'string' ? text.trim() : '';
    if (value === '') return;
    await this.ready;
    if (!this.sessionToken) {
      this.showError(this.labels.error);
      return;
    }
    await this.dispatchMessage(value);
  }

  async resetSession(): Promise<void> {
    this.abortActiveStream();
    this.clearTypingTimer();
    this.clearStoredToken();
    this.messages = [];
    this.activeLead = null;
    this.sessionToken = null;
    this.sessionId = null;
    this.draft = null;
    this.pendingCitations = [];
    this.lastUserText = '';
    this.hideForms();
    this.renderMessages();
    this.renderQuickReplies();
    this.ready = this.connect();
    await this.ready;
  }

  setConfig(partial: Partial<MiaWidgetConfig>): void {
    if (partial === null || typeof partial !== 'object') return;
    if (!this.initialised) {
      this.preConfig = { ...this.preConfig, ...partial };
    }
    const previous = this.config;
    const next: MiaWidgetConfig = {
      ...previous,
      ...partial,
      quickReplies: Array.isArray(partial.quickReplies)
        ? partial.quickReplies.map((item) => String(item).trim()).filter(Boolean).slice(0, 8)
        : previous.quickReplies,
      timeSlots: Array.isArray(partial.timeSlots)
        ? normalizeTimeSlots(partial.timeSlots)
        : (previous.timeSlots ?? []),
    };
    next.lang = normalizeWidgetLanguage(next.lang);
    next.widgetId = next.widgetId.trim() || 'default';
    next.accentColor = next.accentColor.trim() || DEFAULT_ACCENT;
    if (next.theme !== 'light' && next.theme !== 'dark') next.theme = 'auto';
    if (next.position !== 'bottom-left') next.position = 'bottom-right';

    if (partial.title !== undefined) this.titleFromLabel = partial.title.trim() === '';
    if (partial.subtitle !== undefined) this.subtitleFromLabel = partial.subtitle.trim() === '';
    if (partial.lang !== undefined && partial.title === undefined && this.titleFromLabel) {
      next.title = this.labels.title;
    }

    this.labels = getWidgetLabels(next.lang);
    if (this.titleFromLabel) next.title = this.labels.title;
    if (this.subtitleFromLabel) next.subtitle = this.labels.subtitle;

    const sessionChanged =
      this.initialised &&
      ((partial.apiUrl !== undefined && partial.apiUrl !== previous.apiUrl) ||
        (partial.widgetId !== undefined && partial.widgetId !== previous.widgetId));

    this.config = next;
    this.applyConfigToDom();

    if (partial.open !== undefined) {
      if (partial.open) this.open();
      else this.close();
    }
    if (sessionChanged) {
      void this.resetSession();
    }
  }

  getConfig(): Readonly<MiaWidgetConfig> {
    return {
      ...this.config,
      quickReplies: [...this.config.quickReplies],
      timeSlots: [...(this.config.timeSlots ?? [])],
    };
  }

  /* ------------------------------- lifecycle ------------------------------- */

  connectedCallback(): void {
    if (this.connected) return;
    this.connected = true;

    const attributes = this.readAttributes();
    const merged: MiaWidgetConfig = { ...attributes.config, ...this.preConfig };
    this.titleFromLabel = attributes.titleFromLabel && this.preConfig.title === undefined;
    this.subtitleFromLabel = attributes.subtitleFromLabel && this.preConfig.subtitle === undefined;
    this.config = merged;
    this.config.lang = normalizeWidgetLanguage(merged.lang);
    this.labels = getWidgetLabels(this.config.lang);
    if (this.titleFromLabel) this.config.title = this.labels.title;
    if (this.subtitleFromLabel) this.config.subtitle = this.labels.subtitle;
    this.initialised = true;
    this.applyConfigToDom();
    this.renderQuickReplies();

    if (attributes.open || this.preConfig.open) this.open();
    this.ready = this.connect();
  }

  disconnectedCallback(): void {
    this.connected = false;
    this.abortActiveStream();
    this.clearTypingTimer();
  }

  attributeChangedCallback(name: string, _oldValue: string | null, newValue: string | null): void {
    if (!this.initialised || this.applyingConfig) return;
    const patch: Partial<MiaWidgetConfig> = {};
    switch (name) {
      case 'api-url':
        patch.apiUrl = newValue ?? '';
        break;
      case 'widget-id':
        patch.widgetId = newValue ?? 'default';
        break;
      case 'title':
        patch.title = newValue ?? '';
        break;
      case 'subtitle':
        patch.subtitle = newValue ?? '';
        break;
      case 'accent-color':
        patch.accentColor = newValue ?? DEFAULT_ACCENT;
        break;
      case 'theme':
        patch.theme = newValue === 'dark' || newValue === 'light' ? newValue : 'auto';
        break;
      case 'position':
        patch.position = newValue === 'bottom-left' ? 'bottom-left' : 'bottom-right';
        break;
      case 'lang':
        patch.lang = newValue ?? (typeof navigator !== 'undefined' ? navigator.language : 'en');
        break;
      case 'quick-replies':
        patch.quickReplies = parseQuickReplies(newValue);
        break;
      case 'time-slots':
        patch.timeSlots = parseTimeSlots(newValue);
        break;
      case 'open':
        patch.open = newValue !== null;
        break;
      default:
        return;
    }
    this.setConfig(patch);
  }

  /* ------------------------------- DOM setup ------------------------------- */

  private readAttributes(): { config: MiaWidgetConfig; titleFromLabel: boolean; subtitleFromLabel: boolean; open: boolean } {
    const langAttr = this.getAttribute('lang') ?? (typeof navigator !== 'undefined' ? navigator.language : 'en');
    const lang = normalizeWidgetLanguage(langAttr);
    const labels = getWidgetLabels(lang);
    const titleAttr = this.getAttribute('title');
    const subtitleAttr = this.getAttribute('subtitle');
    const title = titleAttr !== null && titleAttr.trim() !== '' ? titleAttr : labels.title;
    const subtitle = subtitleAttr !== null && subtitleAttr.trim() !== '' ? subtitleAttr : labels.subtitle;
    return {
      titleFromLabel: titleAttr === null || titleAttr.trim() === '',
      subtitleFromLabel: subtitleAttr === null || subtitleAttr.trim() === '',
      open: this.hasAttribute('open'),
      config: {
        apiUrl: this.getAttribute('api-url') ?? '',
        widgetId: this.getAttribute('widget-id')?.trim() || 'default',
        title,
        subtitle,
        accentColor: this.getAttribute('accent-color')?.trim() || DEFAULT_ACCENT,
        theme: this.getAttribute('theme') === 'dark' ? 'dark' : this.getAttribute('theme') === 'light' ? 'light' : 'auto',
        position: this.getAttribute('position') === 'bottom-left' ? 'bottom-left' : 'bottom-right',
        lang,
        quickReplies: parseQuickReplies(this.getAttribute('quick-replies')),
        timeSlots: parseTimeSlots(this.getAttribute('time-slots')),
        open: false,
      },
    };
  }

  private addField(
    form: HTMLFormElement,
    labelKey: keyof MiaWidgetLabels,
    name: string,
    kind: 'text' | 'tel' | 'textarea',
  ): HTMLInputElement | HTMLTextAreaElement {
    const label = element('label', 'mia-field');
    const span = element('span', undefined, this.labels[labelKey]);
    span.dataset.labelKey = labelKey;
    const input = kind === 'textarea' ? element('textarea') : element('input');
    if (kind !== 'textarea') (input as HTMLInputElement).type = kind;
    input.name = name;
    if (name === 'name') input.autocomplete = 'name';
    if (name === 'phone') input.autocomplete = 'tel';
    label.append(span, input);
    form.appendChild(label);
    return input;
  }

  private buildFormActions(kind: 'lead' | 'escalation'): HTMLElement {
    const actions = element('div', 'mia-form-actions');
    const cancel = element('button', 'mia-button mia-button-secondary', this.labels.cancel);
    cancel.type = 'button';
    cancel.dataset.action = 'hide-forms';
    cancel.dataset.labelKey = 'cancel';
    const submit = element(
      'button',
      'mia-button',
      this.labels.submit,
    );
    submit.type = 'submit';
    submit.dataset.labelKey = 'submit';
    submit.dataset.action = kind === 'lead' ? 'submit-lead' : 'submit-escalation';
    actions.append(cancel, submit);
    return actions;
  }

  private bindEvents(): void {
    this.fabEl.addEventListener('click', () => this.toggle());
    this.panelEl.addEventListener('click', (event) => this.handlePanelClick(event));
    this.sendEl.addEventListener('click', () => {
      void this.sendCurrent();
    });
    this.inputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void this.sendCurrent();
      }
    });
    this.inputEl.addEventListener('input', () => {
      this.autoGrow();
      this.scheduleTyping();
    });
    this.panelEl.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') this.close();
    });
    this.leadFormEl.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submitLeadForm();
    });
    this.escalationFormEl.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submitEscalationForm();
    });
  }

  private handlePanelClick(event: Event): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const trigger = target.closest<HTMLElement>('[data-action]');
    if (!trigger) return;
    const action = trigger.dataset.action;
    switch (action) {
      case 'close':
        this.close();
        return;
      case 'reset-session':
        void this.resetSession();
        return;
      case 'send':
        void this.sendCurrent();
        return;
      case 'open-lead-form':
        this.showLeadForm();
        return;
      case 'hide-forms':
        this.hideForms();
        return;
      case 'cancel-lead':
        void this.cancelActiveLead();
        return;
      case 'retry':
        void this.retryLast();
        return;
      case 'quick-reply':
        if (trigger.dataset.value) void this.sendMessage(trigger.dataset.value);
        return;
      case 'time-slot':
        this.selectTimeSlot(trigger.dataset.value ?? '');
        return;
      case 'citation': {
        this.toggleCitationExcerpt(trigger);
        return;
      }
      default:
        return;
    }
  }

  private applyConfigToDom(): void {
    this.applyingConfig = true;
    try {
      if (this.getAttribute('lang') !== this.config.lang) this.setAttribute('lang', this.config.lang);
      if (this.getAttribute('theme') !== this.config.theme) this.setAttribute('theme', this.config.theme);
      if (this.getAttribute('position') !== this.config.position) {
        this.setAttribute('position', this.config.position);
      }
    } finally {
      this.applyingConfig = false;
    }

    this.style.setProperty('--mia-accent', this.config.accentColor);
    this.titleEl.textContent = this.config.title;
    this.subtitleEl.textContent = this.config.subtitle;
    this.inputEl.placeholder = this.labels.placeholder;
    this.inputEl.setAttribute('aria-label', this.labels.placeholder);
    this.sendEl.setAttribute('aria-label', this.labels.send);
    this.sendEl.title = this.labels.send;
    this.requestEl.textContent = this.labels.leaveRequest;
    this.fabEl.setAttribute('aria-label', this.config.title);

    const newChatButton = this.shadow.querySelector<HTMLElement>('.mia-new-chat');
    if (newChatButton) {
      newChatButton.setAttribute('aria-label', this.labels.newChat);
      newChatButton.title = this.labels.newChat;
    }
    const closeButton = this.shadow.querySelector<HTMLElement>('.mia-close');
    if (closeButton) {
      closeButton.setAttribute('aria-label', this.labels.close);
      closeButton.title = this.labels.close;
    }

    for (const node of this.shadow.querySelectorAll<HTMLElement>('[data-label-key]')) {
      const key = node.dataset.labelKey as keyof MiaWidgetLabels | undefined;
      if (key && this.labels[key]) node.textContent = this.labels[key];
    }
    this.renderQuickReplies();
    this.renderTimeSlots();
  }

  private autoGrow(): void {
    this.inputEl.style.height = 'auto';
    this.inputEl.style.height = `${Math.min(118, this.inputEl.scrollHeight)}px`;
  }

  /* ------------------------------- session & history ------------------------------- */

  private async connect(): Promise<void> {
    const generation = ++this.connectGeneration;
    const savedToken = this.readStoredToken();
    this.sessionToken = null;
    this.sessionId = null;

    try {
      const body: Record<string, unknown> = { lang: this.config.lang };
      if (savedToken) body.sessionToken = savedToken;
      const session = await this.fetchJson<SessionResponse>(this.url('/api/widget/session'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (generation !== this.connectGeneration) return;
      if (typeof session.sessionToken !== 'string' || session.sessionToken === '') {
        throw new Error('Session bootstrap did not return a token.');
      }

      this.sessionToken = session.sessionToken;
      this.sessionId = typeof session.sessionId === 'string' ? session.sessionId : null;
      this.writeStoredToken(session.sessionToken);
      if (typeof session.lang === 'string') this.applyServerLanguage(session.lang);

      const quickReplies = Array.isArray(session.quickReplies)
        ? session.quickReplies.filter((item): item is string => typeof item === 'string')
        : [];
      if (quickReplies.length > 0) this.config.quickReplies = quickReplies;
      this.activeLead = toLeadSummary(session.activeLead);

      if (savedToken) {
        const restored = await this.loadHistory(generation);
        if (!restored && generation === this.connectGeneration) {
          this.clearStoredToken();
          await this.connect();
          return;
        }
      } else {
        this.renderMessages();
        this.renderQuickReplies();
      }
    } catch (error) {
      if (generation !== this.connectGeneration) return;
      this.showError(error instanceof Error && error.message !== '' ? `${this.labels.error}` : this.labels.error);
    }
  }

  private async loadHistory(generation: number): Promise<boolean> {
    if (!this.sessionToken) return false;
    let response: Response;
    try {
      response = await fetch(this.url('/api/widget/history'), {
        headers: { Authorization: `Bearer ${this.sessionToken}` },
      });
    } catch {
      return false;
    }
    if (response.status === 401) return false;
    if (!response.ok) return false;
    if (generation !== this.connectGeneration) return true;

    let history: HistoryResponse;
    try {
      history = (await response.json()) as HistoryResponse;
    } catch {
      return true;
    }
    if (typeof history.lang === 'string') this.applyServerLanguage(history.lang);
    this.messages = (history.messages ?? [])
      .filter(
        (message) =>
          (message.role === 'user' || message.role === 'assistant') &&
          typeof message.content === 'string' &&
          message.content.trim() !== '',
      )
      .map((message) => ({
        id: String(message.id ?? `history-${++this.localMessageId}`),
        role: message.role === 'user' ? 'user' : 'assistant',
        content: String(message.content),
        createdAt: typeof message.createdAt === 'string' ? message.createdAt : new Date().toISOString(),
      }));
    this.activeLead = toLeadSummary(history.activeLead);
    this.renderMessages();
    return true;
  }

  private applyServerLanguage(lang: string): void {
    const normalized = normalizeWidgetLanguage(lang);
    if (normalized === this.config.lang) return;
    this.setConfig({ lang: normalized });
  }

  /* ------------------------------- sending ------------------------------- */

  private async sendCurrent(): Promise<void> {
    const value = this.inputEl.value.trim();
    if (value === '') return;
    this.inputEl.value = '';
    this.autoGrow();
    await this.sendMessage(value);
  }

  private async dispatchMessage(value: string): Promise<void> {
    if (!this.sessionToken) {
      this.showError(this.labels.error);
      return;
    }

    this.abortActiveStream();
    this.resetDraft();
    this.pendingCitations = [];
    this.toolStatusSeen = false;
    this.lastUserText = value;
    const generation = ++this.streamGeneration;
    this.abortController = new AbortController();
    this.streaming = true;
    this.showTyping(true);

    this.messages.push({
      id: `local-${++this.localMessageId}`,
      role: 'user',
      content: value,
      createdAt: new Date().toISOString(),
    });
    this.renderMessages();
    this.clearTypingTimer();
    void this.postTyping(false);

    try {
      const response = await fetch(this.url('/api/widget/chat'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.sessionToken}`,
        },
        body: JSON.stringify({ message: value, lang: this.config.lang }),
        signal: this.abortController.signal,
      });

      if (!response.ok) {
        let message = this.labels.error;
        try {
          const payload = (await response.json()) as { message?: string };
          if (typeof payload.message === 'string' && payload.message !== '') message = payload.message;
        } catch {
          // Keep the generic localized message.
        }
        if (generation === this.streamGeneration) this.showError(message);
        return;
      }

      await this.consumeSse(response, generation);
    } catch (error) {
      if (isAbortError(error) || generation !== this.streamGeneration) return;
      this.showError(this.labels.error);
    } finally {
      if (generation === this.streamGeneration) {
        if (this.draft) {
          this.draft.message.streaming = false;
          this.renderMessages();
        }
        this.streaming = false;
        this.showTyping(false);
        this.abortController = null;
      }
    }
  }

  private async consumeSse(response: Response, generation: number): Promise<void> {
    if (!response.body) {
      this.showError(this.labels.error);
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventName = '';
    let dataLines: string[] = [];

    const dispatch = (): boolean => {
      if (dataLines.length === 0) {
        eventName = '';
        return false;
      }
      const raw = dataLines.join('\n');
      const name = eventName;
      dataLines = [];
      eventName = '';
      let payload: WidgetSsePayload;
      try {
        payload = JSON.parse(raw) as WidgetSsePayload;
      } catch {
        return false;
      }
      if (typeof payload.type !== 'string' && name !== '') payload.type = name;
      return this.handleSseEvent(payload, generation);
    };

    try {
      while (generation === this.streamGeneration) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/u, '');
          buffer = buffer.slice(newline + 1);
          if (line === '') {
            if (dispatch()) {
              await reader.cancel().catch(() => undefined);
              return;
            }
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
          newline = buffer.indexOf('\n');
        }
      }
      const trailing = buffer.replace(/\r$/u, '');
      if (trailing.startsWith('data:')) dataLines.push(trailing.slice(5).trimStart());
      dispatch();
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Already closed/aborted.
      }
    }
  }

  /** @returns true when reading the stream must stop. */
  private handleSseEvent(payload: WidgetSsePayload, generation: number): boolean {
    if (generation !== this.streamGeneration) return true;
    switch (payload.type) {
      case 'session': {
        if (typeof payload.sessionId === 'string') this.sessionId = payload.sessionId;
        if (typeof payload.lang === 'string') this.applyServerLanguage(payload.lang);
        return false;
      }
      case 'status': {
        const status = payload.status;
        if (status === 'tool_running') {
          this.toolStatusSeen = true;
          this.showTyping(true);
        } else if (status === 'thinking') {
          if (this.toolStatusSeen) this.resetDraft();
          this.showTyping(true);
        }
        return false;
      }
      case 'token': {
        if (typeof payload.delta === 'string' && payload.delta !== '') {
          this.showTyping(false);
          this.appendDraft(payload.delta);
        }
        return false;
      }
      case 'citation': {
        if (Array.isArray(payload.citations)) {
          this.pendingCitations = payload.citations
            .map((item) => toCitation(item))
            .filter((item): item is WidgetCitationItem => item !== null);
        }
        return false;
      }
      case 'card': {
        this.handleCard(payload.card);
        return false;
      }
      case 'done': {
        this.finishTurn(payload);
        return true;
      }
      case 'error': {
        this.showError(typeof payload.message === 'string' ? payload.message : this.labels.error);
        return true;
      }
      case 'superseded': {
        this.resetDraft();
        this.showTyping(false);
        return true;
      }
      case 'rate_limited': {
        this.showError(typeof payload.message === 'string' ? payload.message : this.labels.error);
        return true;
      }
      default:
        return false;
    }
  }

  private pendingCitations: WidgetCitationItem[] = [];

  private appendDraft(delta: string): void {
    if (!this.draft) {
      const message: UiMessage = {
        id: `draft-${++this.localMessageId}`,
        role: 'assistant',
        content: '',
        streaming: true,
        createdAt: new Date().toISOString(),
      };
      this.messages.push(message);
      const wrapper = element('div', 'mia-msg mia-assistant');
      wrapper.dataset.messageId = message.id;
      const bubble = element('div', 'mia-bubble');
      wrapper.appendChild(bubble);
      this.messagesEl.appendChild(wrapper);
      this.draft = { message, bubble };
    }
    this.draft.message.content += delta;
    if (this.draft.bubble) this.draft.bubble.textContent = this.draft.message.content;
    this.scrollToBottom();
  }

  private resetDraft(): void {
    if (!this.draft) return;
    const id = this.draft.message.id;
    this.messages = this.messages.filter((message) => message.id !== id);
    this.draft.bubble.parentElement?.remove();
    this.draft = null;
  }

  private finishTurn(payload: WidgetSsePayload): void {
    const reply = typeof payload.reply === 'string' ? payload.reply : '';
    const doneCitations = Array.isArray(payload.citations)
      ? payload.citations
          .map((item) => toCitation(item))
          .filter((item): item is WidgetCitationItem => item !== null)
      : [];
    const citations = doneCitations.length > 0 ? doneCitations : this.pendingCitations;

    if (this.draft) {
      this.draft.message.content = reply !== '' ? reply : this.draft.message.content;
      this.draft.message.streaming = false;
      this.draft.message.citations = citations;
      this.draft = null;
    } else if (reply !== '') {
      this.messages.push({
        id: `local-${++this.localMessageId}`,
        role: 'assistant',
        content: reply,
        citations,
        createdAt: new Date().toISOString(),
      });
    }

    this.pendingCitations = [];
    if (payload.activeLead !== undefined) {
      this.activeLead = toLeadSummary(payload.activeLead);
    }
    this.renderMessages();
  }

  private handleCard(value: unknown): void {
    if (value === null || typeof value !== 'object') return;
    const card = value as { type?: string; lead?: unknown; reason?: string; items?: unknown };
    if (card.type === 'lead_summary') {
      this.activeLead = toLeadSummary(card.lead);
      this.renderMessages();
      return;
    }
    if (card.type === 'escalation_form') {
      this.showEscalationForm(typeof card.reason === 'string' ? card.reason : '');
      return;
    }
    if (card.type === 'quick_replies' && Array.isArray(card.items)) {
      this.config.quickReplies = card.items
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean);
      this.renderQuickReplies();
    }
  }

  private showTyping(visible: boolean): void {
    this.typingEl.classList.toggle('mia-hidden', !visible);
  }

  private scrollToBottom(): void {
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private abortActiveStream(): void {
    this.streamGeneration += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.streaming = false;
  }

  /* ------------------------------- rendering ------------------------------- */

  private renderMessages(): void {
    this.messagesEl.replaceChildren();
    for (const message of this.messages) {
      this.messagesEl.appendChild(this.renderMessage(message));
    }
    if (this.activeLead) this.messagesEl.appendChild(this.renderLeadCard(this.activeLead));

    if (this.draft) {
      const node = this.findMessageNode(this.draft.message.id);
      const bubble = node?.querySelector<HTMLElement>('.mia-bubble');
      if (bubble) this.draft.bubble = bubble;
    }
    this.scrollToBottom();
  }

  private findMessageNode(messageId: string): HTMLElement | null {
    for (const child of this.messagesEl.children) {
      if (child instanceof HTMLElement && child.dataset.messageId === messageId) return child;
    }
    return null;
  }

  private renderMessage(message: UiMessage): HTMLElement {
    const wrapper = element('div', `mia-msg mia-${message.role}`);
    wrapper.dataset.messageId = message.id;
    const bubble = element('div', 'mia-bubble');
    if (message.streaming) bubble.textContent = message.content;
    else bubble.appendChild(renderSafeMarkdown(message.content));
    wrapper.appendChild(bubble);

    if (message.citations && message.citations.length > 0) {
      const citations = element('div', 'mia-citations');
      citations.dataset.messageId = message.id;
      message.citations.forEach((citation, index) => {
        const chip = element('button', 'mia-citation', citation.heading || citation.source);
        chip.type = 'button';
        chip.dataset.action = 'citation';
        chip.dataset.messageId = message.id;
        chip.dataset.citationIndex = String(index);
        chip.title = citation.excerpt;
        citations.appendChild(chip);
      });
      wrapper.appendChild(citations);
    }

    if (message.retry) {
      const retry = element('button', 'mia-button mia-button-secondary', this.labels.retry);
      retry.type = 'button';
      retry.dataset.action = 'retry';
      wrapper.appendChild(retry);
    }

    return wrapper;
  }

  private renderLeadCard(lead: WidgetLeadSummary): HTMLElement {
    const card = element('div', 'mia-card');
    card.dataset.leadId = lead.id;
    const head = element('div', 'mia-card-head');
    head.appendChild(element('span', 'mia-card-title', this.labels.leadTitle));
    const badge = element(
      'span',
      lead.status === 'active' ? 'mia-badge' : 'mia-badge mia-badge-muted',
      lead.status === 'active'
        ? this.labels.leadConfirmed
        : lead.status === 'escalated'
          ? this.labels.escalationSent
          : this.labels.leadCancelled,
    );
    head.appendChild(badge);
    card.appendChild(head);

    const rows: Array<[string, string | null]> = [
      [this.labels.name, lead.name],
      [this.labels.phone, lead.phoneNormalized],
      [this.labels.request, lead.requestSummary],
      [this.labels.preferredTime, lead.preferredTime],
      [this.labels.comment, lead.comment],
    ];
    for (const [label, value] of rows) {
      if (value === null || value === '') continue;
      const row = element('div', 'mia-card-row');
      row.appendChild(element('span', 'mia-card-label', label));
      row.appendChild(element('span', 'mia-card-value', value));
      card.appendChild(row);
    }

    if (lead.status === 'active') {
      const actions = element('div', 'mia-card-actions');
      const cancel = element('button', 'mia-button mia-button-danger', this.labels.cancelLead);
      cancel.type = 'button';
      cancel.dataset.action = 'cancel-lead';
      actions.appendChild(cancel);
      card.appendChild(actions);
    }
    return card;
  }

  private renderQuickReplies(): void {
    this.quickEl.replaceChildren();
    if (this.config.quickReplies.length === 0) {
      this.quickEl.classList.add('mia-hidden');
      return;
    }
    this.quickEl.classList.remove('mia-hidden');
    for (const reply of this.config.quickReplies) {
      const button = element('button', undefined, reply);
      button.type = 'button';
      button.dataset.action = 'quick-reply';
      button.dataset.value = reply;
      this.quickEl.appendChild(button);
    }
  }

  /** Renders the 1-click preferred-time pills inside the lead mini-form. */
  private renderTimeSlots(): void {
    const slots = this.config.timeSlots ?? [];
    this.timeSlotEl.replaceChildren();
    this.timeSlotEl.setAttribute('role', 'group');
    this.timeSlotEl.setAttribute('aria-label', this.labels.preferredTime);
    if (slots.length === 0) {
      this.timeSlotEl.classList.add('mia-hidden');
      return;
    }
    this.timeSlotEl.classList.remove('mia-hidden');
    for (const slot of slots) {
      const button = element('button', 'mia-time-slot', slot);
      button.type = 'button';
      button.dataset.action = 'time-slot';
      button.dataset.value = slot;
      button.setAttribute('aria-pressed', 'false');
      this.timeSlotEl.appendChild(button);
    }
    this.syncTimeSlotSelection();
  }

  /** Keeps pill pressed states in sync with the (manually editable) preferred-time field. */
  private syncTimeSlotSelection(): void {
    const selected = this.leadFields['preferred_time']?.value.trim() ?? '';
    for (const button of this.timeSlotEl.querySelectorAll<HTMLButtonElement>('button[data-action="time-slot"]')) {
      const pressed = selected !== '' && button.dataset.value === selected;
      button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    }
  }

  private selectTimeSlot(slot: string): void {
    const value = slot.trim().slice(0, MAX_TIME_SLOT_CHARS);
    const field = this.leadFields['preferred_time'];
    if (!field || value === '') return;
    // 1-click select; clicking the active pill again clears the choice so typing still works.
    field.value = field.value.trim() === value ? '' : value;
    this.syncTimeSlotSelection();
  }

  private toggleCitationExcerpt(button: HTMLElement): void {
    const messageId = button.dataset.messageId;
    const index = Number(button.dataset.citationIndex);
    if (!messageId || !Number.isInteger(index)) return;
    const message = this.messages.find((item) => item.id === messageId);
    const citation = message?.citations?.[index];
    if (!citation) return;

    const wrapper = button.closest('.mia-msg');
    const existing = wrapper?.querySelector('.mia-citation-excerpt');
    if (existing) {
      existing.remove();
      return;
    }
    const excerpt = element('div', 'mia-citation-excerpt', citation.excerpt);
    button.parentElement?.insertAdjacentElement('afterend', excerpt);
  }

  private showError(message: string): void {
    this.resetDraft();
    this.showTyping(false);
    this.messages.push({
      id: `local-${++this.localMessageId}`,
      role: 'assistant',
      content: message || this.labels.error,
      createdAt: new Date().toISOString(),
      retry: true,
    });
    this.renderMessages();
  }

  private appendNote(content: string): void {
    this.messages.push({
      id: `local-${++this.localMessageId}`,
      role: 'assistant',
      content,
      createdAt: new Date().toISOString(),
    });
    this.renderMessages();
  }

  private async retryLast(): Promise<void> {
    if (this.lastUserText !== '') {
      await this.sendMessage(this.lastUserText);
      return;
    }
    await this.resetSession();
  }

  /* ------------------------------- forms & lead actions ------------------------------- */

  private showLeadForm(): void {
    this.escalationFormEl.classList.add('mia-hidden');
    this.leadFormEl.classList.remove('mia-hidden');
    this.leadErrorEl.textContent = '';
    this.quickEl.classList.add('mia-hidden');
    this.syncTimeSlotSelection();
    this.leadFields['name']?.focus();
  }

  private showEscalationForm(reason: string): void {
    this.leadFormEl.classList.add('mia-hidden');
    this.escalationFormEl.classList.remove('mia-hidden');
    this.escalationErrorEl.textContent = '';
    this.quickEl.classList.add('mia-hidden');
    if (reason !== '') this.escalationFields['reason']!.value = reason;
    this.escalationFields['reason']?.focus();
  }

  private hideForms(): void {
    this.leadFormEl.classList.add('mia-hidden');
    this.escalationFormEl.classList.add('mia-hidden');
    this.leadErrorEl.textContent = '';
    this.escalationErrorEl.textContent = '';
    this.renderQuickReplies();
  }

  private async submitLeadForm(): Promise<void> {
    const payload = {
      name: this.leadFields['name']?.value.trim() ?? '',
      phone: this.leadFields['phone']?.value.trim() ?? '',
      request_summary: this.leadFields['request_summary']?.value.trim() ?? '',
      preferred_time: this.leadFields['preferred_time']?.value.trim() ?? undefined,
      comment: this.leadFields['comment']?.value.trim() ?? undefined,
    };
    const ok = await this.runLeadAction('submit_lead', payload, this.leadErrorEl);
    if (ok) {
      for (const field of Object.values(this.leadFields)) field.value = '';
      this.syncTimeSlotSelection();
    }
  }

  private async submitEscalationForm(): Promise<void> {
    const payload = {
      reason: this.escalationFields['reason']?.value.trim() ?? '',
      contact: this.escalationFields['contact']?.value.trim() ?? undefined,
    };
    const ok = await this.runLeadAction('escalate', payload, this.escalationErrorEl);
    if (ok) {
      this.escalationFields['reason']!.value = '';
      this.escalationFields['contact']!.value = '';
    }
  }

  private async cancelActiveLead(): Promise<void> {
    if (!this.activeLead) return;
    const ok = await this.runLeadAction('cancel_lead', {}, this.leadErrorEl);
    if (!ok) {
      const message = this.leadErrorEl.textContent ?? '';
      this.leadErrorEl.textContent = '';
      if (message !== '') this.showError(message);
    }
  }

  private async runLeadAction(
    action: 'submit_lead' | 'cancel_lead' | 'escalate',
    payload: Record<string, unknown>,
    errorEl: HTMLElement,
  ): Promise<boolean> {
    if (!this.sessionToken) {
      errorEl.textContent = this.labels.error;
      return false;
    }
    try {
      const response = await fetch(this.url('/api/widget/lead-action'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.sessionToken}`,
        },
        body: JSON.stringify({ action, lang: this.config.lang, ...payload }),
      });
      let data: LeadActionResponse = {};
      try {
        data = (await response.json()) as LeadActionResponse;
      } catch {
        data = {};
      }

      if (!response.ok) {
        errorEl.textContent = data.message ?? this.labels.error;
        return false;
      }

      if (data.activeLead !== undefined) this.activeLead = toLeadSummary(data.activeLead);
      if (data.card?.type === 'lead_summary') this.activeLead = toLeadSummary(data.card.lead);
      if (data.lang) this.applyServerLanguage(data.lang);

      if (data.ok === true) {
        this.hideForms();
        const confirmation =
          action === 'cancel_lead'
            ? this.labels.leadCancelled
            : action === 'escalate'
              ? this.labels.escalationSent
              : this.labels.leadConfirmed;
        this.appendNote(confirmation);
        return true;
      }

      errorEl.textContent = data.result?.reason ?? data.message ?? this.labels.error;
      return false;
    } catch {
      errorEl.textContent = this.labels.error;
      return false;
    }
  }

  /* ------------------------------- typing ------------------------------- */

  private scheduleTyping(): void {
    if (!this.sessionToken) return;
    this.clearTypingTimer();
    this.typingTimer = setTimeout(() => {
      this.typingTimer = null;
      const now = Date.now();
      if (now - this.lastTypingSentAt < TYPING_THROTTLE_MS) return;
      this.lastTypingSentAt = now;
      void this.postTyping(true);
    }, TYPING_DEBOUNCE_MS);
  }

  private clearTypingTimer(): void {
    if (this.typingTimer !== null) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
  }

  private async postTyping(typing: boolean): Promise<void> {
    if (!this.sessionToken) return;
    try {
      await fetch(this.url('/api/widget/typing'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.sessionToken}`,
        },
        body: JSON.stringify({ typing }),
      });
    } catch {
      // Typing indicators are best-effort.
    }
  }

  /* ------------------------------- helpers ------------------------------- */

  private url(path: string): string {
    const base = this.config.apiUrl.trim().replace(/\/+$/u, '');
    return `${base}${path}`;
  }

  private async fetchJson<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const payload = (await response.json()) as { message?: string };
        if (typeof payload.message === 'string' && payload.message !== '') message = payload.message;
      } catch {
        // Keep the status message.
      }
      throw new Error(message);
    }
    return (await response.json()) as T;
  }

  private storageKey(): string {
    return `mia_session:${this.config.widgetId}`;
  }

  private readStoredToken(): string | null {
    try {
      return globalThis.localStorage?.getItem(this.storageKey()) ?? null;
    } catch {
      return null;
    }
  }

  private writeStoredToken(token: string): void {
    try {
      globalThis.localStorage?.setItem(this.storageKey(), token);
    } catch {
      // Storage can be disabled (private mode); the in-memory session still works.
    }
  }

  private clearStoredToken(): void {
    try {
      globalThis.localStorage?.removeItem(this.storageKey());
    } catch {
      // Ignore storage failures.
    }
  }
}
