---
project: human4ai
date: 2026-10-30
tags: [features]
---

# Автономный MCP через stdio

## Контекст

Пакет `@paulislava/human4ai-mcp@1.0.0` содержит runtime human4ai и не требует
удалённого human4ai-сервера. Требуется Node.js 22+.

## Решение

Stdio-клиенты запускают общий detached daemon на loopback. Захват порта
предшествует SQLite и Telegram polling, поэтому гонка запуска не создаёт
несколько poller. EOF клиента не останавливает daemon. Состояние, токен и
конфигурация находятся в `~/.human4ai`; `.env` текущего каталога не читается.
Интеграции настраиваются в `.env` daemon; Telegram-бот должен отличаться от
бота действующего удалённого poller. Для callback Алисы нужен публичный маршрут.

HMAC проверяет identity, запросы и ответы без пересылки постоянного токена.
Случайный instanceId исключает повтор подписанного запроса после restart;
nonce и ограниченное время действия защищают от повторов в текущем процессе.
Настройки применяются после явного `--stop` и нового запуска клиентов.

## Проверки

Основной singleton-сценарий: RED на прежнем HTTP proxy, GREEN после реализации.
Подмена listener: RED с утечкой Bearer, GREEN после HMAC.
Повтор после restart: RED (200), GREEN (401) после instanceId.
109 тестов прошли; build успешен. Финальный архив установлен вне репозитория:
установленный bin выполнил initialize, tools/list и --stop.

## Файлы

- packages/human4ai-mcp/bin.js
- packages/human4ai-mcp/daemon.js
- packages/human4ai-mcp/proxy.test.js
- packages/human4ai-mcp/package.json
- src/index.ts
- src/index.spec.ts
- src/server.ts

## Публикация

Версия 1.0.0 опубликована публично в npm. Registry подтвердил shasum
`83f6bbfc18faf2eff8baf3ee8d58264cd4f27fb4`. Запуск через
`npx -y @paulislava/human4ai-mcp@1.0.0` из реестра подтвердил initialize,
tools/list, сохранение daemon после EOF и успешный --stop.
