# human4ai — инструкции проекта

## Назначение

Сервер вопросов человеку через Telegram и Яндекс-Станции. Production работает
на `prod` в контейнере `production-human4ai`. База SQLite находится на хосте в
`/var/lib/human4ai-production/human4ai.sqlite`. Публичный адрес —
`https://human4ai.paulislava.space`. Локальные колонки подключаются через
исходящий голосовой WebSocket-мост.
[История Windows-службы](ai/features/windows-production-service.md).

## Проверка

Перед коммитом изменений TypeScript запускать:

```bash
npm test -- --runInBand
npm run build
```

Изменения WebSocket-протокола проверять тестами `src/bridge/*.spec.ts` и
`src/voice/*.spec.ts`. Ответы Telegram-полла должны сохраняться даже до
регистрации ожидания.

## Архитектура

- `/api/bridge` — WSS, аутентификация отдельным `VOICE_CLIENT_TOKENS`.
- Клиент подтверждает команду до выполнения; после ACK сервер не повторяет
  озвучку через старый транспорт, потому что результат может быть неизвестен.
- `alice_say` и голосовые вопросы сначала используют голосовой WebSocket-мост.
- `wait_ci` за один MCP-вызов ждёт до 600 секунд. GitLab поддерживает вебхуки
  и опрос API. GitHub Actions использует опрос API.
- Прямой nginx location для WSS обходит Apache/Hestia.
- Telegram остаётся серверным каналом.

## Секреты и деплой

Не печатать MCP-, bridge-, Telegram-, Yandex- и CI-токены. Перед деплоем
проверять действующий контейнер на `prod` и делать проверенную копию SQLite.
GitHub Actions workflow `human4ai` отключён. Его старый сценарий деплоя не
включать. Сохранять единственный production Telegram poller.

## Единые команды ожидания CI

Локальные CLI находятся в `plugins/human4ai-control/scripts/`, точки входа
репозитория — `scripts/ci-track.cjs` и `scripts/ci-status.cjs`. Плагин должен
работать после копирования вне репозитория. Поддерживать GitLab и GitHub
Enterprise с выбором хоста по URL через настроенные `glab`/`gh`; секреты
не читать и не печатать. Существующий серверный `wait_gitlab_ci` независим
от этих автономных CLI.

Ожидать CI только фоновым tracker. Проверку статуса запускать с максимальным
таймаутом тула, при поддержке — без лимита. `in_progress` означает повторить
длительное ожидание, терминальный результат — закончить цикл. Отмена,
блокировка, ошибка, пропуск/отсутствие нужной job в завершённом CI и смерть
tracker не должны оставлять вечное ожидание.

Проверка CLI: `npm test -- --runInBand src/ci-tracker-cli.spec.ts`.


## Общая сеть Docker в WSL

В текущей установке Human4AI и PaulislavaCMS используют одно сетевое пространство
WSL. Docker Human4AI обслуживает bridge-сеть `human4ai` и сохраняет штатное
управление iptables. Docker CMS обслуживает только host-network контейнер:
его `daemon.json` должен содержать `bridge: "none"`, `iptables: false`,
`ip6tables: false`, `ip-forward: false`. Иначе запуск CMS Docker может заменить
общие цепочки и заблокировать исходящие соединения Human4AI.

При восстановлении сначала остановить старый управляющий firewall Docker CMS,
затем восстановить правила через Docker Human4AI. После запуска CMS повторно
проверить сохранность filter/NAT и запрос к Telegram из контейнера. Сохранять
`FORWARD DROP`; временные диагностические разрешения удалять после восстановления.
Подробности: [инцидент](ai/ERRORS.md#docker-cms-блокировал-исходящие-соединения-human4ai).
