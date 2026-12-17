const mcpSessionPrefix = '\u001fmcp:';
const telegramThreadTitleLimit = 128;

export function mcpConversationThread(session: unknown): string | undefined {
  if (typeof session === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session)) {
    return mcpSessionPrefix + session;
  }
}

export function threadClient(client: string, threadId: string): string {
  // ID транспорта уже уникален для сессии. Имя клиента остаётся подписью.
  return isMcpConversationThread(threadId) ? '' : client;
}

export function isMcpConversationThread(threadId: string): boolean {
  return threadId.startsWith(mcpSessionPrefix);
}

export function parseAskThreadId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('thread_id должен быть непустой строкой длиной до 128 символов');
  }
  return value.trim();
}

export function parseAskThreadTitle(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || [...value].length > telegramThreadTitleLimit || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('thread_title должен быть непустой строкой длиной до 128 символов');
  }
  return value.trim();
}

export function telegramThreadTitle(text: string, title?: string | null): string {
  if (title) return title;
  const line = text.trim().split(/[\r\n]/, 1)[0];
  return truncateTelegramThreadTitle(line.replace(/\s+/g, ' '));
}

export function truncateTelegramThreadTitle(title: string): string {
  return [...title].slice(0, telegramThreadTitleLimit).join('');
}
