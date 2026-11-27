// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MiaChatWidget, registerMiaWidget, renderSafeMarkdown } from '../src/index.js';

interface RecordedCall {
  url: string;
  init: RequestInit;
}

function installFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const mock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  });
  vi.stubGlobal('fetch', mock);
  return calls;
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function sseResponse(events: unknown[]): Response {
  const encoded = new TextEncoder().encode(
    events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
  );
  let sent = false;
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: encoded };
          },
          cancel: async () => undefined,
        };
      },
    },
  } as unknown as Response;
}

interface HandlerOverrides {
  session?: (body: Record<string, unknown>) => unknown;
  history?: (init: RequestInit) => unknown;
  chat?: (body: Record<string, unknown>) => Response;
  leadAction?: (body: Record<string, unknown>) => unknown;
}

function baseHandler(overrides: HandlerOverrides = {}) {
  return (url: string, init: RequestInit): Response => {
    if (url.endsWith('/api/widget/session')) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse(
        overrides.session?.(body) ?? {
          sessionToken: typeof body.sessionToken === 'string' ? body.sessionToken : 'token-1',
          sessionId: 'sid-1',
          lang: typeof body.lang === 'string' ? body.lang : 'en',
          activeLead: null,
          quickReplies: [],
        },
      );
    }
    if (url.endsWith('/api/widget/history')) {
      return jsonResponse(
        overrides.history?.(init) ?? { sessionId: 'sid-1', lang: 'en', messages: [], activeLead: null },
      );
    }
    if (url.endsWith('/api/widget/chat')) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return (
        overrides.chat?.(body) ??
        sseResponse([
          { type: 'session', sessionId: 'sid-1', lang: 'en' },
          { type: 'done', reply: 'OK', lang: 'en', citations: [], activeLead: null },
        ])
      );
    }
    if (url.endsWith('/api/widget/typing')) return jsonResponse({ ok: true, scheduled: false });
    if (url.endsWith('/api/widget/lead-action')) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse(
        overrides.leadAction?.(body) ?? { ok: false, result: { ok: false, reason: 'Unexpected lead action' } },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
}

async function mount(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  attributes: Record<string, string> = {},
): Promise<{ widget: MiaChatWidget; calls: RecordedCall[] }> {
  const calls = installFetch(handler);
  const widget = document.createElement('mia-chat-widget') as MiaChatWidget;
  for (const [name, value] of Object.entries(attributes)) widget.setAttribute(name, value);
  document.body.appendChild(widget);
  await widget.ready;
  return { widget, calls };
}

function shadow(widget: MiaChatWidget): ShadowRoot {
  const root = widget.shadowRoot;
  if (!root) throw new Error('Widget has no shadow root');
  return root;
}

function buttons(root: ParentNode, selector: string): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>(selector));
}

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('Shadow DOM isolation', () => {
  it('attaches an open shadow root and keeps host CSS out', async () => {
    const { widget } = await mount(baseHandler());

    expect(widget.shadowRoot).not.toBeNull();
    expect(widget.shadowRoot?.mode).toBe('open');
    expect(document.querySelector('.mia-panel')).toBeNull();
    expect(shadow(widget).querySelector('.mia-panel')).toBeInstanceOf(HTMLElement);

    const style = shadow(widget).querySelector('style');
    expect(style?.textContent).toContain(':host');
    expect(style?.textContent).toContain('all: initial');

    const hostStyle = document.createElement('style');
    hostStyle.textContent = '.mia-bubble { color: red !important; } .mia-panel { display: none !important; }';
    document.head.appendChild(hostStyle);

    // The host stylesheet cannot target shadow nodes; the widget's own style wins by encapsulation.
    expect(document.querySelectorAll('.mia-bubble')).toHaveLength(0);
    expect(shadow(widget).querySelector('.mia-bubble')).toBeNull(); // no messages yet
  });
});

describe('safe markdown rendering', () => {
  it('never creates script/img nodes or unsafe hrefs', () => {
    const text = [
      '<script>window.__mia_xss = 1</script>',
      '<img src=x onerror="window.__mia_xss = 2">',
      '[click](javascript:alert(1))',
      '[data](data:text/html,<script>alert(1)</script>)',
      '[proto](//evil.test/path)',
    ].join('\n\n');
    const container = document.createElement('div');
    container.appendChild(renderSafeMarkdown(text));
    document.body.appendChild(container);

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect((window as unknown as { __mia_xss?: number }).__mia_xss).toBeUndefined();
    expect(container.textContent).toContain('javascript:alert(1)');
  });

  it('renders supported markdown inline styles and safe links only', () => {
    const container = document.createElement('div');
    container.appendChild(
      renderSafeMarkdown(
        'Hello **bold** and *italic* with `code`.\n\n- one\n- two\n\n[site](https://example.com/path) [mail](mailto:a@b.test) [call](tel:+123456)',
      ),
    );
    document.body.appendChild(container);

    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelector('em')?.textContent).toBe('italic');
    expect(container.querySelector('code')?.textContent).toBe('code');
    expect(container.querySelectorAll('li')).toHaveLength(2);
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://example.com/path',
      'mailto:a@b.test',
      'tel:+123456',
    ]);
    for (const link of links) {
      expect(link.getAttribute('rel')).toContain('noopener');
      expect(link.getAttribute('target')).toBe('_blank');
    }
  });

  it('renders malicious history through the widget without executing anything', async () => {
    localStorage.setItem('mia_session:default', 'saved-token');
    const { widget } = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'saved-token',
          sessionId: 'sid-saved',
          lang: 'en',
          activeLead: null,
          quickReplies: [],
        }),
        history: () => ({
          sessionId: 'sid-saved',
          lang: 'en',
          activeLead: null,
          messages: [
            { id: 1, role: 'user', content: '<script>window.__mia_xss = 1</script>', createdAt: '2026-01-01T00:00:00Z' },
            {
              id: 2,
              role: 'assistant',
              content: '<img src=x onerror="window.__mia_xss = 2"> [xss](javascript:alert(1))',
              createdAt: '2026-01-01T00:00:01Z',
            },
          ],
        }),
      }),
    );

    const root = shadow(widget);
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('a[href^="javascript"]')).toBeNull();
    expect((window as unknown as { __mia_xss?: number }).__mia_xss).toBeUndefined();
    expect(root.textContent).toContain('javascript:alert(1)');
  });
});

describe('session bootstrap & history restore', () => {
  it('restores token, history and an active lead card', async () => {
    localStorage.setItem('mia_session:shop', 'saved-token');
    const { widget, calls } = await mount(
      baseHandler({
        session: (body) => ({
          sessionToken: body.sessionToken,
          sessionId: 'sid-restored',
          lang: 'en',
          activeLead: {
            id: 'lead_1',
            status: 'active',
            name: 'Anna',
            phoneNormalized: '+79991234567',
            requestSummary: 'Ceramic mug set',
            preferredTime: 'Saturday',
            comment: null,
          },
          quickReplies: ['Pricing'],
        }),
        history: () => ({
          sessionId: 'sid-restored',
          lang: 'en',
          activeLead: {
            id: 'lead_1',
            status: 'active',
            name: 'Anna',
            phoneNormalized: '+79991234567',
            requestSummary: 'Ceramic mug set',
            preferredTime: 'Saturday',
            comment: null,
          },
          messages: [
            { id: 1, role: 'user', content: 'Hello history', createdAt: '2026-01-01T00:00:00Z' },
            { id: 2, role: 'assistant', content: 'Welcome back', createdAt: '2026-01-01T00:00:01Z' },
          ],
        }),
      }),
      { 'widget-id': 'shop' },
    );

    const sessionCall = calls.find((call) => call.url.endsWith('/api/widget/session'))!;
    expect(JSON.parse(String(sessionCall.init.body))).toMatchObject({ sessionToken: 'saved-token' });
    const historyCall = calls.find((call) => call.url.endsWith('/api/widget/history'))!;
    expect((historyCall.init.headers as Record<string, string>).Authorization).toBe('Bearer saved-token');

    const root = shadow(widget);
    expect(root.textContent).toContain('Hello history');
    expect(root.textContent).toContain('Welcome back');
    const card = root.querySelector('.mia-card');
    expect(card?.textContent).toContain('+79991234567');
    expect(buttons(root, '.mia-card [data-action="cancel-lead"]')).toHaveLength(1);
    expect(localStorage.getItem('mia_session:shop')).toBe('saved-token');
  });

  it('keeps a fresh session when no token is stored', async () => {
    const { widget, calls } = await mount(baseHandler());
    expect(calls.filter((call) => call.url.endsWith('/api/widget/history'))).toHaveLength(0);
    expect(localStorage.getItem('mia_session:default')).toBe('token-1');
    expect(widget.getConfig().widgetId).toBe('default');
  });
});

describe('SSE streaming', () => {
  it('streams tokens, resets the tool preamble and renders citations', async () => {
    const citation = {
      chunkId: 'faq.md#0',
      source: 'faq.md',
      heading: 'Pricing',
      excerpt: 'Volume discounts above ten pieces.',
      score: 1.2,
    };
    const { widget } = await mount(
      baseHandler({
        chat: () =>
          sseResponse([
            { type: 'session', sessionId: 'sid-1', lang: 'en' },
            { type: 'status', status: 'tool_running' },
            { type: 'token', delta: 'Checking the knowledge base…' },
            { type: 'status', status: 'thinking' },
            { type: 'token', delta: 'Final answer' },
            { type: 'citation', citations: [citation] },
            { type: 'done', reply: 'Final answer', lang: 'en', citations: [citation], activeLead: null },
          ]),
      }),
    );

    await widget.sendMessage('Do you have discounts?');

    const root = shadow(widget);
    const assistantBubbles = Array.from(root.querySelectorAll('.mia-msg.mia-assistant .mia-bubble')).map(
      (node) => node.textContent,
    );
    expect(assistantBubbles.join(' ')).toContain('Final answer');
    expect(assistantBubbles.join(' ')).not.toContain('Checking the knowledge base');
    const chips = buttons(root, '.mia-citation');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toBe('Pricing');

    chips[0]?.click();
    expect(root.querySelector('.mia-citation-excerpt')?.textContent).toContain('Volume discounts');
  });

  it('renders an inline error message when the chat endpoint rejects the turn', async () => {
    const { widget } = await mount(
      baseHandler({
        chat: () => jsonResponse({ error: 'banned', message: 'Too many messages.' }, 403),
      }),
    );

    await widget.sendMessage('Hello');
    const root = shadow(widget);
    expect(root.textContent).toContain('Too many messages.');
    expect(buttons(root, '[data-action="retry"]')).toHaveLength(1);
  });
});

describe('quick replies', () => {
  it('renders server quick replies and sends them as messages', async () => {
    const chatBodies: Array<Record<string, unknown>> = [];
    const { widget } = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'token-1',
          sessionId: 'sid-1',
          lang: 'en',
          activeLead: null,
          quickReplies: ['Pricing', 'Book a visit'],
        }),
        chat: (body) => {
          chatBodies.push(body);
          return sseResponse([
            { type: 'token', delta: `Reply to ${String(body.message)}` },
            { type: 'done', reply: `Reply to ${String(body.message)}`, lang: 'en', citations: [], activeLead: null },
          ]);
        },
      }),
    );

    const root = shadow(widget);
    const pills = buttons(root, '.mia-quick button');
    expect(pills.map((pill) => pill.textContent)).toEqual(['Pricing', 'Book a visit']);

    pills[0]?.click();
    await vi.waitFor(() => expect(chatBodies).toHaveLength(1));
    expect(chatBodies[0]?.['message']).toBe('Pricing');
    await vi.waitFor(() => expect(root.textContent).toContain('Reply to Pricing'));
  });
});

describe('typing indicators', () => {
  it('debounces POST /typing while the user types', async () => {
    const { widget, calls } = await mount(baseHandler());
    const input = shadow(widget).querySelector<HTMLTextAreaElement>('.mia-input')!;

    vi.useFakeTimers();
    try {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(500);
      const typingCalls = calls.filter((call) => call.url.endsWith('/api/widget/typing'));
      expect(typingCalls).toHaveLength(1);
      expect(JSON.parse(String(typingCalls[0]?.init.body))).toEqual({ typing: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('interactive lead form & card', () => {
  it('submits the inline form, renders the lead card and cancels it', async () => {
    const actions: Array<Record<string, unknown>> = [];
    let leadStatus: 'active' | 'cancelled' = 'active';
    const lead = () => ({
      id: 'lead_1',
      status: leadStatus,
      name: 'Anna',
      phoneNormalized: '+79991234567',
      requestSummary: 'Ceramic mug set',
      preferredTime: 'Saturday',
      comment: null,
    });

    const { widget } = await mount(
      baseHandler({
        leadAction: (body) => {
          actions.push(body);
          if (body.action === 'cancel_lead') {
            leadStatus = 'cancelled';
            return { ok: true, result: { ok: true }, card: { type: 'lead_summary', lead: lead() }, activeLead: null };
          }
          return {
            ok: true,
            result: { ok: true },
            card: { type: 'lead_summary', lead: lead() },
            activeLead: lead(),
          };
        },
      }),
    );

    const root = shadow(widget);
    buttons(root, '[data-action="open-lead-form"]')[0]?.click();
    const form = root.querySelector<HTMLFormElement>('.mia-lead-form')!;
    expect(form.classList.contains('mia-hidden')).toBe(false);

    root.querySelector<HTMLInputElement>('input[name="name"]')!.value = 'Anna';
    root.querySelector<HTMLInputElement>('input[name="phone"]')!.value = '+7 999 123 45 67';
    root.querySelector<HTMLTextAreaElement>('textarea[name="request_summary"]')!.value = 'Ceramic mug set';
    root.querySelector<HTMLInputElement>('input[name="preferred_time"]')!.value = 'Saturday';
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(root.querySelector('.mia-card')).not.toBeNull());
    expect(actions[0]).toMatchObject({
      action: 'submit_lead',
      name: 'Anna',
      phone: '+7 999 123 45 67',
      request_summary: 'Ceramic mug set',
    });
    expect(root.querySelector('.mia-card')?.textContent).toContain('+79991234567');

    buttons(root, '.mia-card [data-action="cancel-lead"]')[0]?.click();
    await vi.waitFor(() => expect(actions).toHaveLength(2));
    expect(actions[1]?.['action']).toBe('cancel_lead');
    await vi.waitFor(() =>
      expect(root.querySelector('.mia-card .mia-badge')?.textContent).toContain('Cancelled'),
    );
    expect(root.querySelector('.mia-card [data-action="cancel-lead"]')).toBeNull();
  });

  it('shows server validation reasons inline and keeps the form open', async () => {
    const { widget } = await mount(
      baseHandler({
        leadAction: () => ({
          ok: false,
          result: { ok: false, field: 'phone', reason: 'Phone number must not contain letters.' },
          activeLead: null,
        }),
      }),
    );
    const root = shadow(widget);
    buttons(root, '[data-action="open-lead-form"]')[0]?.click();
    const form = root.querySelector<HTMLFormElement>('.mia-lead-form')!;
    root.querySelector<HTMLInputElement>('input[name="name"]')!.value = 'Anna';
    root.querySelector<HTMLInputElement>('input[name="phone"]')!.value = '+7abc1234567';
    root.querySelector<HTMLTextAreaElement>('textarea[name="request_summary"]')!.value = 'Ceramic mug set';
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() =>
      expect(root.querySelector('.mia-form-error')?.textContent).toContain('must not contain letters'),
    );
    expect(form.classList.contains('mia-hidden')).toBe(false);
    expect(root.querySelector('.mia-card')).toBeNull();
  });

  it('opens the escalation mini-form from a card and submits it', async () => {
    const actions: Array<Record<string, unknown>> = [];
    const { widget } = await mount(
      baseHandler({
        chat: () =>
          sseResponse([
            { type: 'card', card: { type: 'escalation_form', reason: 'Needs a human' } },
            { type: 'done', reply: 'Connecting you with a specialist.', lang: 'en', citations: [], activeLead: null },
          ]),
        leadAction: (body) => {
          actions.push(body);
          return { ok: true, result: { ok: true }, activeLead: null };
        },
      }),
    );

    await widget.sendMessage('I need a human');
    const root = shadow(widget);
    const form = root.querySelector<HTMLFormElement>('.mia-escalation-form')!;
    expect(form.classList.contains('mia-hidden')).toBe(false);
    expect(root.querySelector<HTMLTextAreaElement>('textarea[name="reason"]')?.value).toBe('Needs a human');

    root.querySelector<HTMLInputElement>('input[name="contact"]')!.value = '+79991234567';
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(actions).toHaveLength(1));
    expect(actions[0]).toMatchObject({
      action: 'escalate',
      reason: 'Needs a human',
      contact: '+79991234567',
    });
    await vi.waitFor(() => expect(root.textContent).toContain('forwarded'));
    expect(form.classList.contains('mia-hidden')).toBe(true);
  });
});

describe('attributes and public methods', () => {
  it('applies initial attributes and supports open/close/toggle/setConfig/resetSession', async () => {
    const sessionCalls: number[] = [];
    let counter = 0;
    const { widget, calls } = await mount(
      baseHandler({
        session: (body) => {
          sessionCalls.push(++counter);
          return {
            sessionToken: typeof body.sessionToken === 'string' ? body.sessionToken : `token-${counter}`,
            sessionId: `sid-${counter}`,
            lang: typeof body.lang === 'string' ? body.lang : 'en',
            activeLead: null,
            quickReplies: [],
          };
        },
      }),
      {
        'api-url': 'https://api.test',
        'widget-id': 'shop',
        title: 'Support',
        subtitle: 'Ask us',
        'accent-color': '#ff0000',
        theme: 'dark',
        position: 'bottom-left',
        lang: 'ru',
        'quick-replies': '["Pricing","Booking"]',
      },
    );

    const root = shadow(widget);
    expect(root.querySelector('.mia-title')?.textContent).toBe('Support');
    expect(root.querySelector('.mia-subtitle')?.textContent).toBe('Ask us');
    expect(root.querySelector<HTMLTextAreaElement>('.mia-input')?.placeholder).toContain('Введите');
    expect(widget.getAttribute('theme')).toBe('dark');
    expect(widget.getAttribute('position')).toBe('bottom-left');
    expect(widget.style.getPropertyValue('--mia-accent')).toBe('#ff0000');
    expect(buttons(root, '.mia-quick button')).toHaveLength(2);
    expect(calls.find((call) => call.url.endsWith('/api/widget/session'))?.url).toBe(
      'https://api.test/api/widget/session',
    );

    widget.open();
    expect(root.querySelector('.mia-panel')?.classList.contains('mia-open')).toBe(true);
    widget.close();
    expect(root.querySelector('.mia-panel')?.classList.contains('mia-open')).toBe(false);
    widget.toggle();
    expect(root.querySelector('.mia-panel')?.classList.contains('mia-open')).toBe(true);

    widget.setConfig({ accentColor: '#00ff00', title: 'New title' });
    expect(widget.style.getPropertyValue('--mia-accent')).toBe('#00ff00');
    expect(root.querySelector('.mia-title')?.textContent).toBe('New title');
    widget.setConfig({ lang: 'de' });
    expect(root.querySelector<HTMLTextAreaElement>('.mia-input')?.placeholder).toContain('Nachricht');
    expect(root.querySelector('.mia-title')?.textContent).toBe('New title');

    expect(sessionCalls).toHaveLength(1);
    await widget.resetSession();
    expect(sessionCalls.length).toBeGreaterThanOrEqual(2);
    expect(localStorage.getItem('mia_session:shop')).not.toBeNull();
    expect(widget.getConfig().quickReplies).toEqual(['Pricing', 'Booking']);
  });

  it('opens from the `open` attribute and auto-registers the custom element', async () => {
    const { widget } = await mount(baseHandler(), { open: '' });
    expect(shadow(widget).querySelector('.mia-panel')?.classList.contains('mia-open')).toBe(true);
    expect(customElements.get('mia-chat-widget')).toBe(MiaChatWidget);
    registerMiaWidget();
    expect(customElements.get('mia-chat-widget')).toBe(MiaChatWidget);
  });
});
