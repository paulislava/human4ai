import { createHash, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Router } from 'express';
import type { AskStore, AskService } from '../asks';
import {
  isVoiceQuestionRepeat, isVoiceQueueList, normalizeUtterance, voiceDialogue, VoiceDialogueState, voiceQuestionNumber,
} from '../voice/dialogue';

export interface SaluteSkillOptions {
  secret: string;
  projectId: string;
  access?: 'owner' | 'project';
  allowedUsers: readonly string[];
  enrollment?: { code: string; expiresAt: number };
}

const DIALOGUE_TTL_MS = 10 * 60 * 1000;
const INVOCATION = /^\s*(?:(?:салют|джой|сбер|афина)[\s,]+)?(?:(?:запусти|открой|включи)\s+(?:навык\s+)?)?(?:(?:ответь|скажи|передай)\s+(?:моему\s+)?агенту|(?:запусти|открой|включи)\s+моего\s+агента)(?=[\s,.:!?…—–-]|$)[\s,.:!?…—–-]*/iu;
const WAKE_WORD = /^\s*(?:салют|джой|сбер|афина)[\s,.:!?…—–-]+/iu;
const PUNCTUATED_WAKE_WORD = /^\s*(?:салют|джой|сбер|афина)\s*[,.:!?…—–-]+\s*/iu;
const STUDIO_ALIAS = /^(?:(?:запусти|открой|включи)\s+(?:навык\s+)?)?(?:агента?|моего\s+агента|мой\s+агент)$/iu;
const ENROLLMENT_PHRASE = /^привяз(?:ать|и)\s+владельца\s+(.+)$/iu;
const DIGIT_WORDS = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];

function enrollmentCode(utterance: string): string | undefined {
  const code = ENROLLMENT_PHRASE.exec(utterance)?.[1];
  if (!code) return;
  const digits = code.toLowerCase().split(/[\s,-]+/).map((part) => {
    if (/^\d+$/.test(part)) return part;
    const digit = DIGIT_WORDS.indexOf(part);
    return digit >= 0 ? String(digit) : '?';
  }).join('');
  if (/^\d{8}$/.test(digits)) return digits;
}

function identifier(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && value.trim().length > 0;
}

function equalSecret(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export function createSaluteSkillRouter(
  asks: { store: AskStore; service: AskService },
  options: SaluteSkillOptions,
  db: Database.Database,
): Router {
  const router = Router();
  if (!options.secret || !options.projectId) return router;

  db.exec(`
    CREATE TABLE IF NOT EXISTS salute_skill_owners (
      project_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS salute_skill_receipts (
      request_id BLOB PRIMARY KEY
    ) WITHOUT ROWID;
  `);
  const getOwner = db.prepare('SELECT owner_id FROM salute_skill_owners WHERE project_id = ?').pluck();
  const saveOwner = db.prepare('INSERT OR IGNORE INTO salute_skill_owners VALUES (?, ?)');
  const claimRequest = db.prepare('INSERT OR IGNORE INTO salute_skill_receipts VALUES (?)');
  const states = new Map<string, { state: VoiceDialogueState; expiresAt: number }>();
  const hasAllowlist = options.allowedUsers.length > 0;
  const projectAccess = options.access === 'project' && !hasAllowlist;

  router.post(['/salute/skill', '/salute/skill/:secret'], (req, res) => {
    if (req.params.secret === undefined && req.path !== '/salute/skill') {
      res.sendStatus(404);
      return;
    }
    const credential = req.params.secret !== undefined
      ? String(req.params.secret)
      : (req.get('authorization')?.startsWith('Bearer ') ? req.get('authorization')!.slice(7) : '');
    if (!equalSecret(options.secret, credential)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }

    let body = req.body;
    let graphEnvelope = false;
    if (req.params.secret === undefined) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'invalid SmartApp request' });
        return;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'graph_payload')) {
        try {
          if (typeof body.graph_payload !== 'string') throw new Error('invalid envelope');
          body = JSON.parse(decodeURIComponent(body.graph_payload));
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid payload');
          graphEnvelope = true;
        } catch {
          res.status(400).json({ error: 'invalid SmartApp request' });
          return;
        }
      }
    }
    const payload = body?.payload;
    if (payload?.app_info?.projectId !== options.projectId) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }

    const { sessionId, messageId, messageName, uuid } = body;
    // Graph can send the decimal identifier as a string. Keep that spelling
    // for the receipt instead of rounding again in the server.
    const validGraphMessageId = graphEnvelope && typeof messageId === 'string' &&
      /^-?[1-9][0-9]{15,19}$/.test(messageId) && !Number.isSafeInteger(Number(messageId));
    if (!identifier(sessionId, 36) || !(Number.isSafeInteger(messageId) || validGraphMessageId) ||
        !identifier(uuid?.userChannel, 64) ||
        !(identifier(uuid?.userId, 64) || Number.isSafeInteger(uuid?.userId))) {
      res.status(400).json({ error: 'invalid SmartApp request' });
      return;
    }
    const owner = uuid.sub;
    function speak(text: string, finished: boolean, listen = false) {
      res.json({
        sessionId,
        messageId,
        uuid: { userChannel: uuid.userChannel, userId: uuid.userId, ...(identifier(owner, 256) && { sub: owner }) },
        messageName: 'ANSWER_TO_USER',
        payload: {
          pronounceText: text,
          pronounceTextType: 'application/text',
          items: [{ bubble: { text } }],
          auto_listening: listen,
          finished,
        },
      });
    }

    const now = Date.now();
    const raw = messageName === 'MESSAGE_TO_SKILL' && typeof payload.message?.original_text === 'string'
      ? payload.message.original_text
      : '';
    const invocationText = normalizeUtterance(raw.replace(INVOCATION, ''));
    const queueText = normalizeUtterance(invocationText.replace(WAKE_WORD, ''));
    const isReadCommand = isVoiceQueueList(queueText) || isVoiceQuestionRepeat(queueText) ||
      voiceQuestionNumber(queueText) !== undefined;
    const commandText = isReadCommand ? queueText : invocationText;
    const launchAlias = payload.new_session === true && STUDIO_ALIAS.test(normalizeUtterance(raw.replace(WAKE_WORD, '')));
    const utterance = launchAlias ? '' : commandText;
    const normalized = typeof payload.message?.asr_normalized_message === 'string'
      ? normalizeUtterance(payload.message.asr_normalized_message)
      : '';
    const code = enrollmentCode(utterance) ?? enrollmentCode(normalized);
    const recordedOwner = projectAccess || hasAllowlist ? undefined : getOwner.get(options.projectId);
    const allowedOwner = hasAllowlist
      ? options.allowedUsers.includes(owner)
      : recordedOwner === owner;
    if (!projectAccess && (!identifier(owner, 256) || !allowedOwner)) {
      const enrollment = options.enrollment;
      if (identifier(owner, 256) && !recordedOwner && !hasAllowlist &&
          enrollment && Number.isSafeInteger(enrollment.expiresAt) && enrollment.expiresAt > now &&
          /^\d{8}$/.test(enrollment.code)) {
        if (messageName === 'MESSAGE_TO_SKILL' && code && equalSecret(enrollment.code, code) &&
            saveOwner.run(options.projectId, owner).changes === 1) {
          speak('Владелец привязан.', true);
          return;
        }
        if (messageName === 'RUN_APP' || (messageName === 'MESSAGE_TO_SKILL' && payload.new_session === true && !utterance)) {
          speak('Этот навык доступен только владельцу. Скажите «Привязать владельца» и восемь цифр кода.', false, true);
          return;
        }
      }
      speak('Этот навык доступен только владельцу.', true);
      return;
    }

    if (messageName !== 'RUN_APP' && messageName !== 'MESSAGE_TO_SKILL' && messageName !== 'CLOSE_APP') {
      res.sendStatus(204);
      return;
    }

    // SmartApp API меняет sessionId при каждом запросе. Пара sessionId и
    // messageId идентифицирует запрос, а uuid и устройство — диалог.
    const requestKey = createHash('sha256')
      .update(JSON.stringify([options.projectId, sessionId, messageId]))
      .digest();
    if (claimRequest.run(requestKey).changes !== 1) {
      if (messageName === 'CLOSE_APP') res.sendStatus(204);
      else speak('Сообщение уже обработано.', false);
      return;
    }

    for (const [key, value] of states) {
      if (value.expiresAt <= now) states.delete(key);
    }
    const { surface, deviceId, devicesId } = payload.device ?? {};
    const speaker = identifier(deviceId, 256) ? deviceId : devicesId;
    const dialogueKey = identifier(surface, 64) && identifier(speaker, 256)
      ? JSON.stringify([projectAccess ? null : owner, uuid.userChannel, uuid.userId, surface, speaker])
      : undefined;
    if (messageName === 'CLOSE_APP') {
      if (dialogueKey) states.delete(dialogueKey);
      res.sendStatus(204);
      return;
    }
    const fresh = messageName === 'RUN_APP' || payload.new_session === true;
    const previous = dialogueKey && !fresh ? states.get(dialogueKey)?.state ?? {} : {};
    if (code) {
      if (dialogueKey) states.delete(dialogueKey);
      speak(projectAccess ? 'Привязка владельца не требуется.' : 'Владелец уже привязан.', true);
      return;
    }

    const text = /^\/?start$/i.test(utterance) ? '' : utterance;
    const opensAgent = fresh && (messageName === 'RUN_APP' ||
      (payload.intent === 'run_app' && /^запусти моего агента$/iu.test(normalizeUtterance(raw.replace(WAKE_WORD, '')))));
    const skillLaunch = dialogueKey && opensAgent
      ? asks.service.claimSaluteSkillLaunch([deviceId, devicesId])
      : undefined;
    if (skillLaunch === null) {
      states.delete(dialogueKey!);
      speak('Вопрос уже прочитан или изменился.', true);
      return;
    }
    const direct = messageName === 'MESSAGE_TO_SKILL' && Boolean(text) && !previous.question && !previous.offer
      && (INVOCATION.test(raw) || (fresh && payload.intent === 'run_app'));
    const fallbackQuestion = dialogueKey && messageName === 'MESSAGE_TO_SKILL' && text &&
      !previous.question && !previous.offer
      ? asks.service.saluteFallbackQuestionForReply([deviceId, devicesId])
      : undefined;
    const answerText = fallbackQuestion ? normalizeUtterance(text.replace(PUNCTUATED_WAKE_WORD, '')) : text;
    const answerState = fallbackQuestion && answerText ? { question: fallbackQuestion } : previous;
    const result = voiceDialogue(asks, answerText, answerState, {
      fresh,
      requireRead: !direct,
      inlineNext: Boolean(dialogueKey),
      canContinue: Boolean(dialogueKey),
      optionConfirmation: 'Ответ принят.',
      skillLaunch,
    });
    const finished = !dialogueKey || (direct && !result.state.question);
    if (dialogueKey) {
      if (finished) states.delete(dialogueKey);
      else states.set(dialogueKey, { state: result.state, expiresAt: now + DIALOGUE_TTL_MS });
    }
    speak(result.text, finished, Boolean(!finished && (result.state.question || result.state.offer)));
  });

  return router;
}
