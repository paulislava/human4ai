import { localNotificationsMuted } from './voice/progress';
import { isMcpConversationThread, telegramThreadTitle, threadClient } from './ask-thread';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { config } from './config';
import { isUnavailableTelegramTopic, REACTIONS, TelegramClient } from './telegram';
import type { TelegramDelivery } from './telegram';
import { voiceFollowupPrefix } from './voice/followup';
import type { VoiceProvider } from './voice/stations';
import { ReserveSkillLaunch, SPEECH_TEXT_LIMIT, VoiceService } from './voice/voice.service';

/**
 * `secret` и `code` — значения, которые нельзя оставлять на диске:
 * отдаются один раз. `text` — обычный вопрос, ответ читается сколько нужно.
 */
export type AskKind = 'secret' | 'code' | 'text';
export type AskStatus = 'pending' | 'answered' | 'timeout' | 'taken' | 'skipped' | 'failed';
/**
 * Куда уходит вопрос: реплаем в Telegram или на колонку.
 */
export type AskChannel = 'telegram' | 'voice';

interface TelegramConversation {
  client: string;
  threadId: string;
}

function telegramScope(): string {
  // Публичный ID бота остаётся прежним при замене токена.
  const botId = config.telegram.botToken.split(':', 1)[0];
  return JSON.stringify([botId, config.telegram.chatId.trim().toLowerCase()]);
}

export interface VoiceQuestionRef {
  id: string;
  attempt: number;
}

interface VoiceAnnouncement {
  isPending(): boolean;
  confirm(delivery?: { provider?: VoiceProvider; deviceId?: string }): boolean;
}

export interface Ask {
  id: string;
  attempt?: number;
  client: string;
  /** Непрозрачный идентификатор сессии клиента. */
  threadId?: string | null;
  threadTitle?: string | null;
  alsoTelegram?: boolean | null;
  silent?: boolean;
  strictStation?: boolean;
  channel: AskChannel;
  kind: AskKind;
  /** Что именно спрашиваем: «токен от BotFather», «код со страницы входа». */
  question: string;
  /** Зачем спрашиваем — попадает в сообщение, чтобы вопрос не выглядел фишингом. */
  context: string | null;
  /** Ссылка, которую нужно открыть перед ответом (вход, страница с кодом). */
  link: string | null;
  /** Варианты ответа: Павел может ответить номером вместо текста. */
  options: string[];
  status: AskStatus;
  answer: string | null;
  telegramMessageId: number | null;
  /** id опроса, если вопрос отправлен с вариантами. */
  telegramPollId: string | null;
  telegramReplyMessageId: number | null;
  telegramReplyDeletedAt: number | null;
  /**
   * Пост-заголовок треда: обычное сообщение, которое можно править. Именно оно
   * превращается в «✅ Ответ принят» — само приглашение с `force_reply`
   * Telegram редактировать не даёт.
   */
  telegramAnchorMessageId: number | null;
  /** Тема Telegram, если чат поддерживает темы. */
  telegramThreadId: number | null;
  /** Когда вопрос отметили принятым в переписке. */
  finalizedAt: number | null;
  /** Колонка для голосового вопроса: номер, имя или device_id. */
  station: string | null;
  /** Когда вопрос прозвучал — чтобы не проговаривать его дважды. */
  spokenAt: number | null;
  createdAt: number;
  expiresAt: number;
}

interface AskRow {
  id: string;
  attempt: number;
  client: string;
  thread_id: string | null;
  thread_title: string | null;
  also_telegram: 0 | 1 | null;
  silent: 0 | 1 | null;
  strict_station: 0 | 1 | null;
  channel: AskChannel | null;
  kind: AskKind;
  question: string;
  context: string | null;
  link: string | null;
  options: string | null;
  status: AskStatus;
  answer: string | null;
  telegram_message_id: number | null;
  telegram_poll_id: string | null;
  telegram_reply_message_id: number | null;
  telegram_reply_deleted_at: number | null;
  telegram_anchor_message_id: number | null;
  telegram_thread_id: number | null;
  finalized_at: number | null;
  station: string | null;
  spoken_at: number | null;
  created_at: number;
  expires_at: number;
}

interface SecretAnswer {
  value: string;
  expiresAt: number;
  token?: string;
  timer?: NodeJS.Timeout;
}

/** Обычные ответы хранятся в SQLite, секреты и коды — только в памяти. */
export class AskStore {
  private readonly secretAnswers = new Map<string, SecretAnswer>();
  private readonly secretTokens = new Map<string, string>();

  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS asks (
        id TEXT PRIMARY KEY,
        client TEXT NOT NULL,
        kind TEXT NOT NULL,
        question TEXT NOT NULL,
        context TEXT,
        link TEXT,
        options TEXT,
        status TEXT NOT NULL,
        answer TEXT,
        telegram_message_id INTEGER,
        telegram_poll_id TEXT,
        telegram_reply_message_id INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_asks_status ON asks (status);
      CREATE INDEX IF NOT EXISTS idx_asks_tg_message ON asks (telegram_message_id);
      CREATE INDEX IF NOT EXISTS idx_asks_tg_poll ON asks (telegram_poll_id);

      CREATE TABLE IF NOT EXISTS ask_telegram_topics (
        scope TEXT NOT NULL,
        client TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        telegram_thread_id INTEGER NOT NULL,
        PRIMARY KEY (scope, client, thread_id)
      );

      CREATE TABLE IF NOT EXISTS mcp_telegram_conversations (
        session_id TEXT PRIMARY KEY,
        client TEXT,
        thread_id TEXT
      );

      CREATE TABLE IF NOT EXISTS voice_event_receipts (
        id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS voice_answer_target (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        dispatched INTEGER NOT NULL DEFAULT 0,
        confirmed INTEGER NOT NULL DEFAULT 0,
        ask_id TEXT,
        attempt INTEGER
      );
    `);

    // Голосовой канал добавлен позже: у базы, созданной прежней версией, этих
    // колонок нет. Пустой channel читается как 'telegram' (см. toAsk).
    for (const [column, definition] of [
      ['channel', 'TEXT'],
      ['thread_id', 'TEXT'],
      ['thread_title', 'TEXT'],
      ['also_telegram', 'INTEGER'],
      ['silent', 'INTEGER'],
      ['strict_station', 'INTEGER'],
      ['station', 'TEXT'],
      ['spoken_at', 'INTEGER'],
      ['attempt', 'INTEGER NOT NULL DEFAULT 0'],
      ['voice_delivery_attempt', 'INTEGER'],
      ['voice_draining', 'INTEGER NOT NULL DEFAULT 0'],
      ['salute_delivery_attempt', 'INTEGER'],
      ['salute_delivery_device_id', 'TEXT'],
      ['salute_delivered_at', 'INTEGER'],
      ['finalized_at', 'INTEGER'],
      ['telegram_anchor_message_id', 'INTEGER'],
      ['telegram_thread_id', 'INTEGER'],
      ['telegram_reply_deleted_at', 'INTEGER'],
      // Старые поля сохраняются для миграции. Новые значения в них не пишутся.
      ['secret_token', 'TEXT'],
      ['secret_expires_at', 'INTEGER'],
    ]) {
      const exists = (
        this.db.prepare('SELECT * FROM pragma_table_info(?)').all('asks') as Array<{
          name: string;
        }>
      ).some((c) => c.name === column);
      if (!exists) this.db.exec(`ALTER TABLE asks ADD COLUMN ${column} ${definition}`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_asks_channel ON asks (channel, status)');
    const legacyHead = this.voiceHead();
    const legacyAttempt = legacyHead?.attempt ?? 0;
    const legacyConfirmed = legacyHead && this.hasVoiceDelivery({ id: legacyHead.id, attempt: legacyAttempt });
    this.db.prepare('INSERT OR IGNORE INTO voice_answer_target (singleton, ask_id, attempt) VALUES (1, ?, ?)')
      .run(legacyConfirmed ? legacyHead.id : null, legacyConfirmed ? legacyAttempt : null);
    this.purgeLegacySecrets();
  }

  private purgeLegacySecrets(): void {
    const legacyValues = this.db.prepare(`
      SELECT 1 FROM asks
      WHERE (kind IN ('secret', 'code') AND answer IS NOT NULL)
         OR secret_token IS NOT NULL OR secret_expires_at IS NOT NULL
      LIMIT 1
    `).get();
    const legacyIndex = this.db.prepare(`
      SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'idx_asks_secret_token'
    `).get();

    this.db.pragma('secure_delete = ON');
    if (legacyValues || legacyIndex) {
      // Маркер остаётся до успешного VACUUM и очистки старых страниц WAL.
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_asks_secret_token ON asks (secret_token)');
    }

    this.db.transaction(() => {
      this.db.exec(`
        UPDATE asks
        SET status = 'timeout', answer = NULL
        WHERE kind IN ('secret', 'code') AND status = 'answered';

        UPDATE asks SET answer = NULL
        WHERE kind IN ('secret', 'code') AND answer IS NOT NULL;

        UPDATE asks SET secret_token = NULL, secret_expires_at = NULL
        WHERE secret_token IS NOT NULL OR secret_expires_at IS NOT NULL;
      `);
    })();

    if (!legacyValues && !legacyIndex) return;

    // До VACUUM старые значения могут оставаться на свободных страницах.
    this.db.exec('VACUUM');
    const checkpoint = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (checkpoint[0]?.busy) throw new Error('Не удалось очистить WAL базы вопросов');
    this.db.exec('DROP INDEX idx_asks_secret_token');
  }

  getTelegramTopic(scope: string, client: string, threadId: string): number | null {
    const row = this.db.prepare(`
      SELECT telegram_thread_id FROM ask_telegram_topics
      WHERE scope = ? AND client = ? AND thread_id = ?
    `).get(scope, client, threadId) as { telegram_thread_id: number } | undefined;
    return row?.telegram_thread_id ?? null;
  }

  rememberTelegramTopic(scope: string, client: string, threadId: string, topicId: number): void {
    this.db.prepare(`
      INSERT INTO ask_telegram_topics (scope, client, thread_id, telegram_thread_id)
      VALUES (?, ?, ?, ?)
    `).run(scope, client, threadId, topicId);
  }

  forgetTelegramTopic(scope: string, client: string, threadId: string, topicId: number): void {
    this.db.prepare(`
      DELETE FROM ask_telegram_topics
      WHERE scope = ? AND client = ? AND thread_id = ? AND telegram_thread_id = ?
    `).run(scope, client, threadId, topicId);
  }

  mcpConversation(sessionId: string): TelegramConversation | null | undefined {
    const row = this.db.prepare('SELECT client, thread_id AS threadId FROM mcp_telegram_conversations WHERE session_id = ?')
      .get(sessionId) as { client: string | null; threadId: string | null } | undefined;
    if (!row) return undefined;
    return row.client !== null && row.threadId !== null ? { client: row.client, threadId: row.threadId } : null;
  }

  private setMcpConversation(sessionId: string, conversation: TelegramConversation | null): void {
    this.db.prepare(`
      INSERT INTO mcp_telegram_conversations (session_id, client, thread_id) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET client = excluded.client, thread_id = excluded.thread_id
    `).run(sessionId, conversation?.client ?? null, conversation?.threadId ?? null);
  }

  bindMcpConversation(
    scope: string,
    sessionId: string,
    conversation: TelegramConversation,
    clientSpecified: boolean,
    targetPending: boolean,
    moveProgress: () => void,
  ): { conversation: TelegramConversation; movePendingTopic: boolean } {
    return this.db.transaction(() => {
      const bound = this.mcpConversation(sessionId);
      if (bound?.threadId === conversation.threadId && (!clientSpecified || bound.client === conversation.client)) {
        return { conversation: bound, movePendingTopic: false };
      }
      if (bound === null) return { conversation, movePendingTopic: false };

      // При нескольких явно названных разговорах транспорт использует отдельную тему.
      this.setMcpConversation(sessionId, bound ? null : conversation);
      if (bound) return { conversation, movePendingTopic: false };
      moveProgress();

      const { client, threadId } = conversation;
      if (targetPending || this.getTelegramTopic(scope, client, threadId) !== null) {
        return { conversation, movePendingTopic: false };
      }
      const current = this.getTelegramTopic(scope, '', sessionId);
      if (current === null) return { conversation, movePendingTopic: true };
      this.rememberTelegramTopic(scope, client, threadId, current);
      this.forgetTelegramTopic(scope, '', sessionId, current);
      return { conversation, movePendingTopic: false };
    }).immediate();
  }

  markTelegramReplyDeleted(id: string, messageId: number): void {
    this.db.prepare(`
      UPDATE asks SET telegram_reply_deleted_at = ?
      WHERE id = ? AND telegram_reply_message_id = ?
    `).run(Date.now(), id, messageId);
  }

  create(ask: Ask): void {
    const insert = () => this.db
      .prepare(
        `INSERT INTO asks (id, client, thread_id, thread_title, also_telegram, silent, strict_station, channel, kind, question, context, link, options,
                           status, answer, telegram_message_id, telegram_poll_id,
                           telegram_reply_message_id, telegram_anchor_message_id,
                           telegram_thread_id,
                           finalized_at, station, spoken_at,
                           created_at, expires_at)
         VALUES (@id, @client, @threadId, @threadTitle, @alsoTelegram, @silent, @strictStation, @channel, @kind, @question, @context, @link, @options,
                 @status, @answer, @telegramMessageId, @telegramPollId,
                 @telegramReplyMessageId, @telegramAnchorMessageId,
                 @telegramThreadId,
                 @finalizedAt, @station, @spokenAt,
                 @createdAt, @expiresAt)`,
      )
      .run({
        ...ask,
        threadId: ask.threadId ?? null,
        threadTitle: ask.threadTitle ?? null,
        alsoTelegram: ask.alsoTelegram == null ? null : Number(ask.alsoTelegram),
        silent: Number(ask.silent === true),
        strictStation: Number(ask.strictStation === true),
        answer: ask.kind === 'text' ? ask.answer : null,
        options: JSON.stringify(ask.options),
      });
    const now = Date.now();
    if (ask.channel === 'voice' && ask.kind === 'text' && ask.status === 'pending' && ask.expiresAt > now) {
      this.db.transaction(() => {
        this.db.prepare(`
          UPDATE asks SET voice_draining = 0
          WHERE channel = 'voice' AND kind = 'text' AND status = 'pending'
            AND expires_at > ? AND voice_draining
        `).run(now);
        insert();
      }).immediate();
    } else {
      insert();
    }
  }

  get(id: string): Ask | null {
    this.getSecretAnswer(id);
    const row = this.db.prepare('SELECT * FROM asks WHERE id = ?').get(id) as
      | AskRow
      | undefined;
    return row ? toAsk(row) : null;
  }

  byTelegramMessage(messageId: number): Ask | null {
    const row = this.db
      .prepare(
        'SELECT * FROM asks WHERE telegram_message_id = ? OR telegram_anchor_message_id = ?',
      )
      .get(messageId, messageId) as AskRow | undefined;
    return row ? toAsk(row) : null;
  }

  byPollId(pollId: string): Ask | null {
    const row = this.db
      .prepare('SELECT * FROM asks WHERE telegram_poll_id = ?')
      .get(pollId) as AskRow | undefined;
    return row ? toAsk(row) : null;
  }

  /**
   * Новый вопрос звучит первым. После голосового ответа или пропуска разбираем
   * оставшиеся вопросы в порядке регистрации до появления нового вопроса.
   */
  voiceHead(now = Date.now()): Ask | null {
    const row = this.db
      .prepare(
        `SELECT * FROM asks
          WHERE channel = 'voice' AND kind = 'text' AND status = 'pending' AND expires_at > ?
          ORDER BY CASE WHEN voice_draining THEN rowid ELSE -rowid END LIMIT 1`,
      )
      .get(now) as AskRow | undefined;
    return row ? toAsk(row) : null;
  }

  confirmedVoiceQuestion(now = Date.now()): Ask | null {
    const row = this.db.prepare(`
      SELECT asks.* FROM voice_answer_target AS target JOIN asks
        ON asks.id = target.ask_id AND asks.attempt = target.attempt
      WHERE target.singleton = 1 AND asks.status = 'pending' AND asks.expires_at > ?
    `).get(now) as AskRow | undefined;
    return row ? toAsk(row) : null;
  }

  voiceAnswerQuestion(now = Date.now()): Ask | null {
    const history = this.db.prepare('SELECT 1 FROM voice_answer_target WHERE singleton = 1 AND ask_id IS NOT NULL').get();
    return history ? this.confirmedVoiceQuestion(now) : this.voiceHead(now);
  }

  pendingVoiceQuestion(question: VoiceQuestionRef, now = Date.now(), sequence?: number): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM asks WHERE id = @id AND attempt = @attempt AND channel = 'voice' AND kind = 'text'
        AND status = 'pending' AND expires_at > @now
        AND (@sequence IS NULL OR @sequence > (SELECT confirmed FROM voice_answer_target WHERE singleton = 1))
    `).get({ ...question, now, sequence: sequence ?? null }));
  }

  startVoiceAnnouncement(): number {
    const row = this.db.prepare(`
      UPDATE voice_answer_target SET dispatched = dispatched + 1 WHERE singleton = 1 RETURNING dispatched
    `).get() as { dispatched: number };
    return row.dispatched;
  }

  confirmVoiceAnnouncement(question: VoiceQuestionRef, sequence: number, delivery?: { provider?: VoiceProvider; deviceId?: string }): boolean {
    const now = Date.now();
    return this.db.transaction(() => {
      const previous = this.db.prepare('SELECT confirmed, ask_id, attempt FROM voice_answer_target WHERE singleton = 1')
        .get() as { confirmed: number; ask_id: string | null; attempt: number | null };
      if (sequence <= previous.confirmed) return false;
      const known = this.db.prepare(`
        SELECT attempt, status, expires_at FROM asks
        WHERE id = ? AND attempt >= ? AND channel = 'voice' AND kind = 'text'
      `).get(question.id, question.attempt) as Pick<AskRow, 'attempt' | 'status' | 'expires_at'> | undefined;
      if (!known) return false;

      // Новая доставка заменяет прежнюю цель. Закрытый вопрос остаётся границей
      // для запоздалых подтверждений с меньшим порядковым номером.
      const sameQuestion = previous.ask_id === question.id && previous.attempt === question.attempt;
      if (!sameQuestion) {
        this.db.prepare(`
          UPDATE asks SET spoken_at = NULL, voice_delivery_attempt = NULL,
            salute_delivery_attempt = NULL, salute_delivery_device_id = NULL, salute_delivered_at = NULL
          WHERE id = ? AND attempt = ? AND status = 'pending'
        `).run(previous.ask_id, previous.attempt);
      }
      const eligible = known.attempt === question.attempt && known.status === 'pending' && known.expires_at > now;
      if (eligible) {
        const saluteDevice = delivery?.provider === 'salute' ? delivery.deviceId : undefined;
        this.db.prepare(`
          UPDATE asks SET spoken_at = @now, voice_delivery_attempt = @attempt,
            salute_delivery_attempt = CASE WHEN @keepSalute THEN salute_delivery_attempt ELSE @saluteAttempt END,
            salute_delivery_device_id = CASE WHEN @keepSalute THEN salute_delivery_device_id ELSE @saluteDevice END,
            salute_delivered_at = CASE
              WHEN @keepSalute OR (@sameQuestion AND salute_delivery_attempt = @attempt
                AND salute_delivery_device_id = @saluteDevice AND salute_delivered_at IS NOT NULL)
              THEN salute_delivered_at ELSE @saluteDeliveredAt END
          WHERE id = @id AND attempt = @attempt
        `).run({
          ...question,
          now,
          keepSalute: Number(sameQuestion && !saluteDevice),
          sameQuestion: Number(sameQuestion),
          saluteAttempt: saluteDevice ? question.attempt : null,
          saluteDevice: saluteDevice ?? null,
          saluteDeliveredAt: saluteDevice ? now : null,
        });
      }
      this.db.prepare('UPDATE voice_answer_target SET confirmed = ?, ask_id = ?, attempt = ? WHERE singleton = 1')
        .run(sequence, question.id, question.attempt);
      return eligible;
    }).immediate();
  }

  /** Активная голосовая очередь в порядке регистрации. Закрытый вопрос можно использовать как позицию. */
  voicePending(now = Date.now(), afterQuestionId?: string): Ask[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM asks
          WHERE channel = 'voice' AND status = 'pending' AND expires_at > @now
            AND (@afterQuestionId IS NULL OR rowid > (SELECT rowid FROM asks WHERE id = @afterQuestionId))
          ORDER BY rowid`,
      )
      .all({ now, afterQuestionId: afterQuestionId ?? null }) as AskRow[];
    return rows.map(toAsk);
  }

  claimVoiceEvent(id: string, now: number, expiresAt: number): boolean {
    this.db.prepare('DELETE FROM voice_event_receipts WHERE expires_at < ?').run(now);
    return this.db.prepare('INSERT OR IGNORE INTO voice_event_receipts VALUES (?, ?)')
      .run(id, expiresAt).changes === 1;
  }

  hasSaluteDelivery(question: VoiceQuestionRef, deviceId: string, occurredAt: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM asks WHERE id = ? AND attempt = ? AND salute_delivery_attempt = ?
      AND salute_delivery_device_id = ? AND salute_delivered_at < ?`)
      .get(question.id, question.attempt, question.attempt, deviceId, occurredAt));
  }

  hasVoiceDelivery(question: VoiceQuestionRef): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM asks WHERE id = ? AND attempt = ? AND voice_delivery_attempt = ?
    `).get(question.id, question.attempt, question.attempt));
  }

  skipPending(ask: Ask): boolean {
    const now = Date.now();
    return this.closeCurrentVoiceQuestion(ask, now, () => this.db.prepare(`
      UPDATE asks SET status = 'skipped'
      WHERE id = ? AND attempt = ? AND status = 'pending' AND expires_at > ?
    `).run(ask.id, ask.attempt ?? 0, now).changes === 1);
  }

  private voiceDrainingQuery(): string {
    return `EXISTS (SELECT 1 FROM asks
      WHERE channel = 'voice' AND kind = 'text' AND status = 'pending'
        AND expires_at > @now AND voice_draining)`;
  }

  private closeCurrentVoiceQuestion(ask: Ask, now: number, close: () => boolean): boolean {
    return this.db.transaction(() => {
      const current = this.voiceAnswerQuestion(now);
      if (current?.id !== ask.id || current.attempt !== (ask.attempt ?? 0) || !close()) return false;

      // Пометка живёт в оставшихся вопросах. Новая очередь после отмены или
      // истечения всех вопросов снова начинается с самого нового.
      this.db.prepare(`
        UPDATE asks SET voice_draining = 1, spoken_at = NULL, voice_delivery_attempt = NULL,
          salute_delivery_attempt = NULL, salute_delivery_device_id = NULL, salute_delivered_at = NULL
        WHERE channel = 'voice' AND kind = 'text' AND status = 'pending'
          AND expires_at > ? AND NOT voice_draining
      `).run(now);
      return true;
    }).immediate();
  }

  update(id: string, patch: Partial<Ask>): void {
    const columns: Record<string, string> = {
      status: 'status',
      answer: 'answer',
      telegramMessageId: 'telegram_message_id',
      telegramPollId: 'telegram_poll_id',
      telegramReplyMessageId: 'telegram_reply_message_id',
      telegramReplyDeletedAt: 'telegram_reply_deleted_at',
      telegramAnchorMessageId: 'telegram_anchor_message_id',
      telegramThreadId: 'telegram_thread_id',
      finalizedAt: 'finalized_at',
      station: 'station',
      spokenAt: 'spoken_at',
      attempt: 'attempt',
      expiresAt: 'expires_at',
    };

    const sets: string[] = [];
    const values: Record<string, unknown> = { id };

    for (const [key, value] of Object.entries(patch)) {
      const column = columns[key];
      if (!column) continue;
      const parameter = key === 'answer' ? "CASE WHEN kind = 'text' THEN @answer END" : `@${key}`;
      sets.push(`${column} = ${parameter}`);
      values[key] = value ?? null;
    }

    if (sets.length === 0) return;
    if (patch.status === 'pending') {
      sets.push(`voice_draining = channel IS 'voice' AND kind = 'text' AND (${this.voiceDrainingQuery()})`);
      values.now = Date.now();
    }
    this.db.prepare(`UPDATE asks SET ${sets.join(', ')} WHERE id = @id`).run(values);
    if (patch.status && patch.status !== 'answered') this.clearSecretAnswer(id);
  }

  recordAnswer(ask: Ask, answer: string, replyMessageId: number | null, byVoice = false): boolean {
    const now = Date.now();
    const close = () => this.db.prepare(`
      UPDATE asks SET status = 'answered', answer = ?, telegram_reply_message_id = ?
      WHERE id = ? AND attempt = ? AND status = 'pending' AND expires_at > ?
    `).run(ask.kind === 'text' ? answer : null, replyMessageId, ask.id, ask.attempt ?? 0, now).changes === 1;
    if (!(byVoice ? this.closeCurrentVoiceQuestion(ask, now, close) : close())) return false;

    if (ask.kind !== 'text') {
      const secret = { value: answer, expiresAt: ask.expiresAt };
      this.secretAnswers.set(ask.id, secret);
      this.scheduleSecretExpiry(ask.id, secret);
    }
    return true;
  }

  /** Повторное чтение до истечения срока возвращает ту же одноразовую ссылку. */
  issueSecretToken(id: string, ttlMs: number): { token: string; expiresAt: number } | null {
    const secret = this.getSecretAnswer(id);
    if (!secret) return null;
    if (!secret.token) {
      if (ttlMs <= 0) return null;
      secret.token = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
      secret.expiresAt = Math.min(secret.expiresAt, Date.now() + ttlMs);
      this.secretTokens.set(secret.token, id);
      this.scheduleSecretExpiry(id, secret);
    }
    return { token: secret.token, expiresAt: secret.expiresAt };
  }

  /** Отдать значение ровно один раз независимо от транспорта. */
  consumeSecret(token: string): string | null {
    const id = this.secretTokens.get(token);
    if (!id) return null;
    const secret = this.getSecretAnswer(id);
    if (!secret) return null;

    this.update(id, { status: 'taken' });
    return secret.value;
  }

  takeAnswer(id: string): Ask | null {
    const ask = this.get(id);
    if (!ask || ask.status !== 'answered' || ask.kind === 'text') return ask;

    const secret = this.getSecretAnswer(id);
    if (!secret) return this.get(id);
    this.update(id, { status: 'taken' });
    return { ...ask, answer: secret.value };
  }

  private getSecretAnswer(id: string): SecretAnswer | undefined {
    const secret = this.secretAnswers.get(id);
    if (secret && secret.expiresAt <= Date.now()) {
      this.update(id, { status: 'timeout' });
      return undefined;
    }
    return secret;
  }

  private scheduleSecretExpiry(id: string, secret: SecretAnswer): void {
    clearTimeout(secret.timer);
    secret.timer = setTimeout(() => {
      if (this.getSecretAnswer(id) === secret) this.scheduleSecretExpiry(id, secret);
    }, Math.min(2_147_483_647, Math.max(0, secret.expiresAt - Date.now())));
    secret.timer.unref();
  }

  private clearSecretAnswer(id: string): void {
    const secret = this.secretAnswers.get(id);
    if (!secret) return;
    clearTimeout(secret.timer);
    if (secret.token) this.secretTokens.delete(secret.token);
    this.secretAnswers.delete(id);
  }
}

function toAsk(row: AskRow): Ask {
  return {
    id: row.id,
    attempt: row.attempt,
    client: row.client,
    threadId: row.thread_id,
    ...(row.thread_title ? { threadTitle: row.thread_title } : {}),
    alsoTelegram: row.also_telegram === null ? null : row.also_telegram === 1,
    ...(row.silent ? { silent: true } : {}),
    ...(row.strict_station ? { strictStation: true } : {}),
    // Записи, созданные до появления голосового канала, — телеграмные.
    channel: row.channel ?? 'telegram',
    kind: row.kind,
    question: row.question,
    context: row.context,
    link: row.link,
    options: row.options ? (JSON.parse(row.options) as string[]) : [],
    status: row.status,
    answer: row.answer,
    telegramMessageId: row.telegram_message_id,
    telegramPollId: row.telegram_poll_id,
    telegramReplyMessageId: row.telegram_reply_message_id,
    telegramReplyDeletedAt: row.telegram_reply_deleted_at,
    telegramAnchorMessageId: row.telegram_anchor_message_id,
    telegramThreadId: row.telegram_thread_id,
    finalizedAt: row.finalized_at,
    station: row.station,
    spokenAt: row.spoken_at,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export interface CreateAskInput {
  client: string;
  threadId?: string;
  threadTitle?: string;
  alsoTelegram?: boolean;
  silent?: boolean;
  strictStation?: boolean;
  question: string;
  channel?: AskChannel;
  kind?: AskKind;
  context?: string | null;
  link?: string | null;
  options?: string[];
  /** Колонка для голосового вопроса: номер, имя или device_id. */
  station?: string | null;
  timeoutMs?: number;
}

/**
 * Спрашивает Павла в Telegram и ждёт реплай.
 *
 * Годится и для секретов, и для любого другого вопроса: `kind` меняет только
 * заголовок сообщения и то, стирается ли ответ после выдачи.
 *
 * Несколько вопросов одновременно не путаются: ответ привязывается к своему
 * вопросу через `reply_to_message`, как и в капче.
 */
export class AskService {
  /** id вопроса → как разбудить ожидающий вызов. */
  private readonly waiting = new Map<string, { resolve: () => void; timer: NodeJS.Timeout }>();
  private readonly creatingTopics = new Map<string, Promise<number | null>>();
  private readonly deletingReplies = new Map<number, Promise<boolean>>();
  private readonly running = new Map<string, Promise<Ask>>();
  private readonly speaking = new Map<string, { attempt: number; acknowledgment?: string }>();
  private saluteSkillLaunch?: {
    question: VoiceQuestionRef;
    deviceId: string;
    skillDeviceId: string;
    expiresAt: number;
    claimed: boolean;
    fallback: boolean;
    onClaim?: () => void;
  };

  constructor(
    private readonly store: AskStore,
    private readonly telegram: TelegramClient,
    private readonly defaultTimeoutMs: number,
    /** Голосовой канал; без него доступен только Telegram. */
    private readonly voice?: VoiceService,
  ) {}

  isAvailable(channel: AskChannel = 'telegram'): boolean {
    return channel === 'voice'
      ? Boolean(this.voice?.isAvailable())
      : this.telegram.isConfigured();
  }

  mcpConversation(
    sessionId: string,
    client?: string,
    threadId?: string,
    moveProgress?: (from: string, to: TelegramConversation) => void,
  ): TelegramConversation {
    const source = { client: client || 'claude-code', threadId: threadId ?? sessionId };
    if (!threadId) return this.store.mcpConversation(sessionId) ?? source;
    const scope = telegramScope();
    const targetPending = this.creatingTopics.has(JSON.stringify([scope, source.client, source.threadId]));
    const binding = this.store.bindMcpConversation(
      scope, sessionId, source, Boolean(client), targetPending, () => moveProgress?.(sessionId, source),
    );
    if (binding.movePendingTopic) this.movePendingTopic(scope, sessionId, source);
    return binding.conversation;
  }

  private movePendingTopic(scope: string, sessionId: string, { client, threadId }: TelegramConversation): void {
    const sourceKey = JSON.stringify([scope, '', sessionId]);
    const targetKey = JSON.stringify([scope, client, threadId]);
    const pending = this.creatingTopics.get(sourceKey);
    if (!pending || this.creatingTopics.has(targetKey)) return;
    this.creatingTopics.delete(sourceKey);
    // Запрос к Telegram уже начался. Переносим ожидание и запись ID на явную пару.
    const moved = pending.then((id) => {
      if (id !== null) this.store.rememberTelegramTopic(scope, client, threadId, id);
      return id;
    }).finally(() => this.creatingTopics.delete(targetKey));
    this.creatingTopics.set(targetKey, moved);
    void moved.catch(() => {});
  }

  async sendTelegramNotice(text: string, client: string, threadId?: string, threadTitle?: string, requireTopic = false): Promise<TelegramDelivery> {
    if (!this.telegram.isConfigured()) return 'unavailable';

    try {
      const name = telegramThreadTitle(text, threadTitle);
      const topic = threadId ? await this.telegramTopic(client, threadId, name) : null;
      if (requireTopic && topic === null) return 'failed';
      try {
        await this.telegram.sendMessage(text.slice(0, 4000), topic ?? undefined);
      } catch (error) {
        if (!threadId || topic === null || !isUnavailableTelegramTopic(error)) throw error;
        const replacement = await this.telegramTopic(client, threadId, name, topic);
        if (requireTopic && replacement === null) return 'failed';
        await this.telegram.sendMessage(text.slice(0, 4000), replacement ?? undefined);
      }
      return 'sent';
    } catch {
      // Ошибка HTTP может содержать токен бота в URL запроса.
      console.error('[telegram] отправка уведомления не подтверждена');
      return 'failed';
    }
  }

  create(input: CreateAskInput): Ask {
    const now = Date.now();
    const ask: Ask = {
      id: `ask_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      client: input.client,
      threadId: input.threadId || null,
      ...(input.threadTitle ? { threadTitle: input.threadTitle } : {}),
      alsoTelegram: input.alsoTelegram ?? null,
      ...(input.silent ? { silent: true } : {}),
      ...(input.strictStation ? { strictStation: true } : {}),
      channel: input.channel ?? 'telegram',
      // По умолчанию это обычный вопрос: секретная семантика (одноразовая
      // выдача, хранение только в памяти) включается явным kind.
      kind: input.kind ?? 'text',
      question: input.question,
      context: input.context ?? null,
      link: input.link ?? null,
      options: input.options ?? [],
      status: 'pending',
      answer: null,
      telegramMessageId: null,
      telegramPollId: null,
      telegramReplyMessageId: null,
      telegramReplyDeletedAt: null,
      telegramAnchorMessageId: null,
      telegramThreadId: null,
      finalizedAt: null,
      station: input.station ?? null,
      spokenAt: null,
      createdAt: now,
      expiresAt:
        now +
        (input.timeoutMs ??
          // Голосовой вопрос ждёт долго: Павел подойдёт к колонке когда сможет.
          (input.channel === 'voice' ? config.voice.ttlMs : this.defaultTimeoutMs)),
    };

    this.store.create(ask);
    return ask;
  }

  /** Отправляет вопрос и ждёт ответ до истечения срока. */
  run(askId: string): Promise<Ask> {
    const active = this.running.get(askId);
    if (active) return active;

    const running = this.runQuestion(askId).finally(() => this.running.delete(askId));
    this.running.set(askId, running);
    return running;
  }

  private async runQuestion(askId: string): Promise<Ask> {
    const ask = this.store.get(askId);
    if (!ask) throw new Error(`Вопрос ${askId} не найден`);

    if (ask.status !== 'pending') return ask;

    if (ask.expiresAt <= Date.now()) {
      this.store.update(askId, { status: 'timeout' });
      return this.store.get(askId)!;
    }

    if (ask.channel === 'voice') return this.runVoice(ask);

    try {
      await this.sendToTelegram(ask);
    } catch (error) {
      if (this.store.get(askId)?.status === 'pending') {
        const message = (error as Error).message || 'Telegram delivery failed';
        this.store.update(askId, { status: 'failed', answer: message });
      }
      throw error;
    }

    return this.waitForReply(askId);
  }

  /**
   * Голосовой вопрос: ждём, пока Павел ответит через навык Алисы.
   *
   * Озвучиваем только голову очереди — иначе колонка тараторила бы все вопросы
   * подряд. Остальные прозвучат, когда до них дойдёт ход (после ответа,
   * пропуска или истечения предыдущего).
   */
  private async runVoice(ask: Ask): Promise<Ask> {
    this.speakHead(undefined, undefined, ask.id);

    // Дубль в Telegram: колонку можно не услышать, телефон почти всегда рядом.
    // Кто ответит первым — тот и закрывает вопрос (см. deliver): второй ответ
    // придёт уже на закрытый вопрос и будет проигнорирован.
    if ((ask.alsoTelegram ?? config.voice.alsoTelegram) && this.telegram.isConfigured()) {
      try {
        await this.sendToTelegram(ask);
      } catch (error) {
        console.error(`[ask] ${ask.id}: дубль в Telegram не ушёл:`, (error as Error).message);
      }
    }

    return this.waitForReply(ask.id);
  }

  private async waitForReply(id: string): Promise<Ask> {
    const ask = this.store.get(id)!;
    // Реплай может прийти ещё до регистрации ожидания, например на заголовок.
    if (ask.status !== 'pending') return ask;

    const remaining = ask.expiresAt - Date.now();
    if (remaining > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => this.wakeWaiter(id), remaining);
        timer.unref();
        this.waiting.set(id, { resolve, timer });
      });
    }

    const current = this.store.get(id)!;
    if (current.status !== 'pending' || current.expiresAt > Date.now()) return current;
    this.store.update(id, { status: 'timeout' });
    if (current.channel === 'voice') this.speakHead();
    return this.store.get(id)!;
  }

  private wakeWaiter(id: string): void {
    const pending = this.waiting.get(id);
    if (!pending) return;
    this.waiting.delete(id);
    clearTimeout(pending.timer);
    pending.resolve();
  }

  /**
   * Вопрос уходит в Telegram двумя сообщениями — это и тред, и способ иметь
   * редактируемый пост:
   *
   *   1) заголовок — обычное сообщение с текстом вопроса; именно его потом
   *      правим в «✅ Ответ принят» (сообщение с `force_reply` Bot API править
   *      не позволяет);
   *   2) под ним, реплаем (то есть в треде), — приглашение с `force_reply` или
   *      опрос с вариантами. Реплай принимается на заголовок и приглашение.
   */
  private async sendToTelegram(ask: Ask): Promise<void> {
    const name = telegramThreadTitle(ask.question, ask.threadTitle);
    let threadId = ask.threadId
      ? await this.telegramTopic(ask.client, ask.threadId, name)
      : (await this.telegram.createTopic(name)) ?? null;
    if (this.store.get(ask.id)?.status !== 'pending') return;

    const text = this.buildText(ask);
    const silent = ask.silent || (ask.strictStation && localNotificationsMuted());
    let anchorId: number;
    try {
      anchorId = await this.telegram.sendQuestion({ text, silent, threadId: threadId ?? undefined });
    } catch (error) {
      if (!ask.threadId || threadId === null || !isUnavailableTelegramTopic(error)) throw error;
      // Telegram явно отклонил отправку. После сетевой ошибки результат
      // неизвестен, поэтому повторять отправку по другому адресу нельзя.
      threadId = await this.telegramTopic(ask.client, ask.threadId, name, threadId);
      if (this.store.get(ask.id)?.status !== 'pending') return;
      anchorId = await this.telegram.sendQuestion({ text, silent, threadId: threadId ?? undefined });
    }
    this.store.update(ask.id, { telegramAnchorMessageId: anchorId, telegramThreadId: threadId });

    // Варианты отправляем опросом — ответ одним тапом. Секрет и код в опрос
    // не превратить, да и незачем: их набирают руками.
    if (ask.options.length > 0 && ask.kind === 'text') {
      const poll = await this.telegram.sendPoll({
        question: ask.question,
        options: ask.options,
        silent,
        replyToMessageId: anchorId,
        threadId: threadId ?? undefined,
      });
      this.store.update(ask.id, {
        telegramMessageId: poll.messageId,
        telegramPollId: poll.pollId,
      });
      return;
    }

    const promptId = await this.telegram.sendQuestion({
      text: 'Ответьте реплаем на это сообщение 👇',
      silent,
      forceReply: true,
      replyToMessageId: anchorId,
      threadId: threadId ?? undefined,
    });
    this.store.update(ask.id, { telegramMessageId: promptId });
  }

  private async telegramTopic(client: string, threadId: string, name: string, unavailableId?: number): Promise<number | null> {
    const bound = isMcpConversationThread(threadId) ? this.store.mcpConversation(threadId) : null;
    if (bound) ({ client, threadId } = bound);
    const scope = telegramScope();
    const topicClient = threadClient(client, threadId);
    const existing = this.store.getTelegramTopic(scope, topicClient, threadId);
    if (existing !== null) {
      if (existing !== unavailableId) return existing;
      this.store.forgetTelegramTopic(scope, topicClient, threadId, existing);
    }

    const key = JSON.stringify([scope, topicClient, threadId]);
    const pending = this.creatingTopics.get(key);
    if (pending) return pending;

    const creation = this.telegram.createTopic(name).then((id) => {
      if (id === undefined) throw new Error('Не удалось подтвердить создание темы Telegram');
      if (id !== null && this.creatingTopics.get(key) === creation) {
        this.store.rememberTelegramTopic(scope, topicClient, threadId, id);
      }
      return id;
    });
    this.creatingTopics.set(key, creation);
    try {
      return await creation;
    } finally {
      if (this.creatingTopics.get(key) === creation) this.creatingTopics.delete(key);
    }
  }

  /** Озвучить текущий вопрос. После ответа или пропуска добавить подтверждение и число оставшихся вопросов. */
  speakHead(acknowledgment?: string, replyTarget?: { station?: string | null; provider?: VoiceProvider },
    newQuestionId?: string): void {
    const voice = this.voice;
    if (!voice) return;
    const head = this.scheduledVoiceQuestion();
    const sayAcknowledgment = () => acknowledgment
      ? voice.speak(acknowledgment, replyTarget?.station, Boolean(replyTarget?.station), replyTarget?.provider)
      : undefined;
    if (!head || head.silent || (head.strictStation && (!head.station || localNotificationsMuted()))) {
      void sayAcknowledgment();
      return;
    }
    if (!acknowledgment && head.spokenAt !== null) return;

    const question = { id: head.id, attempt: head.attempt ?? 0 };
    const previous = this.speaking.get(head.id);
    if (previous?.attempt === question.attempt &&
      (!acknowledgment || previous.acknowledgment === acknowledgment)) return;
    const speaking = { attempt: question.attempt, acknowledgment };
    this.speaking.set(head.id, speaking);
    const stillReserved = () => this.speaking.get(head.id) === speaking;
    let displaced = false;
    const isCurrent = () => {
      if (!stillReserved()) return false;
      const current = this.scheduledVoiceQuestion(question) !== null;
      displaced ||= !current;
      return current;
    };

    // Сохраняем резерв до отправки, чтобы повторный запуск не озвучивал вопрос с неизвестным результатом.
    const spokenAt = Date.now();
    this.store.update(head.id, { spokenAt });
    const queueLength = this.store.voicePending().filter((ask) => ask.kind === 'text').length;
    const separateTarget = Boolean(acknowledgment && head.station && replyTarget?.station && head.station !== replyTarget.station);
    const prefix = acknowledgment ? voiceFollowupPrefix(separateTarget ? '' : acknowledgment, queueLength).trimStart() : '';
    const phrase = prefix + voice.phrase({
      question: head.question,
      client: head.client,
      context: head.context,
      options: head.options,
      queueLength,
      ...(acknowledgment ? {
        includeRecipient: false,
        includeQuestionWithOptions: true,
        maxLength: SPEECH_TEXT_LIMIT - prefix.length,
      } : {}),
    });
    const station = head.station ?? replyTarget?.station ?? null;
    const strict = head.strictStation === true || Boolean(replyTarget?.station && station === replyTarget.station);
    const provider = separateTarget ? undefined : replyTarget?.provider;

    void (async () => {
      let reconsider = false;
      try {
        if (separateTarget) await sayAcknowledgment();
        const announcement = isCurrent() ? this.beginVoiceAnnouncement(question) : null;
        let waitForSkillRead: (() => Promise<boolean>) | undefined;
        const reserveSkillLaunch: ReserveSkillLaunch | undefined = voice.canOpenQuestionSkill?.() &&
          newQuestionId === head.id && head.spokenAt === null
          ? (deviceId, skillDeviceId) => {
              if (localNotificationsMuted() || (this.saluteSkillLaunch?.expiresAt ?? 0) > Date.now()) return;
              const launch: NonNullable<AskService['saluteSkillLaunch']> = {
                question, deviceId, skillDeviceId, expiresAt: Date.now() + 20_000, claimed: false, fallback: false,
              };
              this.saluteSkillLaunch = launch;
              waitForSkillRead = () => {
                if (launch.claimed) return Promise.resolve(true);
                return new Promise<boolean>((resolve) => {
                  const timer = setTimeout(() => {
                    launch.fallback = true;
                    launch.onClaim = undefined;
                    resolve(false);
                  }, 5_000);
                  timer.unref();
                  launch.onClaim = () => {
                    clearTimeout(timer);
                    resolve(true);
                  };
                });
              };
              return () => {
                if (this.saluteSkillLaunch === launch) this.saluteSkillLaunch = undefined;
              };
            }
          : undefined;
        const canSend = () => isCurrent() && Boolean(announcement?.isPending());
        let result = announcement
          ? await voice.speak(phrase, station, strict, provider, canSend,
            ...(reserveSkillLaunch ? [reserveSkillLaunch] : []))
          : { ok: false, detail: 'Изменился текущий вопрос' };
        if (result.awaitingSkill) {
          console.log(`[ask] ${head.id}: ${result.detail}`);
          if (await waitForSkillRead?.()) return;
          const canFallback = () => canSend() && !localNotificationsMuted();
          result = result.deviceId && canFallback()
            ? await voice.speak(phrase, result.deviceId, true, 'salute', canFallback)
            : { ok: false, detail: 'Озвучка отменена' };
        }
        console.log(`[ask] ${head.id}: озвучен=${result.ok} (${result.detail})`);
        if (result.ok && announcement?.confirm(result)) return;
        if (!stillReserved()) return;
        // Результат предыдущей отправки мог прийти уже после подтверждения более новой озвучки.
        const reserved = this.store.get(head.id);
        if (!result.outcomeUnknown && reserved?.status === 'pending' && reserved.attempt === question.attempt &&
          reserved.spokenAt === spokenAt && !this.store.hasVoiceDelivery(question)) {
          this.store.update(head.id, { spokenAt: head.spokenAt });
          reconsider = displaced && this.scheduledVoiceQuestion(question) !== null;
        }
      } finally {
        if (stillReserved()) this.speaking.delete(head.id);
      }
      if (reconsider) this.speakHead();
    })();
  }

  claimSaluteSkillLaunch(deviceIds: readonly unknown[]): { ask: Ask; deviceId: string; alreadyRead: boolean } | null | undefined {
    const launch = this.saluteSkillLaunch;
    if (!launch || launch.expiresAt <= Date.now() || !deviceIds.includes(launch.skillDeviceId)) return;
    this.saluteSkillLaunch = undefined;
    launch.claimed = true;
    launch.onClaim?.();
    const ask = this.scheduledVoiceQuestion(launch.question);
    if (!ask || ask.silent || localNotificationsMuted()) return null;
    const alreadyRead = launch.fallback && this.store.hasSaluteDelivery(launch.question, launch.deviceId, Date.now() + 1);
    // Запоздавший запуск не читает вопрос поверх начавшейся резервной озвучки.
    if (launch.fallback && !alreadyRead) return null;
    return { ask, deviceId: launch.deviceId, alreadyRead };
  }

  saluteFallbackQuestionForReply(deviceIds: readonly unknown[]): VoiceQuestionRef | undefined {
    const launch = this.saluteSkillLaunch;
    const now = Date.now();
    if (!launch?.fallback || launch.expiresAt <= now || !deviceIds.includes(launch.skillDeviceId)) return;
    const ask = this.saluteQuestionForEvent(launch.deviceId, now + 1);
    if (ask?.id === launch.question.id && ask.attempt === launch.question.attempt) return launch.question;
  }

  saluteQuestionForEvent(deviceId: string, occurredAt: number): Ask | null {
    const question = this.store.confirmedVoiceQuestion();
    if (!question || question.silent) return null;
    const ref = { id: question.id, attempt: question.attempt ?? 0 };
    return this.store.hasSaluteDelivery(ref, deviceId, occurredAt) ? question : null;
  }

  currentVoiceQuestion(expected?: VoiceQuestionRef): Ask | null {
    const head = this.store.voiceAnswerQuestion();
    if (!head) return null;
    if (expected && (head.id !== expected.id || head.attempt !== expected.attempt)) return null;
    return head;
  }

  scheduledVoiceQuestion(expected?: VoiceQuestionRef): Ask | null {
    const head = this.store.voiceHead();
    if (head?.kind !== 'text') return null;
    if (expected && (head.id !== expected.id || head.attempt !== expected.attempt)) return null;
    return head;
  }

  beginVoiceAnnouncement(question: VoiceQuestionRef): VoiceAnnouncement | null {
    if (!this.store.pendingVoiceQuestion(question)) return null;
    const sequence = this.store.startVoiceAnnouncement();
    return {
      isPending: () => this.store.pendingVoiceQuestion(question, Date.now(), sequence),
      confirm: (delivery) => this.store.confirmVoiceAnnouncement(question, sequence, delivery),
    };
  }

  /**
   * Принимает ответ на голову очереди. Если указан уже прочитанный вопрос,
   * его идентификатор и попытка должны по-прежнему совпадать.
   */
  answerVoiceHead(text: string, expected?: VoiceQuestionRef): Ask | null {
    const head = this.currentVoiceQuestion(expected);
    if (!head) return null;
    return this.deliver(head, text, 'голосом');
  }

  /**
   * Закрыть вопрос ответом. Возвращает null, если вопрос уже закрыт — так
   * отсекается второй ответ, когда вопрос ушёл сразу в два канала (колонка и
   * Telegram) и Павел ответил в оба.
   *
   * Статус ставим синхронно, до пробуждения ожидающего хода: иначе следующий
   * ответ успел бы прийти на тот же вопрос.
   */
  private deliver(
    ask: Ask,
    text: string,
    how: string,
    replyMessageId = ask.telegramReplyMessageId,
  ): Ask | null {
    const answer = this.resolveOption(ask, text.trim());
    if (!this.store.recordAnswer(ask, answer, replyMessageId, how === 'голосом')) return null;
    this.wakeWaiter(ask.id);

    if (how === 'голосом' && ask.telegramMessageId) {
      void this.telegram.setReaction(ask.telegramMessageId, REACTIONS.taken);
    }

    console.log(`[ask] ${ask.id}: ответ получен ${how} (${ask.kind})`);
    return this.store.get(ask.id);
  }

  /** «Пропусти»: снимаем голову очереди, клиент уходит в терминальный фолбэк. */
  skipVoiceHead(expected?: VoiceQuestionRef): Ask | null {
    const head = this.currentVoiceQuestion(expected);
    if (!head || !this.store.skipPending(head)) return null;

    this.wakeWaiter(head.id);

    console.log(`[ask] ${head.id}: пропущен голосом`);
    return this.store.get(head.id);
  }

  /** Клиент передумал ждать: снять вопрос с очереди. */
  cancel(askId: string): Ask | null {
    const ask = this.store.get(askId);
    if (!ask || ask.status !== 'pending') return null;

    this.store.update(askId, { status: 'timeout' });

    this.wakeWaiter(askId);

    if (ask.channel === 'voice') this.speakHead();
    return this.store.get(askId);
  }

  /**
   * Реплай из Telegram. Возвращает `true`, если ответ относился к вопросу —
   * так поллер понимает, что сообщение уже разобрано.
   */
  handleReply(replyToMessageId: number, text: string, replyMessageId?: number): boolean {
    const ask = this.store.byTelegramMessage(replyToMessageId);
    if (!ask) return false;

    const closed = this.deliver(ask, text, 'реплаем', replyMessageId);
    if (replyMessageId !== undefined && ask.kind !== 'text') {
      // Удаляем также поздние ответы и повторные сообщения. Для принятого
      // ответа запоминаем только подтверждение удаления конкретного сообщения.
      void this.deleteSecretReply(ask.id, replyMessageId);
    } else if (closed && replyMessageId !== undefined) {
      void this.telegram.setReaction(replyMessageId, REACTIONS.taken);
    }
    if (ask.channel === 'voice') {
      if (closed) this.speakHead();
      else console.log(`[ask] ${ask.id}: реплай пришёл на уже закрытый вопрос`);
    }
    return true;
  }

  /**
   * Выбор варианта в опросе. Возвращает `true`, если опрос относился к вопросу.
   *
   * Реакцию ставим на само сообщение с опросом: у выбора в опросе своего
   * сообщения нет, и ответить реакцией больше некуда.
   */
  handlePollAnswer(pollId: string, optionIds: number[]): boolean {
    const ask = this.store.byPollId(pollId);
    if (!ask) return false;

    // Выбор отозвали — ждём дальше, вопрос ещё открыт.
    if (optionIds.length === 0) return true;

    const answer = ask.options[optionIds[0]];
    if (answer === undefined) return true;

    // Сохраняем ответ синхронно через общий путь deliver. Это важно, если
    // poll_answer прилетел между отправкой опроса и регистрацией waiting:
    // раньше такой быстрый выбор терялся и MCP продолжал видеть pending.
    const closed = this.deliver(ask, answer, 'в опросе', ask.telegramMessageId);
    if (closed && ask.telegramMessageId) {
      void this.telegram.setReaction(ask.telegramMessageId, REACTIONS.taken);
    }
    if (closed && ask.channel === 'voice') this.speakHead();
    return true;
  }

  /**
   * Отдать ответ клиенту и закрыть вопрос в переписке.
   *
   * Ровно в этот момент — когда значение реально доехало до клиента, а не когда
   * Павел его написал — на реплае появляется отметка «принято», текст вопроса
   * заменяется на «✅ Ответ принят». Ответ с секретом удаляется при получении.
   *
   * Приборка идёт один раз (`finalizedAt`): клиент может читать ответ на обычный
   * вопрос сколько угодно, но правку сообщений это повторять не должно.
   */
  takeAnswer(askId: string): Ask | null {
    const ask = this.store.takeAnswer(askId);
    if (!ask || ask.status !== 'answered') return ask;

    if (!ask.finalizedAt) {
      this.store.update(askId, { finalizedAt: Date.now() });
      void this.finalizeInChat(ask);
    }

    return ask;
  }

  /**
   * Секрет для сессии агента: возвращаем не значение, а одноразовую ссылку.
   *
   * Значение секрета в ответе MCP осело бы в контексте модели и в истории
   * сессии, поэтому сессия получает URL и забирает его отдельным запросом —
   * curl'ом в файл или сразу в нужную команду.
   */
  takeSecretLink(askId: string, ttlMs: number): { token: string; expiresAt: number } | null {
    const link = this.store.issueSecretToken(askId, ttlMs);
    if (!link) return null;

    const ask = this.store.get(askId)!;
    if (!ask.finalizedAt) {
      this.store.update(askId, { finalizedAt: Date.now() });
      void this.finalizeInChat(ask);
    }

    return link;
  }

  private deleteSecretReply(askId: string, messageId: number): Promise<boolean> {
    const pending = this.deletingReplies.get(messageId);
    if (pending) return pending;

    const deletion = this.telegram.deleteMessage(messageId)
      .then((deleted) => {
        if (deleted) this.store.markTelegramReplyDeleted(askId, messageId);
        return deleted;
      })
      .finally(() => this.deletingReplies.delete(messageId));
    this.deletingReplies.set(messageId, deletion);
    return deletion;
  }

  /** Правка сообщений в Telegram: не часть протокола, ошибки не важны. */
  private async finalizeInChat(ask: Ask): Promise<void> {
    if (!this.telegram.isConfigured()) return;

    let secretReplyDeleted: boolean | undefined;
    if (ask.telegramReplyMessageId) {
      if (ask.kind === 'text') {
        await this.telegram.setReaction(ask.telegramReplyMessageId, REACTIONS.accepted);
      } else {
        const messageId = ask.telegramReplyMessageId;
        const pending = this.deletingReplies.get(messageId);
        secretReplyDeleted = ask.telegramReplyDeletedAt !== null
          || (await pending) === true
          || await this.deleteSecretReply(ask.id, messageId);
      }
    }

    // Правим заголовок треда: он обычный, поэтому редактируется. Приглашение
    // «ответьте реплаем» и опрос после ответа больше не нужны.
    let edited = false;
    if (ask.telegramAnchorMessageId) {
      edited = await this.telegram.editMessageText(
        ask.telegramAnchorMessageId,
        this.buildTakenText(ask, secretReplyDeleted),
      );
      // Отметка на сообщении бота видна в списке тем после закрытия вопроса.
      await this.telegram.setReaction(ask.telegramAnchorMessageId, REACTIONS.done);
    }
    if (ask.telegramMessageId && ask.telegramMessageId !== ask.telegramAnchorMessageId
      && (!ask.telegramPollId || edited)) {
      await this.telegram.deleteMessage(ask.telegramMessageId);
    }
    // Общая тема остаётся открытой для следующих вопросов сессии.
    if (ask.telegramThreadId && !ask.threadId) {
      await this.telegram.closeTopic(ask.telegramThreadId);
    }
  }

  /** Во что превращается вопрос после выдачи ответа клиенту. */
  private buildTakenText(ask: Ask, secretReplyDeleted?: boolean): string {
    const lines = ['✅ Ответ принят', '', ask.question];

    if (ask.kind === 'text' && ask.answer !== null) lines.push('', `Ответ: ${ask.answer}`);
    if (ask.context) lines.push('', `Кто просил: ${ask.context}`);
    if (secretReplyDeleted === true) lines.push('', 'Ваш ответ удалён из чата — это был секрет.');
    if (secretReplyDeleted === false) lines.push('', 'Telegram не подтвердил удаление ответа.');
    if (ask.channel === 'voice') lines.push('', 'Вопрос закрыт.');

    const full = lines.join('\n');
    if (full.length <= 4096) return full;
    // При ограничении Telegram сначала сохраняем заголовок и ответ.
    const prioritized = ask.kind === 'text' && ask.answer !== null
      ? [lines[0], '', `Ответ: ${ask.answer}`, '', ask.question, ...(ask.context ? ['', `Кто просил: ${ask.context}`] : [])].join('\n')
      : full;
    let truncated = prioritized.slice(0, 4095);
    if (/[\uD800-\uDBFF]$/.test(truncated)) truncated = truncated.slice(0, -1);
    return `${truncated}…`;
  }

  /** Клиент сообщил, что значение не подошло: спрашиваем заново. */
  async retry(askId: string): Promise<Ask> {
    let ask = this.store.get(askId);
    if (!ask) throw new Error(`Вопрос ${askId} не найден`);

    const active = this.running.get(askId);
    if (active) {
      if (ask.status === 'pending') return ask;
      // Ответ на заголовок может прийти раньше окончания отправки приглашения.
      // Дождёмся старой отправки, прежде чем менять ID текущей попытки.
      await active.catch(() => undefined);
      ask = this.store.get(askId)!;
      if (this.running.has(askId)) return ask;
    }

    if (ask.kind === 'text' && ask.telegramReplyMessageId) {
      void this.telegram.setReaction(ask.telegramReplyMessageId, REACTIONS.rejected);
    }
    this.wakeWaiter(askId);

    this.store.update(askId, {
      status: 'pending',
      answer: null,
      telegramPollId: null,
      telegramMessageId: null,
      telegramAnchorMessageId: null,
      telegramReplyMessageId: null,
      telegramReplyDeletedAt: null,
      telegramThreadId: null,
      finalizedAt: null,
      spokenAt: null,
      attempt: (ask.attempt ?? 0) + 1,
      // Срок продлеваем: иначе повтор упирался бы в остаток от первой попытки.
      expiresAt: Date.now() + this.defaultTimeoutMs,
    });

    return this.run(askId);
  }

  /** Клиент подтвердил, что значение подошло. */
  confirm(askId: string): void {
    const ask = this.store.get(askId);
    if (ask?.kind === 'text' && ask.telegramReplyMessageId) {
      void this.telegram.setReaction(ask.telegramReplyMessageId, REACTIONS.accepted);
    }
  }

  /**
   * Ответ номером варианта разворачивается в сам вариант: с телефона проще
   * набрать «2», чем переписывать формулировку целиком.
   */
  private resolveOption(ask: Ask, answer: string): string {
    if (ask.options.length === 0) return answer;

    const index = Number(answer);
    if (Number.isInteger(index) && index >= 1 && index <= ask.options.length) {
      return ask.options[index - 1];
    }

    return answer;
  }

  private buildText(ask: Ask): string {
    const heading =
      ask.kind === 'code'
        ? '🔑 Нужен код'
        : ask.kind === 'text'
          ? '❓ Вопрос'
          : '🔒 Нужен секрет';

    const lines = [`${heading} — ответьте реплаем на это сообщение.`, '', ask.question];

    if (ask.options.length > 0) {
      lines.push('', ...ask.options.map((option, i) => `${i + 1}. ${option}`));
      lines.push('', 'Можно ответить номером.');
    }
    if (ask.context) {
      lines.push('', `Кто просит: ${ask.context}`);
    }
    if (ask.link) {
      lines.push('', `Ссылка: ${ask.link}`);
    }

    const minutes = Math.round((ask.expiresAt - Date.now()) / 60_000);
    lines.push(
      '',
      minutes > 90 ? `Жду ${Math.round(minutes / 60)} ч.` : `Жду ${minutes} мин.`,
    );

    return lines.join('\n');
  }
}
