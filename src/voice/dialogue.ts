import type { Ask, AskService, AskStore, VoiceQuestionRef } from '../asks';
import { truncateForSpeech, VoiceService } from './voice.service';
import { VOICE_ANSWER_ACCEPTED, VOICE_QUESTION_SKIPPED, voiceFollowupPrefix } from './followup';

const REPEAT = /^(повтори|следующий вопрос|что там|какой вопрос|вопрос|что спраш[а-яё]*|ещ[ёе] раз)$/iu;
const SKIP = /^(пропусти|пропусти вопрос|пропуск вопроса|пропустить|отмени|отменить|неважно|не важно|потом|позже|дальше|следующий)$/iu;
const COUNT = /^(сколько( вопросов| их)?|очередь)$/iu;
const LIST = /^(какие (есть )?вопросы( в очереди)?|очередь вопросов|что в очереди|прочитай вопросы)$/iu;
const CONTINUE = /^(прочитай|продолжай)$/iu;
const YES = /^да$/iu;
const NO = /^(нет|не надо)$/iu;
const HELP = 'Здесь отвечают на вопросы из human for ai. Ещё умею: повтори, пропусти, какие вопросы, сколько вопросов.';
const CONTINUE_LIST = ' Чтобы продолжить список, скажите «продолжай».';
const READ_BY_NUMBER = ' Остальные вопросы можно прочитать по номеру.';
export const VOICE_REPLY_LIMIT = 1024;

const OPTION_WORDS = [
  ['один', 'первый'], ['два', 'второй'], ['три', 'третий'],
  ['четыре', 'четвёртый', 'четвертый'], ['пять', 'пятый'],
  ['шесть', 'шестой'], ['семь', 'седьмой'], ['восемь', 'восьмой'],
  ['девять', 'девятый'], ['десять', 'десятый'],
  ['одиннадцать', 'одиннадцатый'], ['двенадцать', 'двенадцатый'],
];

interface QueueCursor {
  questionId: string;
}

export interface VoiceDialogueState {
  offer?: { cursor?: QueueCursor };
  question?: VoiceQuestionRef;
}

export interface VoiceDialogueReply {
  text: string;
  state: VoiceDialogueState;
}

interface VoiceDialogueOptions {
  fresh?: boolean;
  requireRead?: boolean;
  inlineNext?: boolean;
  canContinue?: boolean;
  optionConfirmation?: string;
  skillLaunch?: { ask: Ask; deviceId: string; alreadyRead: boolean };
}

const voice = new VoiceService();

export function normalizeUtterance(text: string): string {
  return text.trim().replace(/^[\s,.!?…—–-]+|[\s,.!?…—–-]+$/g, '');
}

export function isVoiceQueueList(utterance: string): boolean {
  return LIST.test(utterance);
}

export function isVoiceQuestionRepeat(utterance: string): boolean {
  return REPEAT.test(utterance);
}

function spokenNumber(word: string): number {
  const wordIndex = OPTION_WORDS.findIndex((words) => words.includes(word.toLowerCase()));
  return wordIndex >= 0 ? wordIndex + 1 : Number(word);
}

export function voiceQuestionNumber(utterance: string): number | undefined {
  const number = /^вопрос\s+([0-9]+|[а-яё]+)$/iu.exec(utterance)?.[1];
  if (number) {
    const index = spokenNumber(number);
    if (!Number.isNaN(index)) return index;
  }
}

export function voiceOption(utterance: string, optionCount: number): number | undefined {
  if (!optionCount) return;
  const choice = /^(?:(?:вариант|ответ)\s+)?([0-9]+|[а-яё]+)(?:\s+вариант)?$/iu.exec(utterance)?.[1];
  if (!choice) return;

  const index = spokenNumber(choice);
  if (Number.isInteger(index) && index >= 1 && index <= optionCount) return index;
}

function reply(text: string, state: VoiceDialogueState = {}): VoiceDialogueReply {
  return { text: truncateForSpeech(text, VOICE_REPLY_LIMIT), state };
}

function questionRef(ask: Ask): VoiceQuestionRef {
  return { id: ask.id, attempt: ask.attempt ?? 0 };
}

function questionEntry(ask: Ask, number: number, limit: number): string {
  const prefix = `Вопрос ${number}: `;
  const text = voice.phrase({
    ...ask,
    includeQuestionWithOptions: true,
    includeRecipient: false,
    maxLength: limit - prefix.length - 1,
  }).replace(/\s+/g, ' ');
  return prefix + text + (/[.!?…]$/.test(text) ? '' : '.');
}

export function numberedVoiceReply(queue: Ask[], number: number, limit = VOICE_REPLY_LIMIT): VoiceDialogueReply {
  if (!queue.length) return reply('Вопросов в очереди нет.');
  const found = queue[number - 1];
  const ask = found ?? queue[0];
  const prefix = found ? '' : 'Такого вопроса нет. ';
  return reply(prefix + questionEntry(ask, found ? number : 1, limit - prefix.length), {
    question: questionRef(ask),
  });
}

export function queuePage(queue: Ask[], canContinue: boolean, startNumber = 0, maxLength = VOICE_REPLY_LIMIT): VoiceDialogueReply {
  if (queue.length === 0) return reply(startNumber ? 'Больше вопросов нет.' : 'Очередь пуста.');

  const entries: string[] = [];
  const suffix = canContinue ? CONTINUE_LIST : READ_BY_NUMBER;
  let usedLength = 0;
  for (const [index, ask] of queue.entries()) {
    const moreLength = index < queue.length - 1 ? suffix.length : 0;
    const limit = maxLength - moreLength;
    const entry = questionEntry(ask, startNumber + index + 1, limit);
    if (entries.length > 0 && usedLength + entry.length > limit) break;

    entries.push(entry);
    usedLength += entry.length + 1;
  }

  const question = questionRef(queue[entries.length - 1]);
  const text = entries.join(' ');
  if (entries.length === queue.length) return reply(text, { question });
  if (!canContinue) return reply(text + suffix, { question });
  const cursor = { questionId: question.id };
  return reply(text + suffix, { question, offer: { cursor } });
}

export function voiceDialogue(
  { store, service }: { store: AskStore; service: AskService },
  utterance: string,
  state: VoiceDialogueState,
  options: VoiceDialogueOptions,
): VoiceDialogueReply {
  const queue = (afterQuestionId?: string, now = Date.now()) =>
    store.voicePending(now, afterQuestionId).filter((ask) => ask.kind === 'text');
  const canContinue = options.canContinue ?? true;

  if (options.skillLaunch) {
    const { ask, deviceId, alreadyRead } = options.skillLaunch;
    const question = questionRef(ask);
    if (alreadyRead) return reply('Слушаю.', { question });
    service.beginVoiceAnnouncement(question)?.confirm({ provider: 'salute', deviceId });
    return reply(voice.phrase({ ...ask, includeQuestionWithOptions: true, maxLength: VOICE_REPLY_LIMIT }), { question });
  }

  function announce(result: VoiceDialogueReply): VoiceDialogueReply {
    if (result.state.question) service.beginVoiceAnnouncement(result.state.question)?.confirm();
    return result;
  }

  function read(ask: Ask, prefix = '', withOptions = false, includeRecipient = true): VoiceDialogueReply {
    const text = voice.phrase({
      ...ask,
      includeQuestionWithOptions: withOptions,
      includeRecipient,
      maxLength: VOICE_REPLY_LIMIT - prefix.length,
    });
    return announce(reply(prefix + text, { question: questionRef(ask) }));
  }

  if (COUNT.test(utterance)) {
    const count = queue().length;
    if (!count) return reply('Очередь пуста.');
    if (!canContinue) return reply(`В очереди ${count}.`);
    return reply(`В очереди ${count}. Прочитать вопросы?`, { offer: {} });
  }
  const number = voiceQuestionNumber(utterance);
  if (number !== undefined) return announce(numberedVoiceReply(queue(), number));
  if (isVoiceQueueList(utterance)) return announce(queuePage(queue(), canContinue));
  if (state.offer && (CONTINUE.test(utterance) || (!state.question && YES.test(utterance)))) {
    const { cursor } = state.offer;
    const questionId = typeof cursor?.questionId === 'string' ? cursor.questionId : undefined;
    if (!questionId) return announce(queuePage(queue(), canContinue));
    const now = Date.now();
    const remaining = queue(questionId, now);
    if (!remaining.length) return reply('Больше вопросов нет.');
    return announce(queuePage(remaining, canContinue, queue(undefined, now).length - remaining.length));
  }
  if (state.offer && !state.question && NO.test(utterance)) return reply('Хорошо.');

  const head = service.currentVoiceQuestion();
  const expected = head ? questionRef(head) : undefined;
  const repeat = isVoiceQuestionRepeat(utterance);
  if (!utterance || repeat || (options.requireRead && !state.question)) {
    const ask = head ?? service.scheduledVoiceQuestion();
    if (!ask) return reply(options.fresh ? `Вопросов нет. ${HELP}` : 'Вопросов нет.');
    return read(ask, '', !head || repeat || options.requireRead);
  }

  if (state.question && (state.question.id !== expected?.id || state.question.attempt !== expected?.attempt)) {
    const confirmed = store.confirmedVoiceQuestion();
    if (!confirmed || confirmed.id !== expected?.id || confirmed.attempt !== expected.attempt ||
        !store.pendingVoiceQuestion(state.question)) {
      return reply('Вопрос уже закрыт. Скажите «повтори», чтобы прочитать текущий вопрос.');
    }
  }

  if (!head) {
    const scheduled = service.scheduledVoiceQuestion();
    if (scheduled) return read(scheduled, '', true);
  }

  function afterClose(prefix: string): VoiceDialogueReply {
    const next = service.scheduledVoiceQuestion();
    if (!next) return reply(prefix);
    if (options.inlineNext === false || next.strictStation || next.silent) {
      service.speakHead();
      return reply(prefix);
    }
    return read(next, voiceFollowupPrefix(prefix, queue().length), true, false);
  }

  if (SKIP.test(utterance)) {
    return service.skipVoiceHead(expected) ? afterClose(VOICE_QUESTION_SKIPPED) : reply('Очередь пуста.');
  }

  const option = voiceOption(utterance, head?.options.length ?? 0);
  const answered = service.answerVoiceHead(option === undefined ? utterance : String(option), expected);
  if (!answered) return reply('Сейчас никто не спрашивает, ответ некому передать.');
  return afterClose(VOICE_ANSWER_ACCEPTED);
}
