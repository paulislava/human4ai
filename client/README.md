# human4ai voice client

Исходящий домашний клиент связывает сервер human4ai с Яндекс-Станциями в
домашней сети. Он не открывает входящих портов: одно WSS-соединение идёт к
`https://human4ai.paulislava.space/api/bridge`.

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
