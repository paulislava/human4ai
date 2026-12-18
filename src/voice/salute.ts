import { BridgeCallError, BridgeServer } from '../bridge/server';
import { SaluteSendError } from '../salute/http';
import type { SaluteRuntime } from '../salute/runtime';
import type { SaluteVoice } from './voice.service';

export function createSaluteVoice(
  runtime: SaluteRuntime, bridge: BridgeServer, bridgeClientId: string, canAnswer: boolean,
): SaluteVoice {
  const connectedBridge = () => bridgeClientId && bridge.clients().some((client) =>
    client.clientId === bridgeClientId && client.capabilities.includes('salute'));
  const openQuestionSkill = runtime.openQuestionSkill;
  return {
    canAnswer,
    ...(canAnswer && openQuestionSkill && {
      async openQuestionSkill(station, isCurrent, reserve) {
        let release: (() => void) | undefined;
        try {
          await openQuestionSkill(station.deviceId, (skillDeviceId) => {
            if (isCurrent()) release = reserve(station.deviceId, skillDeviceId);
            if (!release) throw new SaluteSendError('not_sent', 'Запуск навыка Салюта отменён');
          });
          return 'accepted';
        } catch (error) {
          if (error instanceof SaluteSendError && error.delivery === 'not_sent') {
            release?.();
            return 'not_sent';
          }
          return 'unknown';
        }
      },
    }),
    async stations() {
      return (await runtime.listSpeakers()).map((speaker) => ({
        deviceId: `salute:${speaker.id}`,
        host: '',
        port: 20000,
        platform: 'salute',
        provider: 'salute',
        label: speaker.name,
        room: speaker.roomName,
        transports: [connectedBridge() ? 'bridge' : 'local', 'cloud'],
      }));
    },
    async speak(station, text, stillCurrent) {
      const isCurrent = stillCurrent ?? (() => true);
      const notCurrent = { ok: false, detail: 'Вопрос закрыт' };
      const unknown = { ok: false, detail: 'Салют не подтвердил озвучку', outcomeUnknown: true };
      if (!isCurrent()) return notCurrent;
      if (connectedBridge()) {
        const command = await runtime.localCommand(station.deviceId).catch(() => undefined);
        if (!isCurrent()) return notCurrent;
        if (command) {
          try {
            const result = await bridge.call<{ delivery: 'accepted' | 'not_sent' | 'unknown' }>(
              'salute.say_local', { command, text, deadline: Date.now() + 12_000 },
              { clientId: bridgeClientId, resultMs: 15_000 },
            );
            if (result.delivery === 'accepted') return { ok: true, detail: station.label };
            if (result.delivery !== 'not_sent') return unknown;
          } catch (error) {
            // Даже таймаут ACK может означать, что клиент получил команду и произнёс текст.
            if (!(error instanceof BridgeCallError && error.code === 'not_dispatched')) return unknown;
          }
        }
      } else {
        try {
          await runtime.speakLocal(station.deviceId, text, isCurrent);
          return { ok: true, detail: station.label };
        } catch (error) {
          if (!(error instanceof SaluteSendError) || error.delivery !== 'not_sent') return unknown;
        }
      }
      if (!isCurrent()) return notCurrent;
      try {
        await runtime.speakCloud(station.deviceId, text, isCurrent);
        return { ok: true, detail: station.label };
      } catch (error) {
        if (error instanceof SaluteSendError && error.delivery === 'not_sent') {
          return { ok: false, detail: error.message };
        }
        return unknown;
      }
    },
  };
}
