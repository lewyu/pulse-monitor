/* Pulse 前端逻辑：SSE 接收快照 -> 渲染 -> 阈值告警推送 */
(() => {
  'use strict';

  const TOKEN = new URLSearchParams(location.search).get('token')
    || localStorage.getItem('pulse_token') || '';
  if (TOKEN) localStorage.setItem('pulse_token', TOKEN);

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const state = {
    snap: null,
    cfg: null,
    sort: 'mem_mb',
    dir: -1,
    q: '',
    showSystem: false,
    onlyWatched: false,
    onlyPorts: false,
    tab: 'services',
    lastEventId: 0,
    hist: { cpu: [], mem: [] },
    toastCooldown: new Map(),
    detailName: null,
    coreBars: [],
  };

  // ---------------------------------------------------------------- 工具
  const apiUrl = (path) => TOKEN
    ? path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN)
    : path;

  async function api(path, opts = {}) {
    const res = await fetch(apiUrl(path), {
      ...opts,
      headers: { 'Content-Type': 'application/json', 'X-Token': TOKEN, ...(opts.headers || {}) },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`);
    }
    return res.json();
  }

  function fmtBytes(v, digits = 1) {
    if (v == null || isNaN(v)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let n = Number(v);
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
    return `${n.toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
  }
  const fmtRate = (v) => `${fmtBytes(v, 1)}/s`;

  function fmtUptime(sec) {
    if (!sec || sec < 0) return '—';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d) return `${d} 天 ${h} 小时`;
    if (h) return `${h} 小时 ${m} 分`;
    return `${m} 分钟`;
  }

  function fmtStart(ts) {
    if (!ts) return '—';
    const d = new Date(ts * 1000);
    const now = Date.now();
    const pad = (n) => String(n).padStart(2, '0');
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (now - d.getTime() < 86400000) return hm;
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  }

  const levelOf = (value, threshold) => {
    if (!threshold || threshold <= 0) return '';
    if (value > threshold * 1.25) return 'danger';
    if (value > threshold) return 'warn';
    return '';
  };

  // ---------------------------------------------------------------- 折线图
  function drawSpark(canvas, data, color, forceMax) {
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 200;
    const h = canvas.clientHeight || 46;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!data || data.length < 2) return;

    const maxV = forceMax || Math.max(10, ...data) * 1.2;
    const pad = 2;
    const stepX = (w - pad * 2) / (data.length - 1);
    const y = (v) => h - pad - (Math.min(v, maxV) / maxV) * (h - pad * 2);

    // 网格线
    ctx.strokeStyle = 'rgba(16,24,40,.06)';
    ctx.lineWidth = 1;
    [0.33, 0.66].forEach((r) => {
      ctx.beginPath();
      ctx.moveTo(0, Math.round(h * r) + 0.5);
      ctx.lineTo(w, Math.round(h * r) + 0.5);
      ctx.stroke();
    });

    // 面积
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, color.replace('rgb', 'rgba').replace(')', ',.22)'));
    grad.addColorStop(1, color.replace('rgb', 'rgba').replace(')', ',0)'));
    ctx.beginPath();
    ctx.moveTo(pad, y(data[0]));
    data.forEach((v, i) => ctx.lineTo(pad + i * stepX, y(v)));
    ctx.lineTo(pad + (data.length - 1) * stepX, h);
    ctx.lineTo(pad, h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // 折线
    ctx.beginPath();
    data.forEach((v, i) => {
      const px = pad + i * stepX;
      const py = y(v);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // 末端点
    const lx = pad + (data.length - 1) * stepX;
    ctx.beginPath();
    ctx.arc(lx, y(data[data.length - 1]), 2.4, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }

  // ---------------------------------------------------------------- 渲染
  function renderKpis(snap) {
    const sys = snap.system;
    $('hostLine').textContent = `${snap.host.name} · ${snap.host.os} · ${snap.host.cores} 逻辑核`
      + ` · Python ${snap.host.python}`;
    $('coreCount').textContent = `${snap.host.cores} 核`;

    $('kpiCpu').textContent = sys.cpu.toFixed(1);
    $('kpiMem').textContent = sys.mem.percent.toFixed(1);
    $('memSub').textContent = `${fmtBytes(sys.mem.used)} / ${fmtBytes(sys.mem.total)}`;
    $('kpiDisk').textContent = sys.disk.percent.toFixed(1);
    $('diskMount').textContent = sys.disk.mount;
    $('diskFoot').textContent = `已用 ${fmtBytes(sys.disk.used)} · 可用 ${fmtBytes(sys.disk.free)}`;

    const memBar = $('memBar');
    memBar.style.width = `${Math.min(100, sys.mem.percent)}%`;
    memBar.className = levelOf(sys.mem.percent, snap.thresholds.system_mem);
    const diskBar = $('diskBar');
    diskBar.style.width = `${Math.min(100, sys.disk.percent)}%`;
    diskBar.className = levelOf(sys.disk.percent, snap.thresholds.disk);

    $('kpiProc').textContent = sys.proc_count;
    $('threadFoot').textContent = `线程总数 ${sys.thread_count}`;
    $('loadFoot').textContent = sys.load && sys.load.length
      ? `负载 ${sys.load.join(' / ')}` : `交换分区 ${sys.swap.percent}%`;

    $('netDown').textContent = fmtRate(sys.net.recv_rate);
    $('netUp').textContent = fmtRate(sys.net.sent_rate);
    $('netTotal').textContent = `累计 ↓${fmtBytes(sys.net.recv_total)} · ↑${fmtBytes(sys.net.sent_total)}`;

    $('kpiUptime').textContent = fmtUptime(snap.host.uptime);
    $('osFoot').textContent = snap.host.os;
    $('updateFoot').textContent = `更新于 ${snap.time}`;

    // 历史曲线
    state.hist.cpu.push(sys.cpu);
    state.hist.mem.push(sys.mem.percent);
    if (state.hist.cpu.length > 90) state.hist.cpu.shift();
    if (state.hist.mem.length > 90) state.hist.mem.shift();
    drawSpark($('sparkCpu'), state.hist.cpu, 'rgb(99,102,241)', 100);
    drawSpark($('sparkMem'), state.hist.mem, 'rgb(14,165,164)', 100);

    // 每核占用
    const strip = $('coresStrip');
    const per = sys.per_core || [];
    if (state.coreBars.length !== per.length) {
      strip.innerHTML = per.map(() => '<i><b></b></i>').join('');
      state.coreBars = Array.from(strip.querySelectorAll('b'));
    }
    per.forEach((v, i) => {
      const bar = state.coreBars[i];
      if (bar) {
        bar.style.width = `${Math.min(100, v)}%`;
        bar.style.background = v > 80 ? '#ef4444' : v > 55 ? '#f59e0b' : '#8b93f8';
      }
    });
  }

  function renderAlertBar(snap) {
    const bar = $('alertBar');
    if (!snap.alerts.length) {
      bar.innerHTML = '<span class="alert-idle">指标正常，暂无告警</span>';
      return;
    }
    bar.innerHTML = snap.alerts.map((a) => {
      const val = a.key.includes(':mem') ? `${Math.round(a.value)} MB` : `${a.value}%`;
      return `<span class="chip ${a.level}" title="${esc(a.message)}">
        <b>${esc(a.title)}</b> ${esc(val)} / ${esc(a.threshold)}${a.key.includes(':mem') ? ' MB' : '%'}
      </span>`;
    }).join('');
  }

  function filterServices(snap) {
    const q = state.q.trim().toLowerCase();
    let list = snap.services.filter((s) => {
      if (!state.showSystem && s.system) return false;
      if (state.onlyWatched && !s.watched) return false;
      if (state.onlyPorts && !s.ports.length) return false;
      if (!q) return true;
      return s.name.toLowerCase().includes(q)
        || s.ports.some((p) => String(p).includes(q))
        || s.pids.some((p) => String(p).includes(q))
        || (s.username || '').toLowerCase().includes(q);
    });
    const key = state.sort;
    list.sort((a, b) => {
      if (key === 'name') return a.name.localeCompare(b.name) * state.dir;
      return ((a[key] || 0) - (b[key] || 0)) * state.dir;
    });
    return list;
  }

  function renderServices(snap) {
    const body = $('svcBody');
    const list = filterServices(snap);
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="8" class="empty">没有匹配的服务</td></tr>';
      return;
    }
    const maxMem = Math.max(1, ...list.map((s) => s.mem_mb));
    const alertKeys = new Set(snap.alerts.map((a) => a.key));

    body.innerHTML = list.map((s) => {
      const cpuCls = levelOf(s.cpu, s.thresholds.cpu);
      const memCls = levelOf(s.mem_mb, s.thresholds.mem_mb);
      const rowAlert = alertKeys.has(`svc:${s.name}:cpu`) || alertKeys.has(`svc:${s.name}:mem`);
      const ports = s.ports.slice(0, 3).map((p) => `<span class="tag">${p}</span>`).join('')
        + (s.ports.length > 3 ? `<span class="tag">+${s.ports.length - 3}</span>` : '');
      return `<tr class="${s.watched ? 'watched' : ''} ${rowAlert ? 'alert-row' : ''}" data-name="${esc(s.name)}">
        <td>
          <div class="svc-name">
            ${s.watched ? '<i class="watch-mini" title="已在监控名单"></i>' : ''}
            <span class="nm" title="${esc(s.exe || s.name)}">${esc(s.name)}</span>
            ${s.system ? '<span class="sys">系统</span>' : ''}
          </div>
        </td>
        <td>
          <div class="cell-metric" title="占整机 CPU 百分比">
            <span class="num">${s.cpu.toFixed(1)}%</span>
            <span class="mini-bar"><span class="${cpuCls}" style="width:${Math.min(100, s.cpu)}%"></span></span>
          </div>
        </td>
        <td>
          <div class="cell-metric" title="常驻内存 ${s.mem_mb} MB">
            <span class="num">${s.mem_mb >= 1024 ? (s.mem_mb / 1024).toFixed(2) + 'G' : s.mem_mb.toFixed(0) + 'M'}</span>
            <span class="mini-bar"><span class="${memCls}" style="width:${Math.min(100, (s.mem_mb / maxMem) * 100)}%"></span></span>
          </div>
        </td>
        <td><div class="tags">${ports || '<span class="dim">—</span>'}</div></td>
        <td>${s.count}</td>
        <td class="dim">${fmtStart(s.oldest_start)}</td>
        <td class="dim" title="${esc(s.username)}">${esc((s.username || '—').slice(0, 18))}</td>
        <td class="ops">
          <button class="link-btn" data-act="${s.watched ? 'unwatch' : 'watch'}">${s.watched ? '取消' : '监控'}</button>
          <button class="link-btn muted" data-act="detail">详情</button>
        </td>
      </tr>`;
    }).join('');
  }

  function renderEvents(snap) {
    const list = $('eventList');
    $('eventCount').textContent = String(snap.events.length);
    if (!snap.events.length) {
      list.innerHTML = '<li class="empty">暂无告警记录</li>';
      return;
    }
    list.innerHTML = snap.events.slice().reverse().map((e) => `
      <li>
        <span class="t">${esc(e.time)}</span>
        <span class="lvl ${esc(e.level)}"></span>
        <span class="msg">${esc(e.message)}</span>
      </li>`).join('');
  }

  function render(snap) {
    state.snap = snap;
    renderKpis(snap);
    renderAlertBar(snap);
    renderServices(snap);
    renderEvents(snap);
    $('footRight').textContent = `快照 ${snap.time} · ${snap.services.length} 个服务 · ${snap.interval}s 采样`;
    handleEvents(snap);
    if (state.cfg) syncFormFromConfig(state.cfg);
  }

  // ---------------------------------------------------------------- 告警推送
  function handleEvents(snap) {
    const events = snap.events || [];
    if (!events.length) return;
    if (!state.lastEventId) { // 首屏不重复推送历史事件
      state.lastEventId = Math.max(...events.map((e) => e.id));
      return;
    }
    const fresh = events.filter((e) => e.id > state.lastEventId);
    if (!fresh.length) return;
    state.lastEventId = Math.max(...fresh.map((e) => e.id));
    fresh.forEach((e) => {
      showToast(e);
      browserNotify(e);
    });
  }

  function showToast(e) {
    const box = $('toasts');
    const el = document.createElement('div');
    const titles = { warn: '阈值告警', critical: '严重告警', ok: '已恢复' };
    el.className = `toast ${e.level}`;
    el.innerHTML = `<div class="tt"><span>${titles[e.level] || '提示'} · ${esc(e.title)}</span><time>${esc(e.time)}</time></div>
      <div class="tm">${esc(e.message)}</div>`;
    el.addEventListener('click', () => dismiss(el));
    box.appendChild(el);
    const ttl = e.level === 'critical' ? 12000 : 6000;
    setTimeout(() => dismiss(el), ttl);
    while (box.children.length > 5) dismiss(box.firstElementChild);
  }

  function dismiss(el) {
    if (!el || el.classList.contains('leaving')) return;
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 240);
  }

  function browserNotify(e) {
    const cfg = state.cfg;
    if (!cfg || !cfg.notify_browser) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (e.level === 'ok') return;
    try {
      new Notification(`Pulse · ${e.title}`, { body: e.message, tag: `pulse-${e.key}`, silent: false });
    } catch (_) { /* 忽略通知失败 */ }
  }

  // ---------------------------------------------------------------- 交互
  function bindTabs() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.tab = btn.dataset.tab;
        $('tabServices').classList.toggle('hidden', state.tab !== 'services');
        $('tabEvents').classList.toggle('hidden', state.tab !== 'events');
      });
    });
  }

  function bindTable() {
    const body = $('svcBody');
    body.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      const tr = btn.closest('tr');
      const name = tr && tr.dataset.name;
      if (!name) return;
      const act = btn.dataset.act;
      btn.disabled = true;
      try {
        if (act === 'watch') await api('/api/watch', { method: 'POST', body: JSON.stringify({ name }) });
        if (act === 'unwatch') await api(`/api/watch/${encodeURIComponent(name)}`, { method: 'DELETE' });
        if (act === 'detail') openDetail(name);
        if (act !== 'detail') {
          await loadConfig();
          refresh();
        }
      } catch (err) {
        showToast({ level: 'warn', title: '操作失败', message: err.message, time: '' });
      } finally {
        btn.disabled = false;
      }
    });

    document.querySelectorAll('th.sortable').forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (state.sort === key) state.dir = -state.dir;
        else { state.sort = key; state.dir = key === 'name' ? 1 : -1; }
        document.querySelectorAll('th.sortable').forEach((x) => x.classList.remove('sorted', 'asc'));
        th.classList.add('sorted');
        if (state.dir === 1) th.classList.add('asc');
        if (state.snap) renderServices(state.snap);
      });
    });

    $('searchInput').addEventListener('input', (e) => {
      state.q = e.target.value;
      if (state.snap) renderServices(state.snap);
    });
    $('showSystem').addEventListener('change', (e) => {
      state.showSystem = e.target.checked;
      if (state.snap) renderServices(state.snap);
    });
    $('onlyWatched').addEventListener('change', (e) => {
      state.onlyWatched = e.target.checked;
      if (state.snap) renderServices(state.snap);
    });
    $('onlyPorts').addEventListener('change', (e) => {
      state.onlyPorts = e.target.checked;
      if (state.snap) renderServices(state.snap);
    });
  }

  async function refresh() {
    try {
      const snap = await api('/api/snapshot');
      render(snap);
    } catch (_) { /* 采集器可能还没出第一份数据 */ }
  }

  // ---------------------------------------------------------------- 设置弹窗
  async function loadConfig() {
    state.cfg = await api('/api/config');
    return state.cfg;
  }

  function syncFormFromConfig(cfg) {
    if ($('settingsModal').classList.contains('hidden')) return;
    // 表单已打开时不覆盖用户正在编辑的内容
  }

  function fillSettings(cfg) {
    const th = cfg.thresholds;
    $('thSystemCpu').value = th.system_cpu;
    $('thSystemMem').value = th.system_mem;
    $('thDisk').value = th.disk;
    $('thSvcCpu').value = th.service_cpu;
    $('thSvcMem').value = th.service_mem_mb;
    $('thCooldown').value = cfg.cooldown;
    $('thAlertAll').checked = !!th.alert_all_services;
    $('thHideSystem').checked = !!cfg.hide_system;
    $('thBrowserNotify').checked = !!cfg.notify_browser;
    $('intervalSel').value = String(cfg.interval);
    renderWatchList(cfg.watch || []);
  }

  function renderWatchList(watch) {
    const box = $('watchList');
    if (!watch.length) {
      box.innerHTML = '<p class="empty small">还没有监控的服务，回列表点「监控」添加</p>';
      return;
    }
    box.innerHTML = watch.map((w) => `
      <div class="watch-row" data-name="${esc(w.name)}">
        <span class="wn" title="${esc(w.name)}">${esc(w.name)}</span>
        <input type="number" min="1" placeholder="CPU%" value="${w.cpu != null ? w.cpu : ''}" data-f="cpu" />
        <input type="number" min="1" placeholder="内存 MB" value="${w.mem_mb != null ? w.mem_mb : ''}" data-f="mem_mb" />
        <button class="rm" type="button" title="移出监控名单">✕</button>
      </div>`).join('');
    box.querySelectorAll('.rm').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('.watch-row');
        row.remove();
        if (!box.querySelector('.watch-row')) {
          box.innerHTML = '<p class="empty small">还没有监控的服务，回列表点「监控」添加</p>';
        }
      });
    });
  }

  async function saveSettings() {
    const watch = Array.from(document.querySelectorAll('#watchList .watch-row')).map((row) => {
      const item = { name: row.dataset.name };
      const cpu = row.querySelector('[data-f="cpu"]').value;
      const mem = row.querySelector('[data-f="mem_mb"]').value;
      if (cpu !== '') item.cpu = Number(cpu);
      if (mem !== '') item.mem_mb = Number(mem);
      return item;
    });
    const patch = {
      thresholds: {
        system_cpu: Number($('thSystemCpu').value),
        system_mem: Number($('thSystemMem').value),
        disk: Number($('thDisk').value),
        service_cpu: Number($('thSvcCpu').value),
        service_mem_mb: Number($('thSvcMem').value),
        alert_all_services: $('thAlertAll').checked,
      },
      cooldown: Number($('thCooldown').value),
      hide_system: $('thHideSystem').checked,
      notify_browser: $('thBrowserNotify').checked,
      watch,
    };
    try {
      state.cfg = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      state.showSystem = !state.cfg.hide_system;
      $('showSystem').checked = state.showSystem;
      $('intervalSel').value = String(state.cfg.interval);
      closeModal($('settingsModal'));
      if (state.cfg.notify_browser && 'Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
      }
      showToast({ level: 'ok', title: '设置已保存', message: '新的阈值立即生效', time: '' });
    } catch (err) {
      showToast({ level: 'warn', title: '保存失败', message: err.message, time: '' });
    }
  }

  // ---------------------------------------------------------------- 详情弹窗
  async function openDetail(name) {
    state.detailName = name;
    $('detailTitle').textContent = name;
    $('detailBody').innerHTML = '<p class="empty">加载中…</p>';
    openModal($('detailModal'));
    try {
      const data = await api(`/api/service?name=${encodeURIComponent(name)}`);
      const svc = data.service;
      const rows = data.processes.map((p) => `
        <tr>
          <td>${p.pid}</td>
          <td>${p.cpu.toFixed(1)}%</td>
          <td>${p.mem_mb.toFixed(1)} MB</td>
          <td>${p.threads}</td>
          <td class="dim">${esc(p.status)}</td>
          <td class="dim">${fmtStart(p.create_time)}</td>
          <td class="dim" title="${esc(p.cmdline)}">${esc((p.cmdline || p.exe || '').slice(0, 70))}</td>
        </tr>`).join('');
      $('detailBody').innerHTML = `
        <div class="detail-grid">
          <div class="box"><span>实例数</span><strong>${svc.count}</strong></div>
          <div class="box"><span>CPU</span><strong>${svc.cpu.toFixed(1)}%</strong></div>
          <div class="box"><span>内存</span><strong>${fmtBytes(svc.mem_mb * 1024 * 1024)}</strong></div>
          <div class="box"><span>线程</span><strong>${svc.threads}</strong></div>
          <div class="box"><span>监听端口</span><strong>${svc.ports.join(', ') || '—'}</strong></div>
          <div class="box"><span>账户</span><strong style="font-size:12px">${esc(svc.username || '—')}</strong></div>
        </div>
        <p class="detail-exe">路径：${esc(svc.exe || '（无访问权限）')}</p>
        <table class="table">
          <thead><tr><th>PID</th><th>CPU</th><th>内存</th><th>线程</th><th>状态</th><th>启动于</th><th>命令行</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="7" class="empty">进程已退出</td></tr>'}</tbody>
        </table>`;
    } catch (err) {
      $('detailBody').innerHTML = `<p class="empty">加载失败：${esc(err.message)}</p>`;
    }
  }

  // ---------------------------------------------------------------- 弹窗控制
  const openModal = (el) => el.classList.remove('hidden');
  const closeModal = (el) => el.classList.add('hidden');

  function bindModals() {
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.closest('.modal')));
    });
    document.querySelectorAll('.modal').forEach((m) => {
      m.addEventListener('click', (e) => { if (e.target === m) closeModal(m); });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') document.querySelectorAll('.modal:not(.hidden)').forEach(closeModal);
    });
    $('settingsBtn').addEventListener('click', async () => {
      try {
        const cfg = await loadConfig();
        fillSettings(cfg);
        openModal($('settingsModal'));
      } catch (err) {
        showToast({ level: 'warn', title: '读取配置失败', message: err.message, time: '' });
      }
    });
    $('saveSettings').addEventListener('click', saveSettings);
    $('intervalSel').addEventListener('change', async (e) => {
      try {
        state.cfg = await api('/api/config', {
          method: 'POST', body: JSON.stringify({ interval: Number(e.target.value) }),
        });
      } catch (err) {
        showToast({ level: 'warn', title: '设置失败', message: err.message, time: '' });
      }
    });
  }

  // ---------------------------------------------------------------- 连接
  function setConn(ok, text) {
    const pill = $('connPill');
    pill.classList.toggle('on', ok);
    pill.classList.toggle('off', !ok);
    $('connText').textContent = text;
  }

  async function start() {
    bindTabs();
    bindTable();
    bindModals();
    try {
      state.cfg = await loadConfig();
      state.showSystem = !state.cfg.hide_system;
      $('showSystem').checked = state.showSystem;
      $('intervalSel').value = String(state.cfg.interval);
    } catch (err) {
      console.warn('读取配置失败', err);
    }
    await refresh();

    if (!('EventSource' in window)) {
      setConn(false, '轮询模式');
      setInterval(refresh, 2000);
      return;
    }
    const es = new EventSource(apiUrl('/api/stream'));
    es.onopen = () => setConn(true, '实时连接');
    es.onmessage = (ev) => {
      try { render(JSON.parse(ev.data)); } catch (err) { console.error(err); }
    };
    es.onerror = () => {
      setConn(false, '重连中');
      if (state.snap == null) refresh();
    };
  }

  document.addEventListener('DOMContentLoaded', start);
})();
