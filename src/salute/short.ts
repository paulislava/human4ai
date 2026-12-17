import type { AskStore, AskService } from '../asks';
import type { VoiceService } from '../voice/voice.service';
import { VOICE_ANSWER_ACCEPTED, VOICE_QUESTION_SKIPPED } from '../voice/followup';
import { numberedVoiceReply, queuePage } from '../voice/dialogue';
import { SPEECH_TEXT_LIMIT } from '../voice/voice.service';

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
  scenarios: Partial<Record<'yes' | 'no' | 'skip' | 'queue' | 'repeat' | `option${VoiceNumber}` | `question${VoiceNumber}`, string>>;
}

const MAX_EVENT_AGE_MS = 120_000;
const VOICE_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
type VoiceNumber = typeof VOICE_NUMBERS[number];

const ANSWERS = { yes: 'да', no: 'нет', skip: '', option1: '1', option2: '2', option3: '3', option4: '4', option5: '5', option6: '6', option7: '7', option8: '8', option9: '9', option10: '10' } as const;

export function createSaluteShortAnswerHandler(
  { store, service }: { store: AskStore; service: AskService },
  options: SaluteShortAnswerOptions,
  callbacks: {
    onQueueAsked?: (deviceId: string) => void;
    onQuestionAsked?: (deviceId: string, number: number) => void;
    onRepeatAsked?: (deviceId: string, question: NonNullable<ReturnType<AskService['saluteQuestionForEvent']>>) => void;
  } = {},
): (event: SaluteShortEvent) => boolean {
  type Intent = keyof typeof ANSWERS | 'queue' | 'repeat' | VoiceNumber;
  const scenarios = new Map<string, Intent>();
  const duplicates = new Set<string>();
  const register = (id: string | undefined, intent: Intent) => {
    if (!id) return;
    if (scenarios.has(id)) duplicates.add(id);
    else scenarios.set(id, intent);
  };
  for (const intent of [...Object.keys(ANSWERS) as Array<keyof typeof ANSWERS>, 'queue' as const, 'repeat' as const]) {
    register(options.scenarios[intent], intent);
  }
  for (const number of VOICE_NUMBERS) register(options.scenarios[`question${number}`], number);
  for (const id of duplicates) scenarios.delete(id);

  return (event) => {
    const now = Date.now();
    if (!options.accountId || !options.homeId || !options.deviceId.startsWith('salute:') ||
      event.accountId !== options.accountId || event.homeId !== options.homeId ||
      (event.triggerType !== 'PHRASES' && event.triggerType !== 'UNREPORTED') ||
      typeof event.eventId !== 'string' || !event.eventId.trim() || event.eventId.length > 256 ||
      !Number.isSafeInteger(event.occurredAt) || event.occurredAt > now || event.occurredAt < now - MAX_EVENT_AGE_MS) return false;

    const intent = scenarios.get(event.scenarioId);
    if (!intent) return false;
    const eventKey = JSON.stringify([event.accountId, event.homeId, event.eventId]);
    if (intent === 'queue' || typeof intent === 'number') {
      if (!store.claimVoiceEvent(eventKey, now, now + MAX_EVENT_AGE_MS)) return false;
      if (intent === 'queue') callbacks.onQueueAsked?.(options.deviceId);
      else callbacks.onQuestionAsked?.(options.deviceId, intent);
      return true;
    }
    const question = service.saluteQuestionForEvent(options.deviceId, event.occurredAt);
    if (!question) return false;

    if (intent === 'repeat') {
      if (!store.claimVoiceEvent(eventKey, now, now + MAX_EVENT_AGE_MS)) return false;
      callbacks.onRepeatAsked?.(options.deviceId, question);
      return true;
    }
    const answer = ANSWERS[intent];
    if (intent.startsWith('option') && Number(answer) > question.options.length) return false;
    if (!store.claimVoiceEvent(eventKey, now, now + MAX_EVENT_AGE_MS)) return false;

    const expected = { id: question.id, attempt: question.attempt ?? 0 };
    const accepted = intent === 'skip' ? service.skipVoiceHead(expected) : service.answerVoiceHead(answer, expected);
    if (accepted) {
      const confirmation = intent === 'skip' ? VOICE_QUESTION_SKIPPED : VOICE_ANSWER_ACCEPTED;
      service.speakHead(confirmation, { station: options.deviceId, provider: 'salute' });
    }
    return accepted !== null;
  };
}

export function createSaluteRepeatCallback(voice: VoiceService, store: AskStore, service: AskService) {
  return (deviceId: string, question: NonNullable<ReturnType<AskService['saluteQuestionForEvent']>>) => {
    const expected = { id: question.id, attempt: question.attempt ?? 0 };
    const text = voice.phrase({ question: question.question, client: question.client, context: question.context, options: question.options, includeQuestionWithOptions: true, queueLength: store.voicePending().length });
    const announcement = service.beginVoiceAnnouncement(expected);
    if (!announcement) return;
    void voice.speak(text, deviceId, true, 'salute', announcement.isPending).then(delivery => {
      if (delivery.ok) announcement.confirm(delivery);
    });
  };
}

export function createSaluteQueueCallback(voice: VoiceService, store: AskStore, service: AskService) {
  return (deviceId: string, number?: number) => {
    const queue = store.voicePending().filter(ask => ask.kind === 'text' && !ask.silent);
    const reply = number === undefined ? queuePage(queue, false, 0, SPEECH_TEXT_LIMIT)
      : numberedVoiceReply(queue, number, SPEECH_TEXT_LIMIT);
    const question = reply.state.question;
    const announcement = question ? service.beginVoiceAnnouncement(question) : null;
    if (question && !announcement) return;
    void voice.speak(reply.text, deviceId, true, 'salute', announcement?.isPending).then(delivery => {
      if (delivery.ok) announcement?.confirm(delivery);
    });
  };
}
