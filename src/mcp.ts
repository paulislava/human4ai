import crypto from 'node:crypto';
import { handleOcr } from './ocr';
import { NextFunction, Request, Response, Router } from 'express';
import { Ask, AskChannel, AskService, AskStore } from './asks';
import { config } from './config';
import { mcpConversationThread, parseAskThreadId, parseAskThreadTitle } from './ask-thread';
import { GitHubWaiter, isGitHubActionsUrl } from './github';
import { GITLAB_WAIT_MAX_MS, GitLabWaiter } from './gitlab';
import { hasOwnerMcpBearer } from './owner-mcp-auth';
import { localNotificationsMuted, ProgressNotifications, progressInstructions } from './voice/progress';
import { sendVoiceNotice } from './voice/notice';
import { describeStations, VoiceService } from './voice/voice.service';
import { VoiceProvider } from './voice/stations';

/**
 * MCP поверх HTTP — то, чем пользуются сессии Claude Code:
 *
 *   claude mcp add --transport http human4ai https://<домен>/mcp \
 *     --header "Authorization: Bearer <MCP_TOKEN>"
 *
 * Инструменты — та же подсистема вопросов, что и у REST: `ask_user` кладёт
 * вопрос (голосом на колонку или реплаем в Telegram), `wait_answer` дожидается
 * ответа, `queue_status` показывает голосовую очередь.
 *
 * Своя реализация JSON-RPC, а не SDK: нужен один POST-эндпоинт рядом с
 * остальными в том же Express-приложении. Ответы отдаём как `application/json` —
 * streamable-http это допускает, SSE-поток не нужен (сервер сам ничего не
 * инициирует).
 */

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'human4ai', title: 'Вопросы Павлу', version: '1.0.0' };

const telegramConversationFields = {
  thread_id: {
    type: 'string', minLength: 1, maxLength: 128,
    description: 'Стабильный ID разговора для общей темы Telegram.',
  },
  thread_title: {
    type: 'string', minLength: 1, maxLength: 128,
    description: 'Название разговора в клиенте или краткая тема исходного запроса для создания темы Telegram.',
  },
  client: {
    type: 'string', maxLength: 64,
    description: 'Имя клиента. Используй одно значение для вопросов и уведомлений этого разговора.',
  },
};

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const progressTool = {
  name: 'notify_progress',
  title: 'Уведомить о ходе работы',
  description: progressInstructions,
  inputSchema: {
    type: 'object',
    properties: {
      ...telegramConversationFields,
      event_id: { type: 'string', maxLength: 128, description: 'ID события. При повторе передай прежнее значение.' },
      kind: { type: 'string', enum: ['question', 'blocker', 'result', 'stage', 'check', 'update'],
        description: 'Вопрос, блокер, итог задачи, завершение крупного этапа, начало этапа или результат проверки, прочее изменение.' },
      text: { type: 'string', maxLength: 500, description: 'Короткая фраза для озвучки без секретов.' },
      agent: { type: 'string', maxLength: 64, description: 'Имя текущего агента для вопроса, например Codex или OpenClaw.' },
      afk: { type: 'boolean', description: 'Явный АФК в текущем чате.' },
      station: { type: 'string', maxLength: 128, description: 'Колонка или комната, которую пользователь явно указал в АФК.' },
      also_telegram: { type: 'boolean', description: 'Передай false, чтобы пропустить копию в Telegram.' },
    },
    required: ['event_id', 'kind', 'text'],
    additionalProperties: false,
  },
};

const TOOLS = [
  {
    name: 'ask_user',
    title: 'Спросить Павла',
    description:
      'Задать Павлу вопрос и дождаться ответа. channel="voice" (по умолчанию) — ' +
      'вопрос произносит колонка, Павел отвечает голосом. Голосовая очередь общая для всех сессий. ' +
      'Ответ относится к последнему озвученному вопросу. Затем очередь идёт от самого раннего. ' +
      'channel="telegram" — ' +
      'вопрос уходит реплаем в Telegram (годится для длинных ответов, ссылок и ' +
      'секретов). Голосом формулируй коротко и разговорно: это произносится вслух. ' +
      'Сразу после вызова напиши пользователю, что спросил и о чём — он не видит ' +
      'вызовов инструментов и иначе не поймёт, чего ждёт сессия. ' +
      'kind="secret"/"code" (только channel="telegram"): значение НЕ придёт в ответ — ' +
      'вернётся одноразовая ссылка, забери её curl-ом в файл или прямо в нужную ' +
      'команду, не печатая содержимое.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Вопрос одной фразой, без markdown.' },
        channel: { type: 'string', enum: ['voice', 'telegram'], description: 'Канал доставки.' },
        kind: {
          type: 'string',
          enum: ['text', 'secret', 'code'],
          description:
            'text (по умолчанию) — обычный вопрос. secret/code — пароль, токен, ' +
            'одноразовый код: спрашивается только в Telegram, а в ответ приходит ' +
            'одноразовая ссылка вместо значения.',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Варианты ответа: зачитываются на колонке, в Telegram уходят опросом.',
        },
        ...telegramConversationFields,
        context: {
          type: 'string',
          description: 'Кто спрашивает (звучит в вопросе): проект, задача.',
        },
        also_telegram: {
          type: 'boolean',
          description: 'Переопределяет дублирование голосового вопроса в Telegram. Для AFK передавай true.',
        },
        station: { type: 'string', description: 'Колонка: номер, имя или device_id.' },
        afk: { type: 'boolean', description: 'Явный АФК в текущем чате. Голосовой вопрос доступен в Telegram и очереди навыка.' },
        silent: { type: 'boolean', description: 'В АФК оставить вопрос в очереди и Telegram без автоматической озвучки.' },
        wait: {
          type: 'number',
          description:
            'Сколько секунд ждать ответ в этом вызове (не дольше лимита сервера). ' +
            'Если вернулся pending — дожимай вызовами wait_answer.',
        },
        timeout: {
          type: 'number',
          description: 'Сколько всего секунд вопрос ждёт ответа. Голосом по умолчанию сутки.',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'wait_answer',
    title: 'Дождаться ответа',
    description:
      'Продолжить ожидание ответа, если ask_user вернул status=pending. ' +
      'Один вызов ждёт не дольше своего лимита и может снова вернуть pending — ' +
      'тогда вызывай wait_answer заново, столько раз сколько нужно: голосовой ' +
      'вопрос живёт сутки и ждёт, пока Павел подойдёт к колонке. Прекращай ' +
      'только на answered (есть ответ), skipped («пропусти») или timeout. ' +
      'Опрашивай пачками: не больше 5 вызовов подряд, после каждой пачки коротко ' +
      'напиши пользователю «жду ответа» — так видно, что сессия жива, и он может ' +
      'вмешаться, если передумал. Если пользователь написал в сессию сам — ' +
      'немедленно прекрати опрос, вызови cancel_ask и работай по тексту из ' +
      'терминала: он главнее голосового ответа.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        wait: { type: 'number', description: 'Секунды ожидания.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'cancel_ask',
    title: 'Снять вопрос',
    description:
      'Убрать свой вопрос из очереди: нашёл ответ сам, передумал или — главное — ' +
      'пользователь написал в сессию сам. Написанное в терминал отменяет ожидание: ' +
      'вопрос снимается с очереди (и с колонки), дальше работаем по тексту из чата.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  ...(['alice', 'salute', 'voice'] as const).map((provider) => ({
    name: `${provider}_say`,
    title: provider === 'alice' ? 'Озвучить на Алисе' : provider === 'salute' ? 'Озвучить на Салюте' : 'Озвучить на колонке',
    description:
      'Произнести текст на колонке. Передача ответа через очередь доступна в ask_user. Ответа ' +
      'не ждём и в очередь ничего не кладём. Годится, чтобы сообщить о готовности ' +
      'долгой работы, о падении сборки или просто позвать. Нужен ответ — это ' +
      'ask_user. При настройке Telegram подтверждённая озвучка дублируется в теме разговора. Текст произносится вслух: короткая разговорная фраза без markdown, ' +
      'путей и кода.',
    inputSchema: {
      type: 'object',
      properties: {
        ...telegramConversationFields,
        text: { type: 'string', description: 'Что сказать, одной фразой.' },
        station: {
          type: 'string',
          description:
            'Колонка: номер, имя (например «кабинет») или device_id. ' +
            'По умолчанию — закреплённая колонка службы.',
        },
        also_telegram: {
          type: 'boolean',
          description: 'Переопределить настройку дублирования в Telegram для этого уведомления.',
        },
      },
      required: ['text'],
    },
  })),
  {
    name: 'telegram_send',
    title: 'Отправить сообщение в Telegram',
    description: 'Отправить сообщение от бота в Telegram. Используй те же client и thread_id, что для остальных сообщений разговора.',
    inputSchema: {
      type: 'object',
      properties: { ...telegramConversationFields, text: { type: 'string', minLength: 1, maxLength: 4000 }, destination: { type: 'string', enum: ['chat', 'topic'] } },
      required: ['text'],
    },
  },
  { name: 'ocr', title: 'Распознать текст изображения', description: 'Распознать текст PNG, JPEG или WebP.', inputSchema: { type: 'object', properties: { image: { type: 'string' } }, required: ['image'] } },
  { name: 'stations_list', title: 'Список колонок', description: 'Получить доступные колонки.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'wait_ci',
    title: 'Дождаться GitLab CI или GitHub Actions',
    description:
      'Дождаться результата CI одним вызовом до 600 секунд. Передай ссылку на GitLab pipeline/job ' +
      'или GitHub Actions run/job. Для GitLab можно также передать project и ровно один из pipeline_id/job_id. ' +
      'Служба сама следит за состоянием через API. Для GitLab также поддерживаются вебхуки.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description:
            'Ссылка GitLab pipeline/job или GitHub Actions run/job.',
        },
        project: {
          type: 'string',
          description: 'Путь group/project; нужен только когда url не передан.',
        },
        pipeline_id: {
          type: 'number',
          description: 'ID pipeline; передавай вместе с project и без job_id.',
        },
        job_id: {
          type: 'number',
          description: 'ID job; передавай вместе с project и без pipeline_id.',
        },
        timeout_seconds: {
          type: 'number',
          minimum: 1,
          maximum: 600,
          description: 'Максимум ожидания; по умолчанию и не больше 600 секунд.',
        },
      },
    },
  },
  {
    name: 'queue_status',
    title: 'Очередь вопросов',
    description: 'Голосовая очередь: порядок, кто спрашивает, сколько ждёт. Плюс список колонок.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function secretLink(token: string, expiresAt: number) {
  const base = config.publicUrl || '';
  const url = `${base}/api/secret/${token}`;

  return {
    url,
    expiresInSec: Math.max(0, Math.round((expiresAt - Date.now()) / 1000)),
    // Подсказываем безопасный способ: значение должно уйти в файл или сразу в
    // команду, а не в вывод — иначе оно осядет в контексте сессии.
    howTo:
      `Значение не показано намеренно. Забери его один раз, не печатая: ` +
      `curl -s "${url}" -o <файл> (или подставь прямо в нужную команду). ` +
      `Ссылка одноразовая${base ? '' : '; адрес службы подставь сам'}.`,
  };
}

function result(ask: Ask | null, id?: string) {
  if (!ask) return { status: 'not_found', id: id ?? null };

  switch (ask.status) {
    case 'answered':
      return { status: 'answered', id: ask.id, answer: ask.answer };
    case 'taken':
      return { status: 'taken', id: ask.id };
    case 'skipped':
      return {
        status: 'skipped',
        id: ask.id,
        hint: 'Павел сказал «пропусти» — спроси в терминале',
      };
    case 'timeout':
      return {
        status: 'timeout',
        id: ask.id,
        hint: 'ответа не было, вопрос снят — спроси в терминале',
      };
    case 'failed':
      return {
        status: 'failed',
        id: ask.id,
        error: ask.answer || 'вопрос не удалось доставить',
        hint: 'канал недоступен — покажи вопрос в текущем чате',
      };
    default:
      return {
        status: 'pending',
        id: ask.id,
        hint: 'ответа пока нет — вызови wait_answer с этим id',
      };
  }
}

export function createMcpRouter(
  asks: { store: AskStore; service: AskService },
  voice: VoiceService,
  gitlab?: GitLabWaiter,
  github?: GitHubWaiter,
  ownerMcpToken?: Buffer,
  progress?: ProgressNotifications,
): Router {
  const router = Router();

  function conversation(args: Record<string, unknown>, sessionThreadId?: string) {
    const client = typeof args.client === 'string' ? args.client.replace(/\s+/g, ' ').trim().slice(0, 64) : '';
    const threadId = parseAskThreadId(args.thread_id);
    return sessionThreadId
      ? asks.service.mcpConversation(sessionThreadId, client, threadId,
        (from, to) => progress?.bindConversation(from, to.client, to.threadId))
      : { client: client || 'claude-code', threadId };
  }

  /**
   * Дождаться, пока вопрос уйдёт из pending, но не дольше `waitMs`.
   *
   * Готовый ответ забираем через сервис, а не читаем из базы: это и есть момент
   * «клиент получил значение» — тогда же в переписке появляется отметка
   * «принято», вопрос переписывается на «✅ Ответ принят», а ответ на секрет
   * удаляется из чата.
   */
  async function waitFor(id: string, waitMs: number): Promise<Ask | null> {
    const deadline = Date.now() + Math.max(0, Math.min(waitMs, config.mcp.maxWaitMs));
    let ask = asks.store.get(id);

    while (ask && ask.status === 'pending' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      ask = asks.store.get(id);
    }

    if (ask?.status !== 'answered') return ask;

    // Секрет в ответ не отдаём: сессия получит одноразовую ссылку (см. callTool).
    if (ask.kind !== 'text') return ask;

    return asks.service.takeAnswer(id);
  }

  /** Ответ инструмента: для секрета — ссылка, для обычного вопроса — значение. */
  function answerPayload(ask: Ask | null, id: string) {
    if (ask?.status === 'answered' && ask.kind !== 'text') {
      const link = asks.service.takeSecretLink(ask.id, config.mcp.secretLinkTtlMs);
      if (link) {
        return {
          status: 'answered',
          id: ask.id,
          kind: ask.kind,
          secret: secretLink(link.token, link.expiresAt),
        };
      }
      return result(asks.store.get(id), id);
    }

    return result(ask, id);
  }

  async function callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, fallbackThreadId?: string) {
    switch (name) {
      case 'notify_progress': {
        if (!progress) throw new Error('Уведомления об этапах недоступны');
        const threadTitle = parseAskThreadTitle(args.thread_title);
        return progress.submit(args, {
          sessionThreadId: fallbackThreadId,
          conversation: () => {
            const { client, threadId } = conversation(args, fallbackThreadId);
            return { client, threadId, sendTelegram: (text) => asks.service.sendTelegramNotice(text, client, threadId, threadTitle) };
          },
        });
      }
      case 'ask_user': {
        const question = String(args.question ?? '').trim();
        if (!question) throw new Error('question обязателен');

        const kind = (['secret', 'code'].includes(String(args.kind)) ? args.kind : 'text') as
          | 'text'
          | 'secret'
          | 'code';
        // Секрет голосом не спрашивают: колонка проговорила бы его вслух.
        const channel = (
          kind !== 'text' ? 'telegram' : args.channel === 'telegram' ? 'telegram' : 'voice'
        ) as AskChannel;
        const afkVoice = args.afk === true && channel === 'voice';
        if (!asks.service.isAvailable(channel) && !(afkVoice && asks.service.isAvailable('telegram'))) {
          throw new Error(
            channel === 'voice'
              ? 'голосовой канал не настроен (нет токена Яндекса или секрета навыка)'
              : 'Telegram не настроен',
          );
        }

        const threadTitle = parseAskThreadTitle(args.thread_title);
        const source = conversation(args, fallbackThreadId);
        const context = typeof args.context === 'string' ? args.context : null;
        const requestedStation = typeof args.station === 'string' ? args.station : undefined;
        const strict = afkVoice && !!progress;
        const station = strict ? await progress.stationId(requestedStation) : requestedStation;
        const silent = args.afk === true && (args.silent === true || localNotificationsMuted() || (strict && !station));
        const ask = asks.service.create({
          ...source,
          threadTitle,
          alsoTelegram: afkVoice ? true : typeof args.also_telegram === 'boolean' ? args.also_telegram : undefined,
          channel,
          kind,
          question,
          context,
          options: Array.isArray(args.options) ? (args.options as string[]) : undefined,
          station: station ?? null,
          silent,
          strictStation: strict,
          timeoutMs: typeof args.timeout === 'number' ? args.timeout * 1000 : undefined,
        });

        // Ход вопроса живёт в фоне: инструмент может вернуться раньше ответа, а
        // ожидание продолжится через wait_answer.
        void asks.service.run(ask.id).catch((error: Error) => {
          console.error(`[mcp] вопрос ${ask.id} упал:`, error.message);
        });

        const waitMs = (typeof args.wait === 'number' ? args.wait : config.mcp.maxWaitMs / 1000) * 1000;
        return answerPayload(await waitFor(ask.id, waitMs), ask.id);
      }

      case 'wait_answer': {
        const id = String(args.id ?? '');
        const waitMs = (typeof args.wait === 'number' ? args.wait : config.mcp.maxWaitMs / 1000) * 1000;
        return answerPayload(await waitFor(id, waitMs), id);
      }

      case 'cancel_ask': {
        const id = String(args.id ?? '');
        const cancelled = asks.service.cancel(id);
        return { status: cancelled ? 'cancelled' : 'not_pending', id };
      }

      case 'alice_say':
      case 'salute_say':
      case 'voice_say': {
        const text = String(args.text ?? '').trim();
        if (!text) throw new Error('text обязателен');

        const station = typeof args.station === 'string' ? args.station : null;
        const alsoTelegram = typeof args.also_telegram === 'boolean' ? args.also_telegram : undefined;
        const threadTitle = parseAskThreadTitle(args.thread_title);
        const { client, threadId } = conversation(args, fallbackThreadId);
        const provider: VoiceProvider | undefined = name === 'alice_say' ? 'alice' : name === 'salute_say' ? 'salute' : undefined;
        const { ok, detail, telegram } = await sendVoiceNotice(voice, text, station, {
          alsoTelegram,
          telegramOnVoiceFailure: true,
          provider,
          sendTelegram: (message) => asks.service.sendTelegramNotice(message, client, threadId, threadTitle),
        });
        if (!ok && telegram !== 'sent') throw new Error(`колонка не произнесла: ${detail}. Telegram: ${telegram}`);

        return ok ? { ok, station: detail, telegram } : { ok, station: null, detail, telegram };
      }

      case 'telegram_send': {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text || text.length > 4000) throw new Error('text должен быть непустой строкой длиной до 4000 символов');
        const threadTitle = parseAskThreadTitle(args.thread_title);
        const destination = args.destination;
        if (destination !== undefined && destination !== 'chat' && destination !== 'topic') throw new Error('destination: chat | topic');
        if (destination === 'topic' && !parseAskThreadId(args.thread_id)) throw new Error('Нужен thread_id');
        const { client, threadId } = destination === 'chat' ? conversation(args) : conversation(args, fallbackThreadId);
        const telegram = await asks.service.sendTelegramNotice(text, client, destination === 'chat' ? undefined : threadId, threadTitle, destination === 'topic');
        if (telegram !== 'sent') {
          throw new Error(telegram === 'unavailable' ? 'Telegram не настроен' : 'Не удалось подтвердить отправку сообщения в Telegram');
        }
        return { ok: true, telegram };
      }

      case 'wait_ci': {
        const requestedSeconds =
          typeof args.timeout_seconds === 'number' && Number.isFinite(args.timeout_seconds)
            ? args.timeout_seconds
            : GITLAB_WAIT_MAX_MS / 1000;
        const timeoutMs = Math.max(
          1_000,
          Math.min(GITLAB_WAIT_MAX_MS, requestedSeconds * 1_000),
        );
        const url = typeof args.url === 'string' ? args.url.trim() : undefined;
        if (url && isGitHubActionsUrl(url)) {
          if (!github) throw new Error('Ожидание GitHub Actions недоступно');
          return github.wait(url, timeoutMs, signal);
        }

        if (!gitlab) throw new Error('Ожидание GitLab CI недоступно');
        return gitlab.wait(
          {
            url,
            project: typeof args.project === 'string' ? args.project : undefined,
            pipelineId: typeof args.pipeline_id === 'number' ? args.pipeline_id : undefined,
            jobId: typeof args.job_id === 'number' ? args.job_id : undefined,
          },
          timeoutMs,
          signal,
        );
      }

      case 'ocr': {
        let status = 200;
        let payload: { text?: string; error?: string } = {};
        const response = { status(code: number) { status = code; return this; }, json(value: typeof payload) { payload = value; return this; } };
        await handleOcr({ body: { image: args.image } }, response as unknown as Pick<Response, 'status' | 'json'>);
        if (status !== 200) throw new Error(payload.error || 'Ошибка распознавания');
        return { text: payload.text };
      }

      case 'stations_list':
        return { stations: (await describeStations(voice)).map(({ deviceId, label, room, provider, preferred, transports }) => ({ deviceId, label, room, provider, preferred, transports })) };

      case 'queue_status': {
        const now = Date.now();
        const stations = await describeStations(voice);
        const stationDetails = stations.map(({ deviceId, label, room, provider, preferred, transports }) => ({
          deviceId, label, room, provider, preferred, transports,
        }));
        return {
          pending: asks.store.voicePending().map((ask, index) => ({
            id: ask.id,
            position: index + 1,
            context: ask.context,
            question: ask.question,
            waitingSec: Math.round((now - ask.createdAt) / 1000),
          })),
          stations: stations.map((station) => station.label),
          station_details: stationDetails,
        };
      }

      default:
        throw new Error(`неизвестный инструмент: ${name}`);
    }
  }

  async function handle(message: RpcRequest, signal?: AbortSignal, httpThreadId?: string) {
    const { id, method, params = {} } = message;
    if (id === undefined || id === null) return null; // уведомление: ответа не ждут

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            'Вопросы Павлу. Голосовой ответ относится к последнему озвученному вопросу. ' +
            'Затем Human4AI читает оставшиеся вопросы по одному, начиная с самого раннего.' +
            (progress ? ' ' + progressInstructions : ''),
        },
      };
    }

    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: progress ? [...TOOLS, progressTool] : TOOLS } };

    if (method === 'tools/call') {
      const name = String((params as { name?: string }).name ?? '');
      const args = ((params as { arguments?: Record<string, unknown> }).arguments ?? {}) as Record<
        string,
        unknown
      >;

      try {
        const meta = params._meta as Record<string, unknown> | undefined;
        const fallbackThreadId = httpThreadId ?? mcpConversationThread(meta?.['human4ai/session-id']);
        const data = await callTool(name, args, signal, fallbackThreadId);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data) }],
            structuredContent: data,
          },
        };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: (error as Error).message }],
          },
        };
      }
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `метод не поддерживается: ${method}` } };
  }

  function authenticate(req: Request, res: Response, next: NextFunction): void {
    const ownerToken = req.method === 'POST' ? ownerMcpToken : undefined;
    if (hasOwnerMcpBearer(req, ownerToken)) {
      next();
      return;
    }
    if (!config.mcp.token) {
      if (ownerToken) res.status(401).json({ error: 'unauthorized' });
      else res.status(503).json({ error: 'MCP_TOKEN не задан' });
      return;
    }

    const header = (req.header('authorization') ?? '').trim();
    const got = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : header;
    const offered = Buffer.from(got);
    const expected = Buffer.from(config.mcp.token);
    const ok = offered.length === expected.length && crypto.timingSafeEqual(offered, expected);

    if (!ok) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    next();
  }

  router.post('/mcp', authenticate, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body;
    if (body?.method === 'initialize' && body.id != null) res.setHeader('Mcp-Session-Id', crypto.randomUUID());
    const threadId = mcpConversationThread(req.header('mcp-session-id'));
    const controller = new AbortController();
    req.once('aborted', () => controller.abort());
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    if (Array.isArray(body)) {
      const answers = (await Promise.all(body.map((message) => handle(message, controller.signal, threadId)))).filter(Boolean);
      answers.length ? res.json(answers) : res.status(202).end();
      return;
    }

    const answer = await handle(body ?? {}, controller.signal, threadId);
    answer ? res.json(answer) : res.status(202).end();
  });

  // SSE-поток серверу не нужен: уведомлений он не инициирует.
  router.get('/mcp', authenticate, (_req, res) => {
    res.status(405).json({ error: 'method not allowed' });
  });

  return router;
}
