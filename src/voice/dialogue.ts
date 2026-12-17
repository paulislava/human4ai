import type { Ask, AskService, AskStore, VoiceQuestionRef } from '../asks';
import { clean, truncateForSpeech, VoiceService } from './voice.service';

const REPEAT = /^(повтори|что там|какой вопрос|вопрос|что спраш[а-яё]*|ещ[ёе] раз)$/iu;
const SKIP = /^(пропусти|пропусти вопрос|пропуск вопроса|пропустить|отмени|отменить|неважно|не важно|потом|позже|дальше|следующий)$/iu;
const COUNT = /^(сколько( вопросов| их)?|очередь)$/iu;
const LIST = /^(какие (есть )?вопросы( в очереди)?|очередь вопросов|что в очереди|прочитай вопросы)$/iu;
const YES = /^(да|прочитай|продолжай)$/iu;
const NO = /^(нет|не надо)$/iu;
const HELP = 'Здесь отвечают на вопросы из human for ai. Ещё умею: повтори, пропусти, какие вопросы, сколько вопросов.';
const CONTINUE_LIST = ' Продолжить список?';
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
  questionNumber: number;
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
}

const voice = new VoiceService();

export function normalizeUtterance(text: string): string {
  return text.trim().replace(/^[\s,.!?…—–-]+|[\s,.!?…—–-]+$/g, '');
}

export function isVoiceQueueList(utterance: string): boolean {
  return LIST.test(utterance);
}

export function voiceOption(utterance: string, optionCount: number): number | undefined {
  if (!optionCount) return;
  const choice = /^(?:(?:вариант|ответ)\s+)?([0-9]+|[а-яё]+)(?:\s+вариант)?$/iu.exec(utterance)?.[1];
  if (!choice) return;

  const wordIndex = OPTION_WORDS.findIndex((words) => words.includes(choice.toLowerCase()));
  const index = wordIndex >= 0 ? wordIndex + 1 : Number(choice);
  if (Number.isInteger(index) && index >= 1 && index <= optionCount) return index;
}

function reply(text: string, state: VoiceDialogueState = {}): VoiceDialogueReply {
  return { text: truncateForSpeech(text, VOICE_REPLY_LIMIT), state };
}

export function queuePage(queue: Ask[], canContinue: boolean, startNumber = 0): VoiceDialogueReply {
  if (queue.length === 0) return reply(startNumber ? 'Больше вопросов нет.' : 'Очередь пуста.');

  const entries: string[] = [];
  let usedLength = 0;
  for (const [index, ask] of queue.entries()) {
    const entry = `${startNumber + index + 1}. ${clean(ask.question).replace(/\s+/g, ' ')}`;
    const moreLength = index < queue.length - 1 ? CONTINUE_LIST.length : 0;
    const limit = VOICE_REPLY_LIMIT - moreLength;
    if (entries.length > 0 && usedLength + entry.length > limit) break;

    entries.push(truncateForSpeech(entry, limit));
    usedLength += entries[entries.length - 1].length + 1;
  }

  if (!canContinue || entries.length === queue.length) return reply(entries.join(' '));
  const cursor = {
    questionId: queue[entries.length - 1].id,
    questionNumber: startNumber + entries.length,
  };
  return reply(entries.join(' ') + CONTINUE_LIST, { offer: { cursor } });
}

export function voiceDialogue(
  { store, service }: { store: AskStore; service: AskService },
  utterance: string,
  state: VoiceDialogueState,
  options: VoiceDialogueOptions,
): VoiceDialogueReply {
  const queue = (afterQuestionId?: string) =>
    store.voicePending(Date.now(), afterQuestionId).filter((ask) => ask.kind === 'text');
  const canContinue = options.canContinue ?? true;

  function read(ask: Ask, prefix = '', withOptions = false): VoiceDialogueReply {
    if (ask.spokenAt === null) store.update(ask.id, { spokenAt: Date.now() });
    const text = voice.phrase({
      ...ask,
      includeQuestionWithOptions: withOptions,
      maxLength: VOICE_REPLY_LIMIT - prefix.length,
    });
    return reply(prefix + text, { question: { id: ask.id, attempt: ask.attempt ?? 0 } });
  }

  if (COUNT.test(utterance)) {
    const count = queue().length;
    if (!count) return reply('Очередь пуста.');
    if (!canContinue) return reply(`В очереди ${count}.`);
    return reply(`В очереди ${count}. Прочитать вопросы?`, { offer: {} });
  }
  if (isVoiceQueueList(utterance)) return queuePage(queue(), canContinue);
  if (state.offer && YES.test(utterance)) {
    const { cursor } = state.offer;
    const questionId = typeof cursor?.questionId === 'string' ? cursor.questionId : undefined;
    const number = cursor?.questionNumber;
    const questionNumber = typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : 0;
    return queuePage(queue(questionId), canContinue, questionNumber);
  }
  if (state.offer && NO.test(utterance)) return reply('Хорошо.');

  const head = service.currentVoiceQuestion();
  const repeat = REPEAT.test(utterance);
  if (!utterance || repeat || (options.requireRead && !state.question)) {
    if (!head) return reply(options.fresh ? `Вопросов нет. ${HELP}` : 'Вопросов нет.');
    return read(head, '', repeat || options.requireRead);
  }

  if (state.question && !service.currentVoiceQuestion(state.question)) {
    return reply('Вопрос уже закрыт. Скажите «повтори», чтобы прочитать текущий вопрос.');
  }

  function afterClose(prefix: string): VoiceDialogueReply {
    const next = service.currentVoiceQuestion();
    if (!next) return reply(prefix + ' Очередь пуста.');
    if (options.inlineNext === false || next.strictStation || next.silent) {
      service.speakHead();
      return reply(prefix + ' В очереди есть следующий вопрос.');
    }
    return read(next, prefix + (prefix === 'Пропустил.' ? ' Следующий: ' : ' Следующий вопрос: '), options.requireRead);
  }

  const expected = head ? { id: head.id, attempt: head.attempt ?? 0 } : undefined;
  if (SKIP.test(utterance)) {
    return service.skipVoiceHead(expected) ? afterClose('Пропустил.') : reply('Очередь пуста.');
  }

  const option = voiceOption(utterance, head?.options.length ?? 0);
  const answered = service.answerVoiceHead(option === undefined ? utterance : String(option), expected);
  if (!answered) return reply('Сейчас никто не спрашивает, ответ некому передать.');
  if (option !== undefined && options.optionConfirmation) return afterClose(options.optionConfirmation);
  const who = truncateForSpeech(clean(answered.context ?? '') || clean(answered.client) || 'агенту', 120);
  return afterClose(`Передал ${who}.`);
}
