#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Pulse · 本机服务状态监控
------------------------
一个单文件后端 + 静态前端的小型监控面板：

* 实时采集本机 CPU / 内存 / 磁盘 / 网络 / 进程（按服务名聚合）
* 通过 SSE 把每秒的快照推给浏览器，页面内即时刷新
* 超过阈值时在页面内推送告警（右下角消息 + 告警中心 + 可选浏览器通知）
* 仅依赖 fastapi / uvicorn / psutil，可直接搬到自己服务器上跑

本地启动：  python app.py            # 默认 http://127.0.0.1:8777
服务器启动：HOST=0.0.0.0 PORT=8777 PULSE_TOKEN=你的口令 python app.py
"""

from __future__ import annotations

import argparse
import asyncio
import collections
import json
import os
import platform
import socket
import threading
import time
import webbrowser
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import psutil
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
CONFIG_PATH = Path(os.environ.get("PULSE_CONFIG", BASE_DIR / "config.json"))
TOKEN = os.environ.get("PULSE_TOKEN", "").strip()

DEFAULT_CONFIG: Dict[str, Any] = {
    "interval": 2.0,
    "cooldown": 60,  # 同一条告警的最短重复推送间隔（秒）
    "thresholds": {
        "system_cpu": 85.0,
        "system_mem": 85.0,
        "disk": 90.0,
        "service_cpu": 60.0,
        "service_mem_mb": 1024.0,
        "alert_all_services": False,
    },
    # 监控名单：[{"name": "python.exe", "cpu": 40, "mem_mb": 800}]
    "watch": [],
    "exclude": ["Idle", "System Idle Process", "Memory Compression"],
    "notify_browser": True,
    "hide_system": True,
}

CORES = psutil.cpu_count(logical=True) or 1
SYSTEM_USERS = {
    "nt authority\\system",
    "nt authority\\local service",
    "nt authority\\network service",
    "system",
    "localsystem",
    "root",
    "daemon",
}


# --------------------------------------------------------------------------- #
# 配置文件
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
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                return deep_merge(DEFAULT_CONFIG, raw)
            except Exception as exc:  # 配置坏了就回退默认值，别让监控起不来
                print(f"[pulse] 读取配置失败，使用默认值: {exc}")
        return json.loads(json.dumps(DEFAULT_CONFIG))

    def save(self) -> None:
        with self._lock:
            tmp = self.path.with_suffix(".json.tmp")
            tmp.write_text(
                json.dumps(self.data, ensure_ascii=False, indent=2), encoding="utf-8"
            )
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
        th = d.setdefault("thresholds", {})
        for key, value in DEFAULT_CONFIG["thresholds"].items():
            if isinstance(value, bool):
                th[key] = bool(th.get(key, value))
            else:
                try:
                    th[key] = float(th.get(key, value))
                except (TypeError, ValueError):
                    th[key] = value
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
# 采集器
# --------------------------------------------------------------------------- #
def _is_system_name(exclude: List[str], name: str, exe: Optional[str]) -> bool:
    if name in exclude:
        return True
    if exe:
        low = exe.lower()
        if low.startswith("c:\\windows") or low.startswith("/usr/sbin/"):
            return True
    return False


class Sampler(threading.Thread):
    """后台线程：定时采样，保存最新快照 + 系统级历史 + 告警事件。"""

    def __init__(self, store: ConfigStore):
        super().__init__(name="pulse-sampler", daemon=True)
        self.store = store
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._snapshot: Optional[Dict[str, Any]] = None
        self._version = 0
        self._history = collections.deque(maxlen=120)
        self._events: collections.deque = collections.deque(maxlen=120)
        self._event_seq = 0
        self._notify_at: Dict[str, float] = {}
        self._active: Dict[str, str] = {}
        self._ports: Dict[int, List[int]] = {}
        self._ports_at = 0.0
        self._prev_net: Optional[Tuple[float, int, int]] = None
        self._boot = psutil.boot_time()

    # ---------------- 生命周期 ----------------
    def stop(self) -> None:
        self._stop.set()

    def run(self) -> None:
        # 预热：cpu_percent 首次调用只能建立基线
        psutil.cpu_percent(interval=None)
        for proc in psutil.process_iter():
            try:
                proc.cpu_percent(None)
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
        self._stop.wait(1.0)
        while not self._stop.is_set():
            started = time.time()
            try:
                snap = self._collect()
                with self._lock:
                    self._snapshot = snap
                    self._version += 1
                    self._history.append(snap["system"]["cpu"])
            except Exception as exc:  # 单次采样失败不应拖垮整个线程
                print(f"[pulse] 采样异常: {exc!r}")
            interval = float(self.store.data.get("interval", 2.0))
            self._stop.wait(max(0.4, interval - (time.time() - started)))

    # ---------------- 对外读取 ----------------
    def snapshot(self) -> Tuple[Optional[Dict[str, Any]], int]:
        with self._lock:
            return self._snapshot, self._version

    def history(self) -> List[float]:
        with self._lock:
            return list(self._history)

    # ---------------- 采集 ----------------
    def _listen_ports(self) -> Dict[int, List[int]]:
        now = time.time()
        if now - self._ports_at < 10:  # 端口信息变化慢，10 秒刷一次就够
            return self._ports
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
        except (psutil.AccessDenied, PermissionError):
            pass
        except Exception:
            pass
        for ports in mapping.values():
            ports.sort()
        self._ports = mapping
        self._ports_at = now
        return mapping

    def _collect(self) -> Dict[str, Any]:
        cfg = self.store.data
        exclude = cfg.get("exclude", [])
        ports = self._listen_ports()

        vm = psutil.virtual_memory()
        sm = psutil.swap_memory()
        root = os.path.splitdrive(str(BASE_DIR))[0] + os.sep if os.name == "nt" else "/"
        try:
            disk = psutil.disk_usage(root)
        except OSError:
            disk = psutil.disk_usage(".")

        # 网络速率
        net = psutil.net_io_counters()
        now = time.time()
        sent_rate = recv_rate = 0.0
        if self._prev_net:
            prev_t, prev_sent, prev_recv = self._prev_net
            dt = max(0.2, now - prev_t)
            sent_rate = max(0.0, (net.bytes_sent - prev_sent) / dt)
            recv_rate = max(0.0, (net.bytes_recv - prev_recv) / dt)
        self._prev_net = (now, net.bytes_sent, net.bytes_recv)

        procs: List[Dict[str, Any]] = []
        groups: Dict[str, Dict[str, Any]] = {}
        thread_total = 0

        # 注意：这里不采集 cmdline —— 逐个读命令行在 Windows 上很慢，
        # 详情接口里按需读取即可。
        attrs = [
            "pid", "name", "username", "status", "create_time",
            "memory_info", "cpu_percent", "num_threads", "exe",
        ]
        for proc in psutil.process_iter(attrs, ad_value=None):
            info = proc.info
            pid = info.get("pid")
            name = info.get("name") or "unknown"
            if pid in (0, 4) or name in exclude:
                continue
            try:
                rss = int(info["memory_info"].rss) if info.get("memory_info") else 0
            except (AttributeError, TypeError):
                rss = 0
            if rss <= 0 and info.get("status") in (psutil.STATUS_ZOMBIE,):
                continue
            raw_cpu = float(info.get("cpu_percent") or 0.0)
            # 以「单核百分比」为准：100% = 占满一个核心，多线程服务可超过 100%
            # 这样同一套阈值在 8 核 / 64 核机器上的含义一致
            cpu = round(raw_cpu, 2)
            mem_mb = round(rss / 1024 / 1024, 1)
            username = info.get("username") or ""
            exe = info.get("exe")
            threads = int(info.get("num_threads") or 0)
            thread_total += threads
            row = {
                "pid": pid,
                "name": name,
                "cpu": cpu,
                "mem_mb": mem_mb,
                "mem_percent": round(rss / vm.total * 100, 2) if vm.total else 0,
                "status": info.get("status") or "",
                "username": username,
                "threads": threads,
                "started": info.get("create_time") or 0,
                "ports": ports.get(pid, []),
                "exe": exe or "",
                "system": _is_system_name(exclude, name, exe)
                or username.lower() in SYSTEM_USERS,
            }
            procs.append(row)

            g = groups.setdefault(
                name,
                {
                    "name": name,
                    "count": 0,
                    "cpu": 0.0,
                    "mem_mb": 0.0,
                    "pids": [],
                    "ports": [],
                    "threads": 0,
                    "status": row["status"],
                    "username": username,
                    "exe": exe or "",
                    "system": row["system"],
                    "oldest_start": row["started"] or now,
                },
            )
            g["count"] += 1
            g["cpu"] += cpu
            g["mem_mb"] += mem_mb
            g["threads"] += threads
            g["pids"].append(pid)
            for p in row["ports"]:
                if p not in g["ports"]:
                    g["ports"].append(p)
            if row["started"] and (not g["oldest_start"] or row["started"] < g["oldest_start"]):
                g["oldest_start"] = row["started"]
            if not g["exe"] and row["exe"]:
                g["exe"] = row["exe"]
            if g["username"] and g["username"] != username:
                g["username"] = "多个账户"
            g["system"] = g["system"] and row["system"]

        watch_map = {w["name"]: w for w in cfg.get("watch", [])}
        services = list(groups.values())
        for s in services:
            s["cpu"] = round(s["cpu"], 2)
            s["mem_mb"] = round(s["mem_mb"], 1)
            s["ports"].sort()
            s["pids"].sort()
            s["watched"] = s["name"] in watch_map
            s["thresholds"] = {
                "cpu": float(watch_map.get(s["name"], {}).get("cpu", cfg["thresholds"]["service_cpu"])),
                "mem_mb": float(watch_map.get(s["name"], {}).get("mem_mb", cfg["thresholds"]["service_mem_mb"])),
            }
        services.sort(key=lambda x: (-x["mem_mb"], -x["cpu"]))

        # 整机信息
        try:
            load = [round(x, 2) for x in psutil.getloadavg()]
        except (AttributeError, OSError):
            load = []
        system = {
            "cpu": round(psutil.cpu_percent(interval=None), 2),
            "per_core": [round(x, 1) for x in psutil.cpu_percent(percpu=True, interval=None)],
            "mem": {
                "total": vm.total,
                "used": vm.total - vm.available,
                "available": vm.available,
                "percent": round(vm.percent, 1),
            },
            "swap": {
                "total": sm.total,
                "used": sm.used,
                "percent": round(sm.percent, 1),
            },
            "disk": {
                "mount": root,
                "total": disk.total,
                "used": disk.used,
                "free": disk.free,
                "percent": round(disk.percent, 1),
            },
            "net": {
                "sent_rate": round(sent_rate),
                "recv_rate": round(recv_rate),
                "sent_total": net.bytes_sent,
                "recv_total": net.bytes_recv,
            },
            "load": load,
            "proc_count": len(procs),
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

        alerts, events = self._evaluate(system, services, cfg)
        with self._lock:
            history = list(self._history) + [system["cpu"]]
            events_all = list(self._events)
        snap = {
            "ts": now,
            "time": time.strftime("%H:%M:%S", time.localtime(now)),
            "interval": cfg["interval"],
            "host": host,
            "system": system,
            "services": services,
            "alerts": alerts,
            "events": events,
            "history": history[-120:],
            "thresholds": cfg["thresholds"],
            "watch": cfg.get("watch", []),
        }
        return snap

    # ---------------- 告警 ----------------
    def _evaluate(
        self, system: Dict[str, Any], services: List[Dict[str, Any]], cfg: Dict[str, Any]
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        th = cfg["thresholds"]
        now = time.time()
        active: List[Dict[str, Any]] = []
        fresh_events: List[Dict[str, Any]] = []

        def num(v: float) -> str:
            return f"{v:.1f}".rstrip("0").rstrip(".")

        def check(key: str, title: str, value: float, threshold: float, unit: str) -> None:
            if threshold <= 0:
                return
            if value <= threshold:
                if self._active.pop(key, None) is not None:
                    self._emit(fresh_events, key, "ok", title,
                               f"{title}已恢复（{num(value)}{unit} ≤ {num(threshold)}{unit}）",
                               value, threshold)
                return
            level = "critical" if value > threshold * 1.25 else "warn"
            msg = f"{title}：{num(value)}{unit}，超过阈值 {num(threshold)}{unit}"
            active.append({"key": key, "title": title, "level": level,
                           "value": round(value, 1), "threshold": threshold,
                           "message": msg, "ts": now})
            is_new = key not in self._active
            last = self._notify_at.get(key, 0.0)
            if is_new or now - last >= int(cfg.get("cooldown", 60)):
                self._notify_at[key] = now
                self._emit(fresh_events, key, level, title, msg, value, threshold)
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

        # 清理已不存在的服务告警状态
        alive = {a["key"] for a in active}
        for key in list(self._active.keys()):
            if key not in alive:
                self._active.pop(key, None)
                self._notify_at.pop(key, None)

        with self._lock:
            recent = list(self._events)[-40:]
        return active, recent

    def _emit(self, sink: List[Dict[str, Any]], key: str, level: str,
              title: str, message: str, value: float, threshold: float) -> None:
        with self._lock:
            self._event_seq += 1
            event = {
                "id": self._event_seq,
                "key": key,
                "level": level,
                "title": title,
                "message": message,
                "value": round(value, 1),
                "threshold": threshold,
                "ts": time.time(),
                "time": time.strftime("%H:%M:%S", time.localtime()),
            }
            self._events.append(event)
        sink.append(event)


SAMPLER = Sampler(CONFIG)


# --------------------------------------------------------------------------- #
# HTTP 接口
# --------------------------------------------------------------------------- #
@asynccontextmanager
async def lifespan(_: FastAPI):
    if not SAMPLER.is_alive():
        SAMPLER.start()
    print(f"[pulse] 监控已启动 -> http://{HOST}:{PORT}")
    try:
        yield
    finally:
        SAMPLER.stop()


app = FastAPI(title="Pulse 服务监控", version="1.0.0", docs_url="/api/docs", lifespan=lifespan)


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
    return {"ok": True, "version": version, "has_data": snap is not None}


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
        while True:
            if await request.is_disconnected():
                break
            snap, version = SAMPLER.snapshot()
            if snap is not None and version != last:
                last = version
                payload = json.dumps(snap, ensure_ascii=False)
                yield f"data: {payload}\n\n"
            await asyncio.sleep(0.35)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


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


@app.get("/api/service")
async def service_detail(name: str) -> Dict[str, Any]:
    snap, _ = SAMPLER.snapshot()
    if snap is None:
        raise HTTPException(status_code=503, detail="数据尚未就绪")
    svc = next((s for s in snap["services"] if s["name"] == name), None)
    if not svc:
        raise HTTPException(status_code=404, detail="未找到该服务")
    # 先整体取一次基线，短暂间隔后再读，才能得到真实的瞬时 CPU
    handles = []
    for pid in svc["pids"]:
        try:
            p = psutil.Process(pid)
            p.cpu_percent(None)
            handles.append(p)
        except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
            continue
    await asyncio.sleep(0.15)

    details = []
    for p in handles:
        pid = p.pid
        try:
            with p.oneshot():
                details.append({
                    "pid": pid,
                    "cpu": round(p.cpu_percent(None) or 0, 2),
                    "mem_mb": round(p.memory_info().rss / 1024 / 1024, 1),
                    "status": p.status(),
                    "threads": p.num_threads(),
                    "create_time": p.create_time(),
                    "username": p.username(),
                    "exe": p.exe(),
                    "cwd": p.cwd(),
                    "cmdline": " ".join(p.cmdline())[:600],
                    "ports": SAMPLER._ports.get(pid, []),
                })
        except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
            continue
    details.sort(key=lambda x: -x["mem_mb"])
    return {"service": svc, "processes": details}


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

    uvicorn.run(
        "app:app" if args.reload else app,
        host=args.host,
        port=args.port,
        reload=args.reload,
        log_level="info",
        access_log=False,
    )


if __name__ == "__main__":
    main()
