export type WidgetTheme = 'light' | 'dark' | 'auto';
export type WidgetPosition = 'bottom-right' | 'bottom-left';

export interface MiaWidgetConfig {
  apiUrl: string;
  widgetId: string;
  title: string;
  subtitle: string;
  accentColor: string;
  theme: WidgetTheme;
  position: WidgetPosition;
  lang: string;
  quickReplies: string[];
  timeSlots?: string[];
  open: boolean;
  /**
   * `true`/`false` force the image attach button on/off; `undefined` (default) follows the
   * live `visionEnabled` flag reported by `/api/widget/bootstrap`.
   */
  vision?: boolean;
  /** Same override semantics as `vision`, but for the microphone button. */
  voice?: boolean;
}

export interface WidgetCitationItem {
  chunkId: string;
  source: string;
  heading: string;
  excerpt: string;
  score: number;
}

export interface WidgetLeadSummary {
  id: string;
  status: 'active' | 'cancelled' | 'escalated';
  name: string;
  phoneNormalized: string;
  requestSummary: string;
  preferredTime: string | null;
  comment: string | null;
}

/** Client-side image picked by the user; `dataUrl` is a validated base64 data URL. */
export interface WidgetImageAttachment {
  kind: 'image';
  mimeType: string;
  dataUrl: string;
  name?: string;
  sizeBytes?: number;
}

export interface WidgetMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations?: WidgetCitationItem[];
  streaming?: boolean;
  createdAt: string;
  /** Local preview of an image the user sent with this message. */
  image?: WidgetImageAttachment;
}
