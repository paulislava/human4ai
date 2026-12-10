export function parseAskThreadId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('thread_id должен быть непустой строкой длиной до 128 символов');
  }
  return value.trim();
}
