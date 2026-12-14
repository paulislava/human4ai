import { createServer } from 'node:http';
import { TaskStore } from './db';
import { TelegramClient } from './telegram';
import { startRuntime } from './index';

jest.mock('./db');
jest.mock('./telegram');

test('занятый порт отклоняет запуск до открытия БД и запуска Telegram', async () => {
  const foreign = createServer();
  await new Promise<void>(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const address = foreign.address();
  if (!address || typeof address === 'string') throw new Error('нет адреса');
  try {
    await expect(startRuntime({ host: '127.0.0.1', port: address.port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(TaskStore).not.toHaveBeenCalled();
    expect(TelegramClient).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>(resolve => foreign.close(() => resolve()));
  }
});
