# human4ai Control

Codex plugin for explicit voice and Telegram control through human4ai.

## Начать из чата Codex

Установите плагин `human4ai-control` из каталога Human4AI. В новом чате
выберите навык или напишите, что нужно настроить:

- `$human4ai-control:human4ai-setup` — развернуть службу с нуля.
- `$human4ai-control:human4ai-mcp` — подключиться к уже работающей службе.

Для запуска навыка настройки токен MCP заранее не требуется. Он нужен
для работы подключённого MCP. Если используете именно встроенное подключение
к `human4ai.paulislava.space`, его отдельная переменная —
`HUMAN4AI_PRODUCTION_MCP_TOKEN`. Для своего сервера запускайте
`human4ai-mcp`: он сохраняет адрес и токен вместе. Каждому вопросу через MCP соответствует
текстовая копия в текущем чате.

## Ожидание GitLab и GitHub

Плагин содержит автономные `scripts/ci-track.cjs` и `scripts/ci-status.cjs`
и навык `human4ai-ci`. Первая команда запускает фоновое ожидание pipeline/run
или job, вторая ждёт сохранённый результат до 300000 мс либо без ограничения
с `--infinite`. При `in_progress` повторять длительное ожидание до итога.
Нужны Node.js 18+ и авторизованный `glab`/`gh` для хоста из URL.


### Колонка по умолчанию и переопределение

При наличии `HUMAN4AI_MCP_TOKEN` или `HUMAN4AI_TOKEN` команда
`alice-say "Текст"` передаёт текст Human4AI. Служба использует
`VOICE_STATION`, как и для вопросов через MCP. На автономной установке
без подключения к Human4AI команда использует локальный `STATION_ID`.

`alice-say --device "гостиная" "Текст"` выбирает колонку на один вызов.
`HUMAN4AI_STATION=гостиная alice-say "Текст"` переопределяет её через
окружение. Явный `--device` имеет приоритет. Для дублирования через Telegram
передайте `HUMAN4AI_ALSO_TELEGRAM=1` с настроенным Human4AI.

## Установка CLI

Запустите `./start.sh --only-agents` из репозитория или
`bash scripts/install-cli.sh` из каталога отдельно установленного плагина.
Оба способа добавляют `alice-say`, `human4ai-ci-track` и
`human4ai-ci-status` в `~/.local/bin`. Откройте новый сеанс zsh или Bash,
чтобы применить PATH. После установки CLI работают без исходного checkout.
Нужны Python 3 и Node.js 18 или новее. Для ожидания CI нужен авторизованный
`glab` или `gh` для хоста из URL.

`start.sh` сохраняет MCP URL и токен вместе в
`${XDG_CONFIG_HOME:-$HOME/.config}/human4ai/mcp.sh`. При отдельной установке
плагина настройте переменные подключения MCP. Для собственного сервера
задайте полный адрес MCP в `HUMAN4AI_MCP_URL`.
