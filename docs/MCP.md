# Подключить MCP human4ai к агентам

Основное подключение даёт шесть инструментов: `ask_user` (спросить человека — голосом на
колонке или реплаем в Telegram), `wait_answer`, `cancel_ask`, `alice_say`, `wait_ci`, `queue_status`.

Проще всего — одной командой из репозитория:

```bash
./start.sh --skip-service --skip-stations      # подключит все найденные агенты
```

Дальше — если нужно вручную или по одному агенту.

## Данные, которые нужны

```bash
cd <репозиторий human4ai>
TOKEN=$(sed -n 's/^MCP_TOKEN=\(.*\)$/\1/p' .env)      # значение не печатать!
URL=$(sed -n 's/^PUBLIC_URL=\(.*\)$/\1/p' .env)
[ -n "$URL" ] || URL="http://127.0.0.1:$(sed -n 's/^HOST_PORT=\(.*\)$/\1/p' .env)"
MCP_URL="${URL%/}/mcp"
```

С другой машины нужен именно публичный `PUBLIC_URL` — `127.0.0.1` там указывает
не туда. Если публичного адреса нет, но машины в одной сети, годится
`http://<LAN-адрес хоста>:<порт>`.

## Claude Code

```bash
claude mcp remove human4ai --scope user 2>/dev/null
claude mcp add --scope user --transport http human4ai "$MCP_URL" \
  --header "Authorization: Bearer $TOKEN"
claude mcp list | grep human4ai        # ждём «✔ Connected»
```

## Codex

Codex умеет bearer **только через переменную окружения**, поэтому токен нужно
положить в профиль оболочки — иначе после перезапуска терминала MCP отвалится.

```bash
grep -q HUMAN4AI_MCP_TOKEN ~/.zshrc || echo "export HUMAN4AI_MCP_TOKEN=$TOKEN" >> ~/.zshrc
export HUMAN4AI_MCP_TOKEN=$TOKEN
codex mcp remove human4ai 2>/dev/null
codex mcp add human4ai --url "$MCP_URL" --bearer-token-env-var HUMAN4AI_MCP_TOKEN
codex mcp list
```

Windows: `[Environment]::SetEnvironmentVariable('HUMAN4AI_MCP_TOKEN', $token, 'User')`.

### Одно подключение для всех инструментов на Mac

Если на одной службе настроены основной MCP, статус Codex, планы и умный дом,
запустите локальный адаптер `private-mcp.mjs` из каталога
`plugins/human4ai-control/scripts/` с аргументом `all`. Сохраните HTTPS-адрес
службы в поле `origin` закрытого JSON-файла с правами `0600`.

- Для личного клиента можно настроить на сервере отдельный
  `HUMAN4AI_OWNER_MCP_TOKEN` из 64 строчных шестнадцатеричных символов, полученных
  из 32 случайных байт. Сохраните его в поле `ownerToken` в JSON-файле клиента.
  Этот ключ даёт доступ к `POST /mcp`, `POST /mcp/codex-status`,
  `POST /mcp/plans` и `POST /mcp/smart-home`. Загрузка статусов, исполнение
  подтверждённых планов, OAuth и остальные API используют свои ключи.
- Для подключения с четырьмя отдельными ключами заполните поля
  `human4ai`, `codex-status`, `plans` и `smart-home`. Поле `ownerToken` в
  этом варианте отсутствует. Прежние ключи каждого MCP продолжают работать.

```toml
[mcp_servers.human4ai]
command = "/opt/homebrew/bin/node"
args = ["/абсолютный/путь/private-mcp.mjs", "all", "/абсолютный/путь/mcp.json"]
startup_timeout_sec = 35
tool_timeout_sec = 630
```

Адаптер получает список инструментов у четырёх MCP и передаёт каждый вызов
на соответствующий endpoint. Параллельные запросы выполняются
независимо, в том числе при ожидании `wait_ci` до 600 секунд. После проверки
общего списка инструментов старые записи `human4ai-codex-status`,
`human4ai-plans` и `human4ai-smart-home` можно убрать из конфигурации Codex.
Стандартный установщик заменяет запись `human4ai` подключением к основному
HTTP MCP. При повторной настройке Codex сохраните и восстановите запись
для локального адаптера.

Команда `npm run test:mcp-adapter` проверяет маршрутизацию, таймаут и параллельные
вызовы без подключения к действующей службе.

## OpenClaw

```bash
openclaw mcp remove human4ai 2>/dev/null
openclaw mcp add human4ai --url "$MCP_URL" --transport streamable-http \
  --header "Authorization=Bearer $TOKEN"
openclaw mcp list
```

`openclaw mcp add` перед сохранением сам пробует подключиться, так что успешный
вывод — это уже проверка. Если сервер временно недоступен, а запись нужна —
`--no-probe`.

## Проверка вживую

```bash
curl -s "$MCP_URL" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 200
```

Ждём список из `ask_user`, `wait_answer`, `cancel_ask`, `alice_say`, `wait_ci`, `queue_status`.
`401` → не тот токен; пусто/таймаут → служба не поднята или адрес недоступен
(проверь `curl $URL/api/health`).

## Как этим пользоваться в сессии

`ask_user` кладёт вопрос в общую очередь: голосом он звучит на колонке и
дублируется в Telegram, отвечает тот канал, который быстрее. Очередь строго
FIFO — ответ уходит той сессии, которая спросила раньше. Если вернулся
`status: "pending"` — **дожимай `wait_answer` в цикле**: голосовой вопрос живёт
сутки. Сдавайся только на `skipped` («пропусти») или `timeout`.

Передайте `client: "Codex"` в аргументах `ask_user`, чтобы Human4AI показал
имя клиента в названии темы Telegram. В тексте опроса остаётся только вопрос.
Поле `context` можно использовать для проекта или задачи. Имя клиента задаёт сам
клиент. Оно не используется для проверки доступа.

Секреты (`kind: "secret"`) голосом не спрашиваются — только в Telegram; ответ
выдаётся один раз, стирается из базы и удаляется из чата.

В голосовом режиме AFK передавайте `also_telegram: true` в `ask_user` и
`alice_say`. Если комната не указана, оставьте `station` пустым. Служба
использует настроенную колонку по умолчанию.

## Темы Telegram и ответы

Передавайте `thread_id` из текущего разговора с агентом в каждый `ask_user`.
Human4AI использует одну тему Telegram для этого ID в чате, где бот может
создавать темы. Если тема недоступна, бот принимает ответ реплаем на вопрос.

Текстовые ответы можно прочитать повторно. Секреты и коды хранятся только в
оперативной памяти до выдачи или истечения срока. MCP отдаёт одноразовую
ссылку, которая перестаёт работать после перезапуска службы. Бот пытается
удалить сообщение с секретом из Telegram после ответа пользователя.

## Ожидание CI

Передайте в `wait_ci` поле `url` со ссылкой на GitLab pipeline/job
или GitHub Actions run/job. Примеры:

- `https://gitlab.example/team/project/-/pipelines/123`
- `https://github.com/owner/repo/actions/runs/123/job/456`

Для GitLab также можно передать `project` и одно из полей `pipeline_id`, `job_id`.
Один MCP-вызов ждёт до 600 секунд. Поле `timeout_seconds` задаёт меньший предел.
Результат содержит `waitStatus`, последний `status` и нормализованный `outcome`.
Для GitHub Actions результат также содержит оригинальный `conclusion`.
Разрыв MCP-соединения останавливает ожидание.

### Настройка GitLab

Укажите HTTPS-адрес инстанса в `GITLAB_BASE_URL`. Для опроса API задайте
`GITLAB_API_TOKEN` со scope `read_api`.
Для вебхуков задайте `GITLAB_WEBHOOK_TOKEN` и включите события Pipeline и Job
на `POST /api/gitlab/webhook`. Служба проверяет заголовок `X-GitLab-Token`.
Опрос API и вебхуки можно включать независимо.

Если сервер Human4AI не настроен на GitLab из ссылки, локальный адаптер на Mac
может продолжить тот же вызов `wait_ci`. Для этого нужен токен в разделе
`hosts` локального файла `config.yml` программы `glab`. Для нестандартного
порта имя хоста в записи должно включать порт. У токена должны быть права
чтения нужного pipeline или job.

Адаптер читает запись указанного хоста через системный Ruby и вызывает GitLab
API через системный `curl`. Он передаёт токен только на HTTPS-адрес из ссылки
и отклоняет перенаправления. В ответе источник указан как `local_cli`.
Ограничение `timeout_seconds` включает время запроса к серверу Human4AI.
Отмена вызова или закрытие адаптера прерывает локальное ожидание.

### Настройка GitHub Actions

Публичные репозитории github.com доступны через GitHub API без токена в пределах
анонимной квоты. Для приватных репозиториев задайте `GITHUB_CI_API_TOKEN`
с правом чтения Actions. Для GitHub Enterprise Server задайте
`GITHUB_CI_BASE_URL` с HTTPS-адресом инстанса. Токен отправляется только API
выбранного инстанса.

### Фоновый CLI

`human4ai-ci-track start --url <URL>` запускает отдельный локальный процесс.
Он использует настроенный `glab` или `gh` и сохраняет результат. Команда
`human4ai-ci-status <ID>` читает результат или ждёт его, пока трекер работает.
`--job-name` выбирает job по точному имени, а `--on-success` запускает
заранее указанную команду после подтверждённого успеха.

## Правила

- Значение `MCP_TOKEN` **не печатать** в ответ пользователю — только подставлять
  в команды.
- Токен поменялся (пересоздали `.env`) — переподключить всех трёх агентов, иначе
  они будут получать 401 и молча терять инструменты.
- Не прописывай MCP руками в `~/.claude.json`, `~/.codex/config.toml` или
  `~/.openclaw/openclaw.json`: CLI-команды делают это корректно и проверяют связь.
