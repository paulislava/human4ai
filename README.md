# Human4AI

## Установка плагина

Отправьте в чат агента:

> Установи плагин https://github.com/paulislava/human4ai

После установки агент спросит **«Хотите начать настройку?»** во встроенном
окне выбора клиента. Если клиент не поддерживает окно выбора, варианты
появятся в чате.

- **Да — начать настройку с нуля** запускает `human4ai-setup`.
- **Нет — подключить к серверу** запускает `human4ai-mcp`.

Для ручной установки плагина используйте команды ниже.

### Codex

```bash
codex plugin marketplace add paulislava/human4ai
codex plugin add human4ai-control@human4ai
```

### Claude Code

```bash
claude plugin marketplace add paulislava/human4ai
claude plugin install human4ai-control@human4ai --scope user
```

### OpenClaw

```bash
git clone https://github.com/paulislava/human4ai.git
cd human4ai
openclaw plugins install ./plugins/human4ai-control
```

Подтвердите установку из локального каталога, если OpenClaw попросит.

### Hermes Agent

```bash
hermes plugins install paulislava/human4ai --enable
```

Для подключения к готовой службе запустите
`hermes mcp add human4ai --url https://<адрес-службы>/mcp --auth header`
и введите MCP-токен в приглашении Hermes.

Если служба уже работает и её нужно только подключить, напишите
**«Подключи меня к работающему Human4AI»**. Навык `human4ai-mcp` запросит
адрес службы и поможет подключить MCP с уже выданным токеном.

### Установка службы вручную

Нужен Docker с Compose. Если репозиторий уже скачан, начните с `./start.sh`.

```bash
git clone https://github.com/paulislava/human4ai.git
cd human4ai
./start.sh
```

На Windows запустите `powershell -File start.ps1`. Чтобы подключить только
агентов и поставить CLI на macOS или Linux, используйте `./start.sh --only-agents`.
[Настройка службы](docs/SETUP.md) · [Подключение MCP](docs/MCP.md) · [Статус Codex](docs/CODEX_STATUS.md) · [Умные устройства](docs/SMART_HOME.md)

## Голосовые уведомления

В «Доме с Алисой» используйте выключатель **«Уведомления»**. Когда он
включён, основная колонка сообщает о ходе задач и новых вопросах. На вопрос
ответьте в чате названного агента.

Подтверждённая озвучка по умолчанию дублируется в Telegram. Human4AI использует
одну тему бота для вопросов и уведомлений текущей сессии. Чтобы отправить
сообщение только в Telegram, вызовите MCP-инструмент `telegram_send`.

Для ответов через Алису, Салют или Telegram напишите «Я АФК». В этом режиме
Human4AI отправит вопрос в голосовую очередь и в Telegram. Если нужна
другая колонка, укажите комнату, например «Я АФК в кабинете». Первого ответа
достаточно. При возврате в чат АФК заканчивается.

После выбора основной колонки мастер предложит подробность и частоту
уведомлений. Итоги, блокеры и новые вопросы озвучиваются сразу.

## Возможности

- Вопросы через Telegram, Яндекс Станции и колонки Салют. Голосовые навыки
  принимают свободные ответы и варианты. Для уведомлений используйте
  `voice-say`, `alice-say` или `salute-say`. Список по комнатам выводит
  `voice-say --devices-online`.
  [Настройка Алисы](docs/ALICE.md) · [Настройка Салюта](docs/SALUTE.md)
- Ожидание GitLab CI и GitHub Actions через MCP-инструмент `wait_ci` или
  фоновые CLI `human4ai-ci-track` и `human4ai-ci-status`.
- Решение капчи через настроенные модели с передачей человеку в Telegram
  при необходимости.
- HTTP API и MCP для подключения агентов и автоматизаций.
  [OpenAPI](docs/openapi.yaml)

### Автономный MCP

Пакет `@paulislava/human4ai-mcp` запускает локальный daemon, общий для
нескольких stdio-сессий. [Установка и настройка](packages/human4ai-mcp/README.md).

### Готовый Docker-образ из main

После настройки файла `.env` запусти службу на Linux amd64 или arm64:

```sh
docker run -d --name human4ai --restart unless-stopped --pull always \
  --env-file .env -e PORT=3200 -e DATABASE_PATH=/data/human4ai.sqlite \
  -p 127.0.0.1:4020:3200 -v human4ai-data:/data \
  --add-host host.docker.internal:host-gateway ghcr.io/paulislava/human4ai:main
```

Проверка: `curl -fsS http://127.0.0.1:4020/api/health`.
Порт 4020 доступен локально для reverse proxy или туннеля. Каждая публикация
также получает тег `sha-<полный SHA коммита>`.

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
