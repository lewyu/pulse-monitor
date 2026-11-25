#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Pulse · 本机服务状态监控
------------------------
单文件后端 + 静态前端的小型监控面板：

* 采集本机 CPU / 内存 / 磁盘 / 网络 / 进程（按服务名聚合）
* 采集层做了平台优化：Windows 走 NtQuerySystemInformation 一次拿全部进程，
  Linux/macOS 走 psutil；解耦了"补全路径/账户"和"端口扫描"两个慢操作
* SSE 实时推送，页面内增量渲染（不整表重绘）
* 阈值告警支持"持续 N 秒"防抖、临时静音、服务重启/退出提醒
* 仅依赖 fastapi / uvicorn / psutil

本地启动：  python app.py            # 默认 http://127.0.0.1:8777
服务器启动：HOST=0.0.0.0 PORT=8777 PULSE_TOKEN=你的口令 python app.py
"""

from __future__ import annotations

import argparse
import asyncio
import collections
import ctypes
import json
import os
import platform
import socket
import threading
import time
import webbrowser
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import psutil
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
CONFIG_PATH = Path(os.environ.get("PULSE_CONFIG", BASE_DIR / "config.json"))
TOKEN = os.environ.get("PULSE_TOKEN", "").strip()
IS_WINDOWS = os.name == "nt"
CORES = psutil.cpu_count(logical=True) or 1

# 「永久静音」用 2100-01-01 这个哨兵时间戳表示：JSON 里存 Infinity 会让前端
# JSON.parse 直接失败，所以用一个足够远、又能被 time_t 正常处理的有限值。
MUTE_FOREVER_UNTIL = 4102444800.0
MUTE_FOREVER_MIN = 50 * 365 * 24 * 60  # 超过 50 年即视为永久

SYSTEM_USERS = {
    "nt authority\\system", "nt authority\\local service", "nt authority\\network service",
    "system", "localsystem", "root", "daemon", "window manager",
}

DEFAULT_CONFIG: Dict[str, Any] = {
    "interval": 2.0,
    "cooldown": 60,          # 同一条告警的最短重复推送间隔（秒）
    "thresholds": {
        "system_cpu": 85.0,
        "system_mem": 85.0,
        "disk": 90.0,
        "service_cpu": 60.0,
        "service_mem_mb": 1024.0,
        "alert_all_services": False,
        "sustain_seconds": 4.0,   # 连续超标多久才推送，防抖动误报
    },
    "watch": [],
    "exclude": ["Idle", "System Idle Process", "Memory Compression", "Registry"],
    "notify_browser": True,
    "hide_system": True,
    "mute_until": 0.0,       # 静音截止时间戳
}


# --------------------------------------------------------------------------- #
# 配置
# --------------------------------------------------------------------------- #
def deep_merge(base: Dict[str, Any], patch: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(base)
    for k, v in (patch or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = v
    return out


class ConfigStore:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.RLock()
        self.data = self._load()

    def _load(self) -> Dict[str, Any]:
        if self.path.exists():
            try:
                return deep_merge(DEFAULT_CONFIG, json.loads(self.path.read_text(encoding="utf-8")))
            except Exception as exc:
                print(f"[pulse] 配置读取失败，使用默认值: {exc}")
        return json.loads(json.dumps(DEFAULT_CONFIG))

    def save(self) -> None:
        with self._lock:
            tmp = self.path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(self.path)

    def update(self, patch: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            self.data = deep_merge(self.data, patch)
            self._sanitize()
            self.save()
            return self.data

    def _sanitize(self) -> None:
        d = self.data
        d["interval"] = min(10.0, max(0.5, float(d.get("interval", 2.0))))
        d["cooldown"] = max(5, int(d.get("cooldown", 60)))
        d["mute_until"] = max(0.0, float(d.get("mute_until", 0) or 0))
        th = d.setdefault("thresholds", {})
        for key, value in DEFAULT_CONFIG["thresholds"].items():
            if isinstance(value, bool):
                th[key] = bool(th.get(key, value))
            else:
                try:
                    th[key] = float(th.get(key, value))
                except (TypeError, ValueError):
                    th[key] = value
        th["sustain_seconds"] = min(600.0, max(0.0, th["sustain_seconds"]))
        watch = []
        for item in d.get("watch", []) or []:
            name = str(item.get("name", "")).strip()
            if not name:
                continue
            entry: Dict[str, Any] = {"name": name}
            for f in ("cpu", "mem_mb"):
                if item.get(f) not in (None, ""):
                    try:
                        entry[f] = float(item[f])
                    except (TypeError, ValueError):
                        pass
            watch.append(entry)
        d["watch"] = watch
        d["exclude"] = [str(x) for x in d.get("exclude", []) if str(x).strip()]


CONFIG = ConfigStore(CONFIG_PATH)


# --------------------------------------------------------------------------- #
# 采集源：一次拿全量进程
# --------------------------------------------------------------------------- #
class BaseSource:
    """返回 [{pid,name,cpu,mem,threads,session,started,status}]，cpu 为相对单核百分比。"""
    kind = "psutil"

    def sample(self) -> List[Dict[str, Any]]:  # pragma: no cover - 接口定义
        raise NotImplementedError


class PsutilSource(BaseSource):
    """通用实现（Linux / macOS / 兜底），复用 Process 对象避免反复建句柄。"""

    kind = "psutil"

    def __init__(self) -> None:
        self._procs: Dict[int, psutil.Process] = {}
        psutil.cpu_percent(None)
        for proc in psutil.process_iter():
            try:
                proc.cpu_percent(None)
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass

    def sample(self) -> List[Dict[str, Any]]:
        rows: List[Dict[str, Any]] = []
        alive: Set[int] = set()
        for pid in psutil.pids():
            alive.add(pid)
            proc = self._procs.get(pid)
            if proc is None:
                try:
                    proc = psutil.Process(pid)
                    proc.cpu_percent(None)
                except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
                    continue
                self._procs[pid] = proc
            try:
                with proc.oneshot():
                    mi = proc.memory_info()
                    cpu = proc.cpu_percent(None) or 0.0
                    threads = proc.num_threads()
                    started = proc.create_time()
                    status = proc.status()
                    name = proc.name()
            except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
                self._procs.pop(pid, None)
                continue
            rows.append({
                "pid": pid,
                "name": name,
                "cpu": round(min(cpu, CORES * 100.0), 2),
                "mem": int(mi.rss),
                "threads": threads,
                "session": None,
                "started": started,
                "status": status,
            })
        for pid in list(self._procs):
            if pid not in alive:
                self._procs.pop(pid, None)
        return rows


class _UNICODE_STRING(ctypes.Structure):
    _fields_ = [("Length", ctypes.c_uint16), ("MaximumLength", ctypes.c_uint16),
                ("Buffer", ctypes.c_void_p)]


class _SYSTEM_PROCESS_INFORMATION(ctypes.Structure):
    """Win64 下 SYSTEM_PROCESS_INFORMATION 的前缀部分（字段足够覆盖所需信息）。"""
    _fields_ = [
        ("NextEntryOffset", ctypes.c_uint32),
        ("NumberOfThreads", ctypes.c_uint32),
        ("WorkingSetPrivateSize", ctypes.c_int64),
        ("HardFaultCount", ctypes.c_uint32),
        ("NumberOfThreadsHighWatermark", ctypes.c_uint32),
        ("CycleTime", ctypes.c_uint64),
        ("CreateTime", ctypes.c_int64),
        ("UserTime", ctypes.c_int64),
        ("KernelTime", ctypes.c_int64),
        ("ImageName", _UNICODE_STRING),
        ("BasePriority", ctypes.c_int32),
        ("UniqueProcessId", ctypes.c_void_p),
        ("InheritedFromUniqueProcessId", ctypes.c_void_p),
        ("HandleCount", ctypes.c_uint32),
        ("SessionId", ctypes.c_uint32),
        ("UniqueProcessKey", ctypes.c_void_p),
        ("PeakVirtualSize", ctypes.c_size_t),
        ("VirtualSize", ctypes.c_size_t),
        ("PageFaultCount", ctypes.c_uint32),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
    ]


class WinProcessSource(BaseSource):
    """Windows 快路径：一次系统调用拿到全部进程的 CPU 时间/工作集/线程数。

    逐个 psutil.Process(pid) 查询在本机实测约 7ms/进程，380 个进程就是 2.7s，
    比采样间隔还长；而 NtQuerySystemInformation 一次只需 ~3ms。
    """

    kind = "ntquery"
    _STATUS_INFO_LENGTH_MISMATCH = 0xC0000004
    _EPOCH_DIFF = 11644473600  # 1601 -> 1970 秒差

    def __init__(self) -> None:
        self._ntdll = ctypes.WinDLL("ntdll")
        self._ntdll.NtQuerySystemInformation.restype = ctypes.c_long
        self._ntdll.NtQuerySystemInformation.argtypes = [
            ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]
        self._size = 4 * 1024 * 1024
        self._buf = ctypes.create_string_buffer(self._size)
        self._prev: Dict[int, Tuple[float, float]] = {}
        self._last_ts = 0.0
        self.sample()  # 建立 CPU 增量基线

    def _query(self) -> None:
        ret = ctypes.c_uint32()
        while True:
            status = self._ntdll.NtQuerySystemInformation(
                5, self._buf, self._size, ctypes.byref(ret)) & 0xFFFFFFFF
            if status == 0:
                return
            if status == self._STATUS_INFO_LENGTH_MISMATCH and self._size < 64 * 1024 * 1024:
                self._size *= 2
                self._buf = ctypes.create_string_buffer(self._size)
                continue
            raise OSError(f"NtQuerySystemInformation 失败: 0x{status:08X}")

    def sample(self) -> List[Dict[str, Any]]:
        self._query()
        base = ctypes.addressof(self._buf)
        now = time.time()
        dt = max(0.05, now - self._last_ts) if self._last_ts else 0.0
        self._last_ts = now

        rows: List[Dict[str, Any]] = []
        prev: Dict[int, Tuple[float, float]] = {}
        offset = 0
        while True:
            p = _SYSTEM_PROCESS_INFORMATION.from_address(base + offset)
            pid = int(p.UniqueProcessId or 0)
            created = (p.CreateTime / 1e7 - self._EPOCH_DIFF) if p.CreateTime else 0.0
            cpu_total = float(p.UserTime + p.KernelTime)  # 100ns
            name = ""
            if p.ImageName.Length and p.ImageName.Buffer:
                try:
                    name = ctypes.wstring_at(p.ImageName.Buffer, p.ImageName.Length // 2)
                except (OSError, ValueError):
                    name = ""
            cpu = 0.0
            old = self._prev.get(pid)
            if old and dt > 0 and abs(old[1] - created) < 1.0:  # 同一进程，防 PID 复用
                cpu = max(0.0, min((cpu_total - old[0]) / 1e7 / dt * 100.0, CORES * 100.0))
            prev[pid] = (cpu_total, created)
            rows.append({
                "pid": pid,
                "name": name,
                "cpu": round(cpu, 2),
                "mem": int(p.WorkingSetSize),
                "threads": int(p.NumberOfThreads),
                "session": int(p.SessionId),
                "started": created,
                "status": "",
            })
            if not p.NextEntryOffset:
                break
            offset += p.NextEntryOffset
        self._prev = prev
        return rows


# --------------------------------------------------------------------------- #
# 慢操作解耦：路径/账户补全、端口扫描
# --------------------------------------------------------------------------- #
class Enricher(threading.Thread):
    """在独立线程里补全 exe / username，主采样循环永远不被它阻塞。"""

    def __init__(self) -> None:
        super().__init__(name="pulse-enricher", daemon=True)
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._lock = threading.Lock()
        self._pending: List[int] = []
        self._pending_set: Set[int] = set()
        self._cache: Dict[int, Dict[str, str]] = {}

    def request(self, pid: int) -> None:
        with self._lock:
            if pid in self._cache or pid in self._pending_set:
                return
            self._pending_set.add(pid)
            self._pending.append(pid)
        self._wake.set()

    def get(self, pid: int) -> Optional[Dict[str, str]]:
        with self._lock:
            return self._cache.get(pid)

    def prune(self, alive: Set[int]) -> None:
        with self._lock:
            for pid in list(self._cache):
                if pid not in alive:
                    self._cache.pop(pid, None)

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def run(self) -> None:
        while not self._stop.is_set():
            with self._lock:
                batch = self._pending[:32]
                del self._pending[:32]
                for pid in batch:
                    self._pending_set.discard(pid)
            if not batch:
                self._wake.wait(0.5)
                self._wake.clear()
                continue
            for pid in batch:
                info = {"exe": "", "username": ""}
                try:
                    proc = psutil.Process(pid)
                    info["exe"] = proc.exe() or ""
                    info["username"] = proc.username() or ""
                except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
                    pass
                with self._lock:
                    self._cache[pid] = info
            time.sleep(0.05)


class PortScanner(threading.Thread):
    """端口到进程的映射变化慢，15 秒刷一次，且不占用采样主循环。"""

    def __init__(self) -> None:
        super().__init__(name="pulse-ports", daemon=True)
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._ports: Dict[int, List[int]] = {}

    def snapshot(self) -> Dict[int, List[int]]:
        with self._lock:
            return self._ports

    def stop(self) -> None:
        self._stop.set()

    def run(self) -> None:
        while not self._stop.is_set():
            mapping: Dict[int, List[int]] = {}
            try:
                for conn in psutil.net_connections(kind="inet"):
                    if conn.status != psutil.CONN_LISTEN or conn.pid is None:
                        continue
                    try:
                        port = conn.laddr.port
                    except (AttributeError, IndexError):
                        continue
                    mapping.setdefault(conn.pid, [])
                    if port not in mapping[conn.pid]:
                        mapping[conn.pid].append(port)
                for ports in mapping.values():
                    ports.sort()
            except (psutil.AccessDenied, PermissionError):
                pass
            except Exception:
                pass
            with self._lock:
                self._ports = mapping
            self._stop.wait(15)


# --------------------------------------------------------------------------- #
# 采样线程
# --------------------------------------------------------------------------- #
class Sampler(threading.Thread):
    def __init__(self, store: ConfigStore):
        super().__init__(name="pulse-sampler", daemon=True)
        self.store = store
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._snapshot: Optional[Dict[str, Any]] = None
        self._version = 0
        self._sys_hist: collections.deque = collections.deque(maxlen=180)
        self._svc_hist: Dict[str, collections.deque] = {}
        self._events: collections.deque = collections.deque(maxlen=200)
        self._event_seq = 0
        self._notify_at: Dict[str, float] = {}
        self._active: Dict[str, str] = {}
        self._above_since: Dict[str, float] = {}
        self._life: Dict[str, Tuple[Set[int], bool]] = {}
        # 静音期间被抑制的告警（key -> 基本信息），解除静音时汇总补报一次
        self._suppressed: Dict[str, Dict[str, Any]] = {}
        self._sup_lock = threading.Lock()
        self._muted = False
        self._svc_seen: Dict[str, float] = {}
        self._proc_rows: Dict[str, List[Dict[str, Any]]] = {}
        self._prev_net: Optional[Tuple[float, int, int]] = None
        self._boot = psutil.boot_time()
        self._error: str = ""

        self.enricher = Enricher()
        self.ports = PortScanner()
        # 平台采集源
        if IS_WINDOWS:
            try:
                self.source: BaseSource = WinProcessSource()
            except Exception as exc:
                print(f"[pulse] 快速采集不可用，回退 psutil: {exc}")
                self.source = PsutilSource()
        else:
            self.source = PsutilSource()

    # ---------------- 生命周期 ----------------
    def start_workers(self) -> None:
        if not self.enricher.is_alive():
            self.enricher.start()
        if not self.ports.is_alive():
            self.ports.start()
        if not self.is_alive():
            self.start()

    def stop(self) -> None:
        self._stop.set()
        self.enricher.stop()
        self.ports.stop()

    def run(self) -> None:
        while not self._stop.is_set():
            started = time.perf_counter()
            try:
                snap = self._collect()
                snap["cost_ms"] = round((time.perf_counter() - started) * 1000, 1)
                with self._lock:
                    self._snapshot = snap
                    self._version += 1
            except Exception as exc:
                self._error = repr(exc)
                print(f"[pulse] 采样异常: {exc!r}")
            interval = float(self.store.data.get("interval", 2.0))
            cost = time.perf_counter() - started
            self._stop.wait(max(0.2, interval - cost))

    def snapshot(self) -> Tuple[Optional[Dict[str, Any]], int]:
        with self._lock:
            return self._snapshot, self._version

    def history(self, name: str, limit: int = 180) -> List[List[float]]:
        with self._lock:
            if name in ("__system__", "system", ""):
                return [list(p) for p in list(self._sys_hist)[-limit:]]
            dq = self._svc_hist.get(name)
            return [list(p) for p in list(dq)[-limit:]] if dq else []

    def processes(self, name: str) -> List[Dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._proc_rows.get(name, [])]

    # ---------------- 采集 ----------------
    def _collect(self) -> Dict[str, Any]:
        cfg = self.store.data
        exclude = cfg.get("exclude", [])
        now = time.time()
        rows = self.source.sample()
        ports = self.ports.snapshot()

        vm = psutil.virtual_memory()
        sm = psutil.swap_memory()
        root = os.path.splitdrive(str(BASE_DIR))[0] + os.sep if IS_WINDOWS else "/"
        try:
            disk = psutil.disk_usage(root)
        except OSError:
            disk = psutil.disk_usage(".")

        net = psutil.net_io_counters()
        sent_rate = recv_rate = 0.0
        if self._prev_net:
            prev_t, prev_sent, prev_recv = self._prev_net
            dt = max(0.2, now - prev_t)
            sent_rate = max(0.0, (net.bytes_sent - prev_sent) / dt)
            recv_rate = max(0.0, (net.bytes_recv - prev_recv) / dt)
        self._prev_net = (now, net.bytes_sent, net.bytes_recv)

        groups: Dict[str, Dict[str, Any]] = {}
        proc_rows: Dict[str, List[Dict[str, Any]]] = {}
        thread_total = 0
        alive_pids: Set[int] = set()

        for row in rows:
            pid = row["pid"]
            name = row["name"] or "unknown"
            if pid in (0, 4) or name in exclude:
                continue
            mem_bytes = row["mem"]
            if mem_bytes <= 0 and not row["threads"]:
                continue
            alive_pids.add(pid)
            info = self.enricher.get(pid)
            if info is None:
                self.enricher.request(pid)
                exe = username = ""
            else:
                exe = info["exe"]
                username = info["username"]

            system = (
                row["session"] == 0
                or username.lower() in SYSTEM_USERS
                or (bool(exe) and (exe.lower().startswith("c:\\windows")
                                   or exe.startswith("/usr/sbin") or exe.startswith("/sbin")))
            )
            mem_mb = round(mem_bytes / 1048576, 1)
            thread_total += row["threads"]
            detail = {
                "pid": pid,
                "cpu": row["cpu"],
                "mem_mb": mem_mb,
                "threads": row["threads"],
                "session": row["session"],
                "started": row["started"],
                "status": row["status"],
                "exe": exe,
                "ports": ports.get(pid, []),
            }
            proc_rows.setdefault(name, []).append(detail)

            g = groups.get(name)
            if g is None:
                g = groups[name] = {
                    "name": name, "count": 0, "cpu": 0.0, "mem_mb": 0.0,
                    "threads": 0, "pids": [], "ports": [], "username": username,
                    "exe": exe, "system": system, "oldest_start": row["started"] or now,
                }
            g["count"] += 1
            g["cpu"] += row["cpu"]
            g["mem_mb"] += mem_mb
            g["threads"] += row["threads"]
            g["pids"].append(pid)
            for p in ports.get(pid, ()):
                if p not in g["ports"]:
                    g["ports"].append(p)
            if row["started"] and (not g["oldest_start"] or row["started"] < g["oldest_start"]):
                g["oldest_start"] = row["started"]
            g["system"] = g["system"] and system
            if not g["username"] and username:
                g["username"] = username
            if g["username"] and username and g["username"] != username:
                g["username"] = "多个账户"
            if not g["exe"] and exe:
                g["exe"] = exe

        watch_map = {w["name"]: w for w in cfg.get("watch", [])}
        services = list(groups.values())
        for s in services:
            s["cpu"] = round(s["cpu"], 2)
            s["mem_mb"] = round(s["mem_mb"], 1)
            s["mem_percent"] = round(s["mem_mb"] * 1048576 / vm.total * 100, 2) if vm.total else 0
            s["pids"].sort()
            s["ports"].sort()
            s["watched"] = s["name"] in watch_map
            w = watch_map.get(s["name"], {})
            s["thresholds"] = {
                "cpu": float(w.get("cpu", cfg["thresholds"]["service_cpu"])),
                "mem_mb": float(w.get("mem_mb", cfg["thresholds"]["service_mem_mb"])),
            }
        services.sort(key=lambda x: (-x["mem_mb"], -x["cpu"]))

        for rows_list in proc_rows.values():
            rows_list.sort(key=lambda r: -r["mem_mb"])

        # 系统整体
        try:
            load = [round(x, 2) for x in psutil.getloadavg()]
        except (AttributeError, OSError):
            load = []
        system = {
            "cpu": round(psutil.cpu_percent(interval=None), 2),
            "per_core": [round(x, 1) for x in psutil.cpu_percent(percpu=True, interval=None)],
            "mem": {"total": vm.total, "used": vm.total - vm.available,
                    "available": vm.available, "percent": round(vm.percent, 1)},
            "swap": {"total": sm.total, "used": sm.used, "percent": round(sm.percent, 1)},
            "disk": {"mount": root, "total": disk.total, "used": disk.used,
                     "free": disk.free, "percent": round(disk.percent, 1)},
            "net": {"sent_rate": round(sent_rate), "recv_rate": round(recv_rate),
                    "sent_total": net.bytes_sent, "recv_total": net.bytes_recv},
            "load": load,
            "proc_count": len(alive_pids),
            "thread_count": thread_total,
        }
        host = {
            "name": socket.gethostname(),
            "os": f"{platform.system()} {platform.release()}",
            "python": platform.python_version(),
            "cores": CORES,
            "uptime": int(now - self._boot),
            "boot_time": self._boot,
            "platform": platform.platform(),
        }

        # 历史
        with self._lock:
            self._sys_hist.append([now, system["cpu"], system["mem"]["percent"],
                                   system["net"]["recv_rate"] / 1024])
            for s in services:
                dq = self._svc_hist.get(s["name"])
                if dq is None:
                    dq = self._svc_hist[s["name"]] = collections.deque(maxlen=180)
                dq.append([now, s["cpu"], s["mem_mb"]])
                self._svc_seen[s["name"]] = now
            self._proc_rows = proc_rows

        alerts, events = self._evaluate(system, services, cfg)
        if len(self._svc_seen) > 400:  # 清理长时间没出现的服务历史
            with self._lock:
                for name, seen in list(self._svc_seen.items()):
                    if now - seen > 900 and name not in groups:
                        self._svc_seen.pop(name, None)
                        self._svc_hist.pop(name, None)

        if int(now) % 60 == 0:
            self.enricher.prune(alive_pids)

        return {
            "ts": now,
            "time": time.strftime("%H:%M:%S", time.localtime(now)),
            "interval": cfg["interval"],
            "host": host,
            "system": system,
            "services": services,
            "alerts": alerts,
            "events": events,
            "thresholds": cfg["thresholds"],
            "watch": cfg.get("watch", []),
            "mute_until": cfg.get("mute_until", 0),
            "mute_forever": (float(cfg.get("mute_until", 0) or 0) - now) >= MUTE_FOREVER_MIN,
            "source": self.source.kind,
            "error": self._error,
        }

    # ---------------- 告警 ----------------
    @staticmethod
    def _num(v: float) -> str:
        return f"{v:.1f}".rstrip("0").rstrip(".")

    def _emit(self, key: str, level: str, title: str, message: str,
              value: float, threshold: float, muted: bool = False) -> Optional[Dict[str, Any]]:
        with self._lock:
            self._event_seq += 1
            event = {
                "id": self._event_seq, "key": key, "level": level, "title": title,
                "message": message, "value": round(value, 1), "threshold": threshold,
                "ts": time.time(), "time": time.strftime("%H:%M:%S"),
                "muted": bool(muted),
            }
            self._events.append(event)
            return event

    def _alert(self, key: str, level: str, title: str, message: str,
               value: float, threshold: float, muted: bool) -> None:
        """静音时不推送，只记下被抑制的告警，解除静音时汇总补报。"""
        if not muted:
            self._emit(key, level, title, message, value, threshold)
            return
        with self._sup_lock:
            self._suppressed[key] = {"level": level, "title": title,
                                     "message": message, "ts": time.time()}

    def flush_muted(self) -> int:
        """解除静音：把静音期间被抑制的告警汇总成一条事件，并让仍超标的项立刻重推。"""
        with self._sup_lock:
            items = self._suppressed
            self._suppressed = {}
        self._muted = False
        if not items:
            return 0
        for key in items:
            # 清掉冷却时间，取消静音后仍超标的告警下一帧就会重新推送
            self._notify_at.pop(key, None)
        titles = [v["title"] for v in items.values()]
        more = f" 等 {len(titles)} 项" if len(titles) > 5 else ""
        self._emit("mute:summary", "info", "静音结束",
                   f"静音期间抑制了 {len(titles)} 条告警：{'、'.join(titles[:5])}{more}",
                   0, 0)
        return len(titles)

    def set_mute(self, minutes: float, forever: bool = False) -> Tuple[float, int]:
        """设置静音时长，minutes<=0 表示取消静音，forever=True 表示永久静音。

        返回 (静音截止时间戳, 本次解除静音时补报的被抑制告警条数)。
        """
        if forever:
            until = MUTE_FOREVER_UNTIL
        else:
            minutes = max(0.0, min(24 * 60.0, float(minutes or 0)))
            until = time.time() + minutes * 60 if minutes > 0 else 0.0
        self.store.update({"mute_until": until})
        if until > time.time():
            self._muted = True
            return until, 0
        return until, self.flush_muted()

    def _evaluate(self, system: Dict[str, Any], services: List[Dict[str, Any]],
                  cfg: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        th = cfg["thresholds"]
        now = time.time()
        sustain = float(th.get("sustain_seconds", 0) or 0)
        muted = now < float(cfg.get("mute_until", 0) or 0)
        if self._muted and not muted:
            # 静音自然到期：补一条汇总，让用户知道这期间漏掉了什么
            self.flush_muted()
        self._muted = muted
        active: List[Dict[str, Any]] = []
        seen_keys: Set[str] = set()

        def check(key: str, title: str, value: float, threshold: float, unit: str) -> None:
            if threshold <= 0:
                return
            seen_keys.add(key)
            if value <= threshold:
                self._above_since.pop(key, None)
                if self._active.pop(key, None) is not None:
                    with self._sup_lock:
                        self._suppressed.pop(key, None)
                    self._emit(key, "ok", title,
                               f"{title}已恢复（{self._num(value)}{unit} ≤ {self._num(threshold)}{unit}）",
                               value, threshold, muted=muted)
                return
            since = self._above_since.setdefault(key, now)
            if sustain and now - since < sustain:
                return  # 还没连续超标够时长，先不报，避免抖动误报
            level = "critical" if value > threshold * 1.25 else "warn"
            msg = f"{title}：{self._num(value)}{unit}，超过阈值 {self._num(threshold)}{unit}"
            active.append({"key": key, "title": title, "level": level, "value": round(value, 1),
                           "threshold": threshold, "message": msg, "ts": now, "muted": muted})
            is_new = key not in self._active
            last = self._notify_at.get(key, 0.0)
            if is_new or now - last >= int(cfg.get("cooldown", 60)):
                # 静音期间不更新冷却时间戳，这样解除静音后仍超标的项会立刻补推
                if not muted:
                    self._notify_at[key] = now
                self._alert(key, level, title, msg, value, threshold, muted)
            self._active[key] = level

        check("system_cpu", "系统 CPU 使用率", system["cpu"], th["system_cpu"], "%")
        check("system_mem", "系统内存使用率", system["mem"]["percent"], th["system_mem"], "%")
        check("disk", "磁盘使用率", system["disk"]["percent"], th["disk"], "%")

        alert_all = bool(th.get("alert_all_services"))
        for s in services:
            if not (s["watched"] or (alert_all and not s["system"])):
                continue
            check(f"svc:{s['name']}:cpu", f"{s['name']} CPU", s["cpu"], s["thresholds"]["cpu"], "%")
            check(f"svc:{s['name']}:mem", f"{s['name']} 内存", s["mem_mb"],
                  s["thresholds"]["mem_mb"], "MB")

        # 监控名单里的服务：重启 / 退出检测
        def notify_life(svc_name: str) -> bool:
            if now - self._notify_at.get(f"life:{svc_name}", 0.0) <= 30:
                return False
            self._notify_at[f"life:{svc_name}"] = now
            return True

        names_now: Set[str] = set()
        for s in services:
            names_now.add(s["name"])
            prev = self._life.get(s["name"])
            prev_pids, was_watched = prev if prev else (set(), False)
            now_pids = set(s["pids"])
            if s["watched"] and was_watched:
                new_pids = now_pids - prev_pids
                gone = prev_pids - now_pids
                if new_pids and gone and notify_life(s["name"]):
                    self._alert(f"life:{s['name']}", "info", f"{s['name']} 可能已重启",
                                f"新实例 {len(new_pids)} 个、退出 {len(gone)} 个",
                                len(new_pids), 0, muted)
            self._life[s["name"]] = (now_pids, bool(s["watched"]))

        # 整个服务消失（最后一个实例也退出了）：上面的循环看不到它，需要单独判断
        for svc_name, (prev_pids, was_watched) in list(self._life.items()):
            if svc_name in names_now:
                continue
            if was_watched and prev_pids and notify_life(svc_name):
                # 静音期间也要留痕，否则服务在静音期退出后就彻底无感知了
                self._alert(f"life:{svc_name}", "warn", f"{svc_name} 已退出",
                            f"服务 {svc_name} 的所有实例已消失", 0, 0, muted)
            self._life.pop(svc_name, None)
            self._notify_at.pop(f"life:{svc_name}", None)

        # 清理消失的告警状态
        for key in list(self._active):
            if key not in seen_keys:
                self._active.pop(key, None)
                self._above_since.pop(key, None)
                self._notify_at.pop(key, None)

        with self._lock:
            recent = list(self._events)[-40:]
        return active, recent


SAMPLER = Sampler(CONFIG)


# --------------------------------------------------------------------------- #
# HTTP 接口
# --------------------------------------------------------------------------- #
@asynccontextmanager
async def lifespan(_: FastAPI):
    SAMPLER.start_workers()
    print(f"[pulse] 监控已启动 -> http://{HOST}:{PORT}  采集源={SAMPLER.source.kind}")
    try:
        yield
    finally:
        SAMPLER.stop()


app = FastAPI(title="Pulse 服务监控", version="1.1.0", docs_url="/api/docs", lifespan=lifespan)


@app.middleware("http")
async def token_guard(request: Request, call_next):
    if TOKEN and request.url.path.startswith("/api"):
        supplied = request.headers.get("x-token") or request.query_params.get("token")
        if supplied != TOKEN:
            return JSONResponse({"detail": "unauthorized"}, status_code=401)
    return await call_next(request)


@app.get("/api/health")
async def health() -> Dict[str, Any]:
    snap, version = SAMPLER.snapshot()
    return {"ok": True, "version": version, "has_data": snap is not None,
            "source": SAMPLER.source.kind, "error": SAMPLER._error}


@app.get("/api/snapshot")
async def snapshot() -> Dict[str, Any]:
    snap, _ = SAMPLER.snapshot()
    if snap is None:
        raise HTTPException(status_code=503, detail="正在采集第一份数据，请稍候")
    return snap


@app.get("/api/stream")
async def stream(request: Request) -> StreamingResponse:
    async def gen():
        yield "retry: 2000\n\n"
        last = -1
        idle = 0.0
        while True:
            if await request.is_disconnected():
                break
            snap, version = SAMPLER.snapshot()
            if snap is not None and version != last:
                last = version
                idle = 0.0
                yield f"data: {json.dumps(snap, ensure_ascii=False)}\n\n"
            else:
                idle += 0.4
                if idle > 15:  # 心跳，防止代理掐断空闲连接
                    idle = 0.0
                    yield ": ping\n\n"
            await asyncio.sleep(0.4)

    return StreamingResponse(
        gen(), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "Connection": "keep-alive",
                 "X-Accel-Buffering": "no"},
    )


@app.get("/api/history")
async def history(name: str = "__system__", limit: int = 180) -> Dict[str, Any]:
    return {"name": name, "points": SAMPLER.history(name, max(1, min(180, limit)))}


@app.get("/api/service")
async def service_detail(name: str) -> Dict[str, Any]:
    snap, _ = SAMPLER.snapshot()
    if snap is None:
        raise HTTPException(status_code=503, detail="数据尚未就绪")
    svc = next((s for s in snap["services"] if s["name"] == name), None)
    if not svc:
        raise HTTPException(status_code=404, detail="未找到该服务")
    return {"service": svc, "processes": SAMPLER.processes(name)}


@app.get("/api/config")
async def get_config() -> Dict[str, Any]:
    return CONFIG.data


@app.post("/api/config")
async def set_config(patch: Dict[str, Any]) -> Dict[str, Any]:
    return CONFIG.update(patch)


@app.post("/api/watch")
async def add_watch(item: Dict[str, Any]) -> Dict[str, Any]:
    name = str(item.get("name", "")).strip()
    if not name:
        raise HTTPException(status_code=400, detail="name 不能为空")
    watch = [w for w in CONFIG.data.get("watch", []) if w.get("name") != name]
    entry: Dict[str, Any] = {"name": name}
    if item.get("cpu") not in (None, ""):
        entry["cpu"] = item["cpu"]
    if item.get("mem_mb") not in (None, ""):
        entry["mem_mb"] = item["mem_mb"]
    watch.append(entry)
    CONFIG.update({"watch": watch})
    return {"ok": True, "watch": CONFIG.data["watch"]}


@app.delete("/api/watch/{name}")
async def remove_watch(name: str) -> Dict[str, Any]:
    watch = [w for w in CONFIG.data.get("watch", []) if w.get("name") != name]
    CONFIG.update({"watch": watch})
    return {"ok": True, "watch": CONFIG.data["watch"]}


@app.post("/api/mute")
async def mute(payload: Dict[str, Any]) -> Dict[str, Any]:
    """minutes=N 静音 N 分钟；minutes=0 取消；forever=true 永久静音。"""
    forever = bool(payload.get("forever"))
    try:
        minutes = float(payload.get("minutes", 0) or 0)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="minutes 必须是数字")
    if minutes != minutes:  # NaN 防御
        minutes = 0.0
    until, restored = SAMPLER.set_mute(minutes, forever=forever)
    now = time.time()
    muted = until > now
    remain = max(0, int(until - now))
    return {
        "ok": True,
        "mute_until": until,
        "muted": muted,
        "forever": muted and remain >= MUTE_FOREVER_MIN,
        "remain_seconds": remain,
        "suppressed": restored,
    }


# --------------------------------------------------------------------------- #
# 静态资源
# --------------------------------------------------------------------------- #
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/favicon.ico")
async def favicon() -> FileResponse:
    icon = STATIC_DIR / "favicon.svg"
    if icon.exists():
        return FileResponse(icon, media_type="image/svg+xml")
    return JSONResponse({}, status_code=204)


HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8777"))


def main() -> None:
    global HOST, PORT
    parser = argparse.ArgumentParser(description="Pulse 本机服务状态监控")
    parser.add_argument("--host", default=HOST, help="监听地址，服务器上用 0.0.0.0")
    parser.add_argument("--port", type=int, default=PORT, help="监听端口")
    parser.add_argument("--open", action="store_true", help="启动后自动打开浏览器")
    parser.add_argument("--reload", action="store_true", help="开发模式热重载")
    args = parser.parse_args()

    HOST, PORT = args.host, args.port
    url = f"http://{'127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host}:{args.port}"
    if args.open:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()

    uvicorn.run("app:app" if args.reload else app, host=args.host, port=args.port,
                reload=args.reload, log_level="info", access_log=False)


if __name__ == "__main__":
    main()
