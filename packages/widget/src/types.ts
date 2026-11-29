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

export interface WidgetMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations?: WidgetCitationItem[];
  streaming?: boolean;
  createdAt: string;
}
