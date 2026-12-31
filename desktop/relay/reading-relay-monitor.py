#!/usr/bin/env python3
"""Lightweight watchdog for the reading share relay.

Runs once per minute from a systemd timer. It checks the local relay health
endpoint, system memory/disk headroom, the relay process memory, the SQLite data
footprint against `maxTotalBytes`, and the journal footprint against the
configured journald cap. Alert transitions (and periodic repeats while still
firing) are written to the systemd journal with syslog priorities and appended to
status.json for external polling. If RELAY_ALERT_WEBHOOK_URL is configured in
/etc/reading-relay/monitor.env, transitions are also POSTed as JSON.

No third-party modules are required. The script always exits 0 after recording
metrics; only an unexpected crash fails the oneshot unit.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import syslog
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

CONFIG_PATH = Path(os.environ.get("RELAY_MONITOR_CONFIG", "/etc/reading-relay/config.json"))
DATA_DIR = Path(os.environ.get("RELAY_MONITOR_DATA_DIR", "/var/lib/reading-relay"))
STATE_DIR = Path(os.environ.get("RELAY_MONITOR_STATE_DIR", "/var/lib/reading-relay-monitor"))
JOURNAL_ROOTS = (Path("/var/log/journal"), Path("/run/log/journal"))
JOURNAL_LIMIT_BYTES = int(os.environ.get("RELAY_MONITOR_JOURNAL_BYTES", str(200 * 1024 * 1024)))
JOURNAL_WARN_PCT = float(os.environ.get("RELAY_MONITOR_JOURNAL_WARN_PCT", "90"))
JOURNAL_CRIT_PCT = float(os.environ.get("RELAY_MONITOR_JOURNAL_CRIT_PCT", "100"))
MEM_WARN_MB = float(os.environ.get("RELAY_MONITOR_MEM_WARN_MB", "120"))
MEM_CRIT_MB = float(os.environ.get("RELAY_MONITOR_MEM_CRIT_MB", "64"))
DISK_WARN_PCT = float(os.environ.get("RELAY_MONITOR_DISK_WARN_PCT", "80"))
DISK_CRIT_PCT = float(os.environ.get("RELAY_MONITOR_DISK_CRIT_PCT", "90"))
RELAY_MEM_WARN_MB = float(os.environ.get("RELAY_MONITOR_RELAY_MEM_WARN_MB", "200"))
RELAY_MEM_CRIT_MB = float(os.environ.get("RELAY_MONITOR_RELAY_MEM_CRIT_MB", "240"))
STORAGE_WARN_PCT = float(os.environ.get("RELAY_MONITOR_STORAGE_WARN_PCT", "80"))
STORAGE_CRIT_PCT = float(os.environ.get("RELAY_MONITOR_STORAGE_CRIT_PCT", "95"))
ALERT_REPEAT_SEC = int(os.environ.get("RELAY_MONITOR_REPEAT_SEC", "1800"))
ALERT_WEBHOOK_URL = os.environ.get("RELAY_ALERT_WEBHOOK_URL", "").strip()
RELAY_UNIT = os.environ.get("RELAY_MONITOR_UNIT", "reading-relay.service")
HEALTH_TIMEOUT = 3.0

DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024


def iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def emit(level: str, message: str) -> None:
    """Send a message to the journal with an explicit syslog priority."""
    priority = syslog.LOG_INFO
    if level == "warning":
        priority = syslog.LOG_WARNING
    elif level == "critical":
        priority = syslog.LOG_CRIT
    text = message if message.startswith("[") else f"[{level}] {message}"
    try:
        syslog.syslog(priority, text)
    except OSError:
        print(text, file=sys.stderr)


def load_config() -> dict:
    try:
        with CONFIG_PATH.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def systemd_props() -> dict:
    command = [
        "/usr/bin/systemctl",
        "show",
        RELAY_UNIT,
        "-p",
        "ActiveState",
        "-p",
        "SubState",
        "-p",
        "MemoryCurrent",
        "-p",
        "NRestarts",
        "-p",
        "MainPID",
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=5, check=False)
    except (OSError, subprocess.SubprocessError):
        return {}
    props: dict[str, str] = {}
    for line in result.stdout.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            props[key] = value
    return props


def to_int(value: str, default: int | None = None) -> int | None:
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        return default
    if number < 0 or number > 10**14:
        return default
    return number


def check_relay_health(port: int) -> tuple[bool, float | None, str]:
    url = f"http://127.0.0.1:{port}/api/health"
    started = time.monotonic()
    try:
        request = urllib.request.Request(url, headers={"X-Reading-Plugin": "1"})
        with urllib.request.urlopen(request, timeout=HEALTH_TIMEOUT) as response:
            body = response.read(65536)
            status = response.status
        elapsed_ms = round((time.monotonic() - started) * 1000, 1)
        if status != 200:
            return False, elapsed_ms, f"health HTTP {status}"
        payload = json.loads(body.decode("utf-8", errors="replace"))
        if not isinstance(payload, dict) or payload.get("ok") is not True:
            return False, elapsed_ms, "health returned not ok"
        return True, elapsed_ms, ""
    except Exception as error:  # noqa: BLE001 - report any probe failure as unhealthy
        elapsed_ms = round((time.monotonic() - started) * 1000, 1)
        reason = getattr(error, "reason", None) or str(error) or error.__class__.__name__
        return False, elapsed_ms, f"{reason}"

    return False, None, "unknown"


def memory_available_mb() -> float | None:
    try:
        with open("/proc/meminfo", "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if line.startswith("MemAvailable:"):
                    parts = line.split()
                    return round(int(parts[1]) / 1024.0, 1)
    except (OSError, ValueError, IndexError):
        pass
    return None


def disk_usage(path: str = "/") -> dict:
    stats = os.statvfs(path)
    block = stats.f_frsize or stats.f_bsize
    total = stats.f_blocks * block
    free = stats.f_bfree * block
    available = stats.f_bavail * block
    used = total - free
    denominator = used + available
    percent = round((used / denominator) * 100.0, 1) if denominator > 0 else 0.0
    return {"percent": percent, "availableMb": round(available / 1024.0 / 1024.0, 1)}


def relay_data_file(config: dict) -> Path:
    raw = config.get("databaseFile")
    if raw:
        return Path(str(raw))
    data_file = str(config.get("dataFile") or "/var/lib/reading-relay/rooms.json")
    if data_file.endswith(".json"):
        return Path(data_file[:-5] + ".sqlite3")
    return Path(data_file)


def storage_metrics(config: dict) -> dict:
    db_file = relay_data_file(config)
    bytes_total = 0
    for candidate in (db_file, Path(str(db_file) + "-wal"), Path(str(db_file) + "-shm")):
        try:
            if candidate.is_file():
                bytes_total += candidate.stat().st_size
        except OSError:
            pass
    try:
        limit = int(config.get("maxTotalBytes") or DEFAULT_MAX_TOTAL_BYTES)
    except (TypeError, ValueError):
        limit = DEFAULT_MAX_TOTAL_BYTES
    limit = max(1024 * 1024, min(256 * 1024 * 1024, limit))
    percent = round(bytes_total / limit * 100.0, 1) if limit > 0 else 0.0
    return {"bytes": bytes_total, "limitBytes": limit, "percent": percent, "file": str(db_file)}


def journal_bytes() -> int:
    seen: set[tuple[int, int]] = set()
    total = 0
    for root in JOURNAL_ROOTS:
        try:
            if not root.exists():
                continue
            for directory, _subdirs, files in os.walk(root):
                for name in files:
                    try:
                        info = os.stat(os.path.join(directory, name))
                        key = (info.st_dev, info.st_ino)
                        if key in seen:
                            continue
                        seen.add(key)
                        total += info.st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


def make_alert(alert_id: str, level: str, message: str, value: object = None) -> dict:
    alert: dict = {"id": alert_id, "level": level, "message": message}
    if value is not None:
        alert["value"] = value
    return alert


def collect(config: dict, previous_state: dict) -> tuple[dict, dict]:
    port = int(config.get("port") or 18090)
    props = systemd_props()
    active_state = props.get("ActiveState", "")
    sub_state = props.get("SubState", "")
    relay_memory_bytes = to_int(props.get("MemoryCurrent", ""))
    relay_rss_mb = round(relay_memory_bytes / 1024.0 / 1024.0, 1) if relay_memory_bytes is not None else None
    restarts = to_int(props.get("NRestarts", ""), 0)
    main_pid = to_int(props.get("MainPID", ""), 0)

    healthy, latency_ms, health_error = check_relay_health(port)
    fail_count = 0 if healthy else int(previous_state.get("relay_fail_count", 0) or 0) + 1

    mem_mb = memory_available_mb()
    disk = disk_usage("/")
    storage = storage_metrics(config)
    jbytes = journal_bytes()
    jpercent = round(jbytes / JOURNAL_LIMIT_BYTES * 100.0, 1) if JOURNAL_LIMIT_BYTES > 0 else 0.0

    alerts: list[dict] = []
    if active_state != "active":
        alerts.append(make_alert(
            "relay_service", "critical",
            f"中继服务 {RELAY_UNIT} 未运行（ActiveState={active_state or 'unknown'}, SubState={sub_state or 'unknown'}）",
            active_state,
        ))
    if not healthy and fail_count >= 2:
        alerts.append(make_alert(
            "relay_health", "critical",
            f"中继健康检查连续 {fail_count} 次失败：{health_error}（127.0.0.1:{port}/api/health）",
            health_error,
        ))

    if mem_mb is not None:
        if mem_mb < MEM_CRIT_MB:
            alerts.append(make_alert(
                "memory", "critical",
                f"系统可用内存仅 {mem_mb} MiB（严重阈值 {MEM_CRIT_MB:g} MiB，无 swap）",
                mem_mb,
            ))
        elif mem_mb < MEM_WARN_MB:
            alerts.append(make_alert(
                "memory", "warning",
                f"系统可用内存降至 {mem_mb} MiB（警告阈值 {MEM_WARN_MB:g} MiB）",
                mem_mb,
            ))

    if disk["percent"] >= DISK_CRIT_PCT:
        alerts.append(make_alert(
            "disk", "critical",
            f"根分区磁盘使用率达到 {disk['percent']}%（严重阈值 {DISK_CRIT_PCT:g}%，剩余 {disk['availableMb']} MiB）",
            disk,
        ))
    elif disk["percent"] >= DISK_WARN_PCT:
        alerts.append(make_alert(
            "disk", "warning",
            f"根分区磁盘使用率达到 {disk['percent']}%（警告阈值 {DISK_WARN_PCT:g}%，剩余 {disk['availableMb']} MiB）",
            disk,
        ))

    if relay_rss_mb is not None:
        if relay_rss_mb >= RELAY_MEM_CRIT_MB:
            alerts.append(make_alert(
                "relay_memory", "critical",
                f"reading-relay 进程内存 {relay_rss_mb} MiB（严重阈值 {RELAY_MEM_CRIT_MB:g} MiB，MemoryMax=256 MiB）",
                relay_rss_mb,
            ))
        elif relay_rss_mb >= RELAY_MEM_WARN_MB:
            alerts.append(make_alert(
                "relay_memory", "warning",
                f"reading-relay 进程内存 {relay_rss_mb} MiB（警告阈值 {RELAY_MEM_WARN_MB:g} MiB）",
                relay_rss_mb,
            ))

    if storage["percent"] >= STORAGE_CRIT_PCT:
        alerts.append(make_alert(
            "relay_storage", "critical",
            f"中继 SQLite 数据占用 {storage['percent']}%（{storage['bytes']} / {storage['limitBytes']} 字节，配额 maxTotalBytes）",
            storage,
        ))
    elif storage["percent"] >= STORAGE_WARN_PCT:
        alerts.append(make_alert(
            "relay_storage", "warning",
            f"中继 SQLite 数据占用 {storage['percent']}%（{storage['bytes']} / {storage['limitBytes']} 字节）",
            storage,
        ))

    if jpercent >= JOURNAL_CRIT_PCT:
        alerts.append(make_alert(
            "journal_size", "critical",
            f"systemd journal 占用 {round(jbytes / 1024.0 / 1024.0, 1)} MiB，超过限制 {round(JOURNAL_LIMIT_BYTES / 1024.0 / 1024.0, 1)} MiB",
            jbytes,
        ))
    elif jpercent >= JOURNAL_WARN_PCT:
        alerts.append(make_alert(
            "journal_size", "warning",
            f"systemd journal 占用 {round(jbytes / 1024.0 / 1024.0, 1)} MiB（达到限制的 {jpercent}%）",
            jbytes,
        ))

    metrics = {
        "relay": {
            "activeState": active_state,
            "subState": sub_state,
            "mainPid": main_pid,
            "nRestarts": restarts,
            "memoryMb": relay_rss_mb,
            "healthOk": healthy,
            "healthLatencyMs": latency_ms,
            "healthError": health_error,
            "healthFailCount": fail_count,
        },
        "memoryAvailableMb": mem_mb,
        "disk": disk,
        "relayStorage": storage,
        "journalBytes": jbytes,
        "journalLimitBytes": JOURNAL_LIMIT_BYTES,
    }
    return {"alerts": alerts, "metrics": metrics}, {"relay_fail_count": fail_count}


def post_webhook(payload: dict) -> str | None:
    if not ALERT_WEBHOOK_URL:
        return None
    parsed = urllib.parse.urlparse(ALERT_WEBHOOK_URL)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return "invalid RELAY_ALERT_WEBHOOK_URL"
    request = urllib.request.Request(
        ALERT_WEBHOOK_URL,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": "reading-relay-monitor/1"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            response.read(4096)
        return None
    except Exception as error:  # noqa: BLE001 - alert delivery must never crash monitoring
        reason = getattr(error, "reason", None) or str(error) or error.__class__.__name__
        return str(reason)


def main() -> int:
    syslog.openlog("reading-relay-monitor", syslog.LOG_PID, syslog.LOG_DAEMON)
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    state_file = STATE_DIR / "state.json"
    status_file = STATE_DIR / "status.json"
    try:
        previous_state = json.loads(state_file.read_text(encoding="utf-8"))
        if not isinstance(previous_state, dict):
            previous_state = {}
    except (OSError, ValueError):
        previous_state = {}

    config = load_config()
    snapshot, counters = collect(config, previous_state)
    now = time.time()
    previous_active = previous_state.get("active")
    if not isinstance(previous_active, dict):
        previous_active = {}

    notifications: list[dict] = []
    resolved: list[dict] = []
    new_active: dict[str, dict] = {}
    for alert in snapshot["alerts"]:
        alert_id = alert["id"]
        old = previous_active.get(alert_id)
        first_seen = old.get("firstSeen", now) if isinstance(old, dict) else now
        last_notified = old.get("lastNotified", 0) if isinstance(old, dict) else 0
        changed = not isinstance(old, dict) or old.get("level") != alert["level"]
        if changed or now - float(last_notified or 0) >= ALERT_REPEAT_SEC:
            notifications.append(alert)
            last_notified = now
        new_active[alert_id] = {
            "level": alert["level"],
            "message": alert["message"],
            "firstSeen": iso_time(first_seen),
            "lastNotified": iso_time(last_notified),
        }
    for alert_id, old in previous_active.items():
        if alert_id not in new_active and isinstance(old, dict):
            resolved.append({
                "id": alert_id,
                "level": old.get("level"),
                "message": f"已恢复：{old.get('message', alert_id)}",
                "firstSeen": old.get("firstSeen"),
            })

    for alert in notifications:
        level = "critical" if alert["level"] == "critical" else "warning"
        emit(level, f"{alert['message']}（id={alert['id']}）")
    for item in resolved:
        emit("info", f"告警已恢复 id={item['id']}：{item['message']}")

    timestamp = iso_now()
    for alert in notifications:
        first_seen = new_active[alert["id"]]["firstSeen"]
        alert["firstSeen"] = first_seen
        alert["timestamp"] = timestamp
    for item in resolved:
        item["resolvedAt"] = timestamp

    payload = {
        "source": "reading-relay-monitor",
        "hostname": os.uname().nodename if hasattr(os, "uname") else "",
        "timestamp": timestamp,
        "status": "alert" if snapshot["alerts"] else "resolved",
        "alerts": notifications,
        "resolved": resolved,
        "metrics": snapshot["metrics"],
    }
    if notifications or resolved:
        webhook_error = post_webhook(payload)
        if webhook_error:
            emit("warning", f"告警 webhook 发送失败：{webhook_error}")

    status = {
        "updatedAt": timestamp,
        "healthy": len(snapshot["alerts"]) == 0,
        "alerts": snapshot["alerts"],
        "metrics": snapshot["metrics"],
    }
    temp_status = STATE_DIR / ".status.json.tmp"
    temp_status.write_text(json.dumps(status, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(temp_status, 0o644)
    os.replace(temp_status, status_file)

    state = {
        "updatedAt": timestamp,
        "active": new_active,
        **counters,
    }
    temp_state = STATE_DIR / ".state.json.tmp"
    temp_state.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(temp_state, 0o600)
    os.replace(temp_state, state_file)
    return 0


def iso_time(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


if __name__ == "__main__":
    raise SystemExit(main())
