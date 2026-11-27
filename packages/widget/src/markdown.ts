/**
 * XSS-safe Markdown → DocumentFragment renderer.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: assistant replies were injected with `innerHTML`, so model output (or a malicious
 *    knowledge file) could execute `<script>` / `onerror` payloads in the host page.
 * 2. Integration: every assistant bubble and restored history item goes through this renderer inside
 *    the widget's Shadow DOM.
 * 3. Weaknesses: `innerHTML` sink, unvalidated link schemes (`javascript:`), and ad-hoc regex that
 *    could be bypassed with nested HTML.
 * 4. Design: build DOM nodes only (`createElement`, `textContent`), support paragraphs, `<br>`,
 *    bullet lists, `**bold**`, `*italic*`, `` `code` `` and `[label](url)`; allow only
 *    `http:`, `https:`, `mailto:` and `tel:` links; blocked schemes become plain text.
 * 5. Extras: no HTML parsing at all, safe `rel` attributes, and deterministic text nodes that tests
 *    can assert on without a headless browser.
 */

const INLINE_PATTERN = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]\n]*\]\([^)\n]+\))/gu;
const LINK_PATTERN = /^\[([^\]]*)\]\(([^)]*)\)$/u;
const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

function createText(value: string): Text {
  return document.createTextNode(value);
}

function appendText(parent: Node, value: string): void {
  if (value !== '') parent.appendChild(createText(value));
}

function safeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^(?:https?|mailto|tel):/iu.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return SAFE_PROTOCOLS.has(url.protocol.toLowerCase()) ? url.toString() : null;
  } catch {
    return null;
  }
}

function appendInlineToken(parent: Node, token: string): void {
  if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
    const strong = document.createElement('strong');
    strong.textContent = token.slice(2, -2);
    parent.appendChild(strong);
    return;
  }
  if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
    const code = document.createElement('code');
    code.textContent = token.slice(1, -1);
    parent.appendChild(code);
    return;
  }
  if (token.startsWith('*') && token.endsWith('*') && token.length >= 2) {
    const em = document.createElement('em');
    em.textContent = token.slice(1, -1);
    parent.appendChild(em);
    return;
  }
  if (token.startsWith('[')) {
    const link = LINK_PATTERN.exec(token);
    if (link) {
      const label = link[1] ?? '';
      const href = safeUrl(link[2] ?? '');
      if (href !== null) {
        const anchor = document.createElement('a');
        anchor.textContent = label !== '' ? label : href;
        anchor.setAttribute('href', href);
        anchor.setAttribute('target', '_blank');
        anchor.setAttribute('rel', 'noopener noreferrer nofollow');
        anchor.className = 'mia-link';
        parent.appendChild(anchor);
        return;
      }
      // Blocked scheme: render as inert text, never as a clickable node.
      appendText(parent, label !== '' ? `${label} (${link[2] ?? ''})` : (link[2] ?? ''));
      return;
    }
  }
  appendText(parent, token);
}

function appendInline(parent: Node, line: string): void {
  INLINE_PATTERN.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_PATTERN.exec(line)) !== null) {
    appendText(parent, line.slice(lastIndex, match.index));
    appendInlineToken(parent, match[0]);
    lastIndex = match.index + match[0].length;
  }
  appendText(parent, line.slice(lastIndex));
}

export function renderSafeMarkdown(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const source = typeof text === 'string' ? text.replace(/\r\n?/gu, '\n') : '';
  if (source.trim() === '') return fragment;

  let paragraph: string[] = [];
  let list: HTMLUListElement | null = null;

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    const p = document.createElement('p');
    paragraph.forEach((line, index) => {
      if (index > 0) p.appendChild(document.createElement('br'));
      appendInline(p, line);
    });
    fragment.appendChild(p);
    paragraph = [];
  };

  const flushList = (): void => {
    list = null;
  };

  for (const line of source.split('\n')) {
    const listItem = /^\s*[-*]\s+(.+)$/u.exec(line);
    if (listItem) {
      flushParagraph();
      if (list === null) {
        list = document.createElement('ul');
        fragment.appendChild(list);
      }
      const li = document.createElement('li');
      appendInline(li, listItem[1] ?? '');
      list.appendChild(li);
      continue;
    }

    if (line.trim() === '') {
      flushParagraph();
      flushList();
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  flushParagraph();
  return fragment;
}
