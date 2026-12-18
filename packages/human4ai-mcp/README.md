# human4ai MCP

Локальный MCP-сервер для вопросов человеку через Telegram и Яндекс-Станцию. Несколько сессий MCP используют один локальный daemon и одну очередь. Удалённый сервер human4ai для работы пакета не нужен. Требуется Node.js 22 или новее.

Для CI используйте `wait_ci`. GitLab настраивается через
`GITLAB_BASE_URL` и `GITLAB_API_TOKEN`. Для закрытого репозитория
GitHub или GitHub Enterprise укажите `GITHUB_CI_BASE_URL` и
`GITHUB_CI_API_TOKEN` в файле конфигурации daemon.

Настройте MCP-клиент:

```json
{
  "mcpServers": {
    "human4ai": {
      "command": "npx",
      "args": ["-y", "@paulislava/human4ai-mcp"]
    }
  }
}
```

При первом запуске пакет создаёт каталог `~/.human4ai`, локальный токен, SQLite и daemon на `127.0.0.1:3217`. Укажите `HUMAN4AI_HOME`, чтобы выбрать другой каталог, или `HUMAN4AI_PORT`, чтобы выбрать другой порт. Все сессии одного daemon должны использовать одинаковые значения. Пакет не подключается к занятому порту без проверки подлинности daemon.

Настройки интеграций храните в `~/.human4ai/.env` или `.env` выбранного `HUMAN4AI_HOME`. Например, для Telegram задайте `TELEGRAM_CAPTCHA_BOT_TOKEN` и `TELEGRAM_CHAT_ID`. Используйте отдельного бота для локального daemon: два polling-процесса с одним токеном конкурируют за ответы. Переменные интеграций из окружения MCP-клиента не используются. После изменения `.env` остановите daemon и запустите MCP-клиент снова:

```bash
npx -y @paulislava/human4ai-mcp --status
npx -y @paulislava/human4ai-mcp --stop
```

По умолчанию сервер доступен только на loopback. Для входящих запросов навыка Алисы нужен публичный маршрут или туннель к локальному серверу и настройка адреса навыка; пакет сам его не создаёт. Закрытие MCP-клиента не останавливает daemon. После перезапуска daemon перезапустите подключённые MCP-клиенты: прежние подключения не переходят на новый экземпляр автоматически. Локальные токен, база и журнал остаются в каталоге состояния; защитите его от доступа других пользователей.


Daemon резервирует порт до открытия SQLite и запуска Telegram polling. Локальные
запросы и ответы подписываются HMAC. MCP-клиент проверяет экземпляр daemon,
а daemon отклоняет повтор запроса с тем же nonce. Постоянный локальный токен
хранится на диске и не передаётся по HTTP.

## Сборка и проверка

Из корня репозитория с установленными зависимостями:

```bash
npm pack ./packages/human4ai-mcp
node_modules/.bin/jest --runInBand --roots packages/human4ai-mcp --testMatch '**/proxy.test.js'
```

После установки архива в отдельный каталог передайте путь к установленному
`human4ai-mcp` в `node packages/human4ai-mcp/smoke.cjs`. Проверка создаёт
отдельное состояние, проверяет MCP и останавливает свой daemon.

## Вопросы, сообщения и колонки

| Действие | MCP | REST с X-Token | NPM-клиент |
| --- | --- | --- | --- |
| Задать вопрос через Telegram или колонку | `ask_user` | `POST /api/ask/solve` | `client.ask()` |
| Создать вопрос | `ask_user` | `POST /api/ask` | `client.createAsk()` |
| Проверить ответ | `wait_answer` | `GET /api/ask/:id` | `client.getAsk(id)` |
| Проверить голосовую очередь | `queue_status` | `GET /api/voice/queue` | `client.getVoiceQueue()` |
| Отправить текст от бота | `telegram_send` | `POST /api/telegram/send` | `client.sendTelegram()` |
| Получить список колонок | `stations_list` | `GET /api/voice/stations` | `client.listStations()` |
| Озвучить текст | `voice_say` | `POST /api/voice/say` | `client.say()` |
| Распознать текст на изображении | `ocr` | `POST /api/ocr` | `client.ocr()` |

Для вопроса укажите `channel` со значением `telegram` или `voice`. Для выбранной колонки передайте `station`.
Если `ask_user` вернул `pending`, передайте тот же ID в `wait_answer`.

Для общего чата передайте `{"text":"Сборка готова","destination":"chat"}`.
Для темы используйте `{"text":"Сборка готова","destination":"topic","thread_id":"build-42"}`.
В NPM-клиенте поле называется `threadId`. Если при явном выборе `topic` тему создать нельзя,
служба возвращает ошибку и не отправляет текст в общий чат. Без `destination` действует прежний выбор темы.
Выдавайте токены только доверенным клиентам одного владельца. Голосовая очередь общая для всей службы.
