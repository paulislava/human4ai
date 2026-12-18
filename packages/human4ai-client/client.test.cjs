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

test('voice and Telegram methods forward options to their REST endpoints', async () => {
  const requests = [];
  const client = new Human4aiClient({token:'test', baseUrl:'https://example.test/api', fetch:async (url, options) => {
    requests.push({url, options});
    return {ok:true,status:200,json:async()=>url.endsWith('/stations') ? {stations:[{label:'Кухня'}]} : url.endsWith('/telegram/send') ? {ok:true,telegram:'sent'} : {ok:true}};
  }});
  assert.deepEqual(await client.listStations(), {stations:[{label:'Кухня'}]});
  await client.say({text:'Привет',station:'Кухня'});
  await client.sendTelegram({text:'Тема',destination:'topic',threadId:'abc'});
  await client.sendTelegram({text:'Общий чат',destination:'chat'});
  assert.equal(requests[0].options.method,'GET');
  assert.equal(requests[0].url,'https://example.test/api/voice/stations');
  assert.deepEqual(JSON.parse(requests[1].options.body),{text:'Привет',station:'Кухня'});
  assert.deepEqual(JSON.parse(requests[2].options.body),{text:'Тема',destination:'topic',thread_id:'abc'});
  assert.deepEqual(JSON.parse(requests[3].options.body),{text:'Общий чат',destination:'chat'});
});

test('async questions and voice queue use safe REST paths', async () => {
  const requests = [];
  const client = new Human4aiClient({token:'test', baseUrl:'https://example.test/api', fetch:async (url, options) => {
    requests.push({url,options});
    const payload = url.endsWith('/voice/queue') ? {pending:[]} : url.endsWith('/ask') ? {id:'id',status:'pending'} : {id:'id',status:'answered',answer:'yes'};
    return {ok:true,status:200,json:async()=>payload};
  }});
  assert.deepEqual(await client.createAsk({question:'Тест',channel:'voice',station:'Кухня'}),{id:'id',status:'pending'});
  assert.deepEqual(await client.getAsk('id'),{id:'id',status:'answered',answer:'yes'});
  assert.deepEqual(await client.getVoiceQueue(),{pending:[]});
  assert.deepEqual(JSON.parse(requests[0].options.body),{question:'Тест',channel:'voice',station:'Кухня'});
  assert.equal(requests[1].url,'https://example.test/api/ask/id');
  assert.equal(requests[2].url,'https://example.test/api/voice/queue');
  await assert.rejects(() => client.getAsk('../voice/queue'), TypeError);
  await assert.rejects(() => client.getAsk('..'), TypeError);
});

test('new methods reject a non-JSON successful proxy response', async () => {
  const client = new Human4aiClient({token:'test',fetch:async()=>({ok:true,status:200,json:async()=>{throw new Error('HTML')}})});
  for (const call of [
    () => client.createAsk({question:'Тест'}),
    () => client.getAsk('id'),
    () => client.getVoiceQueue(),
    () => client.listStations(),
    () => client.say({text:'Тест'}),
    () => client.sendTelegram({text:'Тест'}),
  ]) await assert.rejects(call, Human4aiError);
});

test('пустая озвучка не запускает проверку связи', async () => {
  const client = new Human4aiClient({baseUrl: 'https://example.org/api', token: 'test', fetch: async () => { throw Error('unexpected request'); }});
  await assert.rejects(client.say({ text: '  ' }), TypeError);
});
