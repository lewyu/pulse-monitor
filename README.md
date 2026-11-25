# Pulse · 本机服务状态监控

实时看本机跑着的服务（进程）：**CPU / 内存 / 端口 / 实例数 / 趋势**，超过阈值直接在页面里弹消息。
单进程启动，既能挂在 PyCharm 里调，也能整个搬到服务器上跑。

- 后端：FastAPI + psutil（单文件 `app.py`，无数据库、无外部服务）
- 前端：原生 HTML/CSS/JS，SSE 推送 + 增量渲染，不依赖任何 CDN（内网/离线可用）
- 采集：Windows 走 `NtQuerySystemInformation` 一次拿全量进程，Linux/macOS 走 psutil

---

## 一、在 PyCharm 里跑起来

1. `File → Open` 选择 `pulse-monitor` 目录。
2. `Settings → Project → Python Interpreter` 新建 Virtualenv（Python 3.9+，本机实测 3.13）。
3. Terminal 里 `pip install -r requirements.txt`。
4. 右键 `app.py → Run`，或新建运行配置，Parameters 填 `--open` 启动后自动开浏览器。

```bash
python app.py                 # 127.0.0.1:8777
python app.py --port 9000 --open
```

浏览器打开 <http://127.0.0.1:8777> 即可。

---

## 二、性能：为什么这一版不卡

旧实现里每次采样都逐个 `psutil.Process(pid)` 读属性，本机实测 **≈8ms/进程 × 380 进程 ≈ 3.2 秒**，
比 2 秒的采样间隔还长 —— 采集线程一直满载，HTTP 请求被拖慢，点「监控」自然卡。

这一版做了四件事：

| 优化 | 做法 | 效果（本机 32 核 / 380 进程） |
| --- | --- | --- |
| 批量采集 | Windows 用 `NtQuerySystemInformation(SystemProcessInformation)` 一次拿 PID/CPU 时间/工作集/线程数/会话 | 3.2s → **单轮约 17ms**（纯查询 4ms，其余为聚合与告警评估） |
| 慢操作解耦 | 路径/账户补全放到独立线程（Enricher，每批 32 个 PID）；端口扫描独立线程每 15s 一次 | 主循环不再被阻塞 |
| 前端增量更新 | 表格行按服务名复用 DOM，只改变化了的单元格；排序未变时不动节点 | 100+ 行刷新从整表重绘降到 1~2ms |
| 乐观交互 | 点「监控」立即改本地状态并更新该行，再发请求；失败才回滚 | 点击无等待感 |

快照里带 `cost_ms`（单轮采集耗时），页面顶部「采集耗时」就是它，可直接核对。

---

## 三、界面

| 区域 | 内容 |
| --- | --- |
| 顶部 | 主机信息、连接状态、静音、主题切换、设置 |
| 统计条 | 服务数 / 进程 / 线程 / 监控中 / 告警 / 采集耗时 / 已运行 |
| 概览卡 | CPU（每核小条 + 走势）、内存、磁盘、网络吞吐 |
| 告警条 | 当前触发中的告警（黄 = 超阈值，红 = 超 1.25 倍，灰 = 静音中） |
| 服务列表 | 按可执行文件名聚合；表头排序、搜索（名称/端口/PID/账户）、系统进程/仅监控/仅端口过滤、导出 CSV |
| 详情弹窗 | 统计卡片 + 近 5 分钟 CPU/内存双轴走势 + 每个进程的 PID/CPU/内存/线程/会话/启动时间/端口，3 秒自动刷新 |
| 告警记录 | 触发、恢复、服务重启/退出，最多保留 200 条（展示最近 40 条） |

几个约定：

- **服务 CPU 是「相对单核」百分比**：100% = 占满一个核心，多线程服务会到 200%、400%，
  这样同一套阈值在 8 核和 64 核机器上含义一致；顶部卡片的 CPU 才是整机占比。
- **服务内存 = RSS 常驻内存**，同名多进程相加（如 `msedge.exe` 20 个进程合计）。
- 列表默认隐藏系统进程（会话 0 / 系统账户 / `C:\Windows` 下的程序），可在设置里放开。

快捷键：`/` 搜索、`T` 主题、`M` 静音菜单、`R` 立即刷新、`Esc` 关闭弹窗。

---

## 四、告警

- **整机**：CPU / 内存 / 磁盘使用率。
- **服务**：CPU / 内存（RSS），只对「监控名单」生效；勾选「对所有非系统服务生效」则全量套用默认阈值。
- **持续时长防抖**：默认连续超标 4 秒才推送，避免瞬时尖刺刷屏（`sustain_seconds`）。
- **去重**：同一条告警默认 60 秒内只推一次，指标回落会补一条「已恢复」。
- **静音**：顶栏铃铛可静音 15/30/60 分钟，或选「永久静音」（铃铛变实心红，菜单标题显示"永久静音中"）。期间只采集不推送，告警仍显示为灰色；被抑制的告警（含服务退出这类事件）会记下，解除静音时补一条汇总并把仍超标的项立刻重推一次。永久静音重启后依然有效，只有手动「取消静音」才会解除。
- **服务变动**：监控名单里的服务出现新实例/整体退出时，推送一条提示（`info` / `warn`）。
- 推送形式：页面右下角 Toast（带倒计时）、告警记录、可选浏览器系统通知。

---

## 五、配置

首次运行生成 `config.json`（可用 `PULSE_CONFIG` 指定路径），页面「设置」保存后立即生效：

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
    "alert_all_services": false,
    "sustain_seconds": 4.0
  },
  "watch": [{"name": "python.exe", "cpu": 40, "mem_mb": 800}],
  "exclude": ["Idle", "System Idle Process", "Memory Compression", "Registry"],
  "notify_browser": true,
  "hide_system": true,
  "mute_until": 0.0
}
```

- `watch` 里的条目可单独覆盖阈值，不填则用默认值。
- `hide_system` 只影响列表默认过滤，不影响采集或告警判断。
- `mute_until` 是静音截止时间戳，页面上的静音按钮会写它；「永久静音」写入哨兵值 `4102444800`（2100-01-01），
  不写 `Infinity` 是因为 JSON 里它不合法、前端 `JSON.parse` 会直接失败。快照里同时给出 `mute_forever` 布尔值。

---

## 六、接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/stream` | SSE，每个采样周期推一份完整快照，空闲 15s 发心跳 |
| GET | `/api/snapshot` | 最近一份快照（脚本/巡检可用） |
| GET | `/api/history?name=python.exe&limit=180` | 服务或 `__system__` 的历史点 `[ts, cpu, mem]` |
| GET | `/api/service?name=python.exe` | 单个服务的进程明细 |
| GET/POST | `/api/config` | 读取 / 更新配置（浅合并） |
| POST | `/api/watch`、DELETE `/api/watch/{name}` | 增删监控名单 |
| POST | `/api/mute` | `{"minutes": 15}` 定时静音、`{"minutes": 0}` 取消、`{"forever": true}` 永久静音；返回 `muted` / `forever` / `remain_seconds` / `suppressed`（本次解除静音补报的条数），`minutes` 上限 1440 |
| GET | `/api/health` | 存活、采样版本号、采集源 |

快照结构（节选）：

```json
{
  "time": "11:03:12",
  "cost_ms": 5.2,
  "source": "ntquery",
  "host": {"name": "WIN-xxx", "os": "Windows 11", "cores": 32, "uptime": 93089},
  "system": {"cpu": 3.0, "mem": {"percent": 38.5}, "disk": {"percent": 19.9}},
  "services": [{"name": "python.exe", "cpu": 35.8, "mem_mb": 68.2, "count": 1,
                "ports": [8777], "watched": true, "system": false}],
  "alerts": [{"key": "svc:python.exe:cpu", "level": "warn", "message": "python.exe CPU：78%，超过阈值 60%"}],
  "events": [{"id": 12, "level": "warn", "time": "11:02:41", "message": "..."}],
  "mute_until": 0
}
```

---

## 七、部署到服务器

### 1. 直接跑

```bash
pip install -r requirements.txt
HOST=0.0.0.0 PORT=8777 PULSE_TOKEN='换个长口令' python app.py
```

带 `PULSE_TOKEN` 后所有 `/api/*` 需要 `?token=xxx` 或 `X-Token` 头；
浏览器访问 `http://服务器:8777/?token=换个长口令` 一次即可（记到 localStorage）。

### 2. systemd

```bash
sudo cp deploy/pulse-monitor.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now pulse-monitor
```

### 3. Docker

```bash
docker build -t pulse-monitor .
docker run -d --name pulse -p 8777:8777 -e PULSE_TOKEN=your-token \
  --pid=host -v /proc:/proc:ro pulse-monitor
```

> 容器默认只看得到容器内进程，`--pid=host` 才能监控宿主机。

### 4. Nginx 反代

SSE 必须关缓冲，否则页面会「攒一波一次性刷」：

```nginx
location / {
    proxy_pass http://127.0.0.1:8777;
    proxy_http_version 1.1;
    proxy_set_header Connection '';
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
```

面板能读到进程路径、账户，**不要不带口令暴露公网**。

---

## 八、常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 部分进程内存为 0、路径为空 | 非管理员读不到其他用户/受保护进程的细节，正常；Linux 用 root 跑可解 |
| 服务 CPU 长期 0.0 | 进程确实空闲（按两次采样差值计算），有请求时会跳动 |
| 页面「重连中」 | 检查端口/防火墙；Nginx 记得 `proxy_buffering off` |
| 采集耗时突然变大 | Windows 上进程数暴涨时会慢一点（本机 380 进程单轮约 17ms）；可在设置里调大采样间隔 |
| 想按命令行区分同名服务 | 目前按可执行文件名聚合；如果需要，可扩展为按 cmdline 关键字分组 |
