export type AskKind = 'text' | 'secret' | 'code';
export type AskChannel = 'telegram' | 'voice';
export type AskStatus = 'pending' | 'answered' | 'timeout' | 'taken' | 'skipped' | 'failed';

export interface Human4aiOptions {
  token: string;
  baseUrl?: string;
  requestTimeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface AskInput {
  question: string;
  kind?: AskKind;
  channel?: AskChannel;
  threadId?: string;
  threadTitle?: string;
  context?: string;
  link?: string;
  options?: string[];
  station?: string;
  timeoutMs?: number;
}

export interface AskResult {
  id: string;
  status: AskStatus;
  answer: string | null;
}

export interface OcrInput {
  image: string | Uint8Array | ArrayBuffer;
}

export interface OcrResult {
  text: string;
}

export declare class Human4aiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status: number, body?: unknown);
}

export declare class Human4aiClient {
  constructor(options: Human4aiOptions);
  ask(input: AskInput): Promise<AskResult>;
  createAsk(input: AskInput): Promise<{ id: string; status: AskStatus }>;
  getAsk(id: string): Promise<AskResult>;
  getVoiceQueue(): Promise<{ pending: Array<{ id: string; position: number; client: string; context: string | null; question: string; waitingSec: number; spoken: boolean }> }>;
  ocr(input: OcrInput): Promise<OcrResult>;
  listStations(): Promise<{ stations: Array<{ deviceId: string; label: string; provider: 'alice' | 'salute'; preferred: boolean; [key: string]: unknown }> }>;
  say(input: { text: string; station?: string; provider?: 'alice' | 'salute'; alsoTelegram?: boolean; threadId?: string }): Promise<{ ok: boolean; station?: string | null; telegram?: string; detail?: string }>;
  sendTelegram(input: { text: string; destination?: 'topic' | 'chat'; threadId?: string; threadTitle?: string }): Promise<{ ok: true; telegram: 'sent' }>;
}

export { Human4aiClient as Human4ai };
export default Human4aiClient;
