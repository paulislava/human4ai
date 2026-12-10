# human4ai voice client

Исходящий домашний клиент связывает сервер human4ai с Яндекс-Станциями в
домашней сети. Он не открывает входящих портов: одно WSS-соединение идёт к
`https://human4ai.paulislava.space/api/bridge`.

## Системная служба

Выберите машину в той же локальной сети, что и колонки. Если сервер
Human4AI и колонки находятся в одной сети, можно использовать машину
с сервером. Для удалённого сервера мосту нужен публичный адрес HTTPS.

Сначала на машине с сервером подготовьте отдельную конфигурацию моста.
Команда добавляет токен моста в `VOICE_CLIENT_TOKENS` серверного `.env`
и сохраняет только нужные мосту данные в закрытом файле. После изменения
токенов перезапустите сервер Human4AI.

```bash
python3 client/prepare-bridge.py --server-env .env \
  --server-url 'https://human4ai.example' --output "$HOME/.config/human4ai/bridge.env"
```

Для каждой машины используйте отдельный файл. Повторный запуск с тем же файлом
сохраняет идентификатор моста. При необходимости задайте его явно через
`--client-id`.

Передайте на машину моста только созданный файл, сохранив частный доступ.
На этой машине из каталога репозитория запустите:

```bash
bash client/install-service.sh --config "$HOME/.config/human4ai/bridge.env"
```

Для macOS устанавливается LaunchDaemon
`space.paulislava.human4ai-voice-bridge`, для Linux — системная служба
`human4ai-voice-bridge.service`. Нужны Node.js 22+, npm, Python 3 и
права установки системной службы. Для проверки конфигурации без изменений
добавьте `--dry-run`. Если адреса колонок не заданы, установщик попробует
найти их по mDNS в сети моста.

Для Windows нужны Node.js 22+, NSSM и PowerShell администратора.

```powershell
powershell -File client/install-windows.ps1 -ConfigFile C:\path\to\bridge.env
```

Автозапуск Windows использует службу `human4ai-voice-bridge` под
`LocalService`. Добавьте `-ValidateOnly` для проверки конфигурации без установки.

Основной runtime работает на Raspberry Pi `PaulIslavaTV`; Windows-вариант
сохранён для отката.

## Windows

```powershell
npm ci
npm run build
powershell -ExecutionPolicy Bypass -File client\install-windows.ps1 `
  -BridgeTokenFile C:\path\to\token
```

OAuth-токен Яндекса и имена колонок установщик берёт из уже настроенного
`~\.openclaw\workspace\scripts\assistant\config`, а станции обнаруживает по
mDNS. NSSM-служба называется `human4ai-client`.

## Raspberry Pi / Linux

На постоянно включённой машине в домашней LAN клиент запускается как
пользовательская systemd-служба. Node.js 20 должен быть установлен системно.

Runtime находится в `~/.local/share/human4ai-client` и содержит:

- собранный `dist/`;
- `scripts/find-stations.mjs` для mDNS discovery;
- `client/runtime-package.json`, скопированный как `package.json`;
- защищённый `.env` с bridge/Yandex-токенами и станциями.

На Pi нужен только Node.js: runtime-зависимости готовятся на машине с npm и
копируются вместе со сборкой. Это не тянет на ARM-устройство серверную
нативную зависимость `better-sqlite3`.

Подготовка зависимостей на машине с npm:

```bash
runtime_tmp="$(mktemp -d)"
cp client/runtime-package.json "$runtime_tmp/package.json"
npm install --prefix "$runtime_tmp" --omit=dev --ignore-scripts
rsync -av "$runtime_tmp/node_modules/" \
  paulislava@PaulIslavaTV:.local/share/human4ai-client/node_modules/
```

После копирования `dist/`, `node_modules/`, mDNS-скрипта, `package.json` и
защищённого `.env`:

```bash
cd ~/.local/share/human4ai-client
node scripts/find-stations.mjs --env
chmod 600 .env

mkdir -p ~/.config/systemd/user
cp client/human4ai-client.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now human4ai-client.service
systemctl --user status human4ai-client.service
```

Для работы после выхода из SSH у пользователя должен быть включён linger:
`loginctl show-user "$USER" -p Linger` возвращает `Linger=yes`.

## OpenWrt

Голосовой мост можно запустить на роутере с Node.js 20 или новее и достаточным
объёмом RAM и диска. Роутеру нужны исходящий WSS к Human4AI и доступ по LAN
к выбранной Яндекс-Станции. Входящий порт на роутере не нужен.

Подготовьте runtime как для Linux. Скопируйте `dist/`, `node_modules/` и
`client/runtime-package.json` под именем `package.json` в
`/opt/human4ai-client` на роутере. Задайте отдельный токен моста в
`HUMAN4AI_VOICE_CLIENT_TOKEN`, токен Яндекса в `VOICE_YANDEX_TOKEN` и адреса
колонок в `VOICE_STATIONS`. Можно получить список колонок через
`node scripts/find-stations.mjs --env` на машине в той же LAN.

Файлы программы должны принадлежать root. Файл `/opt/human4ai-client/.env`
должен быть доступен только отдельному пользователю `human4ai`. Команда
`useradd` входит в пакет `shadow-useradd` на поддерживаемых системах.

```sh
id human4ai >/dev/null 2>&1 || useradd -r -M -s /bin/false human4ai
chown human4ai /opt/human4ai-client/.env
chmod 600 /opt/human4ai-client/.env
cp human4ai-client.openwrt /etc/init.d/human4ai-client
chmod 755 /etc/init.d/human4ai-client
/etc/init.d/human4ai-client enable
/etc/init.d/human4ai-client start
/etc/init.d/human4ai-client status
```
