# @paulislava/human4ai-client

Клиент Human4AI для вопросов человеку через Telegram или Яндекс-Станцию
и распознавания текста на фотографиях, вывесках и документах. Требуется
Node.js 18 или новее и токен клиента Human4AI.

```sh
npm install @paulislava/human4ai-client
```

```js
import { readFile } from 'node:fs/promises';
import { Human4aiClient } from '@paulislava/human4ai-client';

const client = new Human4aiClient({ token: process.env.HUMAN4AI_TOKEN });

const result = await client.ask({
  question: 'Перенесём встречу на пятницу?',
  kind: 'text',
  channel: 'telegram',
  threadId: 'meeting-planning',
  options: ['Да', 'Нет'],
  timeoutMs: 60_000,
});
if (result.status === 'answered') console.log(result.answer);

const { text } = await client.ocr({ image: await readFile('sign.png') });
console.log(text);
```

В CommonJS используй `require('@paulislava/human4ai-client')`. Имя `Human4ai`
доступно как псевдоним `Human4aiClient`.

## Параметры

- `baseUrl` указывает базовый URL API. По умолчанию используется
  `https://human4ai.paulislava.space/api`. К адресу без пути добавляется `/api`.
- `requestTimeoutMs` ограничивает HTTP-запрос и чтение ответа. По умолчанию
  действует 11 минут. При положительном `ask.timeoutMs` клиент ждёт
  указанный срок плюс 30 секунд для доставки ответа по HTTP.
- `ask` возвращает `{ id, status, answer }`. Для вопросов одного разговора
  передавай одинаковый `threadId` длиной до 128 символов. Передай
  `threadTitle` длиной до 128 символов, чтобы задать название при создании
  темы Telegram. Для голосового вопроса можно выбрать колонку параметром
  `station`. Используй Telegram для `kind: 'secret'` или `kind: 'code'`
  и передавай ответ напрямую в целевой процесс.
- `ocr` возвращает `{ text }`. Принимает PNG, JPEG и WebP до 4 МиБ в
  виде двоичных данных, строки base64 или data URL.

`Human4aiError` содержит `status` и `body`. Значение `status: 0` обозначает
сетевой сбой или истечение времени ожидания. При ошибке HTTP `body` содержит
JSON, если сервер его вернул. После потери ответа на `ask` вопрос уже мог
уйти получателю. Повторный вызов создаёт новый вопрос.

### Колонки и Telegram

```js
const { stations } = await client.listStations();
await client.say({ text: 'Сборка завершена', station: stations[0].deviceId });
await client.sendTelegram({ text: 'Сборка завершена', destination: 'topic', threadId: 'build-42' });
await client.sendTelegram({ text: 'Объявление', destination: 'chat' });
```

Для вопроса на колонке используйте `client.ask({ question: 'Продолжить?', channel: 'voice', station: 'Кухня' })`.
При `destination: 'topic'` укажите стабильный `threadId`. Значение `chat` отправляет в общий чат.

Асинхронный вопрос и очередь можно получить отдельно:

```js
const { id } = await client.createAsk({ question: 'Продолжить?', channel: 'voice' });
const result = await client.getAsk(id);
const { pending } = await client.getVoiceQueue();
```

Ответы типов `secret` и `code` выдаются однократно при чтении результата.
