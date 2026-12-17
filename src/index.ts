import { createServer as createHttpServer, IncomingMessage, ServerResponse } from 'node:http';
import { RequestHandler } from 'express';
import { AskService, AskStore } from './asks';
import { config } from './config';
import { TaskStore } from './db';
import { CaptchaOrchestrator } from './orchestrator';
import { createServer } from './server';
import { TelegramClient } from './telegram';
import { truncateForSpeech, VoiceService } from './voice/voice.service';
import { voiceDialogue } from './voice/dialogue';
import { BridgeServer } from './bridge/server';
import { createSaluteRuntime } from './salute/runtime';
import { createSaluteShortAnswerHandler, createSaluteRepeatCallback, SaluteShortAnswerOptions } from './salute/short';
import { createSaluteVoice } from './voice/salute';
import { providerEnabled } from './voice/stations';

export interface RuntimeOptions {
  host?: string;
  port?: number;
  intercept?: (req: IncomingMessage, res: ServerResponse, ready: boolean) => boolean;
  localMcpAuth?: RequestHandler;
}

/** Захватываем порт до открытия SQLite и запуска Telegram polling. */
export async function startRuntime(options: RuntimeOptions = {}) {
  let handler: ReturnType<typeof createServer> | undefined;
  const server = createHttpServer((req, res) => {
    if (options.intercept?.(req, res, Boolean(handler))) return;
    if (handler) handler(req, res);
    else { res.statusCode = 503; res.end(); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? config.port, options.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  let store: TaskStore | undefined;
  let telegram: TelegramClient | undefined;
  let bridge: BridgeServer | undefined;
  let stopSalute: (() => void) | undefined;
  try {
    store = new TaskStore();
    telegram = new TelegramClient();
    bridge = new BridgeServer(config.bridge.tokens);
    const orchestrator = new CaptchaOrchestrator(store, telegram);
    const askStore = new AskStore(store.db);
    const salute = providerEnabled('salute') ? createSaluteRuntime() : undefined;
    const voice = new VoiceService(bridge, salute && createSaluteVoice(
      salute, bridge, process.env.SALUTE_BRIDGE_CLIENT_ID?.trim() ?? '',
      Boolean(process.env.SALUTE_SKILL_SECRET && process.env.SALUTE_SKILL_PROJECT_ID),
    ));
    const askService = new AskService(askStore, telegram, config.defaultTimeoutMs, voice);
    if (salute && process.env.SALUTE_SHORT_ANSWERS) {
      const settings = JSON.parse(process.env.SALUTE_SHORT_ANSWERS) as SaluteShortAnswerOptions;
      const queue = { store: askStore, service: askService };
      const handleShortAnswer = createSaluteShortAnswerHandler(queue, settings, {
        onAnswerAccepted: async (deviceId) => {
          await voice.speak('Ответ принят.', deviceId, true, 'salute');
        },
        onRepeatAsked: createSaluteRepeatCallback(voice, askStore, askService),
        onQueueAsked: (deviceId) => {
          const { text } = voiceDialogue(queue, 'какие вопросы', {}, { canContinue: false });
          void voice.speak(truncateForSpeech(text, 1000), deviceId, true, 'salute');
        },
      });
      stopSalute = salute.subscribeVoiceEvents(settings.homeId, (event) => { handleShortAnswer(event); });
    }
    const app = createServer(store, orchestrator, { store: askStore, service: askService }, voice,
      undefined, options.localMcpAuth, salute?.smartHome);
    bridge.attach(server);
    app.locals.attachCodexStatus?.(server);
    server.on('upgrade', (req, socket) => {
      const path = req.url?.split('?', 1)[0];
      if (path === '/api/bridge' || (req.url === '/dashboard/codex/live' && app.locals.attachCodexStatus)) return;
      socket.destroy();
    });
    telegram.startPolling(
      ({ replyToMessageId, messageId, text }) => {
        if (!askService.handleReply(replyToMessageId, text, messageId)) orchestrator.handleTelegramReply(replyToMessageId, text, messageId);
      },
      ({ pollId, optionIds }) => { askService.handlePollAnswer(pollId, optionIds); },
    );
    askService.speakHead();
    handler = app;
    return {
      server,
      diagnostics: {
        solvers: orchestrator.availableSolvers(),
        asks: askService.isAvailable(),
        voice: askService.isAvailable('voice'),
      },
      async close(): Promise<void> {
        stopSalute?.();
        telegram!.stopPolling(); bridge!.close(); app.locals.closeCodexStatus?.();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        store!.close();
      },
    };
  } catch (error) {
    stopSalute?.();
    telegram?.stopPolling(); bridge?.close(); store?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }
}

if (require.main === module) {
  void startRuntime().then(runtime => {
    console.log(`human4ai слушает :${config.port}`);
    console.log(`Доступные решатели: ${runtime.diagnostics.solvers.join(', ') || 'нет'}`);
    console.log(`Вопросы в Telegram: ${runtime.diagnostics.asks ? 'доступны' : 'нет Telegram'}`);
    console.log(`Вопросы голосом: ${runtime.diagnostics.voice ? 'доступны' : 'нет токена/секрета'}`);
    console.log(`MCP: ${config.mcp.token ? '/mcp включён' : 'нет MCP_TOKEN'}`);
    const gitLabWebhook = Boolean(config.gitlab.webhookToken);
    const gitLabPolling = Boolean(config.gitlab.baseUrl && config.gitlab.apiToken);
    console.log(`Ожидание GitLab CI: вебхук ${gitLabWebhook ? 'включён' : 'выключен'}, API-опрос ${gitLabPolling ? 'включён' : 'выключен'}`);
    const shutdown = () => { void runtime.close().then(() => process.exit(0)); };
    process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  }).catch(error => { console.error('Ошибка запуска human4ai:', error.message); process.exitCode = 1; });
}
