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

/** Same SSE frames, but each frame is delivered in its own reader chunk. */
function sseChunkedResponse(events: unknown[]): Response {
  const frames = events.map(
    (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
  );
  let index = 0;
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          read: async () => {
            if (index >= frames.length) return { done: true, value: undefined };
            const value = new TextEncoder().encode(frames[index]);
            index += 1;
            return { done: false, value };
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
  bootstrap?: () => unknown;
  transcribe?: (init: RequestInit) => Response | Promise<Response>;
}

function baseHandler(overrides: HandlerOverrides = {}) {
  return (url: string, init: RequestInit): Response => {
    if (url.endsWith('/api/widget/bootstrap')) {
      return jsonResponse(
        overrides.bootstrap?.() ?? { ok: true, voiceEnabled: false, visionEnabled: false },
      );
    }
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
    if (url.endsWith('/api/widget/transcribe')) {
      return (
        overrides.transcribe?.(init) ?? jsonResponse({ ok: true, text: 'voice transcript', lang: 'en' })
      );
    }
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

  it('survives a hostile universal host stylesheet without losing shadow tree or behaviour', async () => {
    const { widget } = await mount(
      baseHandler({
        chat: () =>
          sseResponse([
            { type: 'token', delta: 'Still working under hostile CSS' },
            {
              type: 'done',
              reply: 'Still working under hostile CSS',
              lang: 'en',
              citations: [],
              activeLead: null,
            },
          ]),
      }),
    );

    const hostile = document.createElement('style');
    hostile.textContent = `
      * { display: none !important; color: red !important; }
      .mia-panel { display: none !important; visibility: hidden !important; }
      .mia-bubble, .mia-fab, .mia-input { display: none !important; }
    `;
    document.head.appendChild(hostile);

    const root = shadow(widget);
    // Light-DOM selectors must not match anything inside the shadow tree.
    expect(document.querySelectorAll('.mia-panel')).toHaveLength(0);
    expect(document.querySelectorAll('.mia-bubble, .mia-fab, .mia-input')).toHaveLength(0);
    expect(document.querySelectorAll('mia-chat-widget .mia-panel')).toHaveLength(0);

    // Shadow tree stays structurally intact and keeps its own scoped stylesheet.
    expect(root.querySelector('.mia-panel')).toBeInstanceOf(HTMLElement);
    expect(root.querySelector('.mia-fab')).toBeInstanceOf(HTMLElement);
    expect(root.querySelector<HTMLTextAreaElement>('.mia-input')).toBeInstanceOf(HTMLTextAreaElement);
    expect(root.querySelectorAll('.mia-panel, .mia-fab, .mia-input').length).toBeGreaterThanOrEqual(3);
    const scopedStyle = root.querySelector('style');
    expect(scopedStyle?.textContent).toContain(':host');
    expect(scopedStyle?.textContent).toContain('all: initial');

    // Host CSS is not applied as inline styles and cannot disable the widget's behaviour.
    expect(root.querySelector<HTMLElement>('.mia-panel')?.style.display).toBe('');
    widget.open();
    expect(root.querySelector('.mia-panel')?.classList.contains('mia-open')).toBe(true);
    expect(root.querySelector('.mia-panel')?.getAttribute('aria-hidden')).toBe('false');

    await widget.sendMessage('Are you still there?');
    const bubbles = Array.from(root.querySelectorAll('.mia-msg.mia-assistant .mia-bubble'));
    expect(bubbles.some((bubble) => bubble.textContent?.includes('Still working'))).toBe(true);
    expect(document.querySelectorAll('.mia-bubble')).toHaveLength(0);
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

  it('keeps split-chunk streamed XSS payloads inert until and after the final render', async () => {
    const xssReply = '<img src=x onerror=alert(1)>[click](javascript:alert(1))';
    const { widget } = await mount(
      baseHandler({
        chat: () =>
          sseChunkedResponse([
            { type: 'session', sessionId: 'sid-1', lang: 'en' },
            { type: 'token', delta: '<img src=x on' },
            { type: 'token', delta: 'error=alert(1)>' },
            { type: 'token', delta: '[click](java' },
            { type: 'token', delta: 'script:alert(1))' },
            { type: 'done', reply: xssReply, lang: 'en', citations: [], activeLead: null },
          ]),
      }),
    );

    await widget.sendMessage('Render this hostile stream');

    const root = shadow(widget);
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelectorAll('a')).toHaveLength(0);
    expect(root.querySelectorAll('.mia-bubble [src], .mia-bubble [href]')).toHaveLength(0);
    expect(root.innerHTML).not.toContain('<img');
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(root.textContent).toContain('javascript:alert(1)');
    expect((window as unknown as { __mia_xss?: number }).__mia_xss).toBeUndefined();

    const bubble = root.querySelector('.mia-msg.mia-assistant .mia-bubble');
    expect(bubble?.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(bubble?.textContent).toContain('javascript:alert(1)');
    expect(bubble?.textContent).not.toContain('<script');
    expect(bubble?.querySelector('img, script, a')).toBeNull();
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

  it('restores token, history and active lead across disconnect, outage and reconnect', async () => {
    localStorage.setItem('mia_session:reconnect', 'saved-token');
    const lead = {
      id: 'lead_reconnect',
      status: 'active',
      name: 'Mira',
      phoneNormalized: '+79990001122',
      requestSummary: 'Ceramic tea set',
      preferredTime: 'Friday',
      comment: null,
    };
    const historyPayload = {
      sessionId: 'sid-reconnect',
      lang: 'en',
      activeLead: lead,
      messages: [
        { id: 1, role: 'user', content: 'Hello before disconnect', createdAt: '2026-02-01T10:00:00Z' },
        {
          id: 2,
          role: 'assistant',
          content: 'Welcome back after reconnect',
          createdAt: '2026-02-01T10:00:01Z',
        },
      ],
    };

    let sessionCalls = 0;
    let historyCalls = 0;
    let offline = false;

    const { widget, calls } = await mount(
      baseHandler({
        session: (body) => {
          sessionCalls += 1;
          if (offline) throw new Error('Network is down');
          return {
            sessionToken: typeof body.sessionToken === 'string' ? body.sessionToken : 'fresh-token',
            sessionId: 'sid-reconnect',
            lang: 'en',
            activeLead: lead,
            quickReplies: [],
          };
        },
        history: () => {
          historyCalls += 1;
          return historyPayload;
        },
      }),
      { 'widget-id': 'reconnect' },
    );

    const root = shadow(widget);
    expect(sessionCalls).toBe(1);
    expect(historyCalls).toBe(1);
    expect(localStorage.getItem('mia_session:reconnect')).toBe('saved-token');
    expect(root.textContent).toContain('Hello before disconnect');
    expect(root.querySelector('.mia-card')?.textContent).toContain('+79990001122');

    // Disconnect: cancel any activity but keep the persisted token.
    widget.remove();
    expect(widget.isConnected).toBe(false);

    // Reconnect while the API is unreachable: the widget shows a recoverable error.
    offline = true;
    document.body.appendChild(widget);
    await widget.ready;
    expect(sessionCalls).toBe(2);
    expect(historyCalls).toBe(1);
    expect(root.textContent).toContain('Something went wrong');
    expect(localStorage.getItem('mia_session:reconnect')).toBe('saved-token');

    // Reconnect after the API recovers: same token, history and active lead are restored.
    widget.remove();
    offline = false;
    document.body.appendChild(widget);
    await widget.ready;
    expect(sessionCalls).toBe(3);
    expect(historyCalls).toBe(2);
    expect(localStorage.getItem('mia_session:reconnect')).toBe('saved-token');
    expect(root.textContent).toContain('Hello before disconnect');
    expect(root.textContent).toContain('Welcome back after reconnect');
    expect(root.textContent).not.toContain('Something went wrong');
    expect(root.querySelectorAll('.mia-card')).toHaveLength(1);
    expect(root.querySelector('.mia-card')?.textContent).toContain('+79990001122');
    expect(buttons(root, '.mia-card [data-action="cancel-lead"]')).toHaveLength(1);

    const sessionRequests = calls.filter((call) => call.url.endsWith('/api/widget/session'));
    expect(sessionRequests).toHaveLength(3);
    for (const request of sessionRequests) {
      expect(JSON.parse(String(request.init.body))).toMatchObject({ sessionToken: 'saved-token' });
    }

    const historyRequests = calls.filter((call) => call.url.endsWith('/api/widget/history'));
    expect(historyRequests).toHaveLength(2);
    for (const request of historyRequests) {
      expect((request.init.headers as Record<string, string>).Authorization).toBe(
        'Bearer saved-token',
      );
    }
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

describe('lead time-slot chips (v1.0)', () => {
  it('renders 1-click pills, fills preferred_time and submits the selection', async () => {
    const actions: Array<Record<string, unknown>> = [];
    const { widget } = await mount(
      baseHandler({
        leadAction: (body) => {
          actions.push(body);
          return { ok: true, result: { ok: true }, activeLead: null };
        },
      }),
      { 'time-slots': '["Mon 10:00","Mon 14:00","Tue 09:00"]' },
    );
    const root = shadow(widget);
    expect(widget.getConfig().timeSlots).toEqual(['Mon 10:00', 'Mon 14:00', 'Tue 09:00']);

    buttons(root, '[data-action="open-lead-form"]')[0]?.click();
    expect(root.querySelector('.mia-time-slots')?.classList.contains('mia-hidden')).toBe(false);
    const pills = buttons(root, '.mia-time-slots button[data-action="time-slot"]');
    expect(pills.map((pill) => pill.textContent)).toEqual(['Mon 10:00', 'Mon 14:00', 'Tue 09:00']);

    const field = root.querySelector<HTMLInputElement>('input[name="preferred_time"]')!;
    expect(field.value).toBe('');
    pills[1]!.click();
    expect(field.value).toBe('Mon 14:00');
    expect(pills[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(pills[0]!.getAttribute('aria-pressed')).toBe('false');

    root.querySelector<HTMLInputElement>('input[name="name"]')!.value = 'Anna';
    root.querySelector<HTMLInputElement>('input[name="phone"]')!.value = '+7 999 123 45 67';
    root.querySelector<HTMLTextAreaElement>('textarea[name="request_summary"]')!.value = 'Ceramic mug set';
    root
      .querySelector<HTMLFormElement>('.mia-lead-form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(actions).toHaveLength(1));
    expect(actions[0]).toMatchObject({
      action: 'submit_lead',
      preferred_time: 'Mon 14:00',
      request_summary: 'Ceramic mug set',
    });

    // A successful submit clears the fields and releases the pills.
    await vi.waitFor(() => expect(field.value).toBe(''));
    expect(pills[1]!.getAttribute('aria-pressed')).toBe('false');
  });

  it('toggles the active pill off and accepts comma-separated attributes', async () => {
    const { widget } = await mount(baseHandler(), {
      'time-slots': 'Today 18:00, Tomorrow 09:00 ,, ',
    });
    expect(widget.getConfig().timeSlots).toEqual(['Today 18:00', 'Tomorrow 09:00']);

    const root = shadow(widget);
    buttons(root, '[data-action="open-lead-form"]')[0]?.click();
    const pill = buttons(root, '.mia-time-slots button[data-action="time-slot"]')[0]!;
    const field = root.querySelector<HTMLInputElement>('input[name="preferred_time"]')!;

    pill.click();
    expect(field.value).toBe('Today 18:00');
    expect(pill.getAttribute('aria-pressed')).toBe('true');

    // Clicking the active pill clears the manual field.
    pill.click();
    expect(field.value).toBe('');
    expect(pill.getAttribute('aria-pressed')).toBe('false');
  });

  it('updates pills live via setConfig/attribute and never injects HTML', async () => {
    const { widget } = await mount(baseHandler());
    const root = shadow(widget);
    expect(root.querySelector('.mia-time-slots')?.classList.contains('mia-hidden')).toBe(true);

    widget.setConfig({
      timeSlots: [
        'A',
        '<img src=x onerror="alert(1)">',
        '',
        7 as unknown as string,
        'A',
        'B',
        'C',
        'D',
        'E',
        'F',
        'G',
      ],
    });
    await vi.waitFor(() => expect(buttons(root, '.mia-time-slots button')).toHaveLength(8));
    const xss = buttons(root, '.mia-time-slots button')[1]!;
    expect(xss.textContent).toBe('<img src=x onerror="alert(1)">');
    expect(xss.querySelector('img')).toBeNull();
    expect(root.querySelector('.mia-time-slots img')).toBeNull();
    expect(widget.getConfig().timeSlots).toHaveLength(8);

    widget.setAttribute('time-slots', '["Wed 12:00"]');
    await vi.waitFor(() => expect(widget.getConfig().timeSlots).toEqual(['Wed 12:00']));
    expect(buttons(root, '.mia-time-slots button').map((pill) => pill.textContent)).toEqual([
      'Wed 12:00',
    ]);

    widget.setAttribute('time-slots', '');
    await vi.waitFor(() =>
      expect(root.querySelector('.mia-time-slots')?.classList.contains('mia-hidden')).toBe(true),
    );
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

describe('multimodal widget (vision & voice)', () => {
  const PNG_SIGNATURE = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);

  class FakeMediaRecorder extends EventTarget {
    static instances: FakeMediaRecorder[] = [];
    static isTypeSupported(type: string): boolean {
      return type === 'audio/webm;codecs=opus' || type === 'audio/webm';
    }

    state: 'inactive' | 'recording' = 'inactive';
    mimeType: string;

    constructor(
      readonly stream: MediaStream,
      options?: { mimeType?: string },
    ) {
      super();
      this.mimeType = options?.mimeType ?? 'audio/webm';
      FakeMediaRecorder.instances.push(this);
    }

    start(): void {
      this.state = 'recording';
    }

    stop(): void {
      this.state = 'inactive';
      const dataEvent = new Event('dataavailable') as Event & { data: Blob };
      dataEvent.data = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01])], {
        type: this.mimeType,
      });
      this.dispatchEvent(dataEvent);
      this.dispatchEvent(new Event('stop'));
    }
  }

  function installMicrophone(): { stopTrack: ReturnType<typeof vi.fn>; getUserMedia: ReturnType<typeof vi.fn> } {
    const stopTrack = vi.fn();
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }) as unknown as MediaStream);
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    return { stopTrack, getUserMedia };
  }

  function pickFile(input: HTMLInputElement, file: File): void {
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new Event('change'));
  }

  function imageButton(root: ShadowRoot): HTMLButtonElement {
    const button = root.querySelector<HTMLButtonElement>('.mia-tool.mia-image');
    if (!button) throw new Error('Image button missing');
    return button;
  }

  function voiceButton(root: ShadowRoot): HTMLButtonElement {
    const button = root.querySelector<HTMLButtonElement>('.mia-tool.mia-voice');
    if (!button) throw new Error('Voice button missing');
    return button;
  }

  afterEach(() => {
    FakeMediaRecorder.instances = [];
    delete (globalThis.navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
  });

  it('shows the camera button only when the server reports vision support', async () => {
    const disabled = await mount(baseHandler());
    expect(imageButton(shadow(disabled.widget)).classList.contains('mia-hidden')).toBe(true);

    const enabled = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'token-v',
          sessionId: 'sid-v',
          lang: 'en',
          activeLead: null,
          quickReplies: [],
          visionEnabled: true,
          voiceEnabled: false,
        }),
        bootstrap: () => ({ ok: true, visionEnabled: true, voiceEnabled: false }),
      }),
    );
    expect(imageButton(shadow(enabled.widget)).classList.contains('mia-hidden')).toBe(false);
    expect(voiceButton(shadow(enabled.widget)).classList.contains('mia-hidden')).toBe(true);
  });

  it('falls back to session flags when the bootstrap capability probe fails', async () => {
    const { widget } = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'token-v',
          sessionId: 'sid-v',
          lang: 'en',
          activeLead: null,
          quickReplies: [],
          visionEnabled: true,
        }),
        bootstrap: () => {
          throw new Error('bootstrap down');
        },
      }),
    );

    expect(imageButton(shadow(widget)).classList.contains('mia-hidden')).toBe(false);
  });

  it('lets the vision/voice attributes override live server capabilities', async () => {
    const { widget } = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'token-v',
          sessionId: 'sid-v',
          lang: 'en',
          activeLead: null,
          quickReplies: [],
          visionEnabled: true,
          voiceEnabled: true,
        }),
      }),
      { vision: 'false', voice: 'false' },
    );

    const root = shadow(widget);
    expect(imageButton(root).classList.contains('mia-hidden')).toBe(true);
    expect(voiceButton(root).classList.contains('mia-hidden')).toBe(true);

    widget.setConfig({ vision: true, voice: true });
    expect(imageButton(root).classList.contains('mia-hidden')).toBe(false);
    expect(voiceButton(root).classList.contains('mia-hidden')).toBe(false);
  });

  it('rejects SVG and oversized images before attaching anything', async () => {
    const { widget, calls } = await mount(
      baseHandler({ bootstrap: () => ({ ok: true, visionEnabled: true, voiceEnabled: false }) }),
    );
    const root = shadow(widget);
    const fileInput = root.querySelector<HTMLInputElement>('.mia-file');
    if (!fileInput) throw new Error('File input missing');

    pickFile(fileInput, new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'x.svg', { type: 'image/svg+xml' }));
    await vi.waitFor(() => {
      expect(root.textContent).toContain('Only PNG, JPEG, WebP or GIF images are supported.');
    });
    expect(root.querySelector('.mia-attachment')).toBeNull();
    expect(root.querySelector('.mia-attachments')?.classList.contains('mia-hidden')).toBe(true);

    pickFile(
      fileInput,
      new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' }),
    );
    await vi.waitFor(() => {
      expect(root.textContent).toContain('The image is too large (maximum 4 MB).');
    });
    expect(root.querySelector('.mia-attachment')).toBeNull();
    expect(calls.some((call) => call.url.endsWith('/api/widget/chat'))).toBe(false);
  });

  it('previews a valid PNG safely, allows removal and sends an image-only turn', async () => {
    const { widget, calls } = await mount(
      baseHandler({
        bootstrap: () => ({ ok: true, visionEnabled: true, voiceEnabled: false }),
        chat: (body) => {
          const attachments = body.attachments as Array<Record<string, unknown>> | undefined;
          expect(body.message).toBe('');
          expect(attachments).toHaveLength(1);
          return sseResponse([
            { type: 'session', sessionId: 'sid-1', lang: 'en' },
            { type: 'done', reply: 'Nice photo', lang: 'en', citations: [], activeLead: null },
          ]);
        },
      }),
    );
    const root = shadow(widget);
    const fileInput = root.querySelector<HTMLInputElement>('.mia-file');
    const sendButton = root.querySelector<HTMLButtonElement>('.mia-send');
    if (!fileInput || !sendButton) throw new Error('Composer nodes missing');

    // Sending with an empty composer does nothing (no text, no image).
    sendButton.click();
    await Promise.resolve();
    expect(calls.some((call) => call.url.endsWith('/api/widget/chat'))).toBe(false);

    pickFile(fileInput, new File([PNG_SIGNATURE], '<img src=x onerror=alert(1)>.png', { type: 'image/png' }));
    await vi.waitFor(() => {
      expect(root.querySelector('.mia-attachment img')).not.toBeNull();
    });

    const preview = root.querySelector<HTMLImageElement>('.mia-attachment img');
    expect(preview?.getAttribute('src')).toMatch(/^data:image\/png;base64,/u);
    expect(preview?.getAttribute('onerror')).toBeNull();
    const fileName = root.querySelector('.mia-attachment-name');
    expect(fileName?.textContent).toBe('<img src=x onerror=alert(1)>.png');
    expect(fileName?.querySelector('img')).toBeNull();

    // Remove works and restores the hidden bar.
    root.querySelector<HTMLButtonElement>('.mia-attachment button[data-action="remove-image"]')?.click();
    expect(root.querySelector('.mia-attachment')).toBeNull();

    pickFile(fileInput, new File([PNG_SIGNATURE], 'photo.png', { type: 'image/png' }));
    await vi.waitFor(() => {
      expect(root.querySelector('.mia-attachment img')).not.toBeNull();
    });
    sendButton.click();

    await vi.waitFor(() => {
      expect(calls.some((call) => call.url.endsWith('/api/widget/chat'))).toBe(true);
    });
    const chatCall = calls.find((call) => call.url.endsWith('/api/widget/chat'));
    const body = JSON.parse(String(chatCall?.init.body)) as {
      message: string;
      attachments: Array<{ kind: string; mimeType: string; dataUrl: string }>;
    };
    expect(body.message).toBe('');
    expect(body.attachments).toHaveLength(1);
    expect(body.attachments[0]?.kind).toBe('image');
    expect(body.attachments[0]?.mimeType).toBe('image/png');
    expect(body.attachments[0]?.dataUrl).toBe(
      `data:image/png;base64,${Buffer.from(PNG_SIGNATURE).toString('base64')}`,
    );
    expect(root.querySelector('.mia-msg.mia-user img.mia-bubble-image')).not.toBeNull();
    expect(root.querySelector('.mia-attachment')).toBeNull();
  });

  it('drops forged attachments (wrong kind, non-raster MIME, mismatched data URL) from the public API', async () => {
    const { widget, calls } = await mount(
      baseHandler({ bootstrap: () => ({ ok: true, visionEnabled: true, voiceEnabled: false }) }),
    );

    await widget.sendMessage('Look at this', [
      { kind: 'image', mimeType: 'image/svg+xml', dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' },
      { kind: 'file', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
      { kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/jpeg;base64,AAAA' },
      { kind: 'image', mimeType: 'image/png', dataUrl: 'javascript:alert(1)' },
    ] as never);

    const chatCall = calls.find((call) => call.url.endsWith('/api/widget/chat'));
    const body = JSON.parse(String(chatCall?.init.body)) as Record<string, unknown>;
    expect(body.message).toBe('Look at this');
    expect(body.attachments).toBeUndefined();
  });

  it('records audio, uploads it with X-MIA-Session-Token and sends the transcript', async () => {
    const { stopTrack, getUserMedia } = installMicrophone();
    let transcribeInit: RequestInit | null = null;
    const { widget, calls } = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'token-voice',
          sessionId: 'sid-voice',
          lang: 'ru',
          activeLead: null,
          quickReplies: [],
          voiceEnabled: true,
        }),
        bootstrap: () => ({ ok: true, voiceEnabled: true, visionEnabled: false }),
        transcribe: (init) => {
          transcribeInit = init;
          return jsonResponse({ ok: true, text: 'Нужна консультация', lang: 'ru' });
        },
        chat: (body) => {
          expect(body.message).toBe('Нужна консультация');
          return sseResponse([
            { type: 'session', sessionId: 'sid-voice', lang: 'ru' },
            { type: 'done', reply: 'Конечно', lang: 'ru', citations: [], activeLead: null },
          ]);
        },
      }),
    );
    const root = shadow(widget);
    const mic = voiceButton(root);
    expect(mic.classList.contains('mia-hidden')).toBe(false);

    mic.click();
    await vi.waitFor(() => {
      expect(mic.getAttribute('aria-pressed')).toBe('true');
    });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    expect(FakeMediaRecorder.instances[0]?.state).toBe('recording');

    mic.click();
    await vi.waitFor(() => {
      expect(calls.some((call) => call.url.endsWith('/api/widget/transcribe'))).toBe(true);
    });

    const headers = new Headers(transcribeInit?.headers as HeadersInit);
    expect(headers.get('X-MIA-Session-Token')).toBe('token-voice');
    expect(headers.has('Content-Type')).toBe(false);
    const form = transcribeInit?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.has('audio')).toBe(true);
    expect(mic.getAttribute('aria-pressed')).toBe('false');
    expect(stopTrack).toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(calls.some((call) => call.url.endsWith('/api/widget/chat'))).toBe(true);
    });
    const chatCall = calls.find((call) => call.url.endsWith('/api/widget/chat'));
    const chatBody = JSON.parse(String(chatCall?.init.body)) as Record<string, unknown>;
    expect(chatBody.message).toBe('Нужна консультация');
    expect(root.querySelector<HTMLTextAreaElement>('.mia-input')?.value).toBe('');
  });

  it('shows the server STT error and never auto-sends on transcription failure', async () => {
    installMicrophone();
    const { widget, calls } = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'token-voice',
          sessionId: 'sid-voice',
          lang: 'en',
          activeLead: null,
          quickReplies: [],
          voiceEnabled: true,
        }),
        bootstrap: () => ({ ok: true, voiceEnabled: true, visionEnabled: false }),
        transcribe: () =>
          jsonResponse({ ok: false, error: 'STT provider rejected the API key' }, 502),
      }),
    );
    const root = shadow(widget);
    const mic = voiceButton(root);

    mic.click();
    await vi.waitFor(() => {
      expect(mic.getAttribute('aria-pressed')).toBe('true');
    });
    mic.click();

    await vi.waitFor(() => {
      expect(root.textContent).toContain('STT provider rejected the API key');
    });
    expect(calls.some((call) => call.url.endsWith('/api/widget/chat'))).toBe(false);
    expect(root.querySelector<HTMLTextAreaElement>('.mia-input')?.value).toBe('');
  });

  it('never opens the microphone when voice is disabled', async () => {
    const { getUserMedia } = installMicrophone();
    const { widget } = await mount(baseHandler());

    const mic = voiceButton(shadow(widget));
    expect(mic.classList.contains('mia-hidden')).toBe(true);
    mic.click();
    await Promise.resolve();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });

  it('auto-stops a forgotten recording after the 60s safety cap', async () => {
    installMicrophone();
    const { widget, calls } = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'token-voice',
          sessionId: 'sid-voice',
          lang: 'en',
          activeLead: null,
          quickReplies: [],
          voiceEnabled: true,
        }),
        bootstrap: () => ({ ok: true, voiceEnabled: true, visionEnabled: false }),
      }),
    );
    const root = shadow(widget);
    const mic = voiceButton(root);

    vi.useFakeTimers();
    try {
      mic.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(mic.getAttribute('aria-pressed')).toBe('true');

      vi.advanceTimersByTime(60_000);
      await vi.advanceTimersByTimeAsync(0);

      expect(FakeMediaRecorder.instances[0]?.state).toBe('inactive');
      expect(mic.getAttribute('aria-pressed')).toBe('false');
      expect(calls.some((call) => call.url.endsWith('/api/widget/transcribe'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the microphone and discards audio when the widget is disconnected', async () => {
    const { stopTrack } = installMicrophone();
    const { widget, calls } = await mount(
      baseHandler({
        session: () => ({
          sessionToken: 'token-voice',
          sessionId: 'sid-voice',
          lang: 'en',
          activeLead: null,
          quickReplies: [],
          voiceEnabled: true,
        }),
        bootstrap: () => ({ ok: true, voiceEnabled: true, visionEnabled: false }),
      }),
    );
    const mic = voiceButton(shadow(widget));

    mic.click();
    await vi.waitFor(() => {
      expect(mic.getAttribute('aria-pressed')).toBe('true');
    });
    widget.remove();
    await Promise.resolve();

    expect(FakeMediaRecorder.instances[0]?.state).toBe('inactive');
    expect(stopTrack).toHaveBeenCalled();
    expect(calls.some((call) => call.url.endsWith('/api/widget/transcribe'))).toBe(false);
  });
});
