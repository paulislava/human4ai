import crypto from 'node:crypto';
import { Request, Response, Router } from 'express';
import { Ask, AskService, AskStore } from './asks';
import { config } from './config';
import { clean, truncateForSpeech, VoiceService } from './voice/voice.service';

/**
 * Вебхук приватного навыка Алисы — голосовой канал human4ai.
 *
 * Диалоги не умеют Basic auth, поэтому вебхук закрыт секретом в пути
 * (`/alice/<VOICE_ALICE_SECRET>`) плюс белым списком пользователей. Ответ уходит
 * первому голосовому вопросу в очереди.
 */

const REPEAT = /^(повтори|что там|какой вопрос|вопрос|что спраш[а-яё]*|ещ[ёе] раз)$/iu;
const SKIP = /^(пропусти|пропустить|отмени|отменить|неважно|не важно|потом|позже|дальше|следующий)\??$/i;
const COUNT = /^(сколько( вопросов| их)?|очередь)$/i;
const LIST = /^(какие (есть )?вопросы|что в очереди|прочитай вопросы)$/i;
const YES = /^(да|прочитай|продолжай)$/i;
const NO = /^(нет|не надо)$/i;
const MAX_REPLY_LENGTH = 1024;
const CONTINUE_LIST = ' Продолжить список?';

const OPTION_WORDS = [
  ['один', 'первый'], ['два', 'второй'], ['три', 'третий'],
  ['четыре', 'четвёртый', 'четвертый'], ['пять', 'пятый'],
  ['шесть', 'шестой'], ['семь', 'седьмой'], ['восемь', 'восьмой'],
  ['девять', 'девятый'], ['десять', 'десятый'],
  ['одиннадцать', 'одиннадцатый'], ['двенадцать', 'двенадцатый'],
];

function normalizeAnswer(utterance: string, options: string[]): string {
  if (!options.length) return utterance;
  const choice = /^(?:вариант\s+)?([0-9]+|[а-яё]+)(?:\s+вариант)?$/iu.exec(utterance)?.[1];
  if (!choice) return utterance;

  const wordIndex = OPTION_WORDS.findIndex((words) => words.includes(choice.toLowerCase()));
  const index = wordIndex >= 0 ? wordIndex + 1 : Number(choice);
  return Number.isInteger(index) && index >= 1 && index <= options.length ? String(index) : utterance;
}

/**
 * Ведущая обёртка «(алиса,) ответь коду …»: Диалоги отдают фразу целиком, и без
 * срезки в ответ попало бы само обращение.
 *
 * Границу слова здесь пишем как явный разделитель, а не `\b`: в JS `\b` считает
 * словом только ASCII, и после кириллического «коду» он не срабатывает.
 */
const INVOCATION =
  new RegExp(
    '^\\s*(алиса[\\s,]+)?' +
      // «запусти навык …» — единственная фраза, которой Алиса гарантированно
      // открывает приватный навык; остальные шаблоны она часто забирает себе.
      '(?:(?:запусти|открой|включи)\\s+(?:навык\\s+)?)?' +
      '(?:(?:ответь|отвечу|отвечай|скажи|передай|сообщи|напиши|спроси|спросить|узнай|попроси)\\s+)?' +
      '(?:у\\s+)?' +
      // Активационное имя навыка — «мой код» (Яндекс требует минимум два слова),
      // поэтому притяжательное местоимение тоже часть обёртки: «скажи моему коду да».
      '(?:мо(?:й|его|ему|ём|ем)\\s+)?' +
      // Само имя во всех словоформах, которые слышит распознавание.
      '(?:ответь\\s+код(?:у|е|а)?|код(?:у|е|а)?|клод(?:у|е|а)?|кложу)' +
      '(?=[\\s,.:!?…—–-]|$)[\\s,.:!?…—–-]*',
    'i',
  );

function stripInvocation(raw: string): string {
  const address = config.voice.agentAddressForm?.trim();
  if (address) {
    const literal = address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const invocation = new RegExp(
      '^\\s*(?:алиса[\\s,]+)?(?:(?:запусти|открой|включи)\\s+(?:навык\\s+)?)?' +
        'ответь\\s+' + literal + '(?=[\\s,.:!?…—–-]|$)[\\s,.:!?…—–-]*',
      'iu',
    );
    const withoutInvocation = raw.replace(invocation, '');
    if (withoutInvocation !== raw) return withoutInvocation;
  }
  return raw.replace(INVOCATION, '');
}

const HELP = 'Здесь отвечают на вопросы из human for ai. Ещё умею: повтори, пропусти, какие вопросы, сколько вопросов.';

interface AliceSession {
  session_id?: string;
  message_id?: number;
  new?: boolean;
}

interface QueueCursor {
  questionId: string;
  questionNumber: number;
}

interface QueueOffer {
  sessionId: string;
  nextMessageId: number;
  cursor?: QueueCursor;
}

function makeQueueOffer(session: AliceSession, cursor?: QueueCursor): QueueOffer | undefined {
  const { session_id: sessionId, message_id: messageId } = session;
  if (!sessionId || typeof messageId !== 'number' || !Number.isSafeInteger(messageId)) return undefined;
  return { sessionId, nextMessageId: messageId + 1, cursor };
}

function queuePage(queue: Ask[], session: AliceSession, startNumber = 0) {
  if (queue.length === 0) return reply(startNumber ? 'Больше вопросов нет.' : 'Очередь пуста.');

  const entries: string[] = [];
  let usedLength = 0;
  for (let i = 0; i < queue.length; i++) {
    const entry = `${startNumber + i + 1}. ${clean(queue[i].question).replace(/\s+/g, ' ')}`;
    const moreLength = i < queue.length - 1 ? CONTINUE_LIST.length : 0;
    const limit = MAX_REPLY_LENGTH - moreLength;
    if (entries.length > 0 && usedLength + entry.length > limit) break;

    entries.push(truncateForSpeech(entry, limit));
    usedLength += entries[entries.length - 1].length + 1;
  }

  const offer = entries.length < queue.length
    ? makeQueueOffer(session, {
      questionId: queue[entries.length - 1].id,
      questionNumber: startNumber + entries.length,
    })
    : undefined;
  return reply(entries.join(' ') + (offer ? CONTINUE_LIST : ''), false, offer);
}

function reply(text: string, endSession = false, offer?: QueueOffer) {
  const content = truncateForSpeech(text, MAX_REPLY_LENGTH);
  return {
    version: '1.0',
    session_state: offer ? { queueOffer: offer } : {},
    response: { text: content, tts: content, end_session: endSession },
  };
}

const voice = new VoiceService();

function describe(ask: Ask, prefix = '', includeQuestionWithOptions = false): string {
  return `${prefix}${voice.phrase({
    ...ask,
    includeQuestionWithOptions,
    maxLength: MAX_REPLY_LENGTH - prefix.length,
  })}`;
}

function sameSecret(got: string): boolean {
  const want = config.voice.aliceSecret;
  if (!want || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

export function createAliceRouter(asks: { store: AskStore; service: AskService }): Router {
  const router = Router();

  router.post('/alice/:secret', (req: Request, res: Response) => {
    if (!sameSecret(String(req.params.secret))) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }

    const request = req.body?.request ?? {};
    const session = req.body?.session ?? {};
    const raw = String(request.command ?? request.original_utterance ?? '');
    const utterance = stripInvocation(raw)
      .trim()
      // Тире и знаки по краям: «коду — да» и «ответь коду: да» должны дать «да».
      .replace(/^[\s,.!?…—–-]+|[\s,.!?…—–-]+$/g, '');

    const userId = session.user?.user_id;
    const applicationId = session.application?.application_id ?? session.user_id;
    console.log(`[alice] user=${userId} app=${applicationId}`);

    const allowed = config.voice.allowedUsers;
    if (allowed.length > 0 && ![userId, applicationId].some((id) => id && allowed.includes(id))) {
      res.json(reply('Извините, этот навык доступен только владельцу.', true));
      return;
    }

    const low = utterance.toLowerCase();

    if (COUNT.test(low)) {
      const count = asks.store.voicePending().length;
      const offer = count > 0 ? makeQueueOffer(session) : undefined;
      const text = count === 0 ? 'Очередь пуста.' : `В очереди ${count}.`;
      res.json(reply(text + (offer ? ' Прочитать вопросы?' : ''), false, offer));
      return;
    }

    const offer = req.body?.state?.session?.queueOffer;
    // «Да» и «нет» относятся к списку только в следующей реплике того же диалога.
    const answeringOffer = !session.new && session.session_id && offer?.sessionId === session.session_id &&
      Number.isInteger(session.message_id) && offer.nextMessageId === session.message_id;
    if (LIST.test(low)) {
      res.json(queuePage(asks.store.voicePending(), session));
      return;
    }
    if (answeringOffer && YES.test(low)) {
      const cursor = offer.cursor;
      const questionId = typeof cursor?.questionId === 'string' ? cursor.questionId : undefined;
      const questionNumber = Number.isSafeInteger(cursor?.questionNumber) && cursor.questionNumber > 0
        ? cursor.questionNumber
        : 0;
      res.json(queuePage(asks.store.voicePending(Date.now(), questionId), session, questionNumber));
      return;
    }
    if (answeringOffer && NO.test(low)) {
      res.json(reply('Хорошо.'));
      return;
    }

    // Навык открыли без фразы или попросили повторить — читаем голову, не списывая.
    const head = asks.store.voiceHead();
    const repeat = REPEAT.test(low);
    if (!utterance || repeat) {
      if (!head) {
        res.json(reply(session.new ? `Вопросов нет. ${HELP}` : 'Вопросов нет.'));
        return;
      }
      asks.store.update(head.id, { spokenAt: Date.now() });
      res.json(reply(describe(head, '', repeat)));
      return;
    }

    // «пропусти»
    if (SKIP.test(low)) {
      const skipped = asks.service.skipVoiceHead();
      if (!skipped) {
        res.json(reply('Очередь пуста.'));
        return;
      }
      const next = asks.store.voiceHead();
      if (next?.strictStation || next?.silent) {
        asks.service.speakHead();
        res.json(reply('Пропустил. В очереди есть следующий вопрос.'));
      } else {
        if (next) asks.store.update(next.id, { spokenAt: Date.now() });
        res.json(reply(next ? `Пропустил. ${describe(next, 'Следующий: ')}` : 'Пропустил. Очередь пуста.'));
      }
      return;
    }

    // Всё остальное — ответ первому в очереди.
    const answered = asks.service.answerVoiceHead(normalizeAnswer(utterance, head?.options ?? []));
    if (!answered) {
      res.json(reply('Сейчас никто не спрашивает, ответ некому передать.'));
      return;
    }

    const who = answered.context?.trim() || answered.client || 'Клод';
    const next = asks.store.voiceHead();
    if (next?.strictStation || next?.silent) {
      asks.service.speakHead();
      res.json(reply(`Передал ${who}. В очереди есть следующий вопрос.`));
      return;
    }
    if (next) asks.store.update(next.id, { spokenAt: Date.now() });
    res.json(
      reply(
        next
          ? `Передал ${who}. ${describe(next, 'Следующий вопрос: ')}`
          : `Передал ${who}. Очередь пуста.`,
      ),
    );
  });

  return router;
}
