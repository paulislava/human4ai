# human4ai Control

Codex plugin for explicit voice and Telegram control through human4ai.

Set `HUMAN4AI_MCP_TOKEN` in the Codex environment, install the plugin, then use
«голосовое управление», «управление через телеграм», or edge marker `gup`/`vc`.
Every remote question is also shown in the current text chat.


## Ожидание GitLab и GitHub

Плагин содержит автономные `scripts/ci-track.cjs` и `scripts/ci-status.cjs`
и навык `human4ai-ci`. Первая команда запускает фоновое ожидание pipeline/run
или job, вторая ждёт сохранённый результат до 300000 мс либо без ограничения
с `--infinite`. При `in_progress` повторять длительное ожидание до итога.
Нужны Node.js 18+ и авторизованный `glab`/`gh` для хоста из URL.

## Озвучка на колонке

`scripts/alice-say` произносит текст на выбранной колонке. Для списка используйте
`alice-say --devices-online`, для озвучки — `alice-say --device 1 "Текст"`.
Команда использует существующий конфиг assistant; зависимости перечислены в
`scripts/alice-say-requirements.txt`. Список human4ai не подтверждает текущую
доступность колонки.
