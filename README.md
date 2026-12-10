# Human4AI

## Установка плагина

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

После установки откройте новый чат и напишите **«Настрой Human4AI с нуля»**
или **«Подключи меня к работающему Human4AI»**. Плагин запускает сценарии
`human4ai-setup` и `human4ai-mcp`. Для готовой службы нужны её адрес и MCP-токен.

### Установка службы вручную

Нужен Docker с Compose. Если репозиторий уже скачан, начните с `./start.sh`.

```bash
git clone https://github.com/paulislava/human4ai.git
cd human4ai
./start.sh
```

На Windows запустите `powershell -File start.ps1`. Чтобы подключить только
агентов и поставить CLI на macOS или Linux, используйте `./start.sh --only-agents`.
[Настройка службы](docs/SETUP.md) · [Подключение MCP](docs/MCP.md)

## Возможности

- Вопросы человеку через Telegram и Яндекс-Станции. Поддерживаются варианты
  ответа, ответы голосом через навык Алисы и односторонние уведомления
  через `alice-say`. [Настройка Алисы](docs/ALICE.md)
- Ожидание GitLab CI и GitHub Actions через MCP-инструмент `wait_ci` или
  фоновые CLI `human4ai-ci-track` и `human4ai-ci-status`.
- Решение капчи через настроенные модели с передачей человеку в Telegram
  при необходимости.
- HTTP API и MCP для подключения агентов и автоматизаций.
  [OpenAPI](docs/openapi.yaml)
