# Подключить MCP human4ai к агентам

Сервер даёт инструменты `ask_user` (спросить человека — голосом на колонке или
реплаем в Telegram), `wait_answer`, `cancel_ask`, `alice_say`, `wait_ci`
и `queue_status`.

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

Ждём список из `ask_user`, `wait_answer`, `cancel_ask`, `alice_say`,
`wait_ci`, `queue_status`.
`401` → не тот токен; пусто/таймаут → служба не поднята или адрес недоступен
(проверь `curl $URL/api/health`).

## Как этим пользоваться в сессии

`ask_user` кладёт вопрос в общую очередь: голосом он звучит на колонке и
дублируется в Telegram, отвечает тот канал, который быстрее. Очередь строго
FIFO — ответ уходит той сессии, которая спросила раньше. Если вернулся
`status: "pending"` — **дожимай `wait_answer` в цикле**: голосовой вопрос живёт
сутки. Сдавайся только на `skipped` («пропусти») или `timeout`.

Секреты (`kind: "secret"`) голосом не спрашиваются — только в Telegram; ответ
выдаётся один раз, стирается из базы и удаляется из чата.

### Ожидание GitLab CI

`wait_ci` принимает ссылку на pipeline/job либо `project` и один из
`pipeline_id`/`job_id`. Это один долгий вызов: human4ai ждёт webhook и при
доступности GitLab API параллельно использует polling fallback. Агент не должен
сам ходить в API или повторно вызывать tool. Максимум ожидания — 600 секунд; на
таймауте возвращается последнее состояние.

Службе нужны настройки:

```dotenv
GITLAB_BASE_URL=https://gitlab.example.com
GITLAB_API_TOKEN=<токен со scope read_api>
GITLAB_WEBHOOK_TOKEN=<секрет X-Gitlab-Token>
GITLAB_POLL_INTERVAL_MS=5000
```

Webhook URL: `<PUBLIC_URL>/api/gitlab/webhook`; в GitLab нужно включить Pipeline
events и Job events. Webhook-состояния сохраняются в SQLite и переживают рестарт.
Можно настроить только webhook, только API polling или оба режима. Токены
хранятся только на сервере и никогда не передаются в MCP-аргументах.

### Фоновое отслеживание CI

`human4ai-ci-track start --url <URL>` запускает локальный фоновый процесс.
Он использует настроенный `glab` или `gh` для GitLab CI или GitHub Actions
и сохраняет результат локально. `human4ai-ci-status <ID>` читает результат
или ждёт его, пока фоновый процесс продолжает работу. Параметр `--job-name`
выбирает job по точному имени. Параметр `--on-success` задаёт команду,
которую трекер запустит после успеха выбранного pipeline или job.

## Правила

- Значение `MCP_TOKEN` **не печатать** в ответ пользователю — только подставлять
  в команды.
- Токен поменялся (пересоздали `.env`) — переподключить всех трёх агентов, иначе
  они будут получать 401 и молча терять инструменты.
- Не прописывай MCP руками в `~/.claude.json`, `~/.codex/config.toml` или
  `~/.openclaw/openclaw.json`: CLI-команды делают это корректно и проверяют связь.

## Автономный stdio

Вместо удалённого HTTP-сервера можно использовать npm-пакет
`@paulislava/human4ai-mcp`. Команда MCP-клиента — `npx`, аргументы —
`["-y", "@paulislava/human4ai-mcp"]`. Пакет содержит серверный runtime и
сам запускает один локальный daemon для всех сессий пользователя.

Нужен Node.js 22+. Настройки интеграций задаются в `~/.human4ai/.env`;
MCP-токен удалённого сервера не требуется. Для Telegram нужен отдельный бот.
Голосовой callback Алисы требует отдельно настроенного публичного HTTPS-маршрута.
Команды `--status` и `--stop` показывают состояние и останавливают daemon.
После изменения настроек или остановки daemon переподключить MCP-клиенты.
[Подробная настройка](../packages/human4ai-mcp/README.md).
