import { EventEmitter } from 'node:events';
import { SaluteVoiceEvent } from './cloud';
import { SaluteEventSocket, subscribeToSaluteEvents } from './events';

function socket(): SaluteEventSocket {
  return Object.assign(new EventEmitter(), { ping: jest.fn(), terminate: jest.fn() });
}

function evt(eventId: string, occurredAt: number): SaluteVoiceEvent {
  return { eventId, occurredAt, triggerType: 'PHRASES', accountId: 'account', homeId: 'home', scenarioId: 'scenario' };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

it('reads the authoritative history on WS signals and reconnect, deduplicates and skips pre-subscription history', async () => {
  const first = socket();
  const second = socket();
  const connect = jest.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
  let history = [evt('old', 9_999)];
  const read = jest.fn(async () => history);
  const onEvent = jest.fn();
  let clock = 10_010;
  const stop = subscribeToSaluteEvents({ connect, read, onEvent, now: () => clock, intervalMs: 25 });
  try {
    await tick();
    first.emit('open');
    await tick();
    expect(onEvent).not.toHaveBeenCalled();

    history = [evt('signal', 10_010), ...history];
    first.emit('message', Buffer.from('{"scenario_widget":{"type":"UPDATE_WIDGETS"}}'));
    await tick();
    expect(onEvent).toHaveBeenCalledWith(history[0]);
    first.emit('message', Buffer.from('{"scenario_widget":{"type":"UPDATE_WIDGETS"}}'));
    await tick();
    expect(onEvent).toHaveBeenCalledTimes(1);

    first.emit('close');
    clock += 100;
    history = [evt('reconnect', 10_011), ...history];
    await new Promise(resolve => setTimeout(resolve, 40));
    second.emit('open');
    await tick();
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent).toHaveBeenLastCalledWith(history[0]);
  } finally {
    stop();
  }
});

it('waits until the time of a future event before delivering and deduplicating it', async () => {
  let clock = 10_010;
  const future = evt('future', 10_012);
  const onEvent = jest.fn();
  const active = socket();
  const stop = subscribeToSaluteEvents({
    connect: async () => active,
    read: async () => [future],
    now: () => clock,
    onEvent,
    intervalMs: 25,
  });
  try {
    await tick();
    expect(onEvent).not.toHaveBeenCalled();
    clock = future.occurredAt;
    active.emit('open');
    await tick();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith(future);
  } finally {
    stop();
  }
});
