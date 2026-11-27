import { describe, expect, it } from 'vitest';
import {
  LANGUAGE_DISPLAY_NAMES,
  SUPPORTED_LANGUAGES,
  TRANSLATIONS,
  TRANSLATION_KEYS,
  detectLanguage,
  isSupportedLanguage,
  normalizeLanguageTag,
  resolveLanguage,
  t,
} from '../src/index.js';

describe('detectLanguage', () => {
  it.each([
    ['en', 'Hello, I would like to book an appointment please'],
    ['ru', 'Здравствуйте, можно записаться на маникюр?'],
    ['uk', 'Вітаю, чи можна записатися на манікюр?'],
    ['es', 'Hola, quiero reservar una cita para mañana por favor'],
    ['de', 'Hallo, ich möchte einen Termin buchen'],
    ['fr', 'Bonjour, je voudrais réserver un rendez-vous'],
    ['pt', 'Olá, quero agendar um horário, por favor'],
    ['pl', 'Cześć, chcę zamówić usługę na jutro'],
    ['tr', 'Merhaba, bir randevu almak istiyorum'],
    ['it', 'Ciao, ho bisogno di prenotare un appuntamento'],
    ['ar', 'مرحبا، أريد حجز موعد'],
    ['zh', '你好，我想预约一个时间'],
    ['ko', '안녕하세요, 예약하고 싶습니다'],
    ['ja', 'こんにちは、予約したいです'],
  ])('detects %s from a natural sentence', (expected, text) => {
    expect(detectLanguage(text, 'en')).toBe(expected);
  });

  it('keeps the fallback for short, numeric or punctuation-only input', () => {
    expect(detectLanguage('12345', 'ru')).toBe('ru');
    expect(detectLanguage('ok', 'de')).toBe('de');
    expect(detectLanguage('???', 'es')).toBe('es');
    expect(detectLanguage('   ', 'fr')).toBe('fr');
    expect(detectLanguage('', 'it')).toBe('it');
    expect(detectLanguage('🙂🙂', 'pt')).toBe('pt');
  });

  it('defaults to English when no fallback is provided', () => {
    expect(detectLanguage('12345')).toBe('en');
    expect(detectLanguage('ok')).toBe('en');
  });

  it('preserves an unsupported fallback for no-signal input', () => {
    expect(detectLanguage('12345', 'sv')).toBe('sv');
    expect(detectLanguage('', 'xx-YY')).toBe('xx-yy');
  });

  it('uses unique diacritics even for a single word', () => {
    expect(detectLanguage('Grüße', 'en')).toBe('de');
    expect(detectLanguage('¿Cuánto?', 'en')).toBe('es');
    expect(detectLanguage('ça', 'en')).toBe('en');
  });

  it('handles mixed Latin/Cyrillic messages by dominant script', () => {
    expect(detectLanguage('Привет, хочу iPhone заказать', 'en')).toBe('ru');
  });

  it('never returns a language outside the supported list', () => {
    const samples = [
      'hello there',
      'привет',
      'こんにちは',
      '안녕',
      'مرحبا',
      '你好',
      'ciao',
      'hola',
      'cześć',
      'merhaba',
      'bonjour',
      'hallo',
      'olá',
      'вітаю',
      '123',
    ];
    for (const sample of samples) {
      expect(SUPPORTED_LANGUAGES).toContain(detectLanguage(sample));
    }
  });
});

describe('language tags', () => {
  it('normalises browser/HTTP tags to a primary subtag', () => {
    expect(normalizeLanguageTag('ru-RU')).toBe('ru');
    expect(normalizeLanguageTag('en-US')).toBe('en');
    expect(normalizeLanguageTag('EN_us')).toBe('en');
    expect(normalizeLanguageTag('zh-Hans-CN')).toBe('zh');
    expect(normalizeLanguageTag('  pt-BR  ')).toBe('pt');
    expect(normalizeLanguageTag('de')).toBe('de');
  });

  it('returns null for unsupported or empty tags', () => {
    expect(normalizeLanguageTag('sv-SE')).toBeNull();
    expect(normalizeLanguageTag('')).toBeNull();
    expect(normalizeLanguageTag('   ')).toBeNull();
    expect(normalizeLanguageTag(null)).toBeNull();
    expect(normalizeLanguageTag(undefined)).toBeNull();
  });

  it('resolves a fallback chain', () => {
    expect(resolveLanguage('de-DE', 'en')).toBe('de');
    expect(resolveLanguage('xx-YY', 'ru')).toBe('ru');
    expect(resolveLanguage(null, 'uk')).toBe('uk');
    expect(resolveLanguage(undefined)).toBe('en');
  });

  it('guards supported languages', () => {
    expect(isSupportedLanguage('ja')).toBe(true);
    expect(isSupportedLanguage('ja-JP')).toBe(false);
    expect(isSupportedLanguage(42)).toBe(false);
  });
});

describe('translations', () => {
  it('contains every key for all 14 languages, with display names', () => {
    expect(SUPPORTED_LANGUAGES).toHaveLength(14);
    for (const language of SUPPORTED_LANGUAGES) {
      expect(LANGUAGE_DISPLAY_NAMES[language]).toBeTruthy();
      for (const key of TRANSLATION_KEYS) {
        expect(TRANSLATIONS[language][key]).toBeTruthy();
      }
    }
  });

  it('translates and interpolates variables', () => {
    expect(t('en', 'widget.send')).toBe('Send');
    expect(t('ru', 'widget.send')).toBe('Отправить');
    expect(t('es', 'system.greeting', { name: 'Mia' })).toContain('Mia');
    expect(t('ru', 'validation.phone_too_short', { min: 10 })).toContain('10');
    expect(t('de', 'validation.phone_too_short', { min: 10 })).not.toContain('{min}');
    expect(t('ja', 'system.banned', { minutes: 5 })).toContain('5');
  });

  it('normalises language tags before lookup', () => {
    expect(t('ru-RU', 'widget.send')).toBe('Отправить');
    expect(t('pt-BR', 'widget.close')).toBe('Fechar');
    expect(t('zh-Hans-CN', 'widget.send')).toBe('发送');
  });

  it('falls back to English for unsupported languages or empty input', () => {
    expect(t('sv', 'widget.send')).toBe('Send');
    expect(t(null, 'widget.send')).toBe('Send');
    expect(t(undefined, 'widget.send')).toBe('Send');
    expect(t('xx-YY', 'system.error')).toBe(TRANSLATIONS.en['system.error']);
  });

  it('keeps unknown placeholders visible instead of printing "undefined"', () => {
    const template = t('en', 'system.banned');
    expect(template).toContain('{minutes}');
    expect(template).not.toContain('undefined');
  });

  it('provides distinct system, validation, notification and widget strings', () => {
    expect(t('ru', 'notify.lead_created', { name: 'Анна', phone: '+79990000000', summary: 'Маникюр' })).toContain(
      'Анна',
    );
    expect(t('es', 'validation.name_too_short', { min: 2 })).toContain('2');
    expect(t('it', 'widget.escalate')).toBe('Parla con una persona');
    expect(t('ar', 'widget.title')).toBe('تحدث معنا');
    expect(t('ko', 'widget.placeholder')).toContain('메시지');
  });

  it('never returns an empty string for a known key', () => {
    for (const language of SUPPORTED_LANGUAGES) {
      for (const key of TRANSLATION_KEYS) {
        expect(t(language, key).length).toBeGreaterThan(0);
      }
    }
  });
});
