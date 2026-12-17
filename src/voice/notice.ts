import { config } from '../config';
import { TelegramClient } from '../telegram';
import { VoiceService } from './voice.service';
import { VoiceProvider } from './stations';

type TelegramDelivery = 'sent' | 'failed' | 'disabled' | 'unavailable';

async function sendTelegram(text: string, enabled: boolean): Promise<TelegramDelivery> {
  if (!enabled) return 'disabled';

  const client = new TelegramClient();
  if (!client.isConfigured()) return 'unavailable';

  try {
    await client.sendMessage(text.slice(0, 4000));
    return 'sent';
  } catch {
    // Axios errors may include the bot token in the URL.
    console.error('[voice] уведомление в Telegram не отправлено');
    return 'failed';
  }
}

export async function sendVoiceNotice(
  voice: VoiceService,
  text: string,
  station: string | null,
  alsoTelegram = config.voice.alsoTelegram,
  strict = false,
  provider?: VoiceProvider,
  isCurrent?: () => boolean,
) {
  const [spoken, telegram] = await Promise.all([
    strict && !station ? { ok: false, detail: 'Выбранная колонка недоступна' }
      : provider || isCurrent ? voice.speak(text, station, strict, provider, isCurrent)
      : strict ? voice.speak(text, station, true) : voice.speak(text, station),
    sendTelegram(text, alsoTelegram),
  ]);
  return { ...spoken, telegram };
}
