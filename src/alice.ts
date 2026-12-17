import crypto from 'node:crypto';
import { Request, Response, Router } from 'express';
import { AskService, AskStore } from './asks';
import { config } from './config';
import { normalizeUtterance, VOICE_REPLY_LIMIT, voiceDialogue, VoiceDialogueState } from './voice/dialogue';
import { truncateForSpeech } from './voice/voice.service';

/**
 * Вебхук приватного навыка Алисы — голосовой канал human4ai.
 *
 * Диалоги не умеют Basic auth, поэтому вебхук закрыт секретом в пути
 * (`/alice/<VOICE_ALICE_SECRET>`) плюс белым списком пользователей.
 */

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
      // «Мой агент» и прежние имена принимаются в нескольких падежах.
      '(?:(?:мо(?:й|его|ему|ём|ем)\\s+)агент(?:у|е|а)?|(?:мо(?:й|его|ему|ём|ем)\\s+)?' +
      // Само имя во всех словоформах, которые слышит распознавание.
      '(?:ответь\\s+код(?:у|е|а)?|код(?:у|е|а)?|клод(?:у|е|а)?|кложу))' +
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

interface AliceTurn {
  sessionId: string;
  nextMessageId: number;
  dialogue: VoiceDialogueState;
}

type AliceState = Partial<AliceTurn> & {
  queueOffer?: Omit<AliceTurn, 'dialogue'> & NonNullable<VoiceDialogueState['offer']>;
};

function sameSecret(got: string): boolean {
  const expected = Buffer.from(config.voice.aliceSecret ?? '');
  const received = Buffer.from(got);
  return expected.length > 0 && expected.length === received.length && crypto.timingSafeEqual(received, expected);
}

function reply(text: string, state: Partial<AliceTurn> = {}, endSession = false) {
  const content = truncateForSpeech(text, VOICE_REPLY_LIMIT);
  return {
    version: '1.0',
    session_state: state,
    response: { text: content, tts: content, end_session: endSession },
  };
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
    const utterance = normalizeUtterance(stripInvocation(raw));

    const userId = session.user?.user_id;
    const applicationId = session.application?.application_id ?? session.user_id;
    const allowed = config.voice.allowedUsers;
    if (allowed.length > 0 && ![userId, applicationId].some((id) => id && allowed.includes(id))) {
      res.json(reply('Извините, этот навык доступен только владельцу.', {}, true));
      return;
    }

    const sessionId = typeof session.session_id === 'string' ? session.session_id : '';
    const messageId = session.message_id;
    const hasTurn = Boolean(sessionId && Number.isSafeInteger(messageId) && messageId >= 0);
    if (hasTurn && sessionId.length <= 256) {
      const now = Date.now();
      const receipt = crypto.createHash('sha256')
        .update(JSON.stringify(['alice', session.skill_id, sessionId, messageId])).digest('hex');
      if (!asks.store.claimVoiceEvent(receipt, now, now + 24 * 60 * 60 * 1000)) {
        res.json(reply('Сообщение уже обработано. Скажите «повтори», чтобы прочитать текущий вопрос.'));
        return;
      }
    }
    const incoming = req.body?.state?.session as AliceState | undefined;
    const matchesTurn = (turn?: Partial<AliceTurn>) =>
      !session.new && hasTurn && turn !== undefined && turn.sessionId === sessionId && turn.nextMessageId === messageId;
    const continuing = matchesTurn(incoming);
    if (!session.new && incoming?.dialogue?.question && !continuing) {
      res.json(reply('Скажите «повтори», чтобы прочитать текущий вопрос.'));
      return;
    }

    const stateIn = continuing ? incoming?.dialogue ?? {} :
      matchesTurn(incoming?.queueOffer) ? { offer: { cursor: incoming?.queueOffer?.cursor } } : {};
    const result = voiceDialogue(asks, utterance, stateIn, {
      fresh: session.new === true,
      canContinue: hasTurn,
    });
    const state = hasTurn && (result.state.offer || result.state.question)
      ? { sessionId, nextMessageId: messageId + 1, dialogue: result.state }
      : {};
    res.json(reply(result.text, state));
  });

  return router;
}
