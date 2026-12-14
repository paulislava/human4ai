import { config } from '../config';
import { say } from './glagol';
import { exactStation, resolveStation, Station, stations, withStationMetadata } from './stations';
import { BridgeCallError } from '../bridge/server';
import { BridgeStation } from '../bridge/protocol';

interface VoiceBridge {
  hasCapability(capability: string): boolean;
  stations(capability?: string): BridgeStation[];
  call(method: string, params: unknown, options?: { clientId: string }): Promise<unknown>;
}

/**
 * Голосовой канал вопросов: колонка произносит вопрос от human for ai, Павел
 * отвечает голосом.
 *
 * Отдельный канал нужен потому, что Telegram-вопрос требует телефона в руках, а
 * этот — нет: сессия спрашивает, колонка проговаривает, ответ уходит голосом.
 */
export class VoiceService {
  constructor(private readonly bridge?: VoiceBridge) {}

  isAvailable(): boolean {
    return Boolean(config.voice.aliceSecret && (config.voice.yandexToken || this.bridge?.hasCapability('voice')));
  }

  async stations(): Promise<Station[]> {
    const remote = this.bridgeStations();
    if (!remote.length) return stations();
    const byId = new Map<string, Station>();
    for (const { clientId: _clientId, ...station } of remote) {
      const prior = byId.get(station.deviceId);
      if (!prior) byId.set(station.deviceId, station);
      else if (!prior.room && station.room) prior.room = station.room;
    }
    return [...byId.values()];
  }

  private bridgeStations(capability?: string): BridgeStation[] {
    return withStationMetadata(this.bridge?.stations(capability) ?? []);
  }

  /** Фраза для колонки: обращение и вопрос или варианты ответа. */
  phrase(input: {
    question: string;
    client?: string | null;
    context?: string | null;
    options?: string[];
    queueLength?: number;
    includeQuestionWithOptions?: boolean;
    maxLength?: number;
  }): string {
    const recipient = clean(config.voice.recipientName) || 'Павел';
    const question = clean(input.question);
    if (!input.options?.length) return `${recipient}, ${question}`;

    const choices = input.options.map(clean);
    const labels = choices.map((_, index) => {
      const label = input.includeQuestionWithOptions && index === 0 ? 'Вариант' : 'вариант';
      return `${label} ${index + 1}: `;
    });
    const list = (values: string[]) => values.map((value, index) => labels[index] + value).join(', ');
    if (!input.includeQuestionWithOptions) return `${recipient}, ${list(choices)}`;

    const start = `${recipient}, `;
    const repeat = (text: string, values: string[]) =>
      `${start}${text}${/[.!?…]$/.test(text) ? '' : '.'} ${list(values)}`;
    const full = repeat(question, choices);
    const limit = input.maxLength;
    if (limit === undefined || full.length <= limit) return full;

    const textBudget = limit - start.length - labels.join(', ').length - '. '.length;
    if (textBudget <= choices.length) return truncateForSpeech(full, limit);

    // Сначала оставляем место каждому номеру и варианту. Остаток отдаём вопросу.
    const questionReserve = Math.min(question.length, Math.floor(textBudget / (choices.length + 1)));
    const choiceLimit = Math.floor((textBudget - questionReserve) / choices.length);
    const boundedChoices = choices.map((choice) => truncateForSpeech(choice, choiceLimit));
    const questionLimit = textBudget - boundedChoices.reduce((sum, choice) => sum + choice.length, 0);
    return repeat(truncateForSpeech(question, questionLimit), boundedChoices);
  }

  /**
   * Проговорить текст на колонке. Ошибку не пробрасываем: вопрос остаётся в
   * очереди, его всегда можно перечитать голосом («что там»).
   */
  async speak(text: string, target?: string | null, strict = false): Promise<{ ok: boolean; detail: string }> {
    const cleaned = clean(text);
    let selector = target?.trim() || config.voice.station.trim() || null;
    if (strict && !selector) return { ok: false, detail: 'Колонка не выбрана' };
    if (this.bridge?.hasCapability('voice')) {
      let match: BridgeStation | undefined;
      try {
        if (selector) match = strict
          ? this.bridgeStations('voice_exact').find((station) => station.deviceId === selector)
          : exactStation(this.bridgeStations(), selector);
      } catch (error) {
        return { ok: false, detail: (error as Error).message };
      }
      selector = match?.deviceId ?? selector;
      try {
        if (strict && !match) throw new Error('Выбранная колонка не найдена в голосовом мосте');
        const result = await this.bridge.call(strict ? 'voice.say_exact' : 'voice.say', {
          text: cleaned,
          station: selector,
        }, match && { clientId: match.clientId }) as { station: string; clientId?: string };
        return { ok: true, detail: `${result.station}${result.clientId ? ` via ${result.clientId}` : ''}` };
      } catch (error) {
        const bridgeError = error as BridgeCallError;
        // После ack повторять через legacy нельзя: колонка могла уже произнести.
        if (bridgeError.acknowledged) {
          console.error('[voice] результат bridge-команды неизвестен:', bridgeError.message);
          return { ok: false, detail: bridgeError.message };
        }
        console.error('[voice] bridge недоступен, пробую legacy:', bridgeError.message);
      }
    }

    if (!config.voice.yandexToken) return { ok: false, detail: 'VOICE_YANDEX_TOKEN не задан' };

    try {
      const station = strict ? (await stations()).find((item) => item.deviceId === selector) : await resolveStation(selector);
      if (!station) return { ok: false, detail: 'Выбранная колонка недоступна' };
      await say(station, cleaned);
      return { ok: true, detail: station.label };
    } catch (error) {
      const detail = (error as Error).message;
      console.error('[voice] озвучка не удалась:', detail);
      return { ok: false, detail };
    }
  }
}

/** Разметка колонке не нужна, а лимит TTS у Алисы — около 1000 символов. */
export function clean(text: string): string {
  const stripped = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```/g, ' ')
    .replace(/`/g, '')
    .replace(/^[#>\-*+\s]{0,6}/gm, '')
    .replace(/[*_#]+/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();

  return truncateForSpeech(stripped, 900);
}

export function truncateForSpeech(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}
