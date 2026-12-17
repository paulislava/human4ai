import { config } from '../config';
import type { TelegramDelivery } from '../telegram';
import type { VoiceProvider } from './stations';
import type { VoiceService } from './voice.service';

interface VoiceNoticeOptions {
  alsoTelegram?: boolean;
  telegramOnVoiceFailure?: boolean;
  sendTelegram?: (text: string) => Promise<TelegramDelivery>;
  strict?: boolean;
  provider?: VoiceProvider;
  isCurrent?: () => boolean;
}

export async function sendVoiceNotice(
  voice: VoiceService,
  text: string,
  station: string | null,
  options: VoiceNoticeOptions,
) {
  const { strict = false, provider, isCurrent, sendTelegram } = options;
  const speak = () => strict && !station
    ? Promise.resolve({ ok: false, detail: 'Выбранная колонка недоступна' })
    : voice.speak(text, station, strict, provider, isCurrent);
  const telegramEnabled = sendTelegram && (options.alsoTelegram ?? config.voice.alsoTelegram);
  if (telegramEnabled && options.telegramOnVoiceFailure) {
    const [spoken, telegram] = await Promise.all([speak(), sendTelegram(text)]);
    return { ...spoken, telegram };
  }
  const spoken = await speak();
  const telegram = telegramEnabled && spoken.ok ? await sendTelegram(text) : 'disabled';
  return { ...spoken, telegram };
}
