import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createSaluteHttp } from './http';
import {
  createAuthorization, finishAuthorization, readPrivateJson, saluteTokenOwner, SalutePrivateFilesUnsupportedError,
  withSaluteTokenLock, writePrivateJson,
} from './oauth';
import { createSaluteRuntime } from './runtime';

const SHORTCUTS = {
  yes: 'ответ да',
  no: 'ответ нет',
  option1: 'ответ первый',
  option2: 'ответ второй',
  option3: 'ответ третий',
  skip: 'ответ позже',
};

const OPTION_ALIASES: Record<string, string[]> = {
  option1: ['ответь агенту вариант один'],
  option2: ['ответь агенту вариант два'],
  option3: ['ответь агенту вариант три'],
};

async function readRedirect(): Promise<string> {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.length > 10_000) throw new Error('Некорректный адрес авторизации Сбер ID');
  }
  return data.trim();
}

async function main(args: string[]): Promise<void> {
  const [action, first, second] = args;
  if (action === 'authorize' && first && args.length === 2) {
    const { session, url } = createAuthorization();
    await writePrivateJson(first, session);
    console.log(url);
  } else if (action === 'finish' && first && second && args.length === 3) {
    if (resolve(first) === resolve(second)) throw new Error('Выберите отдельные файлы для сессии и токенов');
    const uid = saluteTokenOwner(process.env);
    const redirect = await readRedirect();
    await withSaluteTokenLock(second, async () => {
      const session = await readPrivateJson(first);
      const tokens = await finishAuthorization(createSaluteHttp(process.env.SALUTE_CA_FILE), session, redirect);
      await writePrivateJson(second, tokens, uid);
      await rm(first);
    }, uid);
  } else if ((action === 'inventory' && args.length === 1) || (action === 'shortcuts' && first && args.length === 2)) {
    const runtime = createSaluteRuntime();
    if (!runtime) throw new Error('Укажите SALUTE_TOKEN_FILE');
    if (action === 'inventory') {
      console.log(JSON.stringify(await runtime.listSpeakers()));
    } else {
      const homeId = first;
      const scenarioIds: Record<string, string> = {};
      const accounts = new Set<string>();
      for (const [key, phrase] of Object.entries(SHORTCUTS)) {
        const scenario = await runtime.provisionVoiceScenario(homeId, `Human4AI · ${phrase}`, phrase, OPTION_ALIASES[key]);
        scenarioIds[key] = scenario.scenarioId;
        if (scenario.accountId) accounts.add(scenario.accountId);
      }
      if (accounts.size === 0) {
        const provisionedIds = new Set(Object.values(scenarioIds));
        const events = await runtime.listVoiceEvents(homeId).catch(() => []);
        for (const event of events) {
          if (provisionedIds.has(event.scenarioId)) accounts.add(event.accountId);
        }
      }
      if (accounts.size > 1) throw new Error('Сценарии ответа принадлежат разным аккаунтам Сбер ID');
      console.log(JSON.stringify({ homeId, accountId: [...accounts][0], scenarioIds }));
    }
  } else {
    throw new Error('Использование setup-cli.js authorize <session> | finish <session> <tokens> | inventory | shortcuts <homeId>');
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof SalutePrivateFilesUnsupportedError
      ? error.message
      : 'Не удалось выполнить настройку Салюта. Проверьте команду, доступ к API и права на закрытые файлы.');
    process.exitCode = 1;
  });
}
