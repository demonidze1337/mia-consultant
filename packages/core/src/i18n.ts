/**
 * Language detection + translations for MIA Consultant.
 *
 * Deep-dive (MASTER_PROMPT §0):
 * 1. Reference: every message was `if (lang === 'ru') ... else ...`, so Spanish/German/Arabic
 *    clients got English (or broken Russian) replies and UI labels were hardcoded.
 * 2. Integration: channels pass a `langHint`; the engine mirrors the detected language; validation
 *    issues, lead notifications and widget labels all resolve through `t()`.
 * 3. Weaknesses: binary ru/en branching, no script awareness, no short-text fallback, no way to
 *    add a language without touching logic.
 * 4. Design: script detection (Cyrillic vs Latin vs Arabic/Han/Kana/Hangul) first, then a
 *    weighted stopword + diacritic heuristic for Latin languages, with an explicit signal
 *    threshold so `"12345"` / `"ok"` keep the caller-provided fallback instead of guessing.
 *    Translations are a plain data table keyed by stable message ids (English fallback last).
 * 5. Extras: `normalizeLanguageTag` accepts browser tags (`ru-RU`, `zh-Hans-CN`), interpolation is
 *    safe for arbitrary variables, and the dictionary is extensible without touching detection.
 */

import type { SupportedLanguage } from './contracts.js';

export const SUPPORTED_LANGUAGES = [
  'en',
  'ru',
  'es',
  'de',
  'fr',
  'pt',
  'uk',
  'pl',
  'tr',
  'it',
  'ar',
  'zh',
  'ko',
  'ja',
] as const;

export type BuiltInLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const DEFAULT_LANGUAGE: BuiltInLanguage = 'en';

export const LANGUAGE_DISPLAY_NAMES: Record<BuiltInLanguage, string> = {
  en: 'English',
  ru: 'Русский',
  es: 'Español',
  de: 'Deutsch',
  fr: 'Français',
  pt: 'Português',
  uk: 'Українська',
  pl: 'Polski',
  tr: 'Türkçe',
  it: 'Italiano',
  ar: 'العربية',
  zh: '中文',
  ko: '한국어',
  ja: '日本語',
};

export const TRANSLATION_KEYS = [
  'system.greeting',
  'system.fallback',
  'system.error',
  'system.rate_limited',
  'system.daily_limit',
  'system.banned',
  'system.thinking',
  'system.handoff',
  'system.lead_created',
  'system.lead_cancelled',
  'system.lead_active',
  'system.no_active_lead',
  'system.escalation_created',
  'system.voice_disabled',
  'system.voice_empty',
  'validation.name_required',
  'validation.name_too_short',
  'validation.name_invalid',
  'validation.phone_required',
  'validation.phone_letters',
  'validation.phone_invalid_chars',
  'validation.phone_too_short',
  'validation.phone_too_long',
  'validation.phone_repeated',
  'validation.request_required',
  'validation.request_too_short',
  'validation.request_too_long',
  'validation.request_invalid',
  'validation.preferred_time_too_long',
  'validation.comment_too_long',
  'notify.lead_created',
  'notify.lead_cancelled',
  'notify.escalation',
  'widget.title',
  'widget.subtitle',
  'widget.placeholder',
  'widget.send',
  'widget.close',
  'widget.typing',
  'widget.lead_confirmed',
  'widget.lead_cancelled',
  'widget.escalate',
  'widget.quick_replies',
  'widget.powered_by',
  'widget.error',
  'widget.retry',
] as const;

export type TranslationKey = (typeof TRANSLATION_KEYS)[number];

/** Voice-channel strings live in a separate localized overlay so every base dictionary stays lean. */
export type VoiceTranslationKey = 'system.voice_disabled' | 'system.voice_empty';

export type TranslationDictionary = Record<Exclude<TranslationKey, VoiceTranslationKey>, string> &
  Partial<Record<VoiceTranslationKey, string>>;

const EN: TranslationDictionary = {
  'system.greeting': "Hello! I'm {name}. How can I help you today?",
  'system.fallback': "Sorry, I didn't catch that. Could you rephrase your question?",
  'system.error': 'Something went wrong on our side. Please try again in a moment.',
  'system.rate_limited': 'You are sending messages too quickly. Please wait a few seconds.',
  'system.daily_limit': "You have reached today's message limit. Please come back tomorrow.",
  'system.banned': 'Too many messages. Please try again in {minutes} minutes.',
  'system.thinking': 'Thinking…',
  'system.handoff': "I'm connecting you with a human specialist. Please leave your contact details.",
  'system.lead_created': 'Thank you! Your request has been submitted. We will contact you shortly.',
  'system.lead_cancelled': 'Your request has been cancelled. You can create a new one at any time.',
  'system.lead_active': 'You already have an active request: {summary}.',
  'system.no_active_lead': 'You have no active request right now.',
  'system.escalation_created': 'Your request has been forwarded to a human specialist.',
  'validation.name_required': 'Please tell me your name.',
  'validation.name_too_short': 'Name must be at least {min} characters.',
  'validation.name_invalid': 'Please provide a real name.',
  'validation.phone_required': 'Please provide a phone number.',
  'validation.phone_letters': 'Phone number must not contain letters.',
  'validation.phone_invalid_chars': 'Please use digits, spaces, +, -, ( ) only.',
  'validation.phone_too_short': 'Phone number must contain at least {min} digits.',
  'validation.phone_too_long': 'Phone number must contain at most {max} digits.',
  'validation.phone_repeated': 'That phone number looks invalid. Please check it.',
  'validation.request_required': 'Please describe what you need.',
  'validation.request_too_short': 'Please describe your request in at least {min} characters.',
  'validation.request_too_long': 'Your request is too long. Please shorten it.',
  'validation.request_invalid': 'Please describe your request in words.',
  'validation.preferred_time_too_long': 'Preferred time is too long.',
  'validation.comment_too_long': 'Comment is too long.',
  'notify.lead_created': 'New lead: {name} ({phone})\nRequest: {summary}',
  'notify.lead_cancelled': 'Lead cancelled: {name} ({phone})',
  'notify.escalation': 'Escalation: {reason}\nContact: {contact}',
  'widget.title': 'Chat with us',
  'widget.subtitle': 'We usually reply within a few minutes',
  'widget.placeholder': 'Type your message…',
  'widget.send': 'Send',
  'widget.close': 'Close',
  'widget.typing': 'Typing…',
  'widget.lead_confirmed': 'Request submitted',
  'widget.lead_cancelled': 'Request cancelled',
  'widget.escalate': 'Talk to a human',
  'widget.quick_replies': 'Quick replies',
  'widget.powered_by': 'Powered by MIA Consultant',
  'widget.error': 'Message failed to send',
  'widget.retry': 'Retry',
};

const RU: TranslationDictionary = {
  'system.greeting': 'Здравствуйте! Я {name}. Чем могу помочь?',
  'system.fallback': 'Извините, я не совсем поняла. Не могли бы вы переформулировать вопрос?',
  'system.error': 'Что-то пошло не так на нашей стороне. Попробуйте ещё раз через минуту.',
  'system.rate_limited': 'Вы отправляете сообщения слишком быстро. Подождите несколько секунд.',
  'system.daily_limit': 'Вы достигли дневного лимита сообщений. Возвращайтесь завтра.',
  'system.banned': 'Слишком много сообщений. Попробуйте снова через {minutes} мин.',
  'system.thinking': 'Думаю…',
  'system.handoff': 'Соединяю вас со специалистом. Пожалуйста, оставьте свои контакты.',
  'system.lead_created': 'Спасибо! Заявка отправлена. Мы свяжемся с вами в ближайшее время.',
  'system.lead_cancelled': 'Заявка отменена. Вы можете создать новую в любое время.',
  'system.lead_active': 'У вас уже есть активная заявка: {summary}.',
  'system.no_active_lead': 'У вас сейчас нет активной заявки.',
  'system.escalation_created': 'Ваша заявка передана специалисту.',
  'validation.name_required': 'Пожалуйста, назовите ваше имя.',
  'validation.name_too_short': 'Имя должно содержать не менее {min} символов.',
  'validation.name_invalid': 'Пожалуйста, укажите настоящее имя.',
  'validation.phone_required': 'Пожалуйста, укажите номер телефона.',
  'validation.phone_letters': 'Номер телефона не должен содержать буквы.',
  'validation.phone_invalid_chars': 'Используйте только цифры, пробелы, +, -, ( ).',
  'validation.phone_too_short': 'Номер телефона должен содержать не менее {min} цифр.',
  'validation.phone_too_long': 'Номер телефона должен содержать не более {max} цифр.',
  'validation.phone_repeated': 'Такой номер выглядит неверным. Пожалуйста, проверьте его.',
  'validation.request_required': 'Пожалуйста, опишите, что вам нужно.',
  'validation.request_too_short': 'Опишите запрос не менее чем в {min} символах.',
  'validation.request_too_long': 'Запрос слишком длинный. Пожалуйста, сократите его.',
  'validation.request_invalid': 'Пожалуйста, опишите запрос словами.',
  'validation.preferred_time_too_long': 'Желаемое время указано слишком длинно.',
  'validation.comment_too_long': 'Комментарий слишком длинный.',
  'notify.lead_created': 'Новая заявка: {name} ({phone})\nЗапрос: {summary}',
  'notify.lead_cancelled': 'Заявка отменена: {name} ({phone})',
  'notify.escalation': 'Эскалация: {reason}\nКонтакт: {contact}',
  'widget.title': 'Чат с нами',
  'widget.subtitle': 'Обычно отвечаем за несколько минут',
  'widget.placeholder': 'Введите сообщение…',
  'widget.send': 'Отправить',
  'widget.close': 'Закрыть',
  'widget.typing': 'Печатает…',
  'widget.lead_confirmed': 'Заявка отправлена',
  'widget.lead_cancelled': 'Заявка отменена',
  'widget.escalate': 'Связаться с человеком',
  'widget.quick_replies': 'Быстрые ответы',
  'widget.powered_by': 'Работает на MIA Consultant',
  'widget.error': 'Не удалось отправить сообщение',
  'widget.retry': 'Повторить',
};

const ES: TranslationDictionary = {
  'system.greeting': '¡Hola! Soy {name}. ¿En qué puedo ayudarte hoy?',
  'system.fallback': 'Lo siento, no te entendí bien. ¿Podrías reformular tu pregunta?',
  'system.error': 'Algo salió mal de nuestro lado. Inténtalo de nuevo en un momento.',
  'system.rate_limited': 'Estás enviando mensajes demasiado rápido. Espera unos segundos.',
  'system.daily_limit': 'Has alcanzado el límite de mensajes de hoy. Vuelve mañana.',
  'system.banned': 'Demasiados mensajes. Inténtalo de nuevo en {minutes} minutos.',
  'system.thinking': 'Pensando…',
  'system.handoff': 'Te conecto con un especialista humano. Por favor, deja tus datos de contacto.',
  'system.lead_created': '¡Gracias! Tu solicitud ha sido enviada. Te contactaremos en breve.',
  'system.lead_cancelled': 'Tu solicitud ha sido cancelada. Puedes crear una nueva cuando quieras.',
  'system.lead_active': 'Ya tienes una solicitud activa: {summary}.',
  'system.no_active_lead': 'No tienes ninguna solicitud activa en este momento.',
  'system.escalation_created': 'Tu solicitud ha sido transferida a un especialista.',
  'validation.name_required': '¿Me dices tu nombre, por favor?',
  'validation.name_too_short': 'El nombre debe tener al menos {min} caracteres.',
  'validation.name_invalid': 'Por favor, indica un nombre real.',
  'validation.phone_required': 'Por favor, indica un número de teléfono.',
  'validation.phone_letters': 'El número de teléfono no debe contener letras.',
  'validation.phone_invalid_chars': 'Usa solo dígitos, espacios, +, -, ( ).',
  'validation.phone_too_short': 'El número debe tener al menos {min} dígitos.',
  'validation.phone_too_long': 'El número debe tener como máximo {max} dígitos.',
  'validation.phone_repeated': 'Ese número parece inválido. Revísalo, por favor.',
  'validation.request_required': 'Por favor, describe lo que necesitas.',
  'validation.request_too_short': 'Describe tu solicitud con al menos {min} caracteres.',
  'validation.request_too_long': 'Tu solicitud es demasiado larga. Acórtala, por favor.',
  'validation.request_invalid': 'Por favor, describe tu solicitud con palabras.',
  'validation.preferred_time_too_long': 'La hora preferida es demasiado larga.',
  'validation.comment_too_long': 'El comentario es demasiado largo.',
  'notify.lead_created': 'Nueva solicitud: {name} ({phone})\nConsulta: {summary}',
  'notify.lead_cancelled': 'Solicitud cancelada: {name} ({phone})',
  'notify.escalation': 'Escalado: {reason}\nContacto: {contact}',
  'widget.title': 'Chatea con nosotros',
  'widget.subtitle': 'Solemos responder en unos minutos',
  'widget.placeholder': 'Escribe tu mensaje…',
  'widget.send': 'Enviar',
  'widget.close': 'Cerrar',
  'widget.typing': 'Escribiendo…',
  'widget.lead_confirmed': 'Solicitud enviada',
  'widget.lead_cancelled': 'Solicitud cancelada',
  'widget.escalate': 'Hablar con una persona',
  'widget.quick_replies': 'Respuestas rápidas',
  'widget.powered_by': 'Con la tecnología de MIA Consultant',
  'widget.error': 'No se pudo enviar el mensaje',
  'widget.retry': 'Reintentar',
};

const DE: TranslationDictionary = {
  'system.greeting': 'Hallo! Ich bin {name}. Wie kann ich dir heute helfen?',
  'system.fallback': 'Entschuldigung, das habe ich nicht ganz verstanden. Kannst du die Frage anders formulieren?',
  'system.error': 'Bei uns ist etwas schiefgelaufen. Bitte versuche es gleich noch einmal.',
  'system.rate_limited': 'Du sendest Nachrichten zu schnell. Bitte warte ein paar Sekunden.',
  'system.daily_limit': 'Du hast das heutige Nachrichtenlimit erreicht. Komm morgen wieder.',
  'system.banned': 'Zu viele Nachrichten. Bitte versuche es in {minutes} Minuten erneut.',
  'system.thinking': 'Denke nach…',
  'system.handoff': 'Ich verbinde dich mit einer Person. Bitte hinterlasse deine Kontaktdaten.',
  'system.lead_created': 'Danke! Deine Anfrage wurde gesendet. Wir melden uns in Kürze.',
  'system.lead_cancelled': 'Deine Anfrage wurde storniert. Du kannst jederzeit eine neue erstellen.',
  'system.lead_active': 'Du hast bereits eine aktive Anfrage: {summary}.',
  'system.no_active_lead': 'Du hast derzeit keine aktive Anfrage.',
  'system.escalation_created': 'Deine Anfrage wurde an eine Fachperson weitergeleitet.',
  'validation.name_required': 'Wie ist dein Name, bitte?',
  'validation.name_too_short': 'Der Name muss mindestens {min} Zeichen lang sein.',
  'validation.name_invalid': 'Bitte gib einen echten Namen an.',
  'validation.phone_required': 'Bitte gib eine Telefonnummer an.',
  'validation.phone_letters': 'Die Telefonnummer darf keine Buchstaben enthalten.',
  'validation.phone_invalid_chars': 'Bitte nur Ziffern, Leerzeichen, +, -, ( ) verwenden.',
  'validation.phone_too_short': 'Die Telefonnummer muss mindestens {min} Ziffern haben.',
  'validation.phone_too_long': 'Die Telefonnummer darf höchstens {max} Ziffern haben.',
  'validation.phone_repeated': 'Diese Nummer sieht ungültig aus. Bitte prüfe sie.',
  'validation.request_required': 'Bitte beschreibe, was du brauchst.',
  'validation.request_too_short': 'Bitte beschreibe deine Anfrage mit mindestens {min} Zeichen.',
  'validation.request_too_long': 'Deine Anfrage ist zu lang. Bitte kürze sie.',
  'validation.request_invalid': 'Bitte beschreibe deine Anfrage in Worten.',
  'validation.preferred_time_too_long': 'Die Wunschzeit ist zu lang.',
  'validation.comment_too_long': 'Der Kommentar ist zu lang.',
  'notify.lead_created': 'Neue Anfrage: {name} ({phone})\nAnliegen: {summary}',
  'notify.lead_cancelled': 'Anfrage storniert: {name} ({phone})',
  'notify.escalation': 'Eskalation: {reason}\nKontakt: {contact}',
  'widget.title': 'Chatte mit uns',
  'widget.subtitle': 'Wir antworten meist in wenigen Minuten',
  'widget.placeholder': 'Nachricht eingeben…',
  'widget.send': 'Senden',
  'widget.close': 'Schließen',
  'widget.typing': 'Schreibt…',
  'widget.lead_confirmed': 'Anfrage gesendet',
  'widget.lead_cancelled': 'Anfrage storniert',
  'widget.escalate': 'Mit einem Menschen sprechen',
  'widget.quick_replies': 'Schnellantworten',
  'widget.powered_by': 'Bereitgestellt von MIA Consultant',
  'widget.error': 'Nachricht konnte nicht gesendet werden',
  'widget.retry': 'Erneut versuchen',
};

const FR: TranslationDictionary = {
  'system.greeting': 'Bonjour ! Je suis {name}. Comment puis-je vous aider aujourd’hui ?',
  'system.fallback': 'Désolé, je n’ai pas bien compris. Pourriez-vous reformuler votre question ?',
  'system.error': 'Une erreur s’est produite de notre côté. Réessayez dans un instant.',
  'system.rate_limited': 'Vous envoyez des messages trop vite. Veuillez patienter quelques secondes.',
  'system.daily_limit': 'Vous avez atteint la limite de messages du jour. Revenez demain.',
  'system.banned': 'Trop de messages. Réessayez dans {minutes} minutes.',
  'system.thinking': 'Je réfléchis…',
  'system.handoff': 'Je vous mets en relation avec un spécialiste. Laissez vos coordonnées, s’il vous plaît.',
  'system.lead_created': 'Merci ! Votre demande a été envoyée. Nous vous contacterons rapidement.',
  'system.lead_cancelled': 'Votre demande a été annulée. Vous pouvez en créer une nouvelle à tout moment.',
  'system.lead_active': 'Vous avez déjà une demande active : {summary}.',
  'system.no_active_lead': 'Vous n’avez aucune demande active pour le moment.',
  'system.escalation_created': 'Votre demande a été transmise à un spécialiste.',
  'validation.name_required': 'Quel est votre nom, s’il vous plaît ?',
  'validation.name_too_short': 'Le nom doit contenir au moins {min} caractères.',
  'validation.name_invalid': 'Veuillez indiquer un vrai nom.',
  'validation.phone_required': 'Veuillez indiquer un numéro de téléphone.',
  'validation.phone_letters': 'Le numéro de téléphone ne doit pas contenir de lettres.',
  'validation.phone_invalid_chars': 'Utilisez uniquement des chiffres, espaces, +, -, ( ).',
  'validation.phone_too_short': 'Le numéro doit contenir au moins {min} chiffres.',
  'validation.phone_too_long': 'Le numéro doit contenir au maximum {max} chiffres.',
  'validation.phone_repeated': 'Ce numéro semble invalide. Vérifiez-le, s’il vous plaît.',
  'validation.request_required': 'Veuillez décrire ce dont vous avez besoin.',
  'validation.request_too_short': 'Décrivez votre demande en au moins {min} caractères.',
  'validation.request_too_long': 'Votre demande est trop longue. Veuillez la raccourcir.',
  'validation.request_invalid': 'Veuillez décrire votre demande avec des mots.',
  'validation.preferred_time_too_long': 'L’heure souhaitée est trop longue.',
  'validation.comment_too_long': 'Le commentaire est trop long.',
  'notify.lead_created': 'Nouvelle demande : {name} ({phone})\nDemande : {summary}',
  'notify.lead_cancelled': 'Demande annulée : {name} ({phone})',
  'notify.escalation': 'Escalade : {reason}\nContact : {contact}',
  'widget.title': 'Discutez avec nous',
  'widget.subtitle': 'Nous répondons généralement en quelques minutes',
  'widget.placeholder': 'Saisissez votre message…',
  'widget.send': 'Envoyer',
  'widget.close': 'Fermer',
  'widget.typing': 'En train d’écrire…',
  'widget.lead_confirmed': 'Demande envoyée',
  'widget.lead_cancelled': 'Demande annulée',
  'widget.escalate': 'Parler à un humain',
  'widget.quick_replies': 'Réponses rapides',
  'widget.powered_by': 'Propulsé par MIA Consultant',
  'widget.error': 'Échec de l’envoi du message',
  'widget.retry': 'Réessayer',
};

const PT: TranslationDictionary = {
  'system.greeting': 'Olá! Sou {name}. Como posso ajudar hoje?',
  'system.fallback': 'Desculpe, não entendi bem. Pode reformular a pergunta?',
  'system.error': 'Algo deu errado do nosso lado. Tente novamente em instantes.',
  'system.rate_limited': 'Você está enviando mensagens rápido demais. Aguarde alguns segundos.',
  'system.daily_limit': 'Você atingiu o limite de mensagens de hoje. Volte amanhã.',
  'system.banned': 'Muitas mensagens. Tente novamente em {minutes} minutos.',
  'system.thinking': 'Pensando…',
  'system.handoff': 'Estou conectando você a um especialista. Deixe seus contatos, por favor.',
  'system.lead_created': 'Obrigado! Seu pedido foi enviado. Entraremos em contato em breve.',
  'system.lead_cancelled': 'Seu pedido foi cancelado. Você pode criar outro quando quiser.',
  'system.lead_active': 'Você já tem um pedido ativo: {summary}.',
  'system.no_active_lead': 'Você não tem nenhum pedido ativo no momento.',
  'system.escalation_created': 'Seu pedido foi encaminhado a um especialista.',
  'validation.name_required': 'Qual é o seu nome, por favor?',
  'validation.name_too_short': 'O nome deve ter pelo menos {min} caracteres.',
  'validation.name_invalid': 'Por favor, informe um nome real.',
  'validation.phone_required': 'Por favor, informe um número de telefone.',
  'validation.phone_letters': 'O número de telefone não deve conter letras.',
  'validation.phone_invalid_chars': 'Use apenas dígitos, espaços, +, -, ( ).',
  'validation.phone_too_short': 'O número deve ter pelo menos {min} dígitos.',
  'validation.phone_too_long': 'O número deve ter no máximo {max} dígitos.',
  'validation.phone_repeated': 'Esse número parece inválido. Verifique, por favor.',
  'validation.request_required': 'Por favor, descreva o que você precisa.',
  'validation.request_too_short': 'Descreva seu pedido com pelo menos {min} caracteres.',
  'validation.request_too_long': 'Seu pedido é muito longo. Encurte, por favor.',
  'validation.request_invalid': 'Por favor, descreva seu pedido com palavras.',
  'validation.preferred_time_too_long': 'O horário preferido é muito longo.',
  'validation.comment_too_long': 'O comentário é muito longo.',
  'notify.lead_created': 'Novo pedido: {name} ({phone})\nPedido: {summary}',
  'notify.lead_cancelled': 'Pedido cancelado: {name} ({phone})',
  'notify.escalation': 'Escalonamento: {reason}\nContato: {contact}',
  'widget.title': 'Converse conosco',
  'widget.subtitle': 'Costumamos responder em poucos minutos',
  'widget.placeholder': 'Digite sua mensagem…',
  'widget.send': 'Enviar',
  'widget.close': 'Fechar',
  'widget.typing': 'Digitando…',
  'widget.lead_confirmed': 'Pedido enviado',
  'widget.lead_cancelled': 'Pedido cancelado',
  'widget.escalate': 'Falar com uma pessoa',
  'widget.quick_replies': 'Respostas rápidas',
  'widget.powered_by': 'Desenvolvido por MIA Consultant',
  'widget.error': 'Falha ao enviar a mensagem',
  'widget.retry': 'Tentar novamente',
};

const UK: TranslationDictionary = {
  'system.greeting': 'Вітаю! Я {name}. Чим можу допомогти?',
  'system.fallback': 'Вибачте, я не зовсім зрозуміла. Чи могли б ви переформулювати запитання?',
  'system.error': 'Щось пішло не так на нашому боці. Спробуйте ще раз за хвилину.',
  'system.rate_limited': 'Ви надсилаєте повідомлення надто швидко. Зачекайте кілька секунд.',
  'system.daily_limit': 'Ви досягли денного ліміту повідомлень. Повертайтеся завтра.',
  'system.banned': 'Забагато повідомлень. Спробуйте знову через {minutes} хв.',
  'system.thinking': 'Думаю…',
  'system.handoff': 'З’єдную вас зі спеціалістом. Будь ласка, залиште свої контакти.',
  'system.lead_created': 'Дякую! Заявку надіслано. Ми зв’яжемося з вами найближчим часом.',
  'system.lead_cancelled': 'Заявку скасовано. Ви можете створити нову будь-коли.',
  'system.lead_active': 'У вас уже є активна заявка: {summary}.',
  'system.no_active_lead': 'У вас зараз немає активної заявки.',
  'system.escalation_created': 'Вашу заявку передано спеціалісту.',
  'validation.name_required': 'Будь ласка, назвіть ваше ім’я.',
  'validation.name_too_short': 'Ім’я має містити щонайменше {min} символів.',
  'validation.name_invalid': 'Будь ласка, вкажіть справжнє ім’я.',
  'validation.phone_required': 'Будь ласка, вкажіть номер телефону.',
  'validation.phone_letters': 'Номер телефону не повинен містити літери.',
  'validation.phone_invalid_chars': 'Використовуйте лише цифри, пробіли, +, -, ( ).',
  'validation.phone_too_short': 'Номер телефону має містити щонайменше {min} цифр.',
  'validation.phone_too_long': 'Номер телефону має містити щонайбільше {max} цифр.',
  'validation.phone_repeated': 'Такий номер виглядає неправильним. Перевірте його, будь ласка.',
  'validation.request_required': 'Будь ласка, опишіть, що вам потрібно.',
  'validation.request_too_short': 'Опишіть запит щонайменше у {min} символах.',
  'validation.request_too_long': 'Запит надто довгий. Скоротіть його, будь ласка.',
  'validation.request_invalid': 'Будь ласка, опишіть запит словами.',
  'validation.preferred_time_too_long': 'Бажаний час указано надто довго.',
  'validation.comment_too_long': 'Коментар надто довгий.',
  'notify.lead_created': 'Нова заявка: {name} ({phone})\nЗапит: {summary}',
  'notify.lead_cancelled': 'Заявку скасовано: {name} ({phone})',
  'notify.escalation': 'Ескалація: {reason}\nКонтакт: {contact}',
  'widget.title': 'Чат із нами',
  'widget.subtitle': 'Зазвичай відповідаємо за кілька хвилин',
  'widget.placeholder': 'Введіть повідомлення…',
  'widget.send': 'Надіслати',
  'widget.close': 'Закрити',
  'widget.typing': 'Друкує…',
  'widget.lead_confirmed': 'Заявку надіслано',
  'widget.lead_cancelled': 'Заявку скасовано',
  'widget.escalate': 'Зв’язатися з людиною',
  'widget.quick_replies': 'Швидкі відповіді',
  'widget.powered_by': 'Працює на MIA Consultant',
  'widget.error': 'Не вдалося надіслати повідомлення',
  'widget.retry': 'Повторити',
};

const PL: TranslationDictionary = {
  'system.greeting': 'Cześć! Jestem {name}. W czym mogę dziś pomóc?',
  'system.fallback': 'Przepraszam, nie do końca zrozumiałam. Czy możesz przeformułować pytanie?',
  'system.error': 'Coś poszło nie tak po naszej stronie. Spróbuj ponownie za chwilę.',
  'system.rate_limited': 'Wysyłasz wiadomości zbyt szybko. Poczekaj kilka sekund.',
  'system.daily_limit': 'Osiągnąłeś dzienny limit wiadomości. Wróć jutro.',
  'system.banned': 'Zbyt wiele wiadomości. Spróbuj ponownie za {minutes} min.',
  'system.thinking': 'Myślę…',
  'system.handoff': 'Łączę Cię ze specjalistą. Zostaw proszę swoje dane kontaktowe.',
  'system.lead_created': 'Dziękuję! Twoje zgłoszenie zostało wysłane. Skontaktujemy się wkrótce.',
  'system.lead_cancelled': 'Twoje zgłoszenie zostało anulowane. Możesz utworzyć nowe w dowolnym momencie.',
  'system.lead_active': 'Masz już aktywne zgłoszenie: {summary}.',
  'system.no_active_lead': 'Nie masz teraz aktywnego zgłoszenia.',
  'system.escalation_created': 'Twoje zgłoszenie zostało przekazane specjaliście.',
  'validation.name_required': 'Jak masz na imię?',
  'validation.name_too_short': 'Imię musi mieć co najmniej {min} znaków.',
  'validation.name_invalid': 'Podaj proszę prawdziwe imię.',
  'validation.phone_required': 'Podaj proszę numer telefonu.',
  'validation.phone_letters': 'Numer telefonu nie może zawierać liter.',
  'validation.phone_invalid_chars': 'Używaj tylko cyfr, spacji, +, -, ( ).',
  'validation.phone_too_short': 'Numer musi mieć co najmniej {min} cyfr.',
  'validation.phone_too_long': 'Numer może mieć najwyżej {max} cyfr.',
  'validation.phone_repeated': 'Ten numer wygląda na nieprawidłowy. Sprawdź go proszę.',
  'validation.request_required': 'Opisz proszę, czego potrzebujesz.',
  'validation.request_too_short': 'Opisz zgłoszenie w co najmniej {min} znakach.',
  'validation.request_too_long': 'Twoje zgłoszenie jest zbyt długie. Skróć je proszę.',
  'validation.request_invalid': 'Opisz proszę zgłoszenie słowami.',
  'validation.preferred_time_too_long': 'Preferowana godzina jest zbyt długa.',
  'validation.comment_too_long': 'Komentarz jest zbyt długi.',
  'notify.lead_created': 'Nowe zgłoszenie: {name} ({phone})\nZgłoszenie: {summary}',
  'notify.lead_cancelled': 'Zgłoszenie anulowane: {name} ({phone})',
  'notify.escalation': 'Eskalacja: {reason}\nKontakt: {contact}',
  'widget.title': 'Porozmawiaj z nami',
  'widget.subtitle': 'Zwykle odpowiadamy w kilka minut',
  'widget.placeholder': 'Wpisz wiadomość…',
  'widget.send': 'Wyślij',
  'widget.close': 'Zamknij',
  'widget.typing': 'Pisze…',
  'widget.lead_confirmed': 'Zgłoszenie wysłane',
  'widget.lead_cancelled': 'Zgłoszenie anulowane',
  'widget.escalate': 'Porozmawiaj z człowiekiem',
  'widget.quick_replies': 'Szybkie odpowiedzi',
  'widget.powered_by': 'Napędzane przez MIA Consultant',
  'widget.error': 'Nie udało się wysłać wiadomości',
  'widget.retry': 'Ponów',
};

const TR: TranslationDictionary = {
  'system.greeting': 'Merhaba! Ben {name}. Bugün size nasıl yardımcı olabilirim?',
  'system.fallback': 'Üzgünüm, tam anlayamadım. Sorunuzu yeniden ifade edebilir misiniz?',
  'system.error': 'Bizim tarafımızda bir sorun oluştu. Lütfen birazdan tekrar deneyin.',
  'system.rate_limited': 'Mesajları çok hızlı gönderiyorsunuz. Lütfen birkaç saniye bekleyin.',
  'system.daily_limit': 'Bugünkü mesaj sınırına ulaştınız. Yarın tekrar gelin.',
  'system.banned': 'Çok fazla mesaj. Lütfen {minutes} dakika sonra tekrar deneyin.',
  'system.thinking': 'Düşünüyorum…',
  'system.handoff': 'Sizi bir uzmana bağlıyorum. Lütfen iletişim bilgilerinizi bırakın.',
  'system.lead_created': 'Teşekkürler! Talebiniz gönderildi. Kısa süre içinde sizinle iletişime geçeceğiz.',
  'system.lead_cancelled': 'Talebiniz iptal edildi. İstediğiniz zaman yeni bir tane oluşturabilirsiniz.',
  'system.lead_active': 'Zaten aktif bir talebiniz var: {summary}.',
  'system.no_active_lead': 'Şu anda aktif bir talebiniz yok.',
  'system.escalation_created': 'Talebiniz bir uzmana iletildi.',
  'validation.name_required': 'Adınız nedir acaba?',
  'validation.name_too_short': 'Ad en az {min} karakter olmalıdır.',
  'validation.name_invalid': 'Lütfen gerçek adınızı belirtin.',
  'validation.phone_required': 'Lütfen bir telefon numarası belirtin.',
  'validation.phone_letters': 'Telefon numarası harf içermemelidir.',
  'validation.phone_invalid_chars': 'Lütfen yalnızca rakam, boşluk, +, -, ( ) kullanın.',
  'validation.phone_too_short': 'Telefon numarası en az {min} rakam içermelidir.',
  'validation.phone_too_long': 'Telefon numarası en fazla {max} rakam içerebilir.',
  'validation.phone_repeated': 'Bu numara geçersiz görünüyor. Lütfen kontrol edin.',
  'validation.request_required': 'Lütfen neye ihtiyacınız olduğunu açıklayın.',
  'validation.request_too_short': 'Talebinizi en az {min} karakterle açıklayın.',
  'validation.request_too_long': 'Talebiniz çok uzun. Lütfen kısaltın.',
  'validation.request_invalid': 'Lütfen talebinizi kelimelerle açıklayın.',
  'validation.preferred_time_too_long': 'Tercih edilen saat çok uzun.',
  'validation.comment_too_long': 'Yorum çok uzun.',
  'notify.lead_created': 'Yeni talep: {name} ({phone})\nTalep: {summary}',
  'notify.lead_cancelled': 'Talep iptal edildi: {name} ({phone})',
  'notify.escalation': 'Yükseltme: {reason}\nİletişim: {contact}',
  'widget.title': 'Bizimle sohbet edin',
  'widget.subtitle': 'Genellikle birkaç dakika içinde yanıt veririz',
  'widget.placeholder': 'Mesajınızı yazın…',
  'widget.send': 'Gönder',
  'widget.close': 'Kapat',
  'widget.typing': 'Yazıyor…',
  'widget.lead_confirmed': 'Talep gönderildi',
  'widget.lead_cancelled': 'Talep iptal edildi',
  'widget.escalate': 'Bir insanla konuşun',
  'widget.quick_replies': 'Hızlı yanıtlar',
  'widget.powered_by': 'MIA Consultant ile geliştirildi',
  'widget.error': 'Mesaj gönderilemedi',
  'widget.retry': 'Tekrar dene',
};

const IT: TranslationDictionary = {
  'system.greeting': 'Ciao! Sono {name}. Come posso aiutarti oggi?',
  'system.fallback': 'Mi dispiace, non ho capito bene. Puoi riformulare la domanda?',
  'system.error': 'Qualcosa è andato storto da parte nostra. Riprova tra un momento.',
  'system.rate_limited': 'Stai inviando messaggi troppo velocemente. Attendi qualche secondo.',
  'system.daily_limit': 'Hai raggiunto il limite di messaggi di oggi. Torna domani.',
  'system.banned': 'Troppi messaggi. Riprova tra {minutes} minuti.',
  'system.thinking': 'Sto pensando…',
  'system.handoff': 'Ti metto in contatto con uno specialista. Lascia i tuoi contatti, per favore.',
  'system.lead_created': 'Grazie! La tua richiesta è stata inviata. Ti contatteremo a breve.',
  'system.lead_cancelled': 'La tua richiesta è stata annullata. Puoi crearne una nuova quando vuoi.',
  'system.lead_active': 'Hai già una richiesta attiva: {summary}.',
  'system.no_active_lead': 'Al momento non hai richieste attive.',
  'system.escalation_created': 'La tua richiesta è stata inoltrata a uno specialista.',
  'validation.name_required': 'Come ti chiami?',
  'validation.name_too_short': 'Il nome deve contenere almeno {min} caratteri.',
  'validation.name_invalid': 'Inserisci un nome reale, per favore.',
  'validation.phone_required': 'Inserisci un numero di telefono, per favore.',
  'validation.phone_letters': 'Il numero di telefono non deve contenere lettere.',
  'validation.phone_invalid_chars': 'Usa solo cifre, spazi, +, -, ( ).',
  'validation.phone_too_short': 'Il numero deve contenere almeno {min} cifre.',
  'validation.phone_too_long': 'Il numero può contenere al massimo {max} cifre.',
  'validation.phone_repeated': 'Questo numero sembra non valido. Controllalo, per favore.',
  'validation.request_required': 'Descrivi ciò di cui hai bisogno, per favore.',
  'validation.request_too_short': 'Descrivi la richiesta in almeno {min} caratteri.',
  'validation.request_too_long': 'La tua richiesta è troppo lunga. Accorciala, per favore.',
  'validation.request_invalid': 'Descrivi la richiesta a parole, per favore.',
  'validation.preferred_time_too_long': 'L’orario preferito è troppo lungo.',
  'validation.comment_too_long': 'Il commento è troppo lungo.',
  'notify.lead_created': 'Nuova richiesta: {name} ({phone})\nRichiesta: {summary}',
  'notify.lead_cancelled': 'Richiesta annullata: {name} ({phone})',
  'notify.escalation': 'Escalation: {reason}\nContatto: {contact}',
  'widget.title': 'Chatta con noi',
  'widget.subtitle': 'Di solito rispondiamo in pochi minuti',
  'widget.placeholder': 'Scrivi il tuo messaggio…',
  'widget.send': 'Invia',
  'widget.close': 'Chiudi',
  'widget.typing': 'Sta scrivendo…',
  'widget.lead_confirmed': 'Richiesta inviata',
  'widget.lead_cancelled': 'Richiesta annullata',
  'widget.escalate': 'Parla con una persona',
  'widget.quick_replies': 'Risposte rapide',
  'widget.powered_by': 'Realizzato con MIA Consultant',
  'widget.error': 'Invio del messaggio non riuscito',
  'widget.retry': 'Riprova',
};

const AR: TranslationDictionary = {
  'system.greeting': 'مرحبًا! أنا {name}. كيف يمكنني مساعدتك اليوم؟',
  'system.fallback': 'عذرًا، لم أفهم جيدًا. هل يمكنك إعادة صياغة سؤالك؟',
  'system.error': 'حدث خطأ من جانبنا. يرجى المحاولة مرة أخرى بعد قليل.',
  'system.rate_limited': 'أنت ترسل الرسائل بسرعة كبيرة. يرجى الانتظار بضع ثوانٍ.',
  'system.daily_limit': 'لقد وصلت إلى الحد اليومي للرسائل. يرجى العودة غدًا.',
  'system.banned': 'رسائل كثيرة جدًا. يرجى المحاولة مرة أخرى بعد {minutes} دقيقة.',
  'system.thinking': 'أفكر…',
  'system.handoff': 'سأوصلك بمختص بشري. يرجى ترك بيانات الاتصال الخاصة بك.',
  'system.lead_created': 'شكرًا! تم إرسال طلبك. سنتواصل معك قريبًا.',
  'system.lead_cancelled': 'تم إلغاء طلبك. يمكنك إنشاء طلب جديد في أي وقت.',
  'system.lead_active': 'لديك بالفعل طلب نشط: {summary}.',
  'system.no_active_lead': 'ليس لديك طلب نشط حاليًا.',
  'system.escalation_created': 'تم تحويل طلبك إلى مختص.',
  'validation.name_required': 'ما اسمك من فضلك؟',
  'validation.name_too_short': 'يجب أن يتكون الاسم من {min} أحرف على الأقل.',
  'validation.name_invalid': 'يرجى إدخال اسم حقيقي.',
  'validation.phone_required': 'يرجى إدخال رقم هاتف.',
  'validation.phone_letters': 'يجب ألا يحتوي رقم الهاتف على حروف.',
  'validation.phone_invalid_chars': 'يرجى استخدام الأرقام والمسافات و + و - و ( ) فقط.',
  'validation.phone_too_short': 'يجب أن يحتوي رقم الهاتف على {min} أرقام على الأقل.',
  'validation.phone_too_long': 'يجب ألا يزيد رقم الهاتف عن {max} رقمًا.',
  'validation.phone_repeated': 'يبدو أن هذا الرقم غير صالح. يرجى التحقق منه.',
  'validation.request_required': 'يرجى وصف ما تحتاجه.',
  'validation.request_too_short': 'يرجى وصف طلبك في {min} أحرف على الأقل.',
  'validation.request_too_long': 'طلبك طويل جدًا. يرجى اختصاره.',
  'validation.request_invalid': 'يرجى وصف طلبك بالكلمات.',
  'validation.preferred_time_too_long': 'الوقت المفضل طويل جدًا.',
  'validation.comment_too_long': 'التعليق طويل جدًا.',
  'notify.lead_created': 'طلب جديد: {name} ({phone})\nالطلب: {summary}',
  'notify.lead_cancelled': 'تم إلغاء الطلب: {name} ({phone})',
  'notify.escalation': 'تصعيد: {reason}\nجهة الاتصال: {contact}',
  'widget.title': 'تحدث معنا',
  'widget.subtitle': 'عادةً نرد خلال بضع دقائق',
  'widget.placeholder': 'اكتب رسالتك…',
  'widget.send': 'إرسال',
  'widget.close': 'إغلاق',
  'widget.typing': 'يكتب…',
  'widget.lead_confirmed': 'تم إرسال الطلب',
  'widget.lead_cancelled': 'تم إلغاء الطلب',
  'widget.escalate': 'التحدث مع شخص',
  'widget.quick_replies': 'ردود سريعة',
  'widget.powered_by': 'مدعوم بواسطة MIA Consultant',
  'widget.error': 'فشل إرسال الرسالة',
  'widget.retry': 'إعادة المحاولة',
};

const ZH: TranslationDictionary = {
  'system.greeting': '你好！我是{name}。今天有什么可以帮您？',
  'system.fallback': '抱歉，我没太理解。您能换个说法吗？',
  'system.error': '我们这边出了点问题。请稍后再试。',
  'system.rate_limited': '您发送消息太快了。请稍等几秒。',
  'system.daily_limit': '您已达到今日消息上限。请明天再来。',
  'system.banned': '消息太多了。请在 {minutes} 分钟后再试。',
  'system.thinking': '正在思考…',
  'system.handoff': '正在为您转接人工专员。请留下您的联系方式。',
  'system.lead_created': '谢谢！您的申请已提交。我们会尽快与您联系。',
  'system.lead_cancelled': '您的申请已取消。您随时可以创建新的申请。',
  'system.lead_active': '您已有一个进行中的申请：{summary}。',
  'system.no_active_lead': '您目前没有进行中的申请。',
  'system.escalation_created': '您的申请已转交给专员。',
  'validation.name_required': '请问您的姓名？',
  'validation.name_too_short': '姓名至少需要 {min} 个字符。',
  'validation.name_invalid': '请填写真实姓名。',
  'validation.phone_required': '请提供电话号码。',
  'validation.phone_letters': '电话号码不能包含字母。',
  'validation.phone_invalid_chars': '请仅使用数字、空格、+、-、( )。',
  'validation.phone_too_short': '电话号码至少需要 {min} 位数字。',
  'validation.phone_too_long': '电话号码最多 {max} 位数字。',
  'validation.phone_repeated': '这个号码似乎无效。请检查一下。',
  'validation.request_required': '请描述您的需求。',
  'validation.request_too_short': '请至少用 {min} 个字符描述您的需求。',
  'validation.request_too_long': '您的描述太长了。请精简一下。',
  'validation.request_invalid': '请用文字描述您的需求。',
  'validation.preferred_time_too_long': '期望时间太长了。',
  'validation.comment_too_long': '备注太长了。',
  'notify.lead_created': '新申请：{name}（{phone}）\n需求：{summary}',
  'notify.lead_cancelled': '申请已取消：{name}（{phone}）',
  'notify.escalation': '升级：{reason}\n联系方式：{contact}',
  'widget.title': '与我们聊天',
  'widget.subtitle': '我们通常会在几分钟内回复',
  'widget.placeholder': '输入您的消息…',
  'widget.send': '发送',
  'widget.close': '关闭',
  'widget.typing': '正在输入…',
  'widget.lead_confirmed': '申请已提交',
  'widget.lead_cancelled': '申请已取消',
  'widget.escalate': '联系人工客服',
  'widget.quick_replies': '快捷回复',
  'widget.powered_by': '由 MIA Consultant 提供支持',
  'widget.error': '消息发送失败',
  'widget.retry': '重试',
};

const KO: TranslationDictionary = {
  'system.greeting': '안녕하세요! 저는 {name}입니다. 오늘 어떻게 도와드릴까요?',
  'system.fallback': '죄송해요, 잘 이해하지 못했어요. 질문을 다시 말씀해 주시겠어요?',
  'system.error': '저희 쪽에서 문제가 발생했어요. 잠시 후 다시 시도해 주세요.',
  'system.rate_limited': '메시지를 너무 빠르게 보내고 있어요. 몇 초만 기다려 주세요.',
  'system.daily_limit': '오늘의 메시지 한도에 도달했어요. 내일 다시 방문해 주세요.',
  'system.banned': '메시지가 너무 많아요. {minutes}분 후에 다시 시도해 주세요.',
  'system.thinking': '생각 중…',
  'system.handoff': '전문 상담사와 연결해 드릴게요. 연락처를 남겨 주세요.',
  'system.lead_created': '감사합니다! 요청이 접수되었습니다. 곧 연락드리겠습니다.',
  'system.lead_cancelled': '요청이 취소되었습니다. 언제든지 새로 만들 수 있어요.',
  'system.lead_active': '이미 진행 중인 요청이 있습니다: {summary}.',
  'system.no_active_lead': '현재 진행 중인 요청이 없습니다.',
  'system.escalation_created': '요청이 전문 상담사에게 전달되었습니다.',
  'validation.name_required': '성함을 알려주시겠어요?',
  'validation.name_too_short': '이름은 최소 {min}자 이상이어야 합니다.',
  'validation.name_invalid': '실제 이름을 입력해 주세요.',
  'validation.phone_required': '전화번호를 입력해 주세요.',
  'validation.phone_letters': '전화번호에는 문자가 포함될 수 없습니다.',
  'validation.phone_invalid_chars': '숫자, 공백, +, -, ( )만 사용해 주세요.',
  'validation.phone_too_short': '전화번호는 최소 {min}자리 숫자여야 합니다.',
  'validation.phone_too_long': '전화번호는 최대 {max}자리 숫자까지 가능합니다.',
  'validation.phone_repeated': '이 번호는 유효하지 않은 것 같아요. 확인해 주세요.',
  'validation.request_required': '필요한 내용을 설명해 주세요.',
  'validation.request_too_short': '요청 내용을 최소 {min}자로 설명해 주세요.',
  'validation.request_too_long': '요청이 너무 깁니다. 줄여 주세요.',
  'validation.request_invalid': '요청을 말로 설명해 주세요.',
  'validation.preferred_time_too_long': '희망 시간이 너무 깁니다.',
  'validation.comment_too_long': '댓글이 너무 깁니다.',
  'notify.lead_created': '새 요청: {name} ({phone})\n요청: {summary}',
  'notify.lead_cancelled': '요청 취소됨: {name} ({phone})',
  'notify.escalation': '에스컬레이션: {reason}\n연락처: {contact}',
  'widget.title': '저희와 채팅하세요',
  'widget.subtitle': '보통 몇 분 안에 답변드립니다',
  'widget.placeholder': '메시지를 입력하세요…',
  'widget.send': '보내기',
  'widget.close': '닫기',
  'widget.typing': '입력 중…',
  'widget.lead_confirmed': '요청 접수됨',
  'widget.lead_cancelled': '요청 취소됨',
  'widget.escalate': '상담사와 대화하기',
  'widget.quick_replies': '빠른 답변',
  'widget.powered_by': 'MIA Consultant 제공',
  'widget.error': '메시지 전송 실패',
  'widget.retry': '다시 시도',
};

const JA: TranslationDictionary = {
  'system.greeting': 'こんにちは！{name}です。今日はどのようにお手伝いできますか？',
  'system.fallback': 'すみません、よく理解できませんでした。質問を言い換えていただけますか？',
  'system.error': 'こちらで問題が発生しました。しばらくしてからもう一度お試しください。',
  'system.rate_limited': 'メッセージの送信が速すぎます。数秒お待ちください。',
  'system.daily_limit': '本日のメッセージ上限に達しました。明日またお越しください。',
  'system.banned': 'メッセージが多すぎます。{minutes}分後にもう一度お試しください。',
  'system.thinking': '考え中…',
  'system.handoff': '担当者におつなぎします。連絡先をお知らせください。',
  'system.lead_created': 'ありがとうございます！ご依頼を受け付けました。近日中にご連絡します。',
  'system.lead_cancelled': 'ご依頼はキャンセルされました。いつでも新しく作成できます。',
  'system.lead_active': 'すでに進行中のご依頼があります：{summary}。',
  'system.no_active_lead': '現在、進行中のご依頼はありません。',
  'system.escalation_created': 'ご依頼を担当者に転送しました。',
  'validation.name_required': 'お名前を教えていただけますか？',
  'validation.name_too_short': '名前は{min}文字以上で入力してください。',
  'validation.name_invalid': '実際のお名前を入力してください。',
  'validation.phone_required': '電話番号を入力してください。',
  'validation.phone_letters': '電話番号に文字を含めることはできません。',
  'validation.phone_invalid_chars': '数字、スペース、+、-、( )のみ使用してください。',
  'validation.phone_too_short': '電話番号は{min}桁以上の数字が必要です。',
  'validation.phone_too_long': '電話番号は最大{max}桁までです。',
  'validation.phone_repeated': 'この番号は無効のようです。確認してください。',
  'validation.request_required': 'ご希望の内容をお聞かせください。',
  'validation.request_too_short': 'ご依頼を{min}文字以上でご説明ください。',
  'validation.request_too_long': 'ご依頼が長すぎます。短くしてください。',
  'validation.request_invalid': 'ご依頼を言葉でご説明ください。',
  'validation.preferred_time_too_long': '希望時間が長すぎます。',
  'validation.comment_too_long': 'コメントが長すぎます。',
  'notify.lead_created': '新しいご依頼：{name}（{phone}）\n内容：{summary}',
  'notify.lead_cancelled': 'ご依頼をキャンセルしました：{name}（{phone}）',
  'notify.escalation': 'エスカレーション：{reason}\n連絡先：{contact}',
  'widget.title': 'チャットで相談',
  'widget.subtitle': '通常数分以内に返信します',
  'widget.placeholder': 'メッセージを入力…',
  'widget.send': '送信',
  'widget.close': '閉じる',
  'widget.typing': '入力中…',
  'widget.lead_confirmed': 'ご依頼を送信しました',
  'widget.lead_cancelled': 'ご依頼をキャンセルしました',
  'widget.escalate': '担当者と話す',
  'widget.quick_replies': 'クイック返信',
  'widget.powered_by': 'MIA Consultant 提供',
  'widget.error': 'メッセージを送信できませんでした',
  'widget.retry': '再試行',
};

export const TRANSLATIONS: Record<BuiltInLanguage, TranslationDictionary> = {
  en: EN,
  ru: RU,
  es: ES,
  de: DE,
  fr: FR,
  pt: PT,
  uk: UK,
  pl: PL,
  tr: TR,
  it: IT,
  ar: AR,
  zh: ZH,
  ko: KO,
  ja: JA,
};

const VOICE_TRANSLATIONS: Record<BuiltInLanguage, Record<VoiceTranslationKey, string>> = {
  en: {
    'system.voice_disabled': 'Voice messages are not enabled on this server. Please send text instead.',
    'system.voice_empty': "I couldn't understand the voice message. Please try again or send text.",
  },
  ru: {
    'system.voice_disabled': 'Голосовые сообщения на этом сервере отключены. Пожалуйста, отправьте текст.',
    'system.voice_empty': 'Не удалось распознать голосовое сообщение. Попробуйте ещё раз или отправьте текст.',
  },
  es: {
    'system.voice_disabled': 'Los mensajes de voz no están habilitados en este servidor. Envía un texto, por favor.',
    'system.voice_empty': 'No pude entender el mensaje de voz. Inténtalo de nuevo o envía un texto.',
  },
  de: {
    'system.voice_disabled': 'Sprachnachrichten sind auf diesem Server nicht aktiviert. Bitte sende stattdessen Text.',
    'system.voice_empty': 'Ich konnte die Sprachnachricht nicht verstehen. Bitte versuche es erneut oder sende Text.',
  },
  fr: {
    'system.voice_disabled': 'Les messages vocaux ne sont pas activés sur ce serveur. Veuillez envoyer un texte.',
    'system.voice_empty': "Je n'ai pas compris le message vocal. Réessayez ou envoyez un texte.",
  },
  pt: {
    'system.voice_disabled': 'As mensagens de voz não estão ativadas neste servidor. Envie um texto, por favor.',
    'system.voice_empty': 'Não consegui entender a mensagem de voz. Tente novamente ou envie um texto.',
  },
  uk: {
    'system.voice_disabled': 'Голосові повідомлення на цьому сервері вимкнено. Будь ласка, надішліть текст.',
    'system.voice_empty': 'Не вдалося розпізнати голосове повідомлення. Спробуйте ще раз або надішліть текст.',
  },
  pl: {
    'system.voice_disabled': 'Wiadomości głosowe są wyłączone na tym serwerze. Wyślij tekst.',
    'system.voice_empty': 'Nie udało się rozpoznać wiadomości głosowej. Spróbuj ponownie lub wyślij tekst.',
  },
  tr: {
    'system.voice_disabled': 'Bu sunucuda sesli mesajlar etkin değil. Lütfen metin gönderin.',
    'system.voice_empty': 'Sesli mesajı anlayamadım. Tekrar deneyin veya metin gönderin.',
  },
  it: {
    'system.voice_disabled': 'I messaggi vocali non sono abilitati su questo server. Invia un testo, per favore.',
    'system.voice_empty': 'Non ho capito il messaggio vocale. Riprova o invia un testo.',
  },
  ar: {
    'system.voice_disabled': 'الرسائل الصوتية غير مفعّلة على هذا الخادم. يرجى إرسال نص.',
    'system.voice_empty': 'لم أتمكن من فهم الرسالة الصوتية. حاول مرة أخرى أو أرسل نصًا.',
  },
  zh: {
    'system.voice_disabled': '此服务器未启用语音消息。请发送文字。',
    'system.voice_empty': '无法识别语音消息，请重试或发送文字。',
  },
  ko: {
    'system.voice_disabled': '이 서버에서는 음성 메시지가 사용 설정되지 않았습니다. 텍스트를 보내 주세요.',
    'system.voice_empty': '음성 메시지를 이해하지 못했습니다. 다시 시도하거나 텍스트를 보내 주세요.',
  },
  ja: {
    'system.voice_disabled': 'このサーバーでは音声メッセージは無効です。テキストを送信してください。',
    'system.voice_empty': '音声メッセージを認識できませんでした。もう一度試すか、テキストを送信してください。',
  },
};

for (const lang of SUPPORTED_LANGUAGES) {
  Object.assign(TRANSLATIONS[lang], VOICE_TRANSLATIONS[lang]);
}

/* -------------------------------------------------------------------------------------------------
 * Language tags
 * ------------------------------------------------------------------------------------------------ */

export function isSupportedLanguage(value: unknown): value is BuiltInLanguage {
  return typeof value === 'string' && (SUPPORTED_LANGUAGES as readonly string[]).includes(value);
}

/**
 * Normalises browser/HTTP language tags to a supported primary subtag:
 * `ru-RU` -> `ru`, `EN_us` -> `en`, `zh-Hans-CN` -> `zh`. Unknown tags return `null`.
 */
export function normalizeLanguageTag(tag?: string | null): BuiltInLanguage | null {
  if (typeof tag !== 'string') return null;
  const trimmed = tag.trim();
  if (trimmed === '') return null;
  const primary = trimmed.toLowerCase().split(/[-_]/u)[0] ?? '';
  return isSupportedLanguage(primary) ? primary : null;
}

export function resolveLanguage(
  tag: string | null | undefined,
  fallback: SupportedLanguage = DEFAULT_LANGUAGE,
): SupportedLanguage {
  return normalizeLanguageTag(tag) ?? normalizeLanguageTag(fallback) ?? DEFAULT_LANGUAGE;
}

/**
 * Fallback handling for detection: supported tags get normalised (`ru-RU` -> `ru`), while an
 * unknown-but-provided language tag is preserved verbatim (lowercased) so no-signal texts keep
 * exactly what the caller asked for.
 */
function normalizeFallbackLanguage(fallbackLang: SupportedLanguage): SupportedLanguage {
  if (typeof fallbackLang !== 'string') return DEFAULT_LANGUAGE;
  const normalized = normalizeLanguageTag(fallbackLang);
  if (normalized !== null) return normalized;
  const trimmed = fallbackLang.trim().toLowerCase();
  return trimmed === '' ? DEFAULT_LANGUAGE : trimmed;
}

/* -------------------------------------------------------------------------------------------------
 * Script + stopword detection
 * ------------------------------------------------------------------------------------------------ */

const SCRIPT_PATTERNS = {
  latin: /\p{Script=Latin}/u,
  cyrillic: /\p{Script=Cyrillic}/u,
  arabic: /\p{Script=Arabic}/u,
  han: /\p{Script=Han}/u,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  hangul: /\p{Script=Hangul}/u,
} as const;

const LETTER_RE = /\p{L}/u;
const UK_MARKER_RE = /[іїєґ]/iu;

type LatinLanguage = 'en' | 'es' | 'de' | 'fr' | 'pt' | 'it' | 'pl' | 'tr';

const LATIN_STOPWORDS: Record<LatinLanguage, readonly string[]> = {
  en: [
    'the', 'and', 'is', 'are', 'was', 'were', 'you', 'your', 'have', 'has', 'for', 'with', 'this', 'that',
    'what', 'when', 'where', 'how', 'why', 'can', 'could', 'would', 'should', 'please', 'hello', 'hi', 'hey',
    'thanks', 'thank', 'want', 'need', 'order', 'price', 'my', 'me', 'we', 'our', 'from', 'not', 'but',
    'there', 'here', 'about', 'help', 'book', 'booking',
  ],
  es: [
    'el', 'los', 'las', 'que', 'en', 'por', 'para', 'con', 'una', 'es', 'mi', 'usted', 'cómo', 'qué', 'hola',
    'gracias', 'quiero', 'necesito', 'precio', 'pedido', 'cuándo', 'dónde', 'hay', 'puedo', 'favor',
    'reservar', 'cita', 'su', 'sus', 'muy', 'pero', 'porque', 'como', 'también', 'servicio',
  ],
  de: [
    'der', 'die', 'das', 'und', 'ist', 'nicht', 'ich', 'sie', 'wir', 'mit', 'für', 'auf', 'eine', 'von', 'wie',
    'was', 'hallo', 'danke', 'bitte', 'möchte', 'brauche', 'preis', 'bestellung', 'termin', 'wann', 'wo',
    'gibt', 'kann', 'mein', 'meine', 'haben', 'sind', 'aber', 'weil', 'auch', 'gerne',
  ],
  fr: [
    'les', 'des', 'est', 'je', 'vous', 'nous', 'pour', 'avec', 'pas', 'une', 'du', 'que', 'qui', 'comment',
    'bonjour', 'merci', 'veux', 'besoin', 'prix', 'commande', 'quand', 'où', 'suis', 'plaît', 'réserver',
    'rendez', 'mon', 'ma', 'mais', 'parce', 'aussi', 'service', 'bonsoir',
  ],
  pt: [
    'os', 'as', 'que', 'em', 'para', 'com', 'uma', 'é', 'eu', 'você', 'nós', 'como', 'olá', 'obrigado',
    'quero', 'preciso', 'preço', 'pedido', 'quando', 'onde', 'tem', 'pode', 'favor', 'agendar', 'meu',
    'minha', 'mas', 'porque', 'também', 'serviço',
  ],
  it: [
    'gli', 'che', 'una', 'per', 'con', 'non', 'è', 'io', 'voi', 'noi', 'come', 'ciao', 'grazie', 'voglio',
    'bisogno', 'prezzo', 'ordine', 'quando', 'dove', 'può', 'favore', 'prenotare', 'mio', 'mia', 'ma',
    'perché', 'anche', 'servizio', 'buongiorno', 'mi',
  ],
  pl: [
    'nie', 'że', 'jest', 'jak', 'wy', 'mój', 'moja', 'dla', 'proszę', 'cześć', 'dziękuję', 'chcę',
    'potrzebuję', 'cena', 'zamówienie', 'kiedy', 'gdzie', 'można', 'mamy', 'jestem', 'ale', 'ponieważ',
    'także', 'usługa', 'dzień', 'dobry',
  ],
  tr: [
    'bir', 'bu', 'için', 'ile', 'değil', 'ben', 'benim', 'biz', 'siz', 'nasıl', 'merhaba', 'teşekkür',
    'istiyorum', 'ihtiyacım', 'fiyat', 'sipariş', 'zaman', 'nerede', 'var', 'mı', 'mi', 'ama', 'çünkü',
    'hizmet', 'günaydın', 'lütfen',
  ],
};

/** Diacritics that strongly indicate a single supported language. */
const UNIQUE_DIACRITICS: Record<LatinLanguage, readonly string[]> = {
  en: [],
  es: ['ñ', '¿', '¡'],
  de: ['ß'],
  fr: ['œ', 'æ', 'ê', 'ë', 'î', 'ï', 'ô', 'û', 'ù'],
  pt: ['ã', 'õ'],
  it: ['ì', 'ò'],
  pl: ['ą', 'ę', 'ł', 'ś', 'ź', 'ż', 'ć', 'ń'],
  tr: ['ı', 'ğ', 'ş'],
};

const LATIN_ORDER: readonly LatinLanguage[] = ['en', 'es', 'de', 'fr', 'pt', 'it', 'pl', 'tr'];

interface ScriptCounts {
  letters: number;
  latin: number;
  cyrillic: number;
  arabic: number;
  han: number;
  kana: number;
  hangul: number;
}

function countScripts(text: string): ScriptCounts {
  const counts: ScriptCounts = { letters: 0, latin: 0, cyrillic: 0, arabic: 0, han: 0, kana: 0, hangul: 0 };
  for (const char of text) {
    if (!LETTER_RE.test(char)) continue;
    counts.letters += 1;
    if (SCRIPT_PATTERNS.kana.test(char)) {
      counts.kana += 1;
      continue;
    }
    if (SCRIPT_PATTERNS.hangul.test(char)) {
      counts.hangul += 1;
      continue;
    }
    if (SCRIPT_PATTERNS.han.test(char)) {
      counts.han += 1;
      continue;
    }
    if (SCRIPT_PATTERNS.arabic.test(char)) {
      counts.arabic += 1;
      continue;
    }
    if (SCRIPT_PATTERNS.cyrillic.test(char)) {
      counts.cyrillic += 1;
      continue;
    }
    if (SCRIPT_PATTERNS.latin.test(char)) {
      counts.latin += 1;
    }
  }
  return counts;
}

function normalizeForMatching(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function scoreLatinLanguages(text: string): Map<LatinLanguage, number> {
  const scores = new Map<LatinLanguage, number>(LATIN_ORDER.map((lang) => [lang, 0]));
  const normalized = normalizeForMatching(text);
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];

  for (const token of tokens) {
    if (token.length < 2) continue;
    const weight = 1 + Math.min(token.length, 10) * 0.1;
    for (const lang of LATIN_ORDER) {
      if (LATIN_STOPWORDS[lang].includes(token)) {
        scores.set(lang, (scores.get(lang) ?? 0) + weight);
      }
    }
  }

  const lowered = text.toLowerCase();
  for (const lang of LATIN_ORDER) {
    let bonus = 0;
    for (const diacritic of UNIQUE_DIACRITICS[lang]) {
      if (lowered.includes(diacritic)) bonus += 1;
    }
    if (bonus > 0) {
      scores.set(lang, (scores.get(lang) ?? 0) + Math.min(bonus, 2));
    }
  }

  return scores;
}

/**
 * Detects the client's language from message text.
 *
 * Scripts are detected first; Latin languages are scored by weighted stopwords and unique
 * diacritics. Texts without enough signal (numbers, `"ok"`, emoji, very short fragments) keep
 * `fallbackLang` instead of guessing.
 */
export function detectLanguage(text: string, fallbackLang: SupportedLanguage = DEFAULT_LANGUAGE): SupportedLanguage {
  const fallback = normalizeFallbackLanguage(fallbackLang);
  if (typeof text !== 'string') return fallback;

  const trimmed = text.trim();
  if (trimmed.length === 0) return fallback;

  const counts = countScripts(trimmed);
  if (counts.letters === 0) return fallback;
  const ratio = (value: number): number => value / counts.letters;

  if (counts.kana > 0 && ratio(counts.kana) >= 0.05) return 'ja';
  if (counts.hangul > 0 && ratio(counts.hangul) >= 0.2) return 'ko';
  if (counts.han > 0 && ratio(counts.han) >= 0.2) return 'zh';
  if (counts.arabic > 0 && ratio(counts.arabic) >= 0.2) return 'ar';
  if (counts.cyrillic > 0 && ratio(counts.cyrillic) >= 0.2) {
    return UK_MARKER_RE.test(trimmed) ? 'uk' : 'ru';
  }

  if (counts.latin === 0) return fallback;

  const scores = scoreLatinLanguages(trimmed);
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  if (!best || best[1] < 1) return fallback;

  const fallbackAsLatin = isLatinLanguage(fallback) ? scores.get(fallback) ?? 0 : 0;
  // Prefer the caller's language when the evidence is effectively tied.
  if (fallbackAsLatin > 0 && fallbackAsLatin >= best[1] - 0.5) return fallback;
  if (second && second[1] > 0 && best[1] - second[1] < 0.35) {
    if (fallbackAsLatin === best[1] || fallback === best[0]) return fallback;
  }

  return best[0];
}

function isLatinLanguage(lang: SupportedLanguage): lang is LatinLanguage {
  return (LATIN_ORDER as readonly string[]).includes(lang);
}

/* -------------------------------------------------------------------------------------------------
 * Translations
 * ------------------------------------------------------------------------------------------------ */

export type TranslationVars = Record<string, string | number>;

function interpolate(template: string, vars?: TranslationVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/gu, (match, key: string) => {
    const value = vars[key];
    return value === undefined ? match : String(value);
  });
}

/**
 * Translates a stable message id into the requested language.
 * Unknown languages fall back to English; missing keys return the key itself (never throws).
 */
export function t(
  lang: SupportedLanguage | null | undefined,
  key: TranslationKey,
  vars?: TranslationVars,
): string {
  const normalized = normalizeLanguageTag(lang) ?? DEFAULT_LANGUAGE;
  const dictionary = TRANSLATIONS[normalized] ?? TRANSLATIONS[DEFAULT_LANGUAGE];
  const template = dictionary[key] ?? TRANSLATIONS[DEFAULT_LANGUAGE][key] ?? key;
  return interpolate(template, vars);
}
