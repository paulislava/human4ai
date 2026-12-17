import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import { SmartHomeStore, progressSwitchId } from '../smart-home-store';
import { VoiceService } from './voice.service';
import { TelegramClient } from '../telegram';
import { ProgressNotifications } from './progress';

describe('голосовые уведомления о ходе работы', () => {
  const event = { thread_id: 'codex:thread', event_id: 'one', kind: 'stage', text: 'Сборка готова', agent: 'Codex' };
  const station = (deviceId: string, label: string, room: string) => ({ deviceId, label, room, host: 'station', port: 1961, platform: 'speaker' });
  let db: Database.Database;
  let smartHome: SmartHomeStore;
  let voice: VoiceService;
  let speak: jest.SpyInstance;
  let now: number;
  const key = randomBytes(32);
  const outbound = jest.fn(async () => 200);
  const service = (level = 'normal') => new ProgressNotifications(db, voice, () => smartHome.get(progressSwitchId)?.on === true, {
    station: 'main', level, interval: '15',
  }, () => now, () => false);
  const toggle = (on: boolean, request = String(on)) => smartHome.action(progressSwitchId, on, 'yandex', request, outbound);

  beforeEach(() => {
    jest.spyOn(TelegramClient.prototype, 'isConfigured').mockReturnValue(false);
    db = new Database(':memory:');
    smartHome = new SmartHomeStore(db, key, false);
    smartHome.ensureProgressSwitch('Гостиная');
    voice = new VoiceService();
    jest.spyOn(voice, 'stations').mockResolvedValue([station('main', 'Миди', 'Гостиная'), station('other', 'Другая', 'Кабинет')]);
    speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'Миди' });
    now = 1_000_000;
    outbound.mockClear();
  });
  afterEach(() => { db.close(); jest.restoreAllMocks(); });

  it('переключает уже активный чат, сохраняет состояние и не вызывает вебхук', async () => {
    const notifications = service();
    expect(await notifications.submit(event)).toMatchObject({ status: 'disabled' });
    expect(await toggle(true)).toMatchObject({ status: 'DONE', on: true });
    smartHome = new SmartHomeStore(db, key, false);
    expect(smartHome.ensureProgressSwitch('Гостиная')).toMatchObject({ on: true, name: 'Уведомления' });
    expect(await notifications.submit({ ...event, event_id: 'two' })).toMatchObject({ status: 'spoken' });
    expect(await toggle(false)).toMatchObject({ status: 'DONE', on: false });
    expect(await toggle(true)).toMatchObject({ status: 'DONE', on: true });
    expect(smartHome.get(progressSwitchId)?.on).toBe(false);
    expect(await notifications.submit({ ...event, event_id: 'three' })).toMatchObject({ status: 'disabled' });
    expect(outbound).not.toHaveBeenCalled();
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it('применяет минимальный уровень и озвучивает вопрос с именем агента единожды', async () => {
    await toggle(true);
    expect(await service('minimal').submit(event)).toMatchObject({ status: 'filtered' });
    const question = { ...event, event_id: 'question', kind: 'question', text: 'Куда выкатить?' };
    expect(await service('minimal').submit(question)).toMatchObject({ status: 'spoken' });
    expect(await service('minimal').submit(question)).toMatchObject({ status: 'duplicate' });
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith('Новый вопрос: Куда выкатить? Ответьте в Codex.', 'main', true, undefined, expect.any(Function));
  });

  it('ограничивает промежуточные события в чате и сразу сообщает итог', async () => {
    await toggle(true);
    const notifications = service();
    expect(await notifications.submit(event)).toMatchObject({ status: 'spoken' });
    expect(await notifications.submit({ ...event, event_id: 'two' })).toMatchObject({ status: 'throttled' });
    expect(await notifications.submit({ ...event, event_id: 'two', thread_id: 'openclaw:other' })).toMatchObject({ status: 'spoken' });
    expect(await notifications.submit({ ...event, event_id: 'end', kind: 'result' })).toMatchObject({ status: 'spoken' });
    now += 15 * 60_000;
    expect(await notifications.submit({ ...event, event_id: 'three' })).toMatchObject({ status: 'spoken' });
  });

  it('направляет АФК только в выбранную комнату, даже при выключенном устройстве', async () => {
    const notifications = service();
    expect(await notifications.submit({ ...event, afk: true, station: 'Кабинет' })).toMatchObject({ status: 'spoken' });
    expect(speak).toHaveBeenCalledWith(event.text, 'other', true, undefined, expect.any(Function));
    const telegram = jest.fn().mockResolvedValue('sent');
    expect(await notifications.submit(
      { ...event, event_id: 'missing', kind: 'result', afk: true, station: 'Кухня' },
      { conversation: () => ({ client: 'claude-code', threadId: event.thread_id, sendTelegram: telegram }) },
    )).toMatchObject({ status: 'unavailable', telegram: 'sent' });
    expect(telegram).toHaveBeenCalledWith(event.text);
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it('соблюдает мут и не допускает выбор другой колонки вне АФК', async () => {
    await toggle(true);
    const muted = new ProgressNotifications(db, voice, () => true, { station: 'main' }, () => now, () => true);
    expect(await muted.submit({ ...event, afk: true })).toMatchObject({ status: 'muted' });
    await expect(service().submit({ ...event, station: 'other' })).rejects.toThrow();
    expect(speak).not.toHaveBeenCalled();
  });
});
