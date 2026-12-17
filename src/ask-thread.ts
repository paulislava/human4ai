const mcpSessionPrefix = '\u001fmcp:';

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
