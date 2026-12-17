import { EventEmitter } from 'node:events';
import { SaluteVoiceEvent } from './cloud';
import { object } from './http';

export interface SaluteEventSocket extends EventEmitter {
  terminate(): void;
  ping(): void;
}

interface EventSourceOptions {
  read: () => Promise<SaluteVoiceEvent[]>;
  connect: () => Promise<SaluteEventSocket>;
  onEvent: (event: SaluteVoiceEvent) => void | Promise<void>;
  now?: () => number;
  intervalMs?: number;
}

export function subscribeToSaluteEvents(options: EventSourceOptions): () => void {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? 5_000;
  const startedAt = now();
  const seen = new Map<string, number>();
  let socket: SaluteEventSocket | undefined;
  let connecting = false;
  let reconnectAt = 0;
  let failures = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let reading = false;
  let readRequested = false;

  const refresh = async () => {
    readRequested = true;
    if (reading || closed) return;
    reading = true;
    try {
      while (readRequested && !closed) {
        readRequested = false;
        const oldest = Math.max(startedAt, now() - 120_000);
        for (const [key, time] of seen) if (time < oldest) seen.delete(key);
        const events = [...await options.read()];
        for (const event of events.sort((a, b) => a.occurredAt - b.occurredAt)) {
          if (closed) return;
          if (event.occurredAt < oldest || event.occurredAt > now()) continue;
          const key = JSON.stringify([event.homeId, event.accountId, event.eventId]);
          if (seen.has(key)) continue;
          await options.onEvent(event);
          seen.set(key, event.occurredAt);
        }
      }
    } catch {
      // Polling retries failed reads and leaves events unprocessed if the receiver failed.
    } finally {
      reading = false;
    }
  };

  const scheduleReconnect = () => {
    reconnectAt = now() + Math.min(60_000, intervalMs * 2 ** Math.min(failures++, 5));
  };

  const connectIfNeeded = async () => {
    if (closed || socket || connecting || now() < reconnectAt) return;
    connecting = true;
    try {
      const active = await options.connect();
      if (closed) {
        active.terminate();
        return;
      }
      socket = active;
      active.on('error', () => active.terminate());
      active.once('close', () => {
        if (heartbeat) clearInterval(heartbeat);
        socket = undefined;
        scheduleReconnect();
      });
      active.once('open', () => {
        void refresh();
        let alive = true;
        active.on('pong', () => { alive = true; });
        heartbeat = setInterval(() => {
          if (!alive) {
            active.terminate();
            return;
          }
          alive = false;
          active.ping();
        }, 15_000);
        heartbeat.unref();
      });
      active.on('message', (raw: Buffer) => {
        if (!Buffer.isBuffer(raw)) return;
        try {
          const value = object(JSON.parse(raw.toString('utf8')));
          if ('scenario_widget' in value || 'scenario_widgets' in value) {
            failures = 0;
            void refresh();
          }
        } catch {
          // The WebSocket signals a change. Only the HTTPS history supplies answers.
        }
      });
    } catch {
      scheduleReconnect();
    } finally {
      connecting = false;
    }
  };

  const tick = () => {
    void refresh();
    void connectIfNeeded();
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return () => {
    closed = true;
    clearInterval(timer);
    if (heartbeat) clearInterval(heartbeat);
    socket?.terminate();
  };
}
