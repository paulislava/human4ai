---
name: human4ai-control
description: Use when the user says «голосовое управление», «управление через телеграм», mentions voice control in a room/on a station, says «я афк» or asks to continue in Telegram or in a room while away, or puts the standalone marker gup/vc at the start or end of a message.
---

# Human4ai Control

Maintain a per-conversation control mode: `off`, `voice`, or `telegram`.

Для вопросов требуется доступный MCP human4ai. Для режима Telegram нужен
настроенный Telegram-бот human4ai. Для голосового режима нужны настроенный навык
Алисы и голосовая доставка human4ai на колонку. Проверяй нужный канал безопасным
чтением до отправки. Если подключения нет, используй обычный чат и сообщи,
какого подключения не хватает.

## Activation

- «голосовое управление» → `voice` with the default station.
- «управление через телеграм» → `telegram`.
- «голосовое управление в комнате N» or «на колонке N» → `voice` with station selector `N`.
- A standalone `gup` or `vc` at either edge preserves the current mode. If mode is `off`, it enables default `voice`.
- Strip the edge marker before interpreting the actual request.
- An explicit activation phrase always enables its stated mode even though it is typed.
- «отключи голосовое управление» or «обычный режим» → `off`.

- «Я афк» и равнозначная фраза без выбора канала включают `voice` с колонкой
  по умолчанию. Оставь `station` пустым.
- «Я афк, продолжи в Telegram» включает `telegram`.
- «Я афк, продолжи в гостиной» включает `voice` с колонкой в гостиной.
  Применяй то же правило к другим явно названным комнатам.
- В голосовом режиме AFK всегда передавай `also_telegram: true` в `ask_user`
  и `alice_say`. Дублирование действует, когда Telegram настроен.
  Продолжай работу самостоятельно, пока ответ пользователя не нужен.

## Выбор колонки по комнате

Для выбора колонки по названию комнаты используй `station_details` из
`queue_status`. Если сервер отдаёт только имена, выполни `alice-say --devices-online`.
Сравнивай фразу пользователя с сохранённым названием комнаты из Яндекс IoT,
приводя название к именительному падежу. Например, «в гостиной» означает
«Гостиная», а «в кабинете» — «Кабинет». При одном совпадении передай
`device_id` в параметре `station`. Если человек назвал конкретную колонку,
сопоставь её точное имя. Когда в комнате несколько колонок, используй
отмеченную колонку по умолчанию в этой комнате. Если такой колонки нет,
предложи встроенный выбор. Если совпадений нет,
сообщи об этом в текущем чате.
Успешная проверка списка сама по себе не подтверждает доставку на колонку.

## Переопределение колонки

Держи выбранную колонку в состоянии текущего разговора. Когда пользователь
выбирает другую комнату, используй один и тот же проверенный селектор в
`station` инструментов `ask_user` и `alice_say`. При использовании CLI
передай его как `alice-say --device "$station" -- "$text"`. Для нескольких
команд можно задать `HUMAN4AI_STATION` в окружении текущего процесса.
`--device` имеет приоритет над этой переменной.

Если пользователь вернулся к колонке по умолчанию, очисти селектор
разговора. Не передавай `station` и `--device`, убери
`HUMAN4AI_STATION`. MCP использует `VOICE_STATION` службы. CLI использует
выбор из настроек текущего подключения, если он сохранён, иначе
выбор службы. Постоянную настройку меняют на сервере после явной
просьбы пользователя и проверки единственного совпадения в списке колонок.

Для CLI в голосовом режиме AFK используй `HUMAN4AI_ALSO_TELEGRAM=1`, чтобы
Human4AI также отправил уведомление в Telegram.

## Typed-message rule

When mode is active, any ordinary typed user message immediately switches it to `off` before processing, unless it has an edge `gup`/`vc` marker or is an explicit activation command.

If a human4ai question is pending when such a message arrives, call `cancel_ask(id)`. Treat the typed message as the user's current instruction or answer and continue normally.
Явная команда продолжить в Telegram или на колонке следует правилам активации.
При смене канала отмени ожидающий вопрос этой сессии, если он есть. Задавай его
через новый канал только если ответ всё ещё нужен.

## Asking questions

Keep reasoning, progress, commands, and detailed analysis in the regular text chat. Send only a concrete question through human4ai.

Before every `ask_user` call, write the exact question in the current chat as:

`Вопрос: <question>`

This text copy is mandatory for voice and Telegram modes. Never hide the question only in a tool call.

- Voice: call `ask_user` with `channel: "voice"` and the selected station when present.
- Telegram: call `ask_user` with `channel: "telegram"`.
- Use `kind: "secret"` for secrets and never reproduce the returned secret in chat.
- Pass concise context explaining who asks and why.
- Если коннектор предоставляет стабильный ID текущего разговора или треда,
  передавай его в `thread_id` для вопросов из этого разговора. Передавай исходный
  ID длиной до 128 символов. Если подходящего ID нет, опусти параметр.
  Один разговор использует один ID для последовательных вопросов.
- For choices, pass `options`; a Telegram poll choice is the answer.

Обычно вызывай `ask_user` и `wait_answer` без параметра `wait`: действует предел
одного MCP-вызова (`MCP_MAX_WAIT_MS`, по умолчанию 120 секунд). Короткое
ожидание подходит для явно запрошенного быстрого возврата `ask_user`.
После него вызывай `wait_answer` с максимальным ожиданием. Срок жизни вопроса
и предел одного вызова различаются. Используй асинхронный вызов, чтобы
пользователь мог написать в чат во время ожидания. Статусы `answered`,
`taken`, `skipped`, `timeout`, `failed` и `not_found` завершают ожидание.

If the result is `pending`, call `wait_answer` until `answered`, in batches of at most five calls, posting «Жду ответа…» between batches. Stop on `skipped`, `timeout`, or `failed`. On `failed`, keep the visible text question and continue through normal chat; do not wait silently.

Use `alice_say` only for one-way announcements, not as a replacement for `ask_user`.

## Ответы через Алису

Запусти приватный навык под настроенным именем, например «Алиса, запусти навык
„Ответь Смиту“». «Какие вопросы?» читает голосовую очередь. «Сколько вопросов?»
считает вопросы и предлагает прочитать их. Ответь «да» сразу после предложения,
чтобы услышать список. В остальных случаях обычный ответ получает первый вопрос
в очереди. «Повтори» читает его текст и варианты. Второй вариант можно выбрать
фразой «два», «второй вариант» или «2 вариант».

## Ожидание CI в фоне

Для GitLab и GitHub используй общий навык `human4ai-ci` и команды
`human4ai-ci-track` / `human4ai-ci-status`. Хост берётся из URL, доступ проверяется
настроенным `glab` или `gh` для этого хоста. Не опрашивай джобы вручную.
Команду статуса вызывай с максимальным ожиданием текущего тула; без лимита,
если он поддерживается. При `in_progress` повторяй такое же долгое ожидание
до терминального результата. Отмена, блокировка, ошибка или прерывание
завершают отслеживание. Ожидание CI само по себе не включает голосовой режим.

## Выбор в текущем агенте

Если для настройки или выбора действия нужно решение пользователя, предложи
варианты через встроенную функцию текущего агента: `request_user_input`
в Codex, `AskUserQuestion` в Claude Code или аналогичную функцию
в другом клиенте. Если встроенная функция недоступна, предложи те же
варианты в текущем чате. Дождись ответа. Пустой ответ или отмена не
считаются выбором. Для этого шага используй интерфейс текущего агента.
Вопросы, которые пользователь явно попросил доставить через Human4AI,
обрабатывай по правилам выбранного канала.
