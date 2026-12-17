#!/usr/bin/env python3
"""
Проактивный TTS на Яндекс-Станцию (Quasar) — «колонка сама проговаривает ответ».

Основной путь — локальный протокол glagol по LAN (мгновенно, без облака при
воспроизведении):
  1) mDNS-обнаружение станции (`_yandexio._tcp`) -> host:port, deviceId, platform;
  2) получение локального glagol-токена из облака:
        GET https://quasar.yandex.net/glagol/token?device_id=..&platform=..
        Authorization: Oauth <YANDEX_TOKEN>
  3) wss-подключение к wss://host:port (self-signed сертификат, без верификации);
  4) команда serverAction со сценарием `repeat_after_me` -> станция произносит
     текст дословно, без префиксов.

Реализация по образцу интеграции AlexxIT/YandexStation (Home Assistant).
Любая сетевая ошибка не фатальна: notify_station возвращает False, а сервер
падает на fallback (добор ответа в диалоге Алисы).

Требуется в config/env:
  YANDEX_TOKEN — OAuth-токен Яндекса со скоупом quasar (даёт пользователь).
  STATION_ID   — deviceId станции или её mDNS-имя (пусто -> первая найденная).
"""

import contextlib
import json
import os
import re
import ssl
import stat
import subprocess
from pathlib import Path
import threading
import time
import uuid

import requests

# proxy-переменные, которые надо гасить для прямого выхода к Яндексу/Станции
_PROXY_ENV = ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy",
              "ALL_PROXY", "all_proxy", "ws_proxy", "wss_proxy",
              "WS_PROXY", "WSS_PROXY")


@contextlib.contextmanager
def _no_proxy_env():
    """Временно убрать proxy из окружения (websocket-client читает env напрямую)."""
    saved = {k: os.environ.pop(k, None) for k in _PROXY_ENV}
    try:
        yield
    finally:
        for k, v in saved.items():
            if v is not None:
                os.environ[k] = v

# ── конфиг ────────────────────────────────────────────────────

def _load_config():
    cfg = {}
    runtime = os.environ.get("ASSISTANT_RUNTIME", os.path.expanduser("~/.openclaw/workspace/scripts/assistant"))
    path = os.path.join(runtime, "config")
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                cfg[k.strip()] = v.strip()
    except FileNotFoundError:
        pass
    return cfg

def _read_private_settings(path, allowed, literal_keys=()):
    result = {}
    try:
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        fd = os.open(path, flags)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
                return {}
            if hasattr(os, "getuid") and info.st_uid != os.getuid():
                return {}
            with os.fdopen(fd, "r", encoding="utf-8", closefd=False) as stream:
                for line in stream:
                    key, sep, value = line.rstrip("\r\n").partition("=")
                    key = key.strip()
                    if not sep or key not in allowed:
                        continue
                    if key in literal_keys:
                        result[key] = value
                        continue
                    value = value.strip()
                    if value[:1] in ("'", '"', "`"):
                        quoted, closing, _ = value[1:].partition(value[0])
                        if closing:
                            result[key] = quoted
                    else:
                        result[key] = value.split("#", 1)[0].rstrip()
        finally:
            os.close(fd)
    except (OSError, UnicodeError, ValueError):
        return {}
    return result


CFG = _load_config()


def _get(key, default=""):
    return os.environ.get(key) or CFG.get(key) or default


HUMAN4AI_URL = _get("HUMAN4AI_URL", "https://human4ai.paulislava.space").rstrip("/")
HUMAN4AI_TOKEN = _get("HUMAN4AI_TOKEN")
HUMAN4AI_MCP_TOKEN = _get("HUMAN4AI_MCP_TOKEN")
HUMAN4AI_MCP_URL = _get("HUMAN4AI_MCP_URL")


def use_mcp():
    return bool(HUMAN4AI_MCP_TOKEN and (HUMAN4AI_MCP_URL or not HUMAN4AI_TOKEN))


def _mcp_endpoint():
    return HUMAN4AI_MCP_URL or f"{HUMAN4AI_URL}/mcp"


def _load_station_profile():
    config_home = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    bindings = {"HUMAN4AI_VOICE_ENV_FILE", "HUMAN4AI_VOICE_MCP_URL"}
    profile = _read_private_settings(
        config_home / "human4ai" / "stations.env",
        {"VOICE_STATION", "VOICE_STATION_NAMES", "VOICE_STATION_ROOMS", "VOICE_STATION_ROOM_OVERRIDES"} | bindings,
        literal_keys=bindings,
    )
    if HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN:
        endpoint = _mcp_endpoint() if use_mcp() else f"{HUMAN4AI_URL}/mcp"
        if profile.get("HUMAN4AI_VOICE_MCP_URL") != endpoint:
            return {}
    elif profile.get("HUMAN4AI_VOICE_MCP_URL"):
        return {}
    return profile


STATION_PROFILE = _load_station_profile()


def _station_setting(key):
    return os.environ.get(key, STATION_PROFILE.get(key, CFG.get(key, "")))


def _yandex_token():
    if not (HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN):
        runtime = os.environ.get("HUMAN4AI_VOICE_ENV_FILE") or STATION_PROFILE.get("HUMAN4AI_VOICE_ENV_FILE")
        if runtime:
            if not Path(runtime).is_absolute():
                return ""
            token = _read_private_settings(runtime, {"VOICE_YANDEX_TOKEN"}).get("VOICE_YANDEX_TOKEN", "")
            return token if re.fullmatch(r"[A-Za-z0-9._~-]+", token) else ""
    return _get("YANDEX_TOKEN")


def _read_rooms(raw):
    try:
        rooms = json.loads(raw)
    except ValueError:
        return {}
    if not isinstance(rooms, dict):
        return {}
    return {device_id: room.strip() for device_id, room in rooms.items()
            if device_id and isinstance(room, str) and room.strip()}


YANDEX_TOKEN = _yandex_token()
STATION_ID = _get("STATION_ID", "")
STATION_DEFAULT = _station_setting("VOICE_STATION").strip()
STATION_ROOMS = _read_rooms(_station_setting("VOICE_STATION_ROOMS"))
try:
    _overrides = json.loads(_station_setting("VOICE_STATION_ROOM_OVERRIDES") or "{}")
    if isinstance(_overrides, dict):
        for _device_id, _room in _overrides.items():
            if _room is None:
                STATION_ROOMS.pop(_device_id, None)
            elif isinstance(_room, str) and _room.strip():
                STATION_ROOMS[_device_id] = _room.strip()
except ValueError:
    pass
DISCOVER_TIMEOUT = float(_get("STATION_DISCOVER_TIMEOUT", "4"))
# Человеческие имена колонок: "device_id:имя, device_id:имя". Используются в
# выводе `--devices` и как алиасы для `--device кухня`.
STATION_NAMES = {}
for _pair in f'{_get("STATION_NAMES")},{_station_setting("VOICE_STATION_NAMES")}'.split(","):
    if ":" in _pair:
        _d, _n = (x.strip() for x in _pair.split(":", 1))
        if _d and _n:
            STATION_NAMES[_d] = _n
UA = "Mozilla/5.0 (assistant-skill)"

# К Яндексу и к локальной Станции ходим НАПРЯМУЮ, без прокси из окружения:
# прокси ломает RU-egress и не умеет туннелировать LAN-адрес колонки.
_S = requests.Session()
_S.trust_env = False  # игнорировать HTTP(S)_PROXY/NO_PROXY/netrc из env

# кэш станций и glagol-токенов, раздельно по цели (device_id или "" = закреплённая)
_cache = {"stations": {}, "tokens": {}}   # tokens[device_id] = {"token":..,"ts":..}
_cache_lock = threading.Lock()
_GLAGOL_TTL = 3600.0  # glagol-токен живёт долго; перезапрашиваем раз в час


# ── mDNS-обнаружение станции ──────────────────────────────────

def _discover_all(timeout=DISCOVER_TIMEOUT, stop_on=None):
    """Собрать станции из LAN за окно timeout. -> {device_id: {...}}.
    stop_on: device_id, при появлении которого выходим раньше."""
    try:
        from zeroconf import Zeroconf, ServiceBrowser
    except ImportError:
        return {}

    found = {}

    class _Listener:
        def add_service(self, zc, type_, name):
            info = zc.get_service_info(type_, name, timeout=2000)
            if not info:
                return
            props = {
                (k.decode() if isinstance(k, bytes) else k):
                (v.decode() if isinstance(v, bytes) else v)
                for k, v in (info.properties or {}).items()
            }
            device_id = props.get("deviceId")
            platform = props.get("platform")
            addrs = info.parsed_addresses() if hasattr(info, "parsed_addresses") else []
            host = addrs[0] if addrs else None
            if not (device_id and host):
                return
            found[device_id] = {
                "host": host, "port": info.port, "device_id": device_id,
                "platform": platform, "name": name,
            }

        def update_service(self, *a):
            pass

        def remove_service(self, *a):
            pass

    zc = Zeroconf()
    try:
        ServiceBrowser(zc, "_yandexio._tcp.local.", _Listener())
        deadline = time.time() + timeout
        while time.time() < deadline:
            if stop_on and stop_on in found:
                break
            time.sleep(0.2)
    finally:
        zc.close()
    return found


def _discover_station(timeout=DISCOVER_TIMEOUT):
    """Выбрать станцию для ответа. STATION_ID (device_id или mDNS-имя) -> она;
    пусто -> первая найденная. -> {host, port, device_id, platform, name} | None."""
    found = _discover_all(timeout, stop_on=(STATION_ID or None))
    if not found:
        return None
    if STATION_ID:
        st = found.get(STATION_ID)
        if st:
            return st
        for st in found.values():
            if STATION_ID in (st.get("name") or ""):
                return st
        return None
    return next(iter(found.values()))


# ── glagol-токен из облака ────────────────────────────────────

def _glagol_token(device_id, platform):
    now = time.time()
    with _cache_lock:
        ent = _cache["tokens"].get(device_id)
        if ent and (now - ent["ts"]) < _GLAGOL_TTL:
            return ent["token"]
    try:
        r = _S.get(
            "https://quasar.yandex.net/glagol/token",
            params={"device_id": device_id, "platform": platform},
            headers={"Authorization": f"Oauth {YANDEX_TOKEN}", "User-Agent": UA},
            timeout=10,
        )
        data = r.json()
    except Exception:
        return None
    token = data.get("token") if isinstance(data, dict) else None
    if token:
        with _cache_lock:
            _cache["tokens"][device_id] = {"token": token, "ts": now}
    return token


# ── воспроизведение TTS по локальному wss ─────────────────────

def _local_say(station, glagol_token, text):
    try:
        import websocket  # websocket-client
    except ImportError:
        return False

    url = f"wss://{station['host']}:{station['port']}"
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE

    # сценарий «повтори дословно» -> станция произносит текст без префикса
    msg = {
        "conversationToken": glagol_token,
        "id": str(uuid.uuid4()),
        "sentTime": int(time.time() * 1000),
        "payload": {
            "command": "serverAction",
            "serverActionEventPayload": {
                "type": "server_action",
                "name": "update_form",
                "payload": {
                    "form_update": {
                        "name": "personal_assistant.scenarios.repeat_after_me",
                        "slots": [
                            {"type": "string", "name": "request", "value": text}
                        ],
                    },
                    "resubmit": True,
                },
            },
        },
    }
    try:
        with _no_proxy_env():
            ws = websocket.create_connection(
                url, sslopt={"cert_reqs": ssl.CERT_NONE, "check_hostname": False},
                timeout=10,
            )
        try:
            ws.send(json.dumps(msg))
            # приём кадра — best-effort: команда уже отправлена, TTS триггернётся
            try:
                ws.settimeout(3)
                ws.recv()
            except Exception:
                pass
        finally:
            ws.close()
        return True
    except Exception:
        return False


# ── публичный интерфейс ───────────────────────────────────────

def _discover_by_id(device_id, timeout=DISCOVER_TIMEOUT):
    """Найти только станцию с заданным Quasar device_id."""
    return _discover_all(timeout, stop_on=device_id).get(device_id)


def _resolve_station(device_id, force=False):
    """Станция для ответа с кэшем по цели. device_id -> конкретная, иначе закреплённая."""
    key = device_id or ""
    if not force:
        with _cache_lock:
            st = _cache["stations"].get(key)
        if st:
            return st
    st = _discover_by_id(device_id) if device_id else _discover_station()
    if st:
        with _cache_lock:
            _cache["stations"][key] = st
    return st


def notify_station(text, device_id=None):
    """Проговорить text на Станции. device_id -> конкретная колонка (Quasar id),
    иначе закреплённая STATION_ID / первая. -> bool. Ошибки не пробрасываются."""
    if not text or not YANDEX_TOKEN:
        return False

    station = _resolve_station(device_id)
    if station is None:
        return False
    token = _glagol_token(station["device_id"], station.get("platform"))
    if token and _local_say(station, token, text):
        return True

    # станция могла сменить IP -> обновить кэш этой цели и попробовать ещё раз
    station = _resolve_station(device_id, force=True)
    if station is None:
        return False
    token = _glagol_token(station["device_id"], station.get("platform"))
    return bool(token and _local_say(station, token, text))


def _npm_runtime():
    runtime = os.environ.get("HUMAN4AI_VOICE_ENV_FILE") or STATION_PROFILE.get("HUMAN4AI_VOICE_ENV_FILE")
    if not runtime or HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN:
        return None
    config = Path(runtime)
    if not config.is_absolute() or config.name != ".env":
        return None
    settings = _read_private_settings(config, {"HUMAN4AI_VOICE_NPM_PORT"})
    port = settings.get("HUMAN4AI_VOICE_NPM_PORT", "")
    if not port.isascii() or not port.isdigit() or not 1 <= int(port) <= 65535:
        return None
    npm_runtime = config.parent / "npm-runtime"
    try:
        binary = Path((npm_runtime / "current").read_text(encoding="utf-8").strip()).resolve(strict=True)
        binary.relative_to(npm_runtime.resolve())
        if binary.name != "bin.js" or not os.access(binary, os.X_OK):
            return None
    except (ValueError, OSError):
        return None
    return binary, config.parent, port


def _mcp_call(name, arguments):
    local = _npm_runtime()
    if local:
        binary, state, port = local
        response = subprocess.run(
            [str(binary), "--call-tool", name], input=json.dumps(arguments),
            capture_output=True, text=True, timeout=45, check=True,
            env={**os.environ, "HUMAN4AI_HOME": str(state), "HUMAN4AI_PORT": port},
        )
        result = json.loads(response.stdout)["result"]
        if result.get("isError"):
            raise ValueError("Human4AI не выполнил команду")
        return result["structuredContent"]

    response = _S.post(
        _mcp_endpoint(),
        headers={"Authorization": f"Bearer {HUMAN4AI_MCP_TOKEN}"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
              "params": {"name": name, "arguments": arguments}},
        timeout=35,
        allow_redirects=False,
    )
    response.raise_for_status()
    result = response.json()["result"]
    if result.get("isError"):
        raise ValueError("Human4AI не выполнил команду")
    return result["structuredContent"]


def notify_human4ai(text, station=None, command="alice-say", also_telegram=None):
    if not text or not (HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN or _npm_runtime()):
        return False
    args = {"text": text}
    thread_id = os.environ.get("HUMAN4AI_THREAD_ID", "").strip()
    if thread_id:
        args["thread_id"] = thread_id
    if _get("HUMAN4AI_ALSO_TELEGRAM") in ("0", "1"):
        args["also_telegram"] = _get("HUMAN4AI_ALSO_TELEGRAM") == "1"
    if also_telegram is not None:
        args["also_telegram"] = also_telegram
    if station:
        args["station"] = station
    try:
        if use_mcp() or _npm_runtime():
            return _mcp_call(command.replace("-", "_"), args).get("ok") is True
        if command != "voice-say":
            args["provider"] = command.split("-")[0]
        response = _S.post(
            f"{HUMAN4AI_URL}/api/voice/say",
            headers={"x-token": HUMAN4AI_TOKEN},
            json=args,
            timeout=35,
            allow_redirects=False,
        )
        response.raise_for_status()
        return response.json().get("ok") is True
    except (requests.RequestException, subprocess.SubprocessError, AttributeError, KeyError, TypeError, ValueError):
        return False


def iot_devices():
    """Список устройств из облака Quasar. -> json | None."""
    if not YANDEX_TOKEN:
        return None
    try:
        r = _S.get(
            "https://iot.quasar.yandex.ru/m/user/devices",
            headers={"Authorization": f"Oauth {YANDEX_TOKEN}", "User-Agent": UA},
            timeout=10,
        )
        return r.json()
    except Exception:
        return None


def _find_speakers(node, out):
    """Рекурсивно собрать устройства с quasar_info (колонки/станции)."""
    if isinstance(node, dict):
        qi = node.get("quasar_info")
        if isinstance(qi, dict) and qi.get("device_id"):
            out.append({
                "name": node.get("name"),
                "type": node.get("type"),
                "id": node.get("id"),
                "device_id": qi.get("device_id"),
                "platform": qi.get("platform"),
            })
        for v in node.values():
            _find_speakers(v, out)
    elif isinstance(node, list):
        for v in node:
            _find_speakers(v, out)


def list_stations(timeout=DISCOVER_TIMEOUT):
    """Пронумерованный список колонок: облако (quasar_info) + локальный mDNS.

    Облачный список часто пуст (токен со скоупом только на glagol -> 401 на
    iot.quasar.yandex.ru), поэтому настроенные STATION_NAMES показываются даже
    без доступа к облаку и LAN. Порядок детерминирован (display-имя, device_id):
    номера не «переезжают» между запусками, пока набор колонок тот же.
    Найденные LAN-станции кладём в кэш _resolve_station — чтобы после выбора по
    номеру не сканировать сеть второй раз.
    """
    by_id = {
        device_id: {
            "device_id": device_id,
            "name": None,
            "platform": None,
            "source": "config",
        }
        for device_id in dict.fromkeys([*STATION_NAMES, *STATION_ROOMS, STATION_DEFAULT])
        if device_id
    }
    data = iot_devices()
    if data:
        cloud = []
        _find_speakers(data, cloud)
        for s in cloud:
            by_id[s["device_id"]] = {"device_id": s["device_id"], "name": s.get("name"),
                                     "platform": s.get("platform"), "source": "cloud"}
    for dev_id, st in _discover_all(timeout).items():
        with _cache_lock:
            _cache["stations"][dev_id] = st
        ent = by_id.setdefault(dev_id, {"device_id": dev_id, "source": "lan"})
        ent.setdefault("name", None)
        ent["platform"] = ent.get("platform") or st.get("platform")
        ent["host"] = st.get("host")
        ent["port"] = st.get("port")
        if ent["source"] == "cloud":
            ent["source"] = "cloud+lan"
        elif ent["source"] == "config":
            ent["source"] = "config+lan"

    out = []
    for ent in by_id.values():
        ent["label"] = STATION_NAMES.get(ent["device_id"]) or ent.get("name") \
            or ent.get("platform") or ent["device_id"]
        ent["room"] = STATION_ROOMS.get(ent["device_id"])
        out.append(ent)
    out.sort(key=lambda s: (s["label"].lower(), s["device_id"]))
    return out


def remote_stations():
    """Список маршрута human4ai; источник и доступность колонки API не раскрывает."""
    if not (HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN or _npm_runtime()):
        raise SystemExit("Для списка human4ai нужен HUMAN4AI_TOKEN или HUMAN4AI_MCP_TOKEN")
    try:
        if use_mcp() or _npm_runtime():
            status = _mcp_call("queue_status", {})
            stations = status.get("station_details")
            if stations is None:
                labels = status["stations"]
                if not isinstance(labels, list) or any(not isinstance(label, str) or not label.strip() for label in labels):
                    raise ValueError("некорректный список")
                return [{"label": label.strip()} for label in labels]
        else:
            response = _S.get(f"{HUMAN4AI_URL}/api/voice/stations",
                              headers={"x-token": HUMAN4AI_TOKEN}, timeout=30, allow_redirects=False)
            response.raise_for_status()
            stations = response.json()["stations"]
        if not isinstance(stations, list) or any(
            not isinstance(s, dict) or not isinstance(s.get("deviceId"), str)
            or not s["deviceId"] or not isinstance(s.get("label"), str)
            for s in stations
        ):
            raise ValueError("некорректный список")
        if len({s["deviceId"] for s in stations}) != len(stations):
            raise ValueError("повторяющиеся deviceId")
        return stations
    except Exception as exc:
        raise SystemExit(f"Не удалось получить список станций human4ai: {type(exc).__name__}")


def resolve_device_arg(arg, timeout=DISCOVER_TIMEOUT):
    arg = (arg or "").strip()
    if not arg:
        return None

    if not arg.isdigit() and (arg in STATION_NAMES or arg in STATION_ROOMS or arg == STATION_DEFAULT):
        return arg

    has_remote = HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN
    stations = None
    if has_remote:
        try:
            stations = remote_stations()
        except SystemExit:
            if arg.isdigit():
                raise

    local = None
    if stations is None:
        local = list_stations(timeout)
        stations = [{"deviceId": s["device_id"], "label": s["label"]} for s in local]

    if arg.isdigit():
        idx = int(arg)
        if 1 <= idx <= len(stations):
            station = stations[idx - 1]
            if station.get("deviceId"):
                return station["deviceId"]
            label = station["label"].strip()
            if not label or label.isdigit() or sum(s["label"].strip().casefold() == label.casefold() for s in stations) != 1:
                raise SystemExit("Имя неоднозначно; для выбора нужен HUMAN4AI_TOKEN и device_id")
            return label
        raise SystemExit(f"Нет колонки с номером {idx} (всего {len(stations)}). Список: alice-say --devices-online")

    low = arg.casefold()
    if any(s.get("deviceId") == arg for s in stations):
        return arg
    matches = [s for s in stations if s["label"].strip().casefold() == low]
    if len(matches) > 1:
        raise SystemExit("Имя неоднозначно; укажите device_id из alice-say --devices-online")
    if matches:
        return matches[0].get("deviceId") or matches[0]["label"]

    # Имена из локального списка тоже имеют приоритет над названиями комнат.
    if local is None:
        local = list_stations(timeout)
    if any(s["device_id"] == arg for s in local):
        return arg
    local_names = {device_id for device_id, label in STATION_NAMES.items() if low == label.casefold()}
    local_names.update(s["device_id"] for s in local if s["label"].strip().casefold() == low)
    if len(local_names) > 1:
        raise SystemExit("Имя неоднозначно; укажите device_id")
    if local_names:
        return next(iter(local_names))

    rooms = {s["deviceId"]: s["room"] for s in stations
             if s.get("deviceId") and isinstance(s.get("room"), str)}
    rooms.update(STATION_ROOMS)
    room_ids = {device_id for device_id, room in rooms.items() if room.strip().casefold() == low}
    if len(room_ids) == 1:
        return next(iter(room_ids))
    if room_ids:
        raise SystemExit("Название комнаты неоднозначно; укажите имя колонки или device_id: "
                         + ", ".join(sorted(room_ids)))
    raise SystemExit("Колонка не найдена; укажите device_id из списка alice-say --devices-online")


def say_with_target(phrase, device=None):
    selector = device or _get("HUMAN4AI_STATION").strip()
    target = resolve_device_arg(selector) if selector else STATION_DEFAULT or None
    if (HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN) and (not selector or _get("HUMAN4AI_ALSO_TELEGRAM") == "1"):
        return notify_human4ai(phrase, station=target)
    if selector and use_mcp() and target not in STATION_NAMES and target not in STATION_ROOMS:
        local_ids = {station["device_id"] for station in list_stations()} if YANDEX_TOKEN else set()
        if target not in local_ids:
            return notify_human4ai(phrase, station=target)
    ok = notify_station(phrase, device_id=target)
    if not ok:
        ok = notify_human4ai(phrase, station=target)
    return ok


if __name__ == "__main__":
    import sys
    command = os.environ.get("HUMAN4AI_SAY_COMMAND", "alice-say")
    if command not in {"alice-say", "salute-say", "voice-say"}:
        command = "alice-say"
    remote = bool(HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN or _npm_runtime())
    provider = command.split("-")[0]
    if sys.argv[1:] in (["--help"], ["-h"]):
        print(f'{command} [--device <номер|имя|комната|device_id>] [--also-telegram | --no-telegram] "текст"')
        print(f"{command} --devices-online | --devices")
        sys.exit(0)
    if sys.argv[1:] == ["--devices-online"] or (sys.argv[1:] == ["--devices"] and (remote or command != "alice-say")):
        if remote:
            rows = remote_stations()
            rows = [row for row in rows if provider == "voice" or row.get("provider", "alice") == provider]
        elif provider != "salute":
            rows = [
                {"deviceId": station["device_id"], "label": station["label"], "room": station.get("room")}
                for station in list_stations()
            ]
        else:
            raise SystemExit("Для Салюта требуется настроенное подключение Human4AI")
        rooms = {}
        for index, station in enumerate(rows, 1):
            room = station.get("room") or "Без комнаты"
            rooms.setdefault(room, []).append((index, station))
        for room in sorted(rooms, key=str.casefold):
            print(room)
            for index, station in rooms[room]:
                label = "Салют" if station.get("provider") == "salute" else "Алиса"
                preferred = "✓ " if station.get("preferred") else ""
                device_id = station.get("deviceId", "")
                print(f"  {index}) {preferred}{station['label']} · {label} {device_id}")
        sys.exit(0)
    if sys.argv[1:] == ["--devices"]:
        if not YANDEX_TOKEN:
            print("YANDEX_TOKEN пуст — заполни config.")
            sys.exit(1)
        stations = list_stations(timeout=6)
        print(f"=== Колонки ({len(stations)}) ===")
        for i, s in enumerate(stations, 1):
            where = f"@ {s['host']}:{s['port']}" if s.get("host") else "(не в LAN)"
            number = f"{i}) " if not (HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN) else ""
            room = f" · комната {s['room']}" if s.get("room") else ""
            print(f"  {number}{s['label']:24} device_id={s['device_id']}{room} "
                  f"platform={s.get('platform')} {where} [{s['source']}]")
        if not stations:
            print("  (колонок не найдено: нет в LAN и облако недоступно)")
        else:
            print('\n  выбор по номеру: alice-say --devices-online' if (HUMAN4AI_TOKEN or HUMAN4AI_MCP_TOKEN)
                  else '\n  выбор по номеру: alice-say --device 1 "текст"')
        sys.exit(0)

    # alice-say [--device <номер|device_id|имя>] "текст"
    args = sys.argv[1:]
    device = None
    also_telegram = None
    rest = []
    i = 0
    while i < len(args):
        a = args[i]
        if a in ("--device", "-d"):
            if i + 1 >= len(args) or not args[i + 1].strip() or args[i + 1].startswith("-"):
                raise SystemExit("Укажите колонку после --device")
            device = args[i + 1]
            i += 2
            continue
        if a.startswith("--device="):
            device = a.split("=", 1)[1]
            if not device.strip():
                raise SystemExit("Укажите колонку после --device")
            i += 1
            continue
        if a in ("--also-telegram", "--no-telegram"):
            also_telegram = a == "--also-telegram"
            i += 1
            continue
        if a == "--":
            rest.extend(args[i + 1:])
            break
        if a.startswith("-") and not any(ch.isspace() for ch in a):
            raise SystemExit(f"Неизвестный параметр: {a}")
        rest.append(a)
        i += 1

    phrase = rest[0] if rest else "проверка связи"
    selector = device or _get("HUMAN4AI_STATION").strip() or None
    if remote:
        ok = notify_human4ai(phrase, selector, command, also_telegram)
    elif command == "salute-say":
        raise SystemExit("Для Салюта требуется настроенное подключение Human4AI")
    else:
        ok = say_with_target(phrase, selector)
    print("notify_station:", ok)
    sys.exit(0 if ok else 1)
