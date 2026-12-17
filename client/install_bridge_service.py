#!/usr/bin/env python3
"""Install the current voice client as a macOS or Linux system service."""

import argparse
import os
import plistlib
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from uuid import uuid4

from bridge_config import CONFIG_KEYS, parse_env, require_endpoint, serialize_env

ROOT = Path(__file__).resolve().parent.parent
SERVICE = "human4ai-voice-bridge"
LABEL = "space.paulislava.human4ai-voice-bridge"
RUNTIME = Path("/opt/human4ai-voice-bridge")
RUNTIME_FILES = (
    "config.js", "bridge/protocol.js",
    "voice/client.js", "voice/glagol.js", "voice/stations.js",
    "salute/local.js", "salute/cloud.js", "salute/discovery.js", "salute/http.js",
)


def read_bridge_config(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError("Укажите обычный файл настроек голосового моста")
    if stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("Ограничьте права файла настроек голосового моста до 0600")
    values = parse_env(path.read_text(encoding="utf-8"))
    config = {key: values[key] for key in CONFIG_KEYS if values.get(key)}
    required = ("HUMAN4AI_URL", "HUMAN4AI_VOICE_CLIENT_TOKEN", "HUMAN4AI_CLIENT_ID")
    if "alice" in config.get("VOICE_PROVIDERS", "alice").split(","):
        required += ("VOICE_YANDEX_TOKEN",)
    missing = [key for key in required if key not in config]
    if missing:
        raise ValueError("В конфигурации моста отсутствуют: " + ", ".join(missing))
    config["HUMAN4AI_URL"] = require_endpoint(config["HUMAN4AI_URL"])
    return config


def build_runtime(stage, node, npm, config):
    build = stage / "build"
    release = stage / "release"
    build.mkdir()
    release.mkdir()
    for name in ("package.json", "package-lock.json", "tsconfig.json"):
        shutil.copy2(ROOT / name, build / name)
    shutil.copytree(ROOT / "src", build / "src")
    environment = {**os.environ, "PATH": f"{Path(node).parent}{os.pathsep}{os.environ['PATH']}"}
    subprocess.run([npm, "ci", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund"],
                   cwd=build, env=environment, check=True)
    subprocess.run([node, "node_modules/typescript/bin/tsc"], cwd=build, env=environment, check=True)

    for name in RUNTIME_FILES:
        target = release / "dist" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(build / "dist" / name, target)
    shutil.copy2(ROOT / "client/runtime-package.json", release / "package.json")
    subprocess.run([npm, "install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
                   cwd=release, env=environment, check=True)

    subprocess.run([node, "-e", "require('./dist/voice/client')"], cwd=release, env=environment, check=True)
    if "alice" in config.get("VOICE_PROVIDERS", "alice").split(",") and "VOICE_STATIONS" not in config:
        discovered = subprocess.run([node, str(ROOT / "scripts/find-stations.mjs"), "--env"],
                                    capture_output=True, text=True, timeout=20)
        stations = parse_env(discovered.stdout) if discovered.returncode == 0 else {}
        if stations.get("VOICE_STATIONS"):
            config["VOICE_STATIONS"] = stations["VOICE_STATIONS"]
            if stations.get("VOICE_STATION"):
                config.setdefault("VOICE_STATION", stations["VOICE_STATION"])
        else:
            print("Колонки пока не найдены. Для озвучки добавьте VOICE_STATIONS в настройки моста.", file=sys.stderr)
    env_path = release / ".env"
    with os.fdopen(os.open(env_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as handle:
        handle.write(serialize_env(config))
    return release


def service_spec(platform_name, node, release, uid=None):
    entry = release / "dist/voice/client.js"
    if platform_name == "darwin":
        if uid == 0:
            raise ValueError("Для launchd укажите непривилегированного пользователя")
        return Path(f"/Library/LaunchDaemons/{LABEL}.plist"), plistlib.dumps({
            "Label": LABEL,
            "ProgramArguments": [node, str(entry)],
            "UserName": pwd.getpwuid(uid).pw_name,
            "WorkingDirectory": str(release),
            "EnvironmentVariables": {
                "NODE_ENV": "production", "DOTENV_CONFIG_PATH": str(release / ".env"),
                "DOTENV_CONFIG_QUIET": "true",
            },
            "KeepAlive": True,
            "RunAtLoad": True,
            "ThrottleInterval": 5,
        })
    if not re.fullmatch(r"/[a-zA-Z0-9_./+-]+", node):
        raise ValueError("Системный путь к node содержит неподдерживаемые символы")
    unit = f"""[Unit]
Description=Human4AI outbound voice bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
NoNewPrivileges=yes
WorkingDirectory={release}
Environment=NODE_ENV=production DOTENV_CONFIG_QUIET=true
EnvironmentFile={release}/.env
ExecStart={node} {entry}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
"""
    return Path(f"/etc/systemd/system/{SERVICE}.service"), unit.encode()


class Services:
    def __init__(self, platform_name):
        self.platform = platform_name
        sudo = shutil.which("sudo") if os.geteuid() else None
        if os.geteuid() and sudo is None:
            raise ValueError("Для установки системной службы нужен sudo")
        self.prefix = [sudo] if sudo else []
        self.command = shutil.which("launchctl" if self.platform == "darwin" else "systemctl")
        if not self.command:
            raise ValueError("Не найден менеджер системных служб")

    def run(self, *arguments, check=True, quiet=False, capture=False):
        return subprocess.run(
            [*self.prefix, *map(str, arguments)], check=check,
            stdout=subprocess.PIPE if capture else subprocess.DEVNULL if quiet else None,
            stderr=subprocess.DEVNULL if quiet or capture else None, text=capture,
        )

    def stop(self):
        if self.platform == "darwin":
            self.run(self.command, "bootout", f"system/{LABEL}", check=False, quiet=True)
        else:
            self.run(self.command, "stop", f"{SERVICE}.service", check=False, quiet=True)

    def start(self, unit):
        if self.platform == "darwin":
            self.run(self.command, "enable", f"system/{LABEL}")
            self.run(self.command, "bootstrap", "system", unit)
        else:
            self.run(self.command, "daemon-reload")
            self.run(self.command, "enable", "--now", unit.name)

    def active(self):
        if self.platform == "darwin":
            status = self.run(self.command, "print", f"system/{LABEL}", check=False, capture=True)
            return status.returncode == 0 and bool(re.search(r"^\s*state = running$", status.stdout, re.MULTILINE))
        return self.run(self.command, "is-active", "--quiet", f"{SERVICE}.service", check=False, quiet=True).returncode == 0

    def remove(self, unit):
        self.stop()
        if self.platform == "linux":
            self.run(self.command, "disable", unit.name, check=False, quiet=True)
        self.run("/bin/rm", "-f", unit, check=False)
        if self.platform == "linux":
            self.run(self.command, "daemon-reload", check=False)


def install_runtime(services, stage, staged_release, node, uid):
    release = RUNTIME / "releases" / uuid4().hex
    unit, definition = service_spec(services.platform, node, release, uid)
    proposed = stage / unit.name
    proposed.write_bytes(definition)
    prior = None
    if unit.exists():
        prior = stage / "previous-unit"
        prior.write_bytes(unit.read_bytes())

    services.run("/usr/bin/install", "-d", "-o", "root", "-m", "0755", release)
    # Copy as root. The staged files belong to the installer, while the service
    # cannot modify its executable or bundled dependencies.
    try:
        services.run("/bin/cp", "-R", staged_release / "dist", staged_release / "node_modules", release)
        owner = pwd.getpwuid(uid).pw_name if services.platform == "darwin" else "root"
        services.run("/usr/bin/install", "-o", owner, "-m", "0600", staged_release / ".env", release / ".env")
    except (OSError, subprocess.SubprocessError):
        services.run("/bin/rm", "-rf", release, check=False)
        raise
    services.stop()
    try:
        services.run("/usr/bin/install", "-o", "root", "-m", "0644", proposed, unit)
        services.start(unit)
        deadline = time.monotonic() + 10
        while not services.active():
            if time.monotonic() >= deadline:
                raise ValueError("Системная служба голосового моста не перешла в активное состояние")
            time.sleep(0.25)
    except (OSError, ValueError, subprocess.SubprocessError):
        services.remove(unit)
        if prior is not None:
            services.run("/usr/bin/install", "-o", "root", "-m", "0644", prior, unit)
            services.start(unit)
        services.run("/bin/rm", "-rf", release, check=False)
        raise
    return unit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="Закрытый .env голосового моста")
    parser.add_argument("--dry-run", action="store_true", help="Проверить настройки без установки")
    parser.add_argument("--platform", choices=("darwin", "linux"), help="Выбрать ОС для проверки плана")
    args = parser.parse_args()
    platform_name = "darwin" if sys.platform == "darwin" else "linux" if sys.platform.startswith("linux") else None
    if args.platform and not args.dry_run:
        parser.error("--platform допускается только с --dry-run")
    platform_name = args.platform or platform_name
    if platform_name is None:
        parser.error("Для Windows используйте client/install-windows.ps1")
    try:
        config = read_bridge_config(args.config)
        login = os.environ.get("SUDO_USER")
        uid = pwd.getpwnam(login).pw_uid if os.geteuid() == 0 and login else os.getuid()
        if args.dry_run:
            manager = "launchd" if platform_name == "darwin" else "systemd"
            print(f"Голосовой мост: системная служба {manager}, сервер {config['HUMAN4AI_URL']}")
            return 0
        node, npm = shutil.which("node"), shutil.which("npm")
        if not node or not npm:
            raise ValueError("Установите Node.js 22 или новее с npm")
        version = subprocess.check_output([node, "-p", "process.versions.node.split('.')[0]"], text=True)
        if int(version.strip()) < 22:
            raise ValueError("Установите Node.js 22 или новее")
        if platform_name == "linux":
            node = str(Path(node).resolve())
            if not node.startswith(("/usr/bin/", "/usr/local/bin/", "/opt/")):
                raise ValueError("Для системной службы Linux установите Node.js вне домашнего каталога")
        service_spec(platform_name, node, RUNTIME / "releases" / "preflight", uid)
        services = Services(platform_name)
        with tempfile.TemporaryDirectory(prefix="human4ai-bridge-") as stage:
            stage = Path(stage)
            runtime = build_runtime(stage, node, npm, config)
            unit = install_runtime(services, stage, runtime, node, uid)
        print(f"Голосовой мост запущен как системная служба {unit.name}")
        return 0
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"Голосовой мост: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
