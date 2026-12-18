import { config } from '../config';
import { say } from './glagol';
import { exactStation, providerEnabled, resolveStation, resolveVoiceTarget, Station, stationProvider, stations, VoiceProvider, withStationMetadata } from './stations';
import { BridgeCallError } from '../bridge/server';
import { BridgeStation } from '../bridge/protocol';

export const SPEECH_TEXT_LIMIT = 900;

interface VoiceBridge {
  hasCapability(capability: string): boolean;
  stations(capability?: string): BridgeStation[];
  call(method: string, params: unknown, options?: { clientId: string }): Promise<unknown>;
}

export interface VoiceDelivery {
  ok: boolean;
  detail: string;
  provider?: VoiceProvider;
  deviceId?: string;
  outcomeUnknown?: boolean;
  awaitingSkill?: boolean;
}

export type ReserveSkillLaunch = (deviceId: string, skillDeviceId: string) => (() => void) | undefined;

export interface SaluteVoice {
  stations(): Promise<Station[]>;
  speak(station: Station, text: string, isCurrent?: () => boolean): Promise<VoiceDelivery>;
  openQuestionSkill?(station: Station, isCurrent: () => boolean, reserve: ReserveSkillLaunch):
    Promise<'accepted' | 'not_sent' | 'unknown'>;
  canAnswer?: boolean;
}

export async function describeStations(voice: Pick<VoiceService, 'stations'>) {
  const list = await voice.stations();
  const main = config.voice.station.trim().toLowerCase();
  const preferred = list.find((station) => station.deviceId.toLowerCase() === main)
    ?? list.find((station) => station.label.toLowerCase() === main)
    ?? (/^\d+$/.test(main) ? list[Number(main) - 1] : undefined);
  return list.map((station) => ({
    ...station, provider: stationProvider(station), preferred: station.deviceId === preferred?.deviceId,
  }));
}

/**
 * Голосовой канал вопросов: колонка произносит вопрос от human for ai, Павел
 * отвечает голосом.
 *
 * Отдельный канал нужен потому, что Telegram-вопрос требует телефона в руках, а
 * этот — нет: сессия спрашивает, колонка проговаривает, ответ уходит голосом.
 */
export class VoiceService {
  private questionDispatch: Promise<unknown> = Promise.resolve();

  constructor(private readonly bridge?: VoiceBridge, private readonly salute?: SaluteVoice) {}

  isAvailable(): boolean {
    return Boolean(this.salute?.canAnswer
      || (providerEnabled('alice') && config.voice.aliceSecret && (config.voice.yandexToken || this.bridge?.hasCapability('voice'))));
  }

  canOpenQuestionSkill(): boolean {
    return Boolean(this.salute?.openQuestionSkill);
  }

  async stations(): Promise<Station[]> {
    const [alice, salute] = await Promise.all([
      providerEnabled('alice') ? this.aliceStations() : [],
      providerEnabled('salute') && this.salute ? this.salute.stations().catch(() => []) : [],
    ]);
    return [...alice, ...withStationMetadata(salute)];
  }

  private async aliceStations(): Promise<Station[]> {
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
    includeRecipient?: boolean;
    includeQuestionWithOptions?: boolean;
    maxLength?: number;
  }): string {
    const start = input.includeRecipient === false ? '' : `${clean(config.voice.recipientName) || 'Павел'}, `;
    if (!input.options?.length) {
      const text = start + clean(input.question);
      return input.maxLength === undefined ? text : truncateForSpeech(text, input.maxLength);
    }

    const choices = input.options.map(clean);
    const includeQuestion = input.includeQuestionWithOptions;
    const question = includeQuestion ? clean(input.question) : '';
    const labels = choices.map((_, index) => {
      const label = includeQuestion && index === 0 ? 'Вариант' : 'вариант';
      return `${label} ${index + 1}: `;
    });
    const list = (values: string[]) => values.map((value, index) => labels[index] + value).join(', ');

    const format = (text: string, values: string[]) => {
      const questionPrefix = includeQuestion ? `${text}${/[.!?…]$/.test(text) ? '' : '.'} ` : '';
      return start + questionPrefix + list(values);
    };
    const full = format(question, choices);
    const limit = input.maxLength ?? SPEECH_TEXT_LIMIT;
    if (full.length <= limit) return full;

    const textBudget = limit - start.length - labels.join(', ').length - (includeQuestion ? '. '.length : 0);
    if (textBudget <= choices.length) return truncateForSpeech(full, limit);

    // Сначала оставляем место каждому номеру и варианту. Остаток отдаём вопросу.
    const questionReserve = Math.min(question.length, Math.floor(textBudget / (choices.length + 1)));
    const choiceLimit = Math.floor((textBudget - questionReserve) / choices.length);
    const boundedChoices = choices.map((choice) => truncateForSpeech(choice, choiceLimit));
    const questionLimit = textBudget - boundedChoices.reduce((sum, choice) => sum + choice.length, 0);
    return format(truncateForSpeech(question, questionLimit), boundedChoices);
  }

  /**
   * Проговорить текст на колонке. Ошибку не пробрасываем: вопрос остаётся в
   * очереди, его всегда можно перечитать голосом («что там»).
   */
  speak(text: string, target?: string | null, strict = false, provider?: VoiceProvider,
    isCurrent?: () => boolean, reserveSkillLaunch?: ReserveSkillLaunch): Promise<VoiceDelivery> {
    if (!isCurrent) return this.dispatchSpeech(text, target, strict, provider);
    // Задержка при подключении не должна менять порядок голосовых вопросов.
    const dispatch = () => this.dispatchSpeech(text, target, strict, provider, isCurrent, reserveSkillLaunch);
    const result = this.questionDispatch.then(dispatch, dispatch);
    this.questionDispatch = result;
    return result;
  }

  private async dispatchSpeech(text: string, target: string | null | undefined, strict: boolean, provider?: VoiceProvider,
    isCurrent?: () => boolean, reserveSkillLaunch?: ReserveSkillLaunch): Promise<VoiceDelivery> {
    const cleaned = clean(text);
    if (isCurrent && !isCurrent()) return { ok: false, detail: 'Вопрос закрыт' };
    const configured = config.voice.station.trim();
    const wanted = target?.trim() || configured;
    if (this.salute || provider === 'salute' || wanted.startsWith('salute:') || target?.trim().toLowerCase() === 'салют') {
      try {
        const list = await this.stations();
        const station = strict
          ? list.find((item) => item.deviceId === target && (!provider || stationProvider(item) === provider))
          : resolveVoiceTarget(list, target, configured, provider);
        if (!station) return { ok: false, detail: 'Выбранная колонка недоступна' };
        if (isCurrent && !isCurrent()) return { ok: false, detail: 'Вопрос закрыт' };
        if (stationProvider(station) === 'salute' && this.salute) {
          if (isCurrent && reserveSkillLaunch && this.salute.openQuestionSkill) {
            const result = await this.salute.openQuestionSkill(station, isCurrent, reserveSkillLaunch);
            if (result === 'accepted') return {
              ok: true, detail: 'Салют принял запуск навыка', awaitingSkill: true, deviceId: station.deviceId, provider: 'salute',
            };
            if (result === 'unknown') return { ok: false, detail: 'Салют не подтвердил запуск навыка', outcomeUnknown: true };
            if (!isCurrent()) return { ok: false, detail: 'Вопрос закрыт' };
          }
          const delivery = await (isCurrent
            ? this.salute.speak(station, cleaned, isCurrent)
            : this.salute.speak(station, cleaned));
          return { ...delivery, provider: 'salute', deviceId: station.deviceId };
        }
        return this.speakAlice(cleaned, station.deviceId, strict, isCurrent);
      } catch (error) {
        return { ok: false, detail: (error as Error).message };
      }
    }
    if (!providerEnabled('alice')) return { ok: false, detail: 'Алиса не подключена' };
    if (!strict && /^\d+$/.test(wanted)) {
      const list = await this.stations();
      const station = list[Number(wanted) - 1];
      if (!station) return { ok: false, detail: 'Колонка с таким номером недоступна' };
      return this.speakAlice(cleaned, station.deviceId, strict, isCurrent);
    }
    return this.speakAlice(cleaned, target, strict, isCurrent);
  }

  private async speakAlice(cleaned: string, target?: string | null, strict = false,
    isCurrent: () => boolean = () => true): Promise<VoiceDelivery> {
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
        if (!isCurrent()) return { ok: false, detail: 'Озвучка отменена' };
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
      if (!isCurrent()) return { ok: false, detail: 'Озвучка отменена' };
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

  return truncateForSpeech(stripped, SPEECH_TEXT_LIMIT);
}

export function truncateForSpeech(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}
