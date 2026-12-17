export const VOICE_ANSWER_ACCEPTED = 'Ответ принят.';
export const VOICE_QUESTION_SKIPPED = 'Вопрос пропущен.';

export function voiceFollowupPrefix(acknowledgment: string, remaining: number): string {
  if (!remaining) return acknowledgment;
  const last = remaining % 10;
  const lastTwo = remaining % 100;
  const noun = lastTwo >= 11 && lastTwo <= 14 ? 'вопросов'
    : last === 1 ? 'вопрос'
    : last >= 2 && last <= 4 ? 'вопроса'
    : 'вопросов';
  return `${acknowledgment} Осталось ${remaining} ${noun}, вопрос 1: `;
}
