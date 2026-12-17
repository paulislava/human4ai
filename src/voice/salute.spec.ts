import { BridgeCallError, BridgeServer } from '../bridge/server';
import { SaluteSendError } from '../salute/http';
import type { SaluteRuntime } from '../salute/runtime';
import { createSaluteVoice } from './salute';
import { config } from '../config';
import { Station, resolveVoiceTarget, withStationMetadata } from './stations';

const mini: Station = { deviceId: 'salute:mini', host: '', port: 20000, platform: 'salute', label: 'Мини', provider: 'salute' };

it('выбирает колонку Салюта по заданному имени с префиксом устройства', () => {
  const previous = config.voice.stationNames;
  try {
    config.voice.stationNames = 'alice-device:Миди,salute:mini:Джой';
    const stations = withStationMetadata([{ ...mini, room: 'Гостиная' }]);
    expect(resolveVoiceTarget(stations, 'Джой')).toMatchObject({ deviceId: 'salute:mini', room: 'Гостиная' });
  } finally {
    config.voice.stationNames = previous;
  }
});

function setup(connected: boolean) {
  const speakLocal = jest.fn(async () => {});
  const speakCloud = jest.fn(async () => {});
  const localCommand = jest.fn(async () => ({ serial: 'fixture' }));
  const call = jest.fn();
  const runtime = { speakLocal, speakCloud, localCommand } as unknown as SaluteRuntime;
  const bridge = {
    call,
    clients: () => connected ? [{ clientId: 'flat', capabilities: ['salute'] }] : [],
  } as unknown as BridgeServer;
  return { voice: createSaluteVoice(runtime, bridge, 'flat', true), speakLocal, speakCloud, localCommand, call };
}

it('переключается на облако при недоступной локальной колонке', async () => {
  const { voice, speakLocal, speakCloud } = setup(false);
  speakLocal.mockRejectedValueOnce(new SaluteSendError('not_sent', 'колонки нет в сети'));
  expect(await voice.speak(mini, 'Готово')).toEqual({ ok: true, detail: 'Мини' });
  expect(speakCloud).toHaveBeenCalledWith(mini.deviceId, 'Готово', expect.any(Function));
});

it.each(['ack_timeout', 'unavailable', 'outcome_unknown'] as const)(
  'не переключается на облако после передачи локальной команды при ошибке %s',
  async (code) => {
    const { voice, call, speakCloud, speakLocal } = setup(true);
    call.mockRejectedValueOnce(new BridgeCallError('связь потеряна', code));
    expect(await voice.speak(mini, 'Готово')).toMatchObject({ ok: false, outcomeUnknown: true });
    expect(speakCloud).not.toHaveBeenCalled();
    expect(speakLocal).not.toHaveBeenCalled();
  },
);

it('использует облако, если мост явно не принял команду', async () => {
  const { voice, call, speakCloud } = setup(true);
  call.mockRejectedValueOnce(new BridgeCallError('мост отключён', 'not_dispatched'));
  expect(await voice.speak(mini, 'Готово')).toMatchObject({ ok: true });
  expect(speakCloud).toHaveBeenCalledTimes(1);
});

it('проверяет актуальность вопроса между локальной и облачной доставкой', async () => {
  const { voice, speakLocal, speakCloud } = setup(false);
  let current = true;
  speakLocal.mockImplementationOnce(async () => {
    current = false;
    throw new SaluteSendError('not_sent', 'колонки нет в сети');
  });
  expect(await voice.speak(mini, 'Готово', () => current)).toMatchObject({ ok: false });
  expect(speakCloud).not.toHaveBeenCalled();
});
