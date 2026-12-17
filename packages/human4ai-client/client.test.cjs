'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Human4aiClient, Human4ai, Human4aiError } = require('./index.js');

const token = 'test-token';

test('ask передаёт параметры разговора и возвращает ответ сервера', async () => {
  const expected = { id: 'ask-1', status: 'answered', answer: 'Да' };
  let requestBody;
  const client = new Human4aiClient({
    token,
    baseUrl: 'https://questions.example.test/api/',
    fetch: async (url, { method, headers, body, redirect, signal }) => {
      assert.equal(url, 'https://questions.example.test/api/ask/solve');
      assert.equal(method, 'POST');
      assert.equal(new Headers(headers).get('x-token'), token);
      assert.equal(new Headers(headers).get('content-type'), 'application/json');
      assert.equal(redirect, 'error');
      assert.ok(signal instanceof AbortSignal);
      requestBody = JSON.parse(body);
      return new Response(JSON.stringify(expected));
    },
  });

  assert.equal(Human4ai, Human4aiClient);
  assert.deepEqual(await client.ask({
    question: ' Одобрить перенос встречи? ',
    kind: 'text',
    channel: 'voice',
    threadId: 'schedule-thread',
    threadTitle: 'Перенос встречи',
    context: 'Команда обсуждает новую дату',
    link: 'https://calendar.example.test/event',
    options: ['Да', 'Нет'],
    station: 'гостиная',
    timeoutMs: 4_000,
  }), expected);
  assert.deepEqual(requestBody, {
    question: 'Одобрить перенос встречи?',
    kind: 'text',
    channel: 'voice',
    thread_id: 'schedule-thread',
    thread_title: 'Перенос встречи',
    context: 'Команда обсуждает новую дату',
    link: 'https://calendar.example.test/event',
    options: ['Да', 'Нет'],
    station: 'гостиная',
    timeout_ms: 4_000,
  });
});

test('ocr отправляет обычное изображение в формате data URL или двоичных данных', async () => {
  const pngSignature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const images = [];
  const client = new Human4aiClient({
    token,
    fetch: async (url, request) => {
      assert.equal(url, 'https://human4ai.paulislava.space/api/ocr');
      assert.equal(request.method, 'POST');
      assert.equal(new Headers(request.headers).get('x-token'), token);
      images.push(JSON.parse(request.body).image);
      return new Response(JSON.stringify({ text: 'Вход со двора' }));
    },
  });

  assert.deepEqual(await client.ocr({ image: dataUrl }), { text: 'Вход со двора' });
  assert.deepEqual(await client.ocr({ image: pngSignature }), { text: 'Вход со двора' });
  assert.deepEqual(images, [dataUrl, 'iVBORw0KGgo=']);
});

test('ответ 422 на OCR возвращается вызывающему коду за один запрос', async () => {
  let calls = 0;
  const detail = { error: 'Изображение содержит проверку доступа' };
  const client = new Human4aiClient({
    token,
    baseUrl: 'https://questions.example.test',
    fetch: async (url) => {
      assert.equal(url, 'https://questions.example.test/api/ocr');
      calls++;
      return new Response(JSON.stringify(detail), { status: 422 });
    },
  });

  await assert.rejects(
    () => client.ocr({ image: 'iVBORw0KGgo=' }),
    (error) => error instanceof Human4aiError &&
      error.status === 422 && error.body.error === detail.error,
  );
  assert.equal(calls, 1);
});

test('после сетевой ошибки пакет не повторяет созданный вопрос', async () => {
  let calls = 0;
  const client = new Human4aiClient({
    token,
    fetch: async () => {
      calls++;
      throw new TypeError('Сбой соединения');
    },
  });

  await assert.rejects(() => client.ask({ question: 'Продолжать?' }), Human4aiError);
  assert.equal(calls, 1);
});

test('некорректный ответ прокси не превращается в результат вопроса', async () => {
  const client = new Human4aiClient({
    token,
    fetch: async () => new Response('<html>Service unavailable</html>'),
  });

  await assert.rejects(
    () => client.ask({ question: 'Продолжать?' }),
    (error) => error instanceof Human4aiError && error.status === 200 && error.body === null,
  );
});
