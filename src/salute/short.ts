import type { AskStore, AskService } from '../asks';

export interface SaluteShortEvent {
  eventId: string;
  accountId: string;
  homeId: string;
  scenarioId: string;
  triggerType: string;
  occurredAt: number;
}

export interface SaluteShortAnswerOptions {
  accountId: string;
  homeId: string;
  deviceId: string;
  scenarios: Partial<Record<'yes' | 'no' | 'skip' | 'option1' | 'option2' | 'option3', string>>;
}

const MAX_EVENT_AGE_MS = 120_000;

const ANSWERS = { yes: 'да', no: 'нет', skip: '', option1: '1', option2: '2', option3: '3' } as const;

export function createSaluteShortAnswerHandler(
  { store, service }: { store: AskStore; service: AskService },
  options: SaluteShortAnswerOptions,
): (event: SaluteShortEvent) => boolean {
  const scenarios = new Map<string, keyof typeof ANSWERS>();
  const duplicates = new Set<string>();
  for (const intent of Object.keys(ANSWERS) as Array<keyof typeof ANSWERS>) {
    const id = options.scenarios[intent];
    if (!id) continue;
    if (scenarios.has(id)) duplicates.add(id);
    else scenarios.set(id, intent);
  }
  for (const id of duplicates) scenarios.delete(id);

  return (event) => {
    const now = Date.now();
    if (!options.accountId || !options.homeId || !options.deviceId.startsWith('salute:') ||
      event.accountId !== options.accountId || event.homeId !== options.homeId || event.triggerType !== 'PHRASES' ||
      typeof event.eventId !== 'string' || !event.eventId.trim() || event.eventId.length > 256 ||
      !Number.isSafeInteger(event.occurredAt) || event.occurredAt > now || event.occurredAt < now - MAX_EVENT_AGE_MS) return false;

    const intent = scenarios.get(event.scenarioId);
    if (!intent) return false;
    const question = service.saluteQuestionForEvent(options.deviceId, event.occurredAt);
    if (!question) return false;

    const answer = ANSWERS[intent];
    if (intent.startsWith('option') && Number(answer) > question.options.length) return false;
    const eventKey = JSON.stringify([event.accountId, event.homeId, event.eventId]);
    if (!store.claimVoiceEvent(eventKey, now, now + MAX_EVENT_AGE_MS)) return false;

    const expected = { id: question.id, attempt: question.attempt ?? 0 };
    const accepted = intent === 'skip' ? service.skipVoiceHead(expected) : service.answerVoiceHead(answer, expected);
    if (accepted) service.speakHead();
    return accepted !== null;
  };
}
