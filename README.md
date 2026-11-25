# Pulse · 本机服务状态监控

一个开箱即用的轻量监控面板：实时看本机跑着的服务（进程）**CPU / 内存 / 端口 / 实例数**，
超过设定阈值时直接在页面里弹消息。单进程启动，既可以挂在 PyCharm 里调试，也可以整个搬到服务器上跑。

- 后端：FastAPI + psutil（一个 `app.py`，无数据库、无外部依赖服务）
- 前端：原生 HTML/CSS/JS，SSE 长连接实时推送，不依赖任何 CDN（内网/离线可用）
- 告警：整机 CPU / 内存 / 磁盘 + 指定服务 CPU / 内存（RSS），页面内 Toast + 告警中心 + 可选浏览器通知

---

## 一、在 PyCharm 里跑起来

1. **打开项目**：`File → Open`，选择 `pulse-monitor` 目录。
2. **配置解释器**：`Settings → Project → Python Interpreter → Add Local Interpreter → Virtualenv`
   （Python 3.9+ 即可，本机实测 3.13）。
3. **安装依赖**：在 PyCharm 的 Terminal 里执行

   ```bash
   pip install -r requirements.txt
   ```

4. **配置运行入口**（二选一）：

   - 直接右键 `app.py → Run 'app'`（`__main__` 里已带 uvicorn 启动逻辑）；
   - 或新建 *Python* 运行配置，Script 选 `app.py`，Parameters 填 `--open`，启动后自动打开浏览器。

5. 浏览器访问 <http://127.0.0.1:8777>，看到数据在动就成了。

> 端口被占用时改 `--port 8777`；想让同局域网同事一起看，用 `--host 0.0.0.0`。

命令行方式：

```bash
python app.py                 # 127.0.0.1:8777
python app.py --port 9000 --open
```

---

## 二、界面说明

| 区域 | 内容 |
| --- | --- |
| 顶部卡片 | 整机 CPU（含每核小条 + 90 点走势）、内存、磁盘、进程/线程、网络瞬时吞吐、开机时长 |
| 告警条 | 当前正在触发的告警（黄=超过阈值，红=超过阈值 1.25 倍） |
| 服务列表 | 按可执行文件名聚合：CPU、内存、监听端口、实例数、启动时间、账户；点表头排序，支持按名称/端口/PID 搜索 |
| 操作列 | 「监控」把服务加入监控名单（之后按它的阈值告警），「详情」看该服务的每个进程（PID/命令行/工作目录/端口） |
| 告警记录 | 最近的触发与恢复记录 |
| 阈值设置 | 整机阈值、服务默认阈值、重复推送间隔、监控名单（可给单个服务单独设阈值） |

几个关键点：

- **服务 CPU 是「相对单核」百分比**：100% = 占满一个核心，多线程服务会出现 200%、400%。
  这样同一套阈值在 8 核和 64 核机器上含义一致；顶部卡片的 CPU 才是整机占比。
- **服务内存取 RSS 常驻内存**，按服务名把多个进程相加（比如 `chrome.exe` 20 个进程合计）。
- **告警去重**：同一条告警在 `cooldown`（默认 60 秒）内只推一次，指标回落后会补一条「已恢复」。
- 列表默认隐藏系统进程（`svchost.exe` 之类），可在设置里改。

---

## 三、配置

首次运行会生成 `config.json`（也可用环境变量 `PULSE_CONFIG` 指向别的路径）：

```json
{
  "interval": 2.0,
  "cooldown": 60,
  "thresholds": {
    "system_cpu": 85.0,
    "system_mem": 85.0,
    "disk": 90.0,
    "service_cpu": 60.0,
    "service_mem_mb": 1024.0,
    "alert_all_services": false
  },
  "watch": [],
  "exclude": ["Idle", "System Idle Process", "Memory Compression"],
  "notify_browser": true,
  "hide_system": true
}
```

- `alert_all_services: true` → 所有非系统服务都套用默认阈值；默认 `false` 时只对 `watch` 里的服务告警
  （推荐做法：只盯你关心的几个服务，避免满屏告警）。
- `watch` 条目可单独覆盖阈值：`{"name": "python.exe", "cpu": 40, "mem_mb": 800}`。
- 页面上的「阈值设置」保存后立即写回 `config.json`，无需重启。

---

## 四、接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/stream` | SSE，每个采样周期推一份完整快照 |
| GET | `/api/snapshot` | 最近一份快照（脚本/巡检可用） |
| GET | `/api/service?name=python.exe` | 单个服务的进程明细 |
| GET/POST | `/api/config` | 读取 / 更新配置（浅合并） |
| POST | `/api/watch`、DELETE `/api/watch/{name}` | 增删监控名单 |
| GET | `/api/health` | 存活与采样版本号 |

`/api/snapshot` 返回结构（节选）：

```json
{
  "time": "10:49:38",
  "host": {"name": "WIN-xxx", "os": "Windows 11", "cores": 32, "uptime": 93089},
  "system": {"cpu": 3.0, "mem": {"percent": 38.5}, "disk": {"percent": 19.9}, "net": {"recv_rate": 10240}},
  "services": [{"name": "python.exe", "cpu": 35.8, "mem_mb": 68.2, "count": 1, "ports": [8777], "watched": false}],
  "alerts": [{"key": "svc:python.exe:cpu", "level": "warn", "message": "python.exe CPU：78%，超过阈值 60%"}]
}
```

---

## 五、部署到服务器

### 1. 直接跑（Linux）

```bash
pip install -r requirements.txt
HOST=0.0.0.0 PORT=8777 PULSE_TOKEN='换个长口令' python app.py
```

带 `PULSE_TOKEN` 后，所有 `/api/*` 都需要 `?token=xxx` 或 `X-Token` 头；
浏览器访问 `http://服务器:8777/?token=换个长口令` 一次即可（会记到 localStorage）。

### 2. systemd

```bash
sudo cp deploy/pulse-monitor.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now pulse-monitor
```

`deploy/pulse-monitor.service` 里按实际路径改 `WorkingDirectory` / `ExecStart`，口令写在 `Environment=`。

### 3. Docker

```bash
docker build -t pulse-monitor .
docker run -d --name pulse -p 8777:8777 -e PULSE_TOKEN=your-token \
  --pid=host -v /proc:/proc:ro pulse-monitor
```

> 容器默认只能看到容器内的进程，`--pid=host` 才能监控宿主机；CPU/内存等整体指标同理。

### 4. 反向代理（Nginx）

SSE 需要关掉缓冲，否则页面会「一次性刷一堆」：

```nginx
location / {
    proxy_pass http://127.0.0.1:8777;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
```

### 5. 安全提醒

面板能读进程命令行、工作目录，**不要不带口令地暴露到公网**；建议只开在内网或加 Nginx Basic Auth。

---

## 六、常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 有些进程内存显示 0 或路径为空 | 非管理员权限读不到其他用户进程的细节，属正常；Linux 用 systemd 以 root 跑可解 |
| 服务 CPU 一直是 0.0 | 进程确实空闲（psutil 按两次采样差值算），切到别的窗口/发起请求后会跳动 |
| 页面一直「重连中」 | 检查端口/防火墙；用了 Nginx 记得 `proxy_buffering off` |
| 端口被占用 | `python app.py --port 9000`，或先关掉占用进程 |
| 想监控某个具体服务而非进程名 | 目前按可执行文件名聚合，同名多实例会合并；后续可按命令行关键字匹配（`/api/service` 已返回 cmdline） |
