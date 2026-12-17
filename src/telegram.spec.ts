import axios from 'axios';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { config } from './config';
import { TelegramClient } from './telegram';

jest.mock('axios');
jest.mock('./config', () => ({
  config: {
    telegram: {
      botToken: 'test-bot', chatId: '-100123',
      proxy: { url: '', protocol: 'http', host: '', port: 0, authHeader: null, origin: '' },
    },
  },
}));

const get = axios.get as jest.Mock;
const post = axios.post as jest.Mock;
const directProxy = { ...config.telegram.proxy };

describe('TelegramClient transport', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    config.telegram.proxy = { ...directProxy };
    post.mockResolvedValue({ data: { result: { message_id: 42 } } });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each(['socks5', 'socks5h'])('uses an authenticated %s agent without HTTP proxy credentials', async (scheme) => {
    config.telegram.proxy = {
      ...directProxy,
      url: `${scheme}://test%40user:p%3Aa%25ss@127.0.0.1:14837`,
      // Shared voice/config parser still exposes these as HTTP.
      protocol: 'http', host: '127.0.0.1', port: 14837,
      authHeader: `Basic ${Buffer.from('test@user:p:a%ss').toString('base64')}`,
    };

    await new TelegramClient().sendQuestion({ text: 'question' });

    const [url, body, options] = post.mock.calls[0];
    expect(options.proxy).toBe(false);
    expect(options.httpAgent).toBeInstanceOf(SocksProxyAgent);
    expect(options.httpsAgent).toBe(options.httpAgent);
    expect(options.httpsAgent.proxy).toMatchObject({
      host: '127.0.0.1', port: 14837, userId: 'test@user', password: 'p:a%ss',
    });
    expect(options.headers).toBeUndefined();
    expect(options.auth).toBeUndefined();
    expect(JSON.stringify({ url, body })).not.toContain('test@user');
  });

  it.each(['http', 'https'] as const)('preserves authenticated %s proxy requests', async (protocol) => {
    config.telegram.proxy = {
      url: `${protocol}://user:p%3Aass@127.0.0.1:3128`,
      protocol, host: '127.0.0.1', port: 3128, origin: `${protocol}://127.0.0.1:3128`,
      authHeader: `Basic ${Buffer.from('user:p:ass').toString('base64')}`,
    };
    await new TelegramClient().sendMessage('message');
    expect(post.mock.calls[0][2]).toEqual({
      timeout: 15_000,
      proxy: { protocol, host: '127.0.0.1', port: 3128, auth: { username: 'user', password: 'p:ass' } },
    });
  });

  it('uses an unbracketed address when connecting to an IPv6 SOCKS proxy', async () => {
    config.telegram.proxy = { ...directProxy, url: 'socks5h://[::1]:1080' };

    await new TelegramClient().sendMessage('message');

    expect(post.mock.calls[0][2].httpsAgent.proxy.host).toBe('::1');
  });

  it('preserves direct requests', async () => {
    await new TelegramClient().sendMessage('message');
    expect(post.mock.calls[0][2]).toEqual({ timeout: 15_000 });
  });

  it('aborts a stuck poll at 40s and delivers the next reply after the 5s retry', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let firstSignal: AbortSignal | undefined;
    get.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      firstSignal = options.signal;
      firstSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    get.mockResolvedValueOnce({ data: { result: [{
      update_id: 10,
      message: { chat: { id: -100123 }, message_id: 12, reply_to_message: { chat: { id: -100123 }, message_id: 11 }, text: ' answer ' },
    }] } });
    const client = new TelegramClient();
    const onReply = jest.fn(() => client.stopPolling());
    client.startPolling(onReply);
    try {
      await jest.advanceTimersByTimeAsync(39_999);
      expect(get).toHaveBeenCalledTimes(1);
      expect(firstSignal?.aborted).not.toBe(true);
      await jest.advanceTimersByTimeAsync(1);
      expect(firstSignal?.aborted).toBe(true);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(get).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(get).toHaveBeenCalledTimes(2);
      expect(onReply).toHaveBeenCalledWith({ replyToMessageId: 11, messageId: 12, text: 'answer' });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      client.stopPolling();
    }
  });

  it('dispatches replies only from the configured Telegram chat', async () => {
    const client = new TelegramClient();
    const onReply = jest.fn();
    get.mockResolvedValueOnce({ data: { result: [
      { update_id: 10, message: { chat: { id: -100456 }, message_id: 12, reply_to_message: { message_id: 11 }, text: 'foreign' } },
      { update_id: 11, message: { chat: { id: -100123 }, message_id: 12, reply_to_message: { message_id: 11 }, text: 'expected' } },
    ] } });
    get.mockImplementationOnce(async () => {
      client.stopPolling();
      return { data: { result: [] } };
    });
    client.startPolling(onReply);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onReply).toHaveBeenCalledTimes(1);
      expect(onReply).toHaveBeenCalledWith({ replyToMessageId: 11, messageId: 12, text: 'expected' });
    } finally {
      client.stopPolling();
    }
  });

  it('clears the deadline when polling succeeds', async () => {
    jest.useFakeTimers();
    let signal: AbortSignal | undefined;
    const client = new TelegramClient();
    get.mockImplementationOnce(async (_url, options) => {
      signal = options.signal;
      return { data: { result: [] } };
    });
    get.mockImplementationOnce(async () => {
      client.stopPolling();
      return { data: { result: [] } };
    });
    client.startPolling(jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(40_000);
    expect(signal?.aborted).toBe(false);
  });

  it('cancels the active request and clears its deadline when polling stops', async () => {
    jest.useFakeTimers();
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let signal: AbortSignal | undefined;
    get.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      signal = options.signal;
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const client = new TelegramClient();
    client.startPolling(jest.fn());
    client.stopPolling();
    await jest.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(45_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it('does not restart a cancelled polling loop after an immediate stop/start', async () => {
    jest.useFakeTimers();
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    get.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const client = new TelegramClient();
    client.startPolling(jest.fn());
    client.stopPolling();
    client.startPolling(jest.fn());
    await jest.advanceTimersByTimeAsync(5_000);
    expect(get).toHaveBeenCalledTimes(2);
    expect(errors).not.toHaveBeenCalled();
    client.stopPolling();
    await jest.advanceTimersByTimeAsync(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('ignores a successful old response when stop/start occurs before delivery', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const replies: Array<(value: unknown) => void> = [];
    get.mockImplementation((_url, options) => new Promise((resolve, reject) => {
      replies.push(resolve);
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const client = new TelegramClient();
    const oldCallback = jest.fn();
    const newCallback = jest.fn(() => client.stopPolling());
    client.startPolling(oldCallback);
    try {
      replies[0]({ data: { result: [{
        update_id: 10,
        message: { chat: { id: -100123 }, message_id: 12, reply_to_message: { chat: { id: -100123 }, message_id: 11 }, text: 'old' },
      }] } });
      queueMicrotask(() => {
        client.stopPolling();
        client.startPolling(newCallback);
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(oldCallback).not.toHaveBeenCalled();
      expect(get).toHaveBeenCalledTimes(2);
      replies[1]({ data: { result: [] } });
      await jest.advanceTimersByTimeAsync(0);
      expect(get.mock.calls[2][1].params.offset).toBe(0);
      replies[2]({ data: { result: [{
        update_id: 20,
        message: { chat: { id: -100123 }, message_id: 22, reply_to_message: { chat: { id: -100123 }, message_id: 21 }, text: 'new' },
      }] } });
      await jest.advanceTimersByTimeAsync(0);
      expect(newCallback).toHaveBeenCalledWith({ replyToMessageId: 21, messageId: 22, text: 'new' });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      client.stopPolling();
      await jest.advanceTimersByTimeAsync(0);
    }
  });

  it('ignores the rest of a batch when its callback stops and restarts polling', async () => {
    jest.useFakeTimers();
    const replies: Array<(value: unknown) => void> = [];
    get.mockImplementation((_url, options) => new Promise((resolve, reject) => {
      replies.push(resolve);
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const client = new TelegramClient();
    const newCallback = jest.fn();
    const oldCallback = jest.fn(() => {
      client.stopPolling();
      client.startPolling(newCallback);
    });
    client.startPolling(oldCallback);
    try {
      replies[0]({ data: { result: [10, 30].map((id) => ({
        update_id: id,
        message: { chat: { id: -100123 }, message_id: id + 2, reply_to_message: { chat: { id: -100123 }, message_id: id + 1 }, text: `reply ${id}` },
      })) } });
      await jest.advanceTimersByTimeAsync(0);
      expect(oldCallback).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(2);
      replies[1]({ data: { result: [] } });
      await jest.advanceTimersByTimeAsync(0);
      expect(get.mock.calls[2][1].params.offset).toBe(11);
      expect(newCallback).not.toHaveBeenCalled();
    } finally {
      client.stopPolling();
      await jest.advanceTimersByTimeAsync(0);
    }
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('Telegram topic creation', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    config.telegram.proxy = { ...directProxy };
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps topic creation available after a temporary transport failure', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const client = new TelegramClient();
    post
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ data: { result: { message_thread_id: 110 } } });

    await expect(client.createTopic('First')).resolves.toBeUndefined();
    await expect(client.createTopic('Second')).resolves.toBe(110);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('uses a private topic and sends its message_thread_id in requests', async () => {
    const previousChat = config.telegram.chatId;
    config.telegram.chatId = '1234567';
    try {
      post
        .mockResolvedValueOnce({ data: { result: { message_thread_id: 110 } } })
        .mockResolvedValueOnce({ data: { result: { message_id: 111 } } })
        .mockResolvedValueOnce({ data: { result: { message_id: 112, poll: { id: 'poll-1' } } } });
      const client = new TelegramClient();

      const topic = await client.createTopic('Conversation');
      await client.sendQuestion({ text: 'Question', threadId: topic! });
      await client.sendPoll({ question: 'Options', options: ['Yes', 'No'], threadId: topic!, replyToMessageId: 111 });

      expect(post.mock.calls.map(([url]) => new URL(url).pathname.split('/').at(-1)))
        .toEqual(['createForumTopic', 'sendMessage', 'sendPoll']);
      expect(post.mock.calls[0][1]).toMatchObject({ chat_id: '1234567', name: 'Conversation' });
      expect(post.mock.calls[1][1]).toMatchObject({ message_thread_id: 110 });
      expect(post.mock.calls[2][1]).toMatchObject({ message_thread_id: 110, reply_parameters: { message_id: 111 } });
    } finally {
      config.telegram.chatId = previousChat;
    }
  });
});

describe('Telegram deletion acknowledgement', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('acknowledges deletion and an already absent message, and reports uncertain errors', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const client = new TelegramClient();
    (axios.isAxiosError as unknown as jest.Mock).mockImplementation((value) => value?.isAxiosError === true);
    post
      .mockResolvedValueOnce({ data: { ok: true, result: true } })
      .mockRejectedValueOnce(Object.assign(new Error('Bad request'), {
        isAxiosError: true,
        response: { status: 400, data: { description: 'Bad Request: message to delete not found' } },
      }))
      .mockRejectedValueOnce(new Error('Response lost'));

    await expect(client.deleteMessage(11)).resolves.toBe(true);
    await expect(client.deleteMessage(11)).resolves.toBe(true);
    await expect(client.deleteMessage(13)).resolves.toBe(false);
  });
});
