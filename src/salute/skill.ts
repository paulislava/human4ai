import { createHash, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Router } from 'express';
import type { AskStore, AskService } from '../asks';
import { normalizeUtterance, voiceDialogue, VoiceDialogueState, voiceOption } from '../voice/dialogue';

export interface SaluteSkillOptions {
  secret: string;
  projectId: string;
  allowedUsers: readonly string[];
  enrollment?: { code: string; expiresAt: number };
}

const DIALOGUE_TTL_MS = 10 * 60 * 1000;
const INVOCATION = /^\s*(?:(?:салют|джой|сбер|афина)[\s,]+)?(?:(?:запусти|открой|включи)\s+(?:навык\s+)?)?ответь\s+агенту(?=[\s,.:!?…—–-]|$)[\s,.:!?…—–-]*/iu;
const ENROLLMENT_PHRASE = /^привязать\s+владельца\s+([\d\s-]+)$/iu;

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

  router.post('/salute/skill/:secret', (req, res) => {
    const body = req.body;
    const payload = body?.payload;
    if (!equalSecret(options.secret, String(req.params.secret)) || payload?.app_info?.projectId !== options.projectId) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }

    const { sessionId, messageId, messageName, uuid } = body;
    if (!identifier(sessionId, 36) || !Number.isSafeInteger(messageId) ||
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
    const utterance = normalizeUtterance(raw.replace(INVOCATION, ''));
    const normalized = typeof payload.message?.asr_normalized_message === 'string'
      ? normalizeUtterance(payload.message.asr_normalized_message)
      : '';
    const code = (ENROLLMENT_PHRASE.exec(utterance) ?? ENROLLMENT_PHRASE.exec(normalized))?.[1]?.replace(/[\s-]/g, '');
    const allowedOwner = options.allowedUsers.length
      ? options.allowedUsers.includes(owner)
      : getOwner.get(options.projectId) === owner;
    if (!identifier(owner, 256) || !allowedOwner) {
      const enrollment = options.enrollment;
      if (identifier(owner, 256) && messageName === 'MESSAGE_TO_SKILL' && !options.allowedUsers.length &&
          enrollment && Number.isSafeInteger(enrollment.expiresAt) && enrollment.expiresAt > now &&
          code && /^\d{8}$/.test(enrollment.code) && equalSecret(enrollment.code, code) &&
          saveOwner.run(options.projectId, owner).changes === 1) {
        speak('Владелец привязан.', true);
        return;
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
      ? JSON.stringify([owner, uuid.userChannel, uuid.userId, surface, speaker])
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
      speak('Владелец уже привязан.', true);
      return;
    }

    const head = asks.service.currentVoiceQuestion();
    const directChoice = messageName === 'MESSAGE_TO_SKILL' && !previous.question && !previous.offer
      && (fresh || INVOCATION.test(raw)) && voiceOption(utterance, head?.options.length ?? 0) !== undefined;
    const result = voiceDialogue(asks, utterance, previous, {
      fresh,
      requireRead: !directChoice,
      canContinue: Boolean(dialogueKey),
    });
    if (dialogueKey) states.set(dialogueKey, { state: result.state, expiresAt: now + DIALOGUE_TTL_MS });
    speak(result.text, !dialogueKey, Boolean(dialogueKey && (result.state.question || result.state.offer)));
  });

  return router;
}
