/** Public surface of `@mia/widget` (the IIFE bundle exposes the same globals). */

export * from './types.js';
export { MiaChatWidget } from './mia-widget.js';
export { renderSafeMarkdown } from './markdown.js';
export {
  WIDGET_LANGUAGES,
  DEFAULT_WIDGET_LABELS,
  getWidgetLabels,
  normalizeWidgetLanguage,
} from './i18n.js';
export type { MiaWidgetLabels, WidgetLanguage } from './i18n.js';

import { MiaChatWidget } from './mia-widget.js';

/** Registers `<mia-chat-widget>` once; safe in SSR/Node where `customElements` is absent. */
export function registerMiaWidget(): void {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get('mia-chat-widget')) {
    customElements.define('mia-chat-widget', MiaChatWidget);
  }
}

if (typeof window !== 'undefined' && typeof customElements !== 'undefined') {
  registerMiaWidget();
}
