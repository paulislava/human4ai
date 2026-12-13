import { lookup } from 'node:dns/promises';
import { globalAgent, request } from 'node:https';
import { EventEmitter } from 'node:events';
import { isPublicAddress, sendWebhook } from './smart-home-webhook';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
jest.mock('node:https', () => ({ ...jest.requireActual('node:https'), request: jest.fn() }));

const resolveHost = lookup as unknown as jest.Mock;
const connect = request as unknown as jest.Mock;

beforeEach(() => {
  resolveHost.mockReset();
  connect.mockReset();
});

test('validates every DNS address before opening a connection', async () => {
  resolveHost.mockResolvedValue([{ address: '93.184.216.34', family: 4 }, { address: '10.2.3.4', family: 4 }]);
  await expect(sendWebhook({ url: 'https://switch.example.com/command', method: 'GET' })).rejects.toThrow('DNS rejected');
  expect(connect).not.toHaveBeenCalled();
  for (const address of ['127.0.0.1', '169.254.12.5', '::ffff:127.0.0.1', 'fd00::1', '2001:db8::1']) {
    expect(isPublicAddress(address)).toBe(false);
  }
  expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
});

test('uses the checked address for the TLS connection and never follows redirects', async () => {
  resolveHost.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  connect.mockImplementation((url, options, respond) => {
    expect(url.hostname).toBe('switch.example.com');
    expect(url.searchParams.get('on')).toBe('false');
    expect(options.agent).not.toBe(globalAgent);
    expect(options.rejectUnauthorized).toBe(true);
    const done = jest.fn();
    options.lookup('switch.example.com', { family: 4 }, done);
    expect(done).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    const outgoing = Object.assign(new EventEmitter(), {
      end: jest.fn(() => respond({ statusCode: 302, headers: { location: 'https://other.example.com/' }, destroy: jest.fn() })),
    });
    return outgoing;
  });
  await expect(sendWebhook({ url: 'https://switch.example.com/command', method: 'GET', query: { on: false } })).resolves.toBe(302);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(resolveHost).toHaveBeenCalledTimes(1);
});

