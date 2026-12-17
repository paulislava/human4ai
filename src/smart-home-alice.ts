import type { AskService, AskStore } from './asks';
import { aliceControlId, type ActionResult } from './smart-home-store';
import { queuePage } from './voice/dialogue';
import { VOICE_ANSWER_ACCEPTED, VOICE_QUESTION_SKIPPED } from './voice/followup';
import type { VoiceService } from './voice/voice.service';

export interface AliceQuestionControlsOptions {
  asks: { store: AskStore; service: AskService };
  voice: Pick<VoiceService, 'speak' | 'phrase'>;
}

const controls = [
  ...Array.from({ length: 10 }, (_, index) => ({ command: index + 1, name: `Вариант ${index + 1}` })),
  { command: 'queue', name: 'Очередь вопросов' },
  { command: 'repeat', name: 'Повтор вопроса' },
  { command: 'skip', name: 'Пропуск вопроса' },
] as const;

const byId = new Map(controls.map(control => [aliceControlId(control.command), control]));
const done = { status: 'DONE' } as const;
const unavailable = { status: 'ERROR', error_code: 'DEVICE_UNREACHABLE' } as const;
const invalid = { status: 'ERROR', error_code: 'INVALID_ACTION' } as const;

export function createAliceQuestionControls({ asks, voice }: AliceQuestionControlsOptions) {
  return {
    devices: controls.map(({ command, name }) => ({ id: aliceControlId(command), name, room: null })),
    isCloseControl(id: string) {
      const command = byId.get(id)?.command;
      return typeof command === 'number' || command === 'skip';
    },
    async act(id: string, hasAccess: () => boolean): Promise<ActionResult> {
      const control = byId.get(id);
      if (!control || !hasAccess()) return invalid;
      const { command } = control;
      if (command === 'queue') {
        const queue = asks.store.voicePending().filter(ask => ask.kind === 'text' && !ask.silent);
        const { text } = queuePage(queue, false);
        return (await voice.speak(text, undefined, false, undefined, hasAccess)).ok ? done : unavailable;
      }

      const question = asks.service.currentVoiceQuestion();
      if (!question || question.silent) return invalid;
      const expected = { id: question.id, attempt: question.attempt ?? 0 };
      if (command === 'repeat') {
        const text = voice.phrase({ ...question, includeQuestionWithOptions: true });
        const stillCurrent = () => hasAccess() && Boolean(asks.service.currentVoiceQuestion(expected));
        const delivery = await voice.speak(text, undefined, false, undefined, stillCurrent);
        if (!delivery.ok || !stillCurrent()) return unavailable;
        asks.store.recordVoiceDelivery(expected);
        return done;
      }

      if (!asks.store.hasVoiceDelivery(expected)) return invalid;
      if (typeof command === 'number' && command > question.options.length) return invalid;
      const closed = command === 'skip'
        ? asks.service.skipVoiceHead(expected)
        : asks.service.answerVoiceHead(String(command), expected);
      if (!closed) return invalid;
      asks.service.speakHead(command === 'skip' ? VOICE_QUESTION_SKIPPED : VOICE_ANSWER_ACCEPTED);
      return done;
    },
  };
}
