# План дня из iCloud

Сборщик macOS считывает события iCloud, которые пересекаются с текущим днём в часовом поясе `Asia/Yekaterinburg`, и невыполненные напоминания на сегодня и за прошедшие дни. Сборщик передаёт названия, время событий и сроки напоминаний. Для напоминания с датой без времени поле `dueAt` равно `null`. Сведения об участниках, заметки и идентификаторы остаются на Mac.

Сборщик выбирает источники EventKit типа CalDAV с точным именем `iCloud`. При необходимости точное имя источника задаётся через `DAILY_AGENDA_ICLOUD_SOURCE`. Обновление останавливается при отсутствии календаря или списка напоминаний этого источника, отказе в разрешении или ошибке чтения.

## Установка и разрешение

Сборка требует Swift 6.2 или новее. Приложение работает на macOS 14 и новее.

Передайте через окружение `DAILY_AGENDA_INGEST_TOKEN` и идентификатор подписи `DAILY_AGENDA_SIGN_IDENTITY`. Используйте одну Apple identity для установки и обновлений. По умолчанию сборщик отправляет снимок в Human4AI на `https://human4ai.paulislava.space`. Другой HTTPS-адрес задаётся через `DAILY_AGENDA_ENDPOINT`.

```sh
bash client/daily-agenda/install-mac.sh
open -na "$HOME/Applications/Human4AI Daily Agenda.app" --args --authorize
```

Разрешите доступ к «Календарям» и «Напоминаниям» в системных запросах macOS. EventKit предоставляет полный доступ для чтения. Приложение использует операции чтения. После выдачи разрешений новый снимок появится при следующем запуске сборщика. Для немедленного обновления запустите LaunchAgent вручную.

```sh
launchctl kickstart "gui/$(id -u)/space.paulislava.human4ai.daily-agenda"
```

LaunchAgent запускает сборщик при входе в macOS, каждые пять минут и после пропущенного запуска во время сна. Настройки с токеном находятся в `~/Library/Application Support/Human4AI/DailyAgenda/settings.json`. Итог последнего запуска виден в Console по подсистеме `space.paulislava.human4ai.daily-agenda`.

## Проверка

```sh
swift test --package-path client/daily-agenda
```
