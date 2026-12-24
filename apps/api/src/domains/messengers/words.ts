/** What the bot says itself, apart from the assistant's answers: in the person's language, or for an unknown account in its own. */
import { MESSENGER_NAMES } from '@ordi/shared';
import type { MessengerAdapter } from './adapter';

export type BotLocale = 'en' | 'uk';

export const botLocale = (language: string | null | undefined): BotLocale => (language?.toLowerCase().startsWith('uk') ? 'uk' : 'en');

const WORDS = {
  /** The one line for anybody who is not linked: a stranger, a wrong, used or expired code alike (KD10). It names nobody. */
  stranger: {
    en: 'This bot talks only with people who have connected it. If that is you, open your profile in ordi and connect it there, under "Assistant in messengers".',
    uk: 'Цей бот розмовляє лише з тими, хто його підключив. Якщо це ви, відкрийте свій профіль в ordi і підключіть його там, у розділі «Асистент у месенджерах».',
  },
  linked: {
    en: 'Connected, {name}. Write what needs to be done, and I will do it in ordi with your access: "add a task to WEB: check the form", "log 2 hours on WEB-12", "what is on my list today".\n\n{new} starts another conversation, {stop} stops the current one, {help} reminds you of this.',
    uk: 'Підключено, {name}. Напишіть, що треба зробити, і я зроблю це в ordi з вашим доступом: «додай задачу у WEB: перевірити форму», «залогуй 2 години на WEB-12», «що в мене сьогодні».\n\n{new} починає іншу розмову, {stop} зупиняє поточну, {help} нагадує про це.',
  },
  alreadyLinked: { en: 'This chat is already connected to your ordi.', uk: 'Цей чат уже підключено до вашого ordi.' },
  otherAccount: {
    en: 'This {name} account is already connected to ordi. Disconnect it in your profile first, then use a new code.',
    uk: 'Цей акаунт {name} уже підключено до ordi. Спершу відключіть його у своєму профілі, а тоді скористайтеся новим кодом.',
  },
  unlinked: { en: 'This chat is disconnected from ordi.', uk: 'Цей чат відключено від ordi.' },
  help: {
    en: 'I am the ordi assistant. Write what needs to be done, and I will do it with your access. Anything that cannot be undone waits for your approval: I send it here with buttons.\n\nForward me a message and say what to do with it. {goOn}\n\n{new} starts another conversation\n{stop} stops what I am doing\n{help} shows this',
    uk: 'Я асистент ordi. Напишіть, що треба зробити, і я зроблю це з вашим доступом. Усе, що не можна скасувати, чекає на ваше погодження: я надсилаю це сюди з кнопками.\n\nПерешліть мені повідомлення і скажіть, що з ним зробити. {goOn}\n\n{new} починає іншу розмову\n{stop} зупиняє те, що я роблю\n{help} показує цю підказку',
  },
  /** How an older answer is gone on from: `goOn` of the help, by whether the messenger has threads. */
  goOnReply: { en: 'Reply to one of my older answers to go on from it.', uk: 'Дайте відповідь на мою давнішу відповідь, щоб продовжити з неї.' },
  goOnThread: { en: 'Write in the thread of one of my older answers to go on from it: I answer in the same thread.', uk: 'Напишіть у треді моєї давнішої відповіді, щоб продовжити з неї: я відповім у тому самому треді.' },
  fresh: { en: 'A new conversation. What needs to be done?', uk: 'Нова розмова. Що треба зробити?' },
  stopped: { en: 'Stopped.', uk: 'Зупинено.' },
  nothingToStop: { en: 'Nothing is running now.', uk: 'Зараз нічого не виконується.' },
  /** Added to the help where voice messages are understood. */
  helpVoice: { en: 'You can also send a voice message.', uk: 'Можна й надіслати голосове повідомлення.' },
  /** Added to the help, by whether they are on. */
  helpSuggestionsOff: { en: '{suggestionsOn} also sends you what ordi notices, with buttons', uk: '{suggestionsOn} надсилатиме сюди й те, що помічає ordi, з кнопками' },
  helpSuggestionsOn: { en: '{suggestionsOff} stops sending you what ordi notices', uk: '{suggestionsOff} більше не надсилатиме те, що помічає ordi' },
  suggestionsOn: {
    en: 'What ordi notices will come here too: at most {limit} a day, on working days from {from} to {to}, the same as in your Inbox. {askAbout} {suggestionsOff} turns this off.',
    uk: 'Те, що помічає ordi, приходитиме й сюди: щонайбільше {limit} на день, у робочі дні з {from} до {to}, те саме, що у Вхідних. {askAbout} {suggestionsOff} вимикає це.',
  },
  /** How a suggestion is asked about: `askAbout`, by whether the messenger has threads. */
  askInReply: { en: 'Reply to one to ask about it.', uk: 'Щоб запитати про підказку, дайте на неї відповідь.' },
  askInThread: { en: 'Write in the thread of one to ask about it.', uk: 'Щоб запитати про підказку, напишіть у її треді.' },
  /** Switched on here, and off in ordi. */
  suggestionsNowhere: { en: 'Suggestions are switched off in ordi, so nothing will come yet. Your profile has the switch: {link}', uk: 'Підказки вимкнено в ordi, тож поки нічого не прийде. Перемикач є у вашому профілі: {link}' },
  /** They came to another messenger until now. */
  suggestionsMoved: { en: 'They come to one messenger at a time: no longer to {other}.', uk: 'Вони приходять в один месенджер: у {other} більше не приходитимуть.' },
  suggestionsNoAmounts: { en: 'Those about invoices and money stay in ordi: amounts are not shown here.', uk: 'Підказки про рахунки й гроші лишаються в ordi: суми тут не показуються.' },
  suggestionsOff: { en: 'What ordi notices will no longer come here. It is still in your Inbox. {suggestionsOn} turns it on again.', uk: 'Те, що помічає ordi, більше сюди не приходитиме. Воно й далі є у Вхідних. {suggestionsOn} вмикає знову.' },
  heard: { en: 'Heard: ', uk: 'Розпізнано: ' },
  /** Once per link and service, before the first recording goes there. */
  voiceTold: {
    en: 'Your voice messages go to {name}, the service your workspace connected, with the names of your projects as hints. ordi does not keep the recordings.',
    uk: 'Ваші голосові повідомлення отримує {name}, сервіс, який підключив ваш воркспейс, разом із назвами ваших проєктів як підказками. ordi записів не зберігає.',
  },
  voiceOff: {
    en: 'I cannot listen to voice messages: your workspace has not connected speech recognition. Someone who manages agents in ordi can do it. Please write it for now.',
    uk: 'Я не можу слухати голосові: у вашому воркспейсі не підключено розпізнавання мовлення. Це може зробити той, хто керує агентами в ordi. А поки напишіть, будь ласка.',
  },
  voiceOffManager: {
    en: 'I cannot listen to voice messages yet: speech recognition is not connected. You can connect it on the Voice card: {link}. Please write it for now.',
    uk: 'Я ще не можу слухати голосові: розпізнавання мовлення не підключено. Підключити його можна в картці «Голос»: {link}. А поки напишіть, будь ласка.',
  },
  voiceTooLong: { en: 'This recording is too long. I can listen to at most 3 minutes and 10 MB.', uk: 'Цей запис завеликий. Я можу прослухати щонайбільше 3 хвилини і 10 МБ.' },
  voiceBadType: { en: 'I cannot listen to a file of this type. Send a voice message or write it.', uk: 'Я не можу прослухати файл такого типу. Надішліть голосове повідомлення або напишіть.' },
  voiceNothing: { en: 'I heard nothing in this recording. Please try again or write it.', uk: 'У цьому записі нічого не чути. Спробуйте ще раз або напишіть.' },
  voiceLimit: { en: 'You have sent too many recordings within an hour. Please write it, or try again later.', uk: 'Забагато записів за годину. Напишіть, будь ласка, або спробуйте пізніше.' },
  voiceDown: { en: 'Speech recognition does not answer right now, so I have not heard this message. Send it again in a few minutes or write it.', uk: 'Розпізнавання мовлення зараз не відповідає, тож це повідомлення не прослухано. Надішліть його ще раз за кілька хвилин або напишіть.' },
  voiceRefused: { en: 'Speech recognition refused this message, so I have not heard it. Please write it. If this keeps happening, tell someone who manages agents in ordi.', uk: 'Сервіс розпізнавання не прийняв це повідомлення, тож його не прослухано. Напишіть, будь ласка. Якщо це повторюється, скажіть тому, хто керує агентами в ordi.' },
  voiceNotFetched: { en: 'I could not get this recording from {name}. Please send it again.', uk: 'Не вдалося отримати цей запис із {name}. Надішліть його ще раз, будь ласка.' },
  noFiles: { en: 'I cannot open files here yet. Please write what needs to be done.', uk: 'Я поки не відкриваю тут файли. Напишіть, будь ласка, що треба зробити.' },
  tooMany: { en: 'That is too many messages at once. Please wait a few minutes: the last ones were not read.', uk: 'Забагато повідомлень одразу. Зачекайте кілька хвилин: останні не прочитано.' },
  broken: { en: 'I could not read this message. Please send it again.', uk: 'Не вдалося прочитати це повідомлення. Надішліть його ще раз.' },
  failed: { en: 'I could not finish this. The conversation is in ordi: {link}', uk: 'Не вдалося завершити. Розмова є в ordi: {link}' },
  notStarted: { en: 'I did not start on what you wrote last. {reason}', uk: 'Я не взявся за те, що ви написали останнім. {reason}' },
  notContinued: { en: 'I did not go on after your decision. {reason}', uk: 'Після вашого рішення я не продовжив. {reason}' },
  waitsForClaude: { en: 'Claude\'s limit is used up for now. I will go on at {time}.', uk: 'Ліміт Claude поки вичерпано. Я продовжу о {time}.' },
  /** More of them than messages are sent for. */
  moreApprovals: { en: 'More actions wait for your approval in ordi ({count}): {link}', uk: 'Ще чекають на ваше погодження в ordi ({count}): {link}' },
  detached: { en: 'What may be shown here has changed, so this answer is only in ordi: {link}. Write again to start anew.', uk: 'Змінилося те, що можна тут показувати, тож ця відповідь є лише в ordi: {link}. Напишіть ще раз, щоб почати знову.' },
} as const satisfies Record<string, Record<BotLocale, string>>;

export type BotWord = keyof typeof WORDS;

/** What the lines that explain the bot need of its messenger. */
export function wordsFor(adapter: Pick<MessengerAdapter, 'provider' | 'commands' | 'threads'>, locale: BotLocale): Record<string, string> {
  return {
    ...adapter.commands[locale], name: MESSENGER_NAMES[adapter.provider],
    goOn: WORDS[adapter.threads ? 'goOnThread' : 'goOnReply'][locale], askAbout: WORDS[adapter.threads ? 'askInThread' : 'askInReply'][locale],
  };
}

export function say(locale: BotLocale, word: BotWord, vars: Record<string, string> = {}): string {
  return WORDS[word][locale].replace(/\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole);
}
