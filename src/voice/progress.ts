import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseAskThreadId, threadClient } from '../ask-thread';
import type { TelegramDelivery } from '../telegram';
import { clean, VoiceService } from './voice.service';
import { sendVoiceNotice } from './notice';
import { resolveVoiceTarget } from './stations';

const detail = ['minimal', 'normal', 'detailed', 'maximum'];
const events = new Map([
  ['question', 0], ['blocker', 0], ['result', 0], ['stage', 1], ['check', 2], ['update', 3],
]);

export const progressInstructions = 'Для настроенного Human4AI вызывай notify_progress при каждом содержательном этапе, новом вопросе и исходе задачи. ' +
  'Проверку выключателя выполняет сервер. Делай короткие сообщения без секретов. ' +
  'Передавай один thread_id и client для уведомлений и вопросов текущего разговора. ' +
  'Вне АФК используй для вопросов kind=question и спрашивай в чате агента. ' +
  'В явно включённом АФК передавай afk=true и выбранную пользователем колонку, а вопросы отправляй через ask_user с channel=voice и also_telegram=true. ' +
  'На Mac проверяй маркер ~/.config/paulislava/agent-notifications/muted перед озвучкой.';

export function localNotificationsMuted(): boolean {
  return existsSync(join(homedir(), '.config/paulislava/agent-notifications/muted'));
}

function field(value: unknown, name: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Недопустимое поле ${name}`);
  }
  return value.trim();
}

interface ProgressConversation {
  client: string;
  threadId?: string;
  sendTelegram?: (text: string) => Promise<TelegramDelivery>;
}

interface ProgressOptions {
  sessionThreadId?: string;
  conversation?: () => ProgressConversation;
}

function progressThreadKey(client: string, threadId: string): string {
  const topicClient = threadClient(client, threadId);
  // Прежний ключ сохраняет идемпотентность уже обработанных событий клиента по умолчанию.
  return !topicClient || topicClient === 'claude-code'
    ? threadId
    : `\u001f${JSON.stringify([topicClient, threadId])}`;
}

export class ProgressNotifications {
  constructor(private readonly db: Database.Database, private readonly voice: VoiceService,
    private readonly enabled: () => boolean,
    private readonly settings: { station?: string; level?: string; interval?: string },
    private readonly now = Date.now, private readonly muted = localNotificationsMuted) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS voice_progress_events (
        thread_id TEXT NOT NULL, event_id TEXT NOT NULL, sent_at INTEGER NOT NULL, intermediate INTEGER NOT NULL,
        PRIMARY KEY(thread_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS voice_progress_events_time ON voice_progress_events(sent_at);
    `);
  }

  async stationId(selector: string | undefined = this.settings.station): Promise<string | undefined> {
    if (!selector?.trim()) return;
    return resolveVoiceTarget(await this.voice.stations(), selector)?.deviceId;
  }

  bindConversation(sessionId: string, client: string, threadId: string): void {
    const destination = progressThreadKey(client, threadId);
    this.db.prepare(`
      INSERT OR IGNORE INTO voice_progress_events (thread_id, event_id, sent_at, intermediate)
      SELECT ?, event_id, sent_at, intermediate FROM voice_progress_events WHERE thread_id = ?
    `).run(destination, sessionId);
  }

  async submit(
    event: Record<string, unknown>,
    options: ProgressOptions = {},
  ) {
    const explicitThreadId = parseAskThreadId(event.thread_id);
    const initialThreadId = explicitThreadId ?? options.sessionThreadId;
    if (!initialThreadId) throw new Error('thread_id обязателен');
    const eventId = field(event.event_id, 'event_id', 128);
    const kind = field(event.kind, 'kind', 16);
    const required = events.get(kind);
    if (required === undefined) throw new Error('Неизвестный тип уведомления');
    const text = clean(field(event.text, 'text', 500));
    if (!text) throw new Error('Пустой текст уведомления');
    const afk = event.afk === true;
    if (event.station !== undefined && !afk) throw new Error('Выбор колонки доступен при явно включённом АФК');
    const selector = event.station === undefined ? undefined : field(event.station, 'station', 128);
    const agent = kind === 'question' ? clean(field(event.agent, 'agent', 64)).replace(/[.!?…]+$/, '') : '';
    if (kind === 'question' && afk) throw new Error('В режиме АФК используйте ask_user');
    if (kind === 'question' && !agent) throw new Error('Укажите имя агента');
    if (this.muted()) return { status: 'muted' };
    if (!afk && !this.enabled()) return { status: 'disabled' };
    const level = detail.includes(this.settings.level ?? '') ? detail.indexOf(this.settings.level!) : 1;
    if (required > level) return { status: 'filtered' };
    const target = await this.stationId(selector);
    if (!target && !afk) return { status: 'unavailable' };

    // После сетевого чтения колонок снова сверяем выключатель. Все решения до отправки синхронны.
    if (this.muted()) return { status: 'muted' };
    if (!afk && !this.enabled()) return { status: 'disabled' };
    // Пока служба получала список колонок, MCP-сессия могла связаться с явной темой.
    const { client, threadId = initialThreadId, sendTelegram } = options.conversation?.() ?? { client: 'claude-code' };
    const progressThread = progressThreadKey(client, threadId);
    const eventThread = !explicitThreadId && options.sessionThreadId ? options.sessionThreadId : progressThread;
    const now = this.now();
    const configured = Number(this.settings.interval ?? 15);
    const interval = [0, 5, 15, 30].includes(configured) ? configured : 15;
    const status = this.db.transaction(() => {
      this.db.prepare('DELETE FROM voice_progress_events WHERE sent_at < ?').run(now - 7 * 24 * 60 * 60_000);
      if (this.db.prepare('SELECT 1 FROM voice_progress_events WHERE thread_id IN (?, ?) AND event_id = ?')
        .get(progressThread, eventThread, eventId)) return 'duplicate';
      if (required > 0 && interval > 0 && this.db.prepare(
        'SELECT 1 FROM voice_progress_events WHERE thread_id IN (?, ?) AND intermediate = 1 AND sent_at > ? LIMIT 1',
      ).get(progressThread, eventThread, now - interval * 60_000)) return 'throttled';
      const record = this.db.prepare('INSERT INTO voice_progress_events VALUES (?, ?, ?, ?)');
      record.run(progressThread, eventId, now, Number(required > 0));
      if (eventThread !== progressThread) record.run(eventThread, eventId, now, Number(required > 0));
      return 'send';
    }).immediate();
    if (status !== 'send') return { status };

    const phrase = kind === 'question'
      ? `Новый вопрос: ${text}${/[.!?…]$/.test(text) ? '' : '?'} Ответьте в ${agent}.`
      : text;
    const isCurrent = () => !this.muted() && (afk || this.enabled());
    const { ok, detail: delivery, telegram } = await sendVoiceNotice(this.voice, phrase, target ?? null, {
      strict: true,
      alsoTelegram: typeof event.also_telegram === 'boolean' ? event.also_telegram : afk || undefined,
      telegramOnVoiceFailure: afk,
      sendTelegram,
      isCurrent,
    });
    return { status: ok ? 'spoken' : 'unavailable', detail: delivery, telegram };
  }
}
