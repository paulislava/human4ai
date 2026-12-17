#!/usr/bin/env python3
"""Register a bridge and write only the credentials needed on the bridge host."""

import argparse
import ipaddress
import os
import re
import secrets
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

TOKEN_NAME = "VOICE_CLIENT_TOKENS"
CONFIG_KEYS = (
    "HUMAN4AI_URL", "HUMAN4AI_VOICE_CLIENT_TOKEN", "HUMAN4AI_CLIENT_ID",
    "VOICE_YANDEX_TOKEN", "VOICE_PROVIDERS", "VOICE_STATION", "VOICE_STATION_NAMES", "VOICE_STATION_ROOMS", "VOICE_STATIONS",
)


def require_endpoint(value):
    try:
        endpoint = urlsplit(value)
        port = endpoint.port
    except ValueError:
        raise ValueError("Укажите корректный адрес Human4AI") from None
    if (
        endpoint.scheme not in ("http", "https") or not endpoint.hostname
        or endpoint.username is not None or endpoint.password is not None
        or endpoint.path not in ("", "/") or endpoint.query or endpoint.fragment
        or re.search(r"[\s\\]", value) or port == 0
    ):
        raise ValueError("Укажите адрес Human4AI без пути, параметров и учётных данных")
    if endpoint.scheme == "http":
        try:
            loopback = ipaddress.ip_address(endpoint.hostname).is_loopback
        except ValueError:
            loopback = endpoint.hostname == "localhost"
        if not loopback:
            raise ValueError("Внешний сервер голосового моста требует HTTPS")
    return value.rstrip("/")


def parse_env(text):
    values = {}
    for line in text.splitlines():
        match = re.match(r"\s*(?:export\s+)?([A-Z_][A-Z_0-9]*)\s*=\s*(.*)", line)
        if not match:
            continue
        value = match[2].strip()
        if value[:1] in ("'", '"') and value.endswith(value[0]):
            value = value[1:-1]
        else:
            value = value.split("#", 1)[0].strip()
        values[match[1]] = value
    return values


def atomic_write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".human4ai-bridge-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def serialize_env(values):
    # Экранируем символ комментария внутри JSON для dotenv и Windows.
    values = {
        key: value.replace("#", r"\u0023") if key == "VOICE_STATION_ROOMS" else value
        for key, value in values.items()
    }
    for value in values.values():
        if "\n" in value or "\r" in value or "#" in value or value.startswith(("'", '"')):
            raise ValueError("В конфигурации голосового моста есть неподдерживаемое значение")
    return "".join(f"{key}={value}\n" for key, value in values.items())


@contextmanager
def registration_lock(server):
    # The lock lives next to the server configuration, even when bridge
    # configurations for different hosts have different output paths.
    # A separate byte-range lock on the server directory would not be
    # portable. Keep an empty lock beside the server .env instead.
    path = server.parent / ".human4ai-bridge.lock"
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    try:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def prepare(server, output, endpoint, name, same_host=False):
    if server.resolve() == output.resolve():
        raise ValueError("Файлы конфигурации сервера и голосового моста должны отличаться")
    endpoint = require_endpoint(endpoint)

    with registration_lock(server):
        if name is None:
            existing = parse_env(output.read_text(encoding="utf-8")) if output.is_file() else {}
            name = existing.get("HUMAN4AI_CLIENT_ID") or "voice-" + secrets.token_hex(8)
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}", name):
            raise ValueError("Некорректный идентификатор голосового моста")
        original = server.read_text(encoding="utf-8")
        values = parse_env(original)
        yandex = values.get("VOICE_YANDEX_TOKEN")
        selected = values.get("VOICE_PROVIDERS", "alice").split(",")
        salute_enabled = "salute" in selected
        if "alice" in selected and not yandex:
            raise ValueError("Для голосового моста нужен сохранённый токен Яндекса")

        entries = [entry.strip() for entry in values.get(TOKEN_NAME, "").split(",") if entry.strip()]
        matches = [pair[0].strip() for entry in entries
                   if len(pair := entry.split(":", 1)) == 2 and pair[1].strip() == name]
        if len(matches) > 1:
            raise ValueError("Идентификатор голосового моста неоднозначен в конфигурации сервера")

        token = matches[0] if matches else secrets.token_hex(24)
        if not re.fullmatch(r"[A-Za-z0-9._~+/=-]{16,}", token):
            raise ValueError("Токен голосового моста в конфигурации сервера некорректен")
        config = {
            "HUMAN4AI_URL": endpoint,
            "HUMAN4AI_VOICE_CLIENT_TOKEN": token,
            "HUMAN4AI_CLIENT_ID": name,
        }
        if yandex and "alice" in selected:
            config["VOICE_YANDEX_TOKEN"] = yandex
        if "VOICE_PROVIDERS" in values:
            config["VOICE_PROVIDERS"] = values["VOICE_PROVIDERS"]
        for key in ("VOICE_STATION", "VOICE_STATION_NAMES", "VOICE_STATION_ROOMS", "VOICE_STATIONS"):
            if values.get(key) and (key != "VOICE_STATIONS" or same_host):
                config[key] = values[key]
        encoded = serialize_env(config)
        updated = original
        if not matches:
            entries.append(f"{token}:{name}")
            registration = f"{TOKEN_NAME}={','.join(entries)}"
            matcher = re.compile(rf"^[ \t]*(?:export\s+)?{TOKEN_NAME}\s*=.*$", flags=re.MULTILINE)
            if matcher.search(original):
                updated = matcher.sub(lambda _: registration, original)
            else:
                updated = f"{original.rstrip(chr(10))}\n{registration}\n"
        if salute_enabled and not values.get("SALUTE_BRIDGE_CLIENT_ID"):
            updated = re.sub(r"(?m)^\s*SALUTE_BRIDGE_CLIENT_ID\s*=.*\n?", "", updated)
            updated = updated.rstrip("\n") + f"\nSALUTE_BRIDGE_CLIENT_ID={name}\n"
        if updated != original:
            atomic_write(server, updated)
        atomic_write(output, encoded)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server-env", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--server-url", required=True)
    parser.add_argument("--client-id")
    parser.add_argument("--same-host", action="store_true", help="Сохранить локальные адреса колонок")
    args = parser.parse_args()
    try:
        prepare(args.server_env, args.output, args.server_url, args.client_id, args.same_host)
    except (ValueError, OSError) as error:
        print(f"Подготовка голосового моста: {error}", file=sys.stderr)
        return 1
    print("Закрытая конфигурация голосового моста подготовлена")
    return 0


if __name__ == "__main__":
    sys.exit(main())
