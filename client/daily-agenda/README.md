# План дня из iCloud

Сборщик macOS считывает события iCloud, которые пересекаются с текущим днём в часовом поясе `Asia/Yekaterinburg`, и невыполненные напоминания на сегодня и за прошедшие дни. Сборщик передаёт названия, время событий и сроки напоминаний. Для напоминания с датой без времени поле `dueAt` равно `null`. Для завершения напоминания по номеру снимок содержит локальный идентификатор EventKit. Сведения об участниках и заметки остаются на Mac.

Сборщик выбирает источники EventKit типа CalDAV с точным именем `iCloud`. При необходимости точное имя источника задаётся через `DAILY_AGENDA_ICLOUD_SOURCE`. Для завершения напоминания сборщик проверяет, что оно принадлежит выбранному источнику и что срок совпадает со снимком. Если срок изменился, сборщик завершает обработку команды без записи в EventKit.

## Установка и разрешение

Сборка требует Swift 6.2 или новее. Приложение работает на macOS 14 и новее.

Передайте через окружение `DAILY_AGENDA_INGEST_TOKEN` и идентификатор подписи `DAILY_AGENDA_SIGN_IDENTITY`. Используйте одну Apple identity для установки и обновлений. По умолчанию сборщик отправляет снимок в Human4AI на `https://human4ai.paulislava.space`. Другой HTTPS-адрес задаётся через `DAILY_AGENDA_ENDPOINT`.

```sh
bash client/daily-agenda/install-mac.sh
open -na "$HOME/Applications/Human4AI Daily Agenda.app" --args --authorize
```

Разрешите доступ к «Календарям» и «Напоминаниям» в системных запросах macOS. Сборщик использует эти разрешения для чтения плана дня и завершения выбранного напоминания. После выдачи разрешений новый снимок появится в ближайшие пять минут. Для немедленного обновления перезапустите LaunchAgent.

```sh
launchctl kickstart -k "gui/$(id -u)/space.paulislava.human4ai.daily-agenda"
```

LaunchAgent держит сборщик запущенным после входа в macOS. Сборщик отправляет снимок при запуске и каждые пять минут. Чтобы обновить план дня перед показом, Human4AI отправляет запрос по WebSocket на `GET /api/daily-agenda/live`. Сборщик сразу считывает данные EventKit и передаёт свежий снимок через `PUT /api/daily-agenda/snapshot` с идентификатором запроса в заголовке `X-Daily-Agenda-Refresh`. Сборщик восстанавливает WebSocket после разрыва и отдельно опрашивает очередь завершения напоминаний каждые три секунды. Настройки с токеном находятся в `~/Library/Application Support/Human4AI/DailyAgenda/settings.json`. Итог последнего запуска виден в Console по подсистеме `space.paulislava.human4ai.daily-agenda`.

## Проверка

```sh
cd client/daily-agenda
swift test
DAILY_AGENDA_TEST_BIN="$(swift build --show-bin-path)/Human4AIDailyAgenda" node --test Tests/watch.test.cjs
```
