# Плагин Human4AI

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

## Возможности

- Настройка новой службы и подключение к готовой из чата.
- Вопросы через Telegram и Яндекс-Станции с текстовой копией в чате.
- Фоновое ожидание GitLab CI и GitHub Actions.
- Команды `alice-say`, `human4ai-ci-track` и `human4ai-ci-status`.
  Установщик из репозитория добавляет их в PATH при запуске
  `./start.sh --only-agents`. Для CLI нужны Python 3 и Node.js 18+, а для CI
  также авторизованный `glab` или `gh`.
