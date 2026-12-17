import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createSaluteHttp } from './http';
import {
  createAuthorization, finishAuthorization, readPrivateJson, saluteTokenOwner, SalutePrivateFilesUnsupportedError,
  withSaluteTokenLock, writePrivateJson,
} from './oauth';
import { createSaluteRuntime } from './runtime';

export function shortcutDefinitions(): Record<string, { phrase: string; aliases: string[] }> {
  const cardinal = ['один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять'];
  const ordinal = ['первый', 'второй', 'третий', 'четвёртый', 'пятый', 'шестой', 'седьмой', 'восьмой', 'девятый', 'десятый'];
  const definitions: Record<string, { phrase: string; aliases: string[] }> = {
    yes: { phrase: 'ответ да', aliases: [] },
    no: { phrase: 'ответ нет', aliases: [] },
    skip: { phrase: 'ответ позже', aliases: ['пропуск вопроса', 'пропусти вопрос'] },
    repeat: { phrase: 'повтори вопрос', aliases: ['повтори мой вопрос', 'следующий вопрос'] },
    queue: { phrase: 'какие вопросы в очереди', aliases: ['очередь вопросов'] },
  };
  for (let i = 0; i < cardinal.length; i++) {
    const aliases = [`вариант ${cardinal[i]}`, `ответ ${cardinal[i]}`, `вариант ${ordinal[i]}`];
    if (i < 3) aliases.unshift(`ответь агенту вариант ${cardinal[i]}`);
    definitions[`option${i + 1}`] = { phrase: `ответ ${ordinal[i]}`, aliases };
    definitions[`question${i + 1}`] = { phrase: `вопрос ${cardinal[i]}`, aliases: [`вопрос ${ordinal[i]}`] };
  }
  return definitions;
}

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
  } else if ((action === 'inventory' && args.length === 1) || (action === 'shortcuts' && first && args.length >= 2 && args.length <= 3)) {
    const runtime = createSaluteRuntime();
    if (!runtime) throw new Error('Укажите SALUTE_TOKEN_FILE');
    if (action === 'inventory') {
      console.log(JSON.stringify(await runtime.listSpeakers()));
    } else {
      const homeId = first;
      const speakers = (await runtime.listSpeakers()).filter(speaker => speaker.homeId === homeId && (!second || speaker.id === second));
      if (speakers.length !== 1) throw new Error('Выберите единственную колонку в указанном доме');
      const deviceId = speakers[0].id;
      const scenarioIds: Record<string, string> = {};
      const accounts = new Set<string>();
      for (const [key, { phrase, aliases }] of Object.entries(shortcutDefinitions())) {
        const scenario = await runtime.provisionVoiceScenario(homeId, `Human4AI · ${phrase}`, phrase, aliases, deviceId);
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
    throw new Error('Использование setup-cli.js authorize <session> | finish <session> <tokens> | inventory | shortcuts <homeId> [deviceId]');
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
