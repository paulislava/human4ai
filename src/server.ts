import express, { NextFunction, Request, RequestHandler, Response } from 'express';
import { config } from './config';
import { codexStatusOptions, createCodexStatus } from './codex-status';
import { createManagedSmartHomeRegistry, createSmartHomeRouter, smartHomeConfigFromEnv } from './smart-home';
import { TaskStore } from './db';
import { parseAskThreadId, parseAskThreadTitle } from './ask-thread';
import { AskChannel, AskService, AskStore } from './asks';
import { CaptchaOrchestrator } from './orchestrator';
import { createAliceRouter } from './alice';
import { createMcpRouter } from './mcp';
import { readOwnerMcpToken } from './owner-mcp-auth';
import { createOcrRouter } from './ocr';
import { createGitLabWebhookRouter, GitLabWaitService, GitLabWaiter } from './gitlab';
import { GitHubWaitService } from './github';
import { ProgressNotifications } from './voice/progress';
import { sendVoiceNotice } from './voice/notice';
import { describeStations, VoiceService } from './voice/voice.service';
import { providerEnabled, voiceProvider } from './voice/stations';
import { createSaluteSkillRouter } from './salute/skill';
import type { SaluteSmartHome } from './salute/runtime';

declare module 'express-serve-static-core' {
  interface Request {
    clientName?: string;
  }
}

export function createServer(
  store: TaskStore,
  orchestrator: CaptchaOrchestrator,
  asks: { store: AskStore; service: AskService },
  voice: VoiceService = new VoiceService(),
  gitlabWaiter?: GitLabWaiter,
  localMcpAuth?: RequestHandler,
  saluteSmartHome?: SaluteSmartHome,
) {
  const env = process.env;
  const ownerMcpToken = readOwnerMcpToken(env.HUMAN4AI_OWNER_MCP_TOKEN, [
    config.mcp.token,
    ...config.clientTokens.keys(),
    ...config.bridge.tokens.keys(),
    config.voice.aliceSecret,
    config.voice.yandexToken,
    env.SALUTE_SKILL_SECRET,
    config.gitlab.webhookToken,
    env.SMART_HOME_MCP_TOKEN,
    env.SMART_HOME_YANDEX_CLIENT_SECRET,
    env.SMART_HOME_YANDEX_DIALOGS_TOKEN,
    env.CODEX_PLAN_MCP_TOKEN,
    env.CODEX_PLAN_EXECUTION_TOKEN,
    env.CODEX_STATUS_READ_TOKEN,
    env.CODEX_STATUS_MAC_TOKEN,
    env.CODEX_STATUS_DESKTOP_TOKEN,
    env.CODEX_STATUS_LIVING_TOKEN,
    env.CODEX_STATUS_OFFICE_TOKEN,
  ]);
  const app = express();
  const gitlab =
    gitlabWaiter ??
    new GitLabWaitService(
      {
        baseUrl: config.gitlab.baseUrl,
        apiToken: config.gitlab.apiToken,
        webhookToken: config.gitlab.webhookToken,
        pollIntervalMs: config.gitlab.pollIntervalMs,
      },
      fetch,
      store.db,
    );

  app.use('/api/ocr', authenticate, createOcrRouter());

  const smartHomeOptions = smartHomeConfigFromEnv(env, config.databasePath);
  const smartHome = smartHomeOptions ? createManagedSmartHomeRegistry(smartHomeOptions, store.db) : undefined;
  let primaryRoom: string | null = null;
  try {
    const room: unknown = JSON.parse(config.voice.stationRooms)?.[config.voice.station.trim()];
    if (typeof room === 'string' && room.trim()) primaryRoom = room.trim();
  } catch {
    // У старых установок могут отсутствовать комнаты.
  }
  if (smartHomeOptions?.clientId) smartHome?.ensureProgressSwitch(primaryRoom);
  const progress = new ProgressNotifications(store.db, voice, () => smartHome?.progressEnabled() ?? env.VOICE_PROGRESS_ENABLED === '1', {
    station: config.voice.station, level: env.VOICE_PROGRESS_LEVEL, interval: env.VOICE_PROGRESS_INTERVAL_MINUTES,
  });
  if (smartHomeOptions) app.use(createSmartHomeRouter(smartHomeOptions, {
    db: store.db, ownerMcpToken,
    salute: saluteSmartHome,
    voiceQuestions: { asks, voice },
  }));

  if (providerEnabled('salute') && env.SALUTE_SKILL_SECRET && env.SALUTE_SKILL_PROJECT_ID) {
    const enrollment = env.SALUTE_SKILL_ENROLLMENT_CODE ? {
      code: env.SALUTE_SKILL_ENROLLMENT_CODE,
      expiresAt: Number(env.SALUTE_SKILL_ENROLLMENT_EXPIRES_AT),
    } : undefined;
    app.use('/salute/skill', express.json({ limit: '64kb' }));
    app.use(createSaluteSkillRouter(asks, {
      secret: env.SALUTE_SKILL_SECRET,
      projectId: env.SALUTE_SKILL_PROJECT_ID,
      access: env.SALUTE_SKILL_ACCESS === 'project' ? 'project' : 'owner',
      allowedUsers: (env.SALUTE_SKILL_ALLOWED_USERS ?? '').split(',').map((id) => id.trim()).filter(Boolean),
      enrollment,
    }, store.db));
  }

  // Картинки капчи в base64 — стандартного лимита в 100kb не хватает.
  app.use(express.json({ limit: '10mb' }));

  const statusOptions = codexStatusOptions(env, config.publicUrl);
  if (statusOptions) {
    const codexStatus = createCodexStatus(store.db, statusOptions, Date.now, smartHome && {
      async display(target, screen) {
        const url = new URL(`/api/codex/presentations/${encodeURIComponent(target)}`, config.publicUrl).href;
        const headers = { Authorization: `Bearer ${screen.token}` };
        return smartHome.upsert({
          key: `codex-status:${target}`,
          name: screen.deviceName!,
          room: screen.room,
          on: { url, method: 'POST', headers, json: { action: 'open' } },
          off: { url, method: 'POST', headers, json: { action: 'close' } },
        }).id;
      },
      approval(target, screen, revision) {
        const url = new URL(`/api/codex/presentations/${encodeURIComponent(target)}/approve`, config.publicUrl).href;
        const headers = { Authorization: `Bearer ${screen.token}` };
        smartHome.upsert({
          key: `codex-plan:${target}:${revision}`,
          name: screen.approvalName!,
          room: screen.room,
          on: { url, method: 'POST', headers, json: { presentationId: revision } },
          off: { url, method: 'POST', headers, json: { enabled: false } },
        });
      },
      retireApproval(target, revision) {
        smartHome.remove(`codex-plan:${target}:${revision}`);
      },
    }, ownerMcpToken);
    app.use(codexStatus.router);
    app.locals.attachCodexStatus = codexStatus.attach;
    app.locals.closeCodexStatus = codexStatus.close;
  }


  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      solvers: orchestrator.availableSolvers(),
      asks: asks.service.isAvailable(),
      voice: asks.service.isAvailable('voice'),
      voiceQueue: asks.store.voicePending().length,
      mcp: Boolean(config.mcp.token || ownerMcpToken),
      gitlab: gitlab.isConfigured(),
    });
  });

  // Голосовая половина: вебхук навыка Алисы (свой секрет в пути) и MCP для
  // сессий Claude Code (свой Bearer-токен). Оба входа сознательно живут вне
  // /api/*: у них другая авторизация, x-token тут не при чём.
  if (providerEnabled('alice')) app.use(createAliceRouter(asks));
  if (gitlab instanceof GitLabWaitService) {
    app.use(createGitLabWebhookRouter(gitlab));
  }
  if (localMcpAuth) app.post('/mcp', localMcpAuth);
  app.use(createMcpRouter(asks, voice, gitlab, new GitHubWaitService(config.github), ownerMcpToken, progress));

  app.post('/api/telegram/send', authenticate, async (req, res) => {
    const { text, destination } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 4000 ||
        (destination !== undefined && destination !== 'chat' && destination !== 'topic')) {
      res.status(400).json({ error: 'Некорректный текст или направление' }); return;
    }
    try {
      const threadId = parseAskThreadId(req.body.thread_id);
      const threadTitle = parseAskThreadTitle(req.body.thread_title);
      if (destination === 'topic' && !threadId) { res.status(400).json({ error: 'Нужен thread_id' }); return; }
      const telegram = await asks.service.sendTelegramNotice(text.trim(), req.clientName!, destination === 'chat' ? undefined : threadId, threadTitle, destination === 'topic');
      if (telegram !== 'sent') { res.status(telegram === 'unavailable' ? 503 : 502).json({ error: 'Ошибка отправки в Telegram' }); return; }
      res.json({ ok: true, telegram });
    } catch { res.status(400).json({ error: 'Некорректная тема' }); }
  });

  /** Колонки, которые видно из домашней локалки — для диагностики. */
  app.get('/api/voice/stations', authenticate, async (_req, res) => {
    const stations = await describeStations(voice);
    res.json({ stations });
  });

  /** Проверка озвучки: произнести фразу на колонке. */
  app.post('/api/voice/say', authenticate, async (req: Request, res: Response) => {
    const { text, station, also_telegram: alsoTelegram, provider, thread_id: rawThreadId, thread_title: rawThreadTitle } = req.body ?? {};
    if (provider !== undefined && !voiceProvider(provider)) {
      res.status(400).json({ error: 'provider: alice | salute' });
      return;
    }
    let threadId: string | undefined;
    let threadTitle: string | undefined;
    try {
      threadId = parseAskThreadId(rawThreadId);
      threadTitle = parseAskThreadTitle(rawThreadTitle);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
      return;
    }
    const result = await sendVoiceNotice(
      voice,
      typeof text === 'string' && text.trim() ? text : 'Проверка связи',
      typeof station === 'string' ? station : null,
      {
        alsoTelegram: typeof alsoTelegram === 'boolean' ? alsoTelegram : undefined,
        telegramOnVoiceFailure: true,
        provider: voiceProvider(provider),
        sendTelegram: (message) => asks.service.sendTelegramNotice(message, req.clientName!, threadId, threadTitle),
      },
    );
    res.json(result);
  });

  /** Голосовая очередь: что ждёт ответа и в каком порядке. */
  app.get('/api/voice/queue', authenticate, (_req, res) => {
    const now = Date.now();
    res.json({
      pending: asks.store.voicePending().map((ask, index) => ({
        id: ask.id,
        position: index + 1,
        client: ask.client,
        context: ask.context,
        question: ask.question,
        waitingSec: Math.round((now - ask.createdAt) / 1000),
        spoken: Boolean(ask.spokenAt),
      })),
    });
  });

  /** Ответить на текущий голосовой вопрос из терминала. */
  app.post('/api/voice/answer', authenticate, (req: Request, res: Response) => {
    const text = String(req.body?.text ?? '').trim();
    if (!text) {
      res.status(400).json({ error: 'Нужен текст ответа (поле text)' });
      return;
    }

    const answered = asks.service.answerVoiceHead(text);
    if (!answered) {
      res.status(404).json({ error: 'Очередь пуста' });
      return;
    }

    res.json({ answered: { id: answered.id, client: answered.client }, next: asks.store.voiceHead() });
  });

  /** Пропустить текущий голосовой вопрос. */
  app.post('/api/voice/skip', authenticate, (_req, res) => {
    const skipped = asks.service.skipVoiceHead();
    if (!skipped) {
      res.status(404).json({ error: 'Очередь пуста' });
      return;
    }
    res.json({ skipped: { id: skipped.id }, next: asks.store.voiceHead() });
  });

  /**
   * Забрать секрет по одноразовой ссылке. Токена достаточно: он длинный,
   * живёт минуты и срабатывает один раз — зато сессии агента не нужен клиентский
   * токен, а значение не проходит через контекст модели.
   *
   * Отдаём текстом, без JSON-обёртки: удобно сразу в файл или в команду.
   */
  app.head('/api/secret/:token', (_req, res) => {
    res.setHeader('Allow', 'GET');
    res.setHeader('Cache-Control', 'no-store');
    res.status(405).end();
  });
  app.get('/api/secret/:token', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const value = asks.store.consumeSecret(String(req.params.token));
    if (value === null) {
      // Один ответ на всё: истёк, уже забрали, не существует. Разница наружу не
      // нужна — она бы помогала перебирать токены.
      res.status(404).type('text/plain; charset=utf-8').send('ссылка недействительна\n');
      return;
    }

    res.type('text/plain; charset=utf-8').send(value);
  });

  app.use('/api/captcha', authenticate);

  /** Синхронно: ждём до timeout_ms и отдаём ответ (или null). */
  app.post('/api/captcha/solve', async (req: Request, res: Response) => {
    const input = parseCreateInput(req, res);
    if (!input) return;

    const task = orchestrator.createTask({ ...input, client: req.clientName! });
    const finished = await orchestrator.run(task.id);

    res.json({
      id: finished.id,
      status: finished.status,
      answer: finished.answer,
      answeredBy: finished.answeredBy,
    });
  });

  /** Асинхронно: сразу отдаём id, результат забирается через GET. */
  app.post('/api/captcha', (req: Request, res: Response) => {
    const input = parseCreateInput(req, res);
    if (!input) return;

    const task = orchestrator.createTask({ ...input, client: req.clientName! });

    // Каскад идёт в фоне; ошибка здесь не должна ронять процесс — статус
    // задачи клиент всё равно прочитает через GET.
    void orchestrator.run(task.id).catch((error: Error) => {
      console.error(`Каскад для ${task.id} упал:`, error.message);
    });

    res.status(202).json({ id: task.id, status: task.status });
  });

  app.get('/api/captcha/:id', (req: Request, res: Response) => {
    const task = store.get(String(req.params.id));
    if (!task) {
      res.status(404).json({ error: 'Задача не найдена' });
      return;
    }

    res.json({
      id: task.id,
      status: task.status,
      answer: task.answer,
      answeredBy: task.answeredBy,
    });
  });

  /** Ответ не подошёл — сайт его отклонил. Переходим к следующей ступени. */
  app.post('/api/captcha/:id/reject', async (req: Request, res: Response) => {
    const task = store.get(String(req.params.id));
    if (!task) {
      res.status(404).json({ error: 'Задача не найдена' });
      return;
    }

    const finished = await orchestrator.reject(task.id);
    res.json({
      id: finished.id,
      status: finished.status,
      answer: finished.answer,
      answeredBy: finished.answeredBy,
    });
  });

  // ── Запрос секретов у человека ────────────────────────────
  // Тот же принцип, что у капчи: клиент спрашивает, Павел отвечает в Telegram.
  // Разница в том, что ответ — секрет, поэтому он не логируется и стирается из
  // базы сразу после того, как клиент его забрал.

  app.use('/api/ask', authenticate, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  /** Синхронно: ждём ответ и отдаём его. */
  app.post('/api/ask/solve', async (req: Request, res: Response) => {
    const input = parseAskInput(req, res);
    if (!input) return;

    if (!asks.service.isAvailable(input.channel)) {
      res.status(503).json({
        error:
          input.channel === 'voice'
            ? 'Голосовой канал не настроен — нет токена Яндекса или секрета навыка'
            : 'Telegram не настроен — спросить некого',
      });
      return;
    }

    const ask = asks.service.create({ ...input, client: req.clientName! });
    const finished = await asks.service.run(ask.id);
    const taken = asks.service.takeAnswer(finished.id);

    res.json({ id: finished.id, status: finished.status, answer: taken?.answer ?? null });
  });

  /** Асинхронно: сразу отдаём id, значение забирается через GET. */
  app.post('/api/ask', (req: Request, res: Response) => {
    const input = parseAskInput(req, res);
    if (!input) return;

    if (!asks.service.isAvailable(input.channel)) {
      res.status(503).json({
        error:
          input.channel === 'voice'
            ? 'Голосовой канал не настроен — нет токена Яндекса или секрета навыка'
            : 'Telegram не настроен — спросить некого',
      });
      return;
    }

    const ask = asks.service.create({ ...input, client: req.clientName! });

    void asks.service.run(ask.id).catch((error: Error) => {
      console.error(`Вопрос ${ask.id} упал:`, error.message);
    });

    res.status(202).json({ id: ask.id, status: ask.status });
  });

  /**
   * Забрать ответ. Значение отдаётся **один раз** и тут же стирается из базы:
   * секрету незачем лежать на диске после того, как он доехал до клиента.
   */
  app.get('/api/ask/:id', (req: Request, res: Response) => {
    const ask = asks.service.takeAnswer(String(req.params.id));
    if (!ask) {
      res.status(404).json({ error: 'Вопрос не найден' });
      return;
    }

    res.json({ id: ask.id, status: ask.status, answer: ask.answer });
  });

  /** Значение не подошло — спрашиваем заново тем же вопросом. */
  app.post('/api/ask/:id/retry', async (req: Request, res: Response) => {
    const ask = asks.store.get(String(req.params.id));
    if (!ask) {
      res.status(404).json({ error: 'Вопрос не найден' });
      return;
    }

    const finished = await asks.service.retry(ask.id);
    const taken = asks.service.takeAnswer(finished.id);
    res.json({ id: finished.id, status: finished.status, answer: taken?.answer ?? null });
  });

  /** Значение подошло — ставим реакцию, чтобы это было видно в переписке. */
  app.post('/api/ask/:id/confirm', (req: Request, res: Response) => {
    const ask = asks.store.get(String(req.params.id));
    if (!ask) {
      res.status(404).json({ error: 'Вопрос не найден' });
      return;
    }

    asks.service.confirm(ask.id);
    res.json({ id: ask.id, status: ask.status });
  });

  /** Точность решателей: стоит ли ступень своих денег. */
  app.get('/api/stats', authenticate, (_req, res) => {
    res.json({ solvers: store.solverStats() });
  });

  return app;
}

function authenticate(req: Request, res: Response, next: NextFunction): void {
  const token = req.header('x-token') ?? '';
  const client = config.clientTokens.get(token);

  if (!client) {
    res.status(401).json({ error: 'Неверный токен клиента' });
    return;
  }

  req.clientName = client;
  next();
}

function parseAskInput(req: Request, res: Response) {
  const {
    question,
    kind,
    channel,
    station,
    context,
    link,
    options,
    timeout_ms: timeoutMs,
    thread_id: rawThreadId,
    thread_title: rawThreadTitle,
  } = req.body ?? {};

  if (typeof question !== 'string' || question.trim().length === 0) {
    res.status(400).json({ error: 'Нужен вопрос (поле question)' });
    return null;
  }

  if (kind !== undefined && !['secret', 'code', 'text'].includes(kind)) {
    res.status(400).json({ error: 'kind: secret | code | text' });
    return null;
  }

  if (channel !== undefined && !['telegram', 'voice'].includes(channel)) {
    res.status(400).json({ error: 'channel: telegram | voice' });
    return null;
  }

  // Секрет голосом не спрашивают: колонка проговорит его вслух, а ответ придётся
  // диктовать в комнату.
  if (channel === 'voice' && kind !== undefined && kind !== 'text') {
    res.status(400).json({ error: 'секрет и код голосом не спрашиваются' });
    return null;
  }

  if (link !== undefined && link !== null && typeof link !== 'string') {
    res.status(400).json({ error: 'link должен быть строкой' });
    return null;
  }

  if (options !== undefined && (!Array.isArray(options) || options.some((o) => typeof o !== 'string'))) {
    res.status(400).json({ error: 'options должен быть массивом строк' });
    return null;
  }

  let threadId: string | undefined;
  let threadTitle: string | undefined;
  try {
    threadId = parseAskThreadId(rawThreadId);
    threadTitle = parseAskThreadTitle(rawThreadTitle);
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
    return null;
  }

  return {
    question: question.trim(),
    threadId,
    threadTitle,
    kind: kind as 'secret' | 'code' | 'text' | undefined,
    channel: channel as AskChannel | undefined,
    station: typeof station === 'string' ? station : null,
    context: typeof context === 'string' ? context : null,
    link: typeof link === 'string' ? link : null,
    options: options as string[] | undefined,
    timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : undefined,
  };
}

function parseCreateInput(req: Request, res: Response) {
  const { image, hint, context, solvers, timeout_ms: timeoutMs } = req.body ?? {};

  if (typeof image !== 'string' || image.length === 0) {
    res.status(400).json({ error: 'Нужна картинка капчи в base64 (поле image)' });
    return null;
  }

  if (solvers !== undefined && !Array.isArray(solvers)) {
    res.status(400).json({ error: 'solvers должен быть массивом имён' });
    return null;
  }

  return {
    // Клиент может прислать data:image/png;base64,... — префикс тут лишний.
    image: image.replace(/^data:image\/\w+;base64,/, ''),
    hint: typeof hint === 'string' ? hint : null,
    context: typeof context === 'string' ? context : null,
    solvers: solvers as string[] | undefined,
    timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : undefined,
  };
}
