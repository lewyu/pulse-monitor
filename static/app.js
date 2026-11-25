/* ============================================================
   Pulse 前端
   - SSE 实时快照
   - 表格增量更新（只改动变化的单元格，避免整表重绘）
   - 监控开关乐观更新（点击立即生效，不回拉整份快照）
   ============================================================ */
(() => {
  'use strict';

  const TOKEN = new URLSearchParams(location.search).get('token')
    || localStorage.getItem('pulse_token') || '';
  if (TOKEN) localStorage.setItem('pulse_token', TOKEN);

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem('pulse.' + k);
        return v === null ? d : JSON.parse(v);
      } catch (_) { return d; }
    },
    set(k, v) { try { localStorage.setItem('pulse.' + k, JSON.stringify(v)); } catch (_) { /* ignore */ } },
  };

  const state = {
    snap: null,
    cfg: null,
    sort: store.get('sort', 'mem_mb'),
    dir: store.get('dir', -1),
    q: '',
    showSystem: true,
    onlyWatched: store.get('onlyWatched', false),
    onlyPorts: store.get('onlyPorts', false),
    rows: new Map(),
    orderKey: '',
    emptyRow: null,
    alertSig: '',
    eventsKey: '',
    hist: { cpu: [], mem: [], net: [] },
    lastEventId: 0,
    eventInit: false,
    detailName: null,
    detailTimer: null,
    detailBuilt: false,
  };

  // ---------------------------------------------------------------- 基础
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
    const pad = (n) => String(n).padStart(2, '0');
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return Date.now() - d.getTime() < 86400000
      ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  }

  const fmtClock = (ts) => new Date(ts * 1000).toLocaleTimeString('zh-CN', { hour12: false });

  function setText(el, value) {
    if (el && el.__v !== value) { el.textContent = value; el.__v = value; }
  }

  const levelOf = (value, threshold) => {
    if (!threshold || threshold <= 0) return '';
    if (value > threshold * 1.25) return 'danger';
    if (value > threshold) return 'warn';
    return '';
  };

  const palette = () => (document.documentElement.dataset.theme === 'dark'
    ? { cpu: '#818cf8', mem: '#2dd4bf', net: '#60a5fa', grid: 'rgba(255,255,255,.07)', text: '#75819a', axis: 'rgba(255,255,255,.12)' }
    : { cpu: '#6366f1', mem: '#0d9488', net: '#2563eb', grid: 'rgba(16,24,40,.07)', text: '#8a94a8', axis: 'rgba(16,24,40,.1)' });

  // ---------------------------------------------------------------- 主题
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const use = $('themeBtn').querySelector('use');
    use.setAttribute('href', theme === 'dark' ? '#i-moon' : '#i-sun');
    $('themeBtn').title = theme === 'dark' ? '切换浅色主题（T）' : '切换深色主题（T）';
    store.set('theme', theme);
    drawAllSparks();
    if (state.detailBuilt) drawTrend();
  }

  function toggleTheme() {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  }

  // ---------------------------------------------------------------- 折线图
  function prepCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 220;
    const h = canvas.clientHeight || 44;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  function drawSpark(canvas, data, color, forceMax) {
    if (!canvas) return;
    const { ctx, w, h } = prepCanvas(canvas);
    if (!data || data.length < 2) return;
    const p = palette();
    const maxV = forceMax || Math.max(10, ...data) * 1.2;
    const pad = 2;
    const stepX = (w - pad * 2) / (data.length - 1);
    const y = (v) => h - pad - (Math.min(Math.max(v, 0), maxV) / maxV) * (h - pad * 2);

    ctx.strokeStyle = p.grid;
    ctx.lineWidth = 1;
    [0.34, 0.68].forEach((r) => {
      ctx.beginPath();
      ctx.moveTo(0, Math.round(h * r) + 0.5);
      ctx.lineTo(w, Math.round(h * r) + 0.5);
      ctx.stroke();
    });

    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, hexA(color, 0.22));
    grad.addColorStop(1, hexA(color, 0));
    ctx.beginPath();
    ctx.moveTo(pad, y(data[0]));
    data.forEach((v, i) => ctx.lineTo(pad + i * stepX, y(v)));
    ctx.lineTo(pad + (data.length - 1) * stepX, h);
    ctx.lineTo(pad, h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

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

    ctx.beginPath();
    ctx.arc(pad + (data.length - 1) * stepX, y(data[data.length - 1]), 2.4, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }

  function hexA(hex, alpha) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  }

  function drawAllSparks() {
    if (!state.snap) return;
    const p = palette();
    drawSpark($('sparkCpu'), state.hist.cpu, p.cpu, 100);
    drawSpark($('sparkMem'), state.hist.mem, p.mem, 100);
    drawSpark($('sparkNet'), state.hist.net, p.net);
  }

  // ---------------------------------------------------------------- 概览
  function updateStats(snap) {
    const watched = snap.services.filter((s) => s.watched).length;
    setText($('statSvc'), String(snap.services.length));
    setText($('statProc'), String(snap.system.proc_count));
    setText($('statThread'), String(snap.system.thread_count));
    setText($('statWatch'), String(watched));
    const alertEl = $('statAlert');
    setText(alertEl, String(snap.alerts.length));
    alertEl.className = snap.alerts.length ? 'hot' : '';
    setText($('statCost'), snap.cost_ms != null ? `${snap.cost_ms.toFixed(1)} ms` : '—');
    setText($('statUptime'), fmtUptime(snap.host.uptime));
    setText($('footLeft'), `Pulse Monitor · 采集源 ${snap.source || 'psutil'}`
      + ` · 采样 ${snap.interval}s · ${snap.host.name}`);
    setText($('footRight'), `${snap.host.os} · ${snap.host.cores} 核 · 更新于 ${snap.time}`);
    setText($('hostLine'), `${snap.host.name} · ${snap.host.os} · ${snap.host.cores} 逻辑核 · Python ${snap.host.python}`);
  }

  function updateKpis(snap) {
    const sys = snap.system;
    const th = snap.thresholds;
    setText($('coreCount'), `${snap.host.cores} 核`);
    setText($('kpiCpu'), sys.cpu.toFixed(1));
    setText($('kpiMem'), sys.mem.percent.toFixed(1));
    setText($('memSub'), `${fmtBytes(sys.mem.used)} / ${fmtBytes(sys.mem.total)}`);
    setText($('kpiDisk'), sys.disk.percent.toFixed(1));
    setText($('diskMount'), sys.disk.mount);
    setText($('diskFoot'), `已用 ${fmtBytes(sys.disk.used)} · 可用 ${fmtBytes(sys.disk.free)}`);
    setText($('netDown'), fmtRate(sys.net.recv_rate));
    setText($('netUp'), fmtRate(sys.net.sent_rate));
    setText($('netTotal'), `累计 ↓${fmtBytes(sys.net.recv_total)} · ↑${fmtBytes(sys.net.sent_total)}`);

    const memBar = $('memBar');
    memBar.style.width = `${Math.min(100, sys.mem.percent)}%`;
    memBar.className = levelOf(sys.mem.percent, th.system_mem);
    const diskBar = $('diskBar');
    diskBar.style.width = `${Math.min(100, sys.disk.percent)}%`;
    diskBar.className = levelOf(sys.disk.percent, th.disk);

    state.hist.cpu.push(sys.cpu);
    state.hist.mem.push(sys.mem.percent);
    state.hist.net.push(sys.net.recv_rate / 1024);
    ['cpu', 'mem', 'net'].forEach((k) => { if (state.hist[k].length > 90) state.hist[k].shift(); });
    drawAllSparks();

    const strip = $('coresStrip');
    const per = sys.per_core || [];
    if (strip.childElementCount !== per.length) {
      strip.innerHTML = per.map(() => '<i><b></b></i>').join('');
      state.coreBars = Array.from(strip.querySelectorAll('b'));
    }
    state.coreBars = state.coreBars || [];
    per.forEach((v, i) => {
      const bar = state.coreBars[i];
      if (!bar) return;
      bar.style.width = `${Math.min(100, v)}%`;
      bar.style.background = v > 80 ? '#ef4444' : v > 55 ? '#f59e0b' : '#8b93f8';
    });
  }

  // ---------------------------------------------------------------- 告警条
  function renderAlertBar(snap) {
    // 一律用「当前是否静音」决定样式，避免取消静音后残留上一帧的灰色
    const muted = (snap.mute_until || 0) > Date.now() / 1000;
    const sig = snap.alerts.map((a) => `${a.key}:${a.level}:${a.value}`).join('|')
      + '#' + (muted ? (snap.mute_forever ? 'forever' : Math.round((snap.mute_until || 0) / 60)) : '0');
    if (sig === state.alertSig) return;
    state.alertSig = sig;
    const bar = $('alertBar');
    const chips = [];
    if (muted) {
      const when = snap.mute_forever ? '永久静音' : `静音至 ${fmtClock(snap.mute_until)}`;
      chips.push(`<span class="chip info"><svg class="ico" style="width:13px;height:13px"><use href="#i-bell-off"/></svg>
        ${when}</span>`);
    }
    if (!snap.alerts.length) {
      if (!muted) {
        bar.innerHTML = '<span class="alert-idle"><svg class="ico"><use href="#i-check"/></svg>指标正常，暂无告警</span>';
      } else {
        bar.innerHTML = chips.join('');
      }
      return;
    }
    snap.alerts.forEach((a) => {
      const isMem = a.key.includes(':mem');
      const val = isMem ? `${Math.round(a.value)} MB` : `${a.value}%`;
      const thr = isMem ? `${Math.round(a.threshold)} MB` : `${a.threshold}%`;
      chips.push(`<span class="chip ${a.level} ${muted ? 'muted' : ''}" title="${esc(a.message)}">
        <b>${esc(a.title)}</b> ${esc(val)} / ${esc(thr)}</span>`);
    });
    bar.innerHTML = chips.join('');
  }

  // ---------------------------------------------------------------- 表格
  function ensureRow(name) {
    let ref = state.rows.get(name);
    if (ref) return ref;
    const tr = document.createElement('tr');
    tr.dataset.name = name;
    tr.innerHTML = `
      <td class="c-name">
        <div class="svc"><i class="dot off"></i><span class="nm"></span><span class="sys-tag hide">系统</span></div>
      </td>
      <td class="c-cpu"><div class="mini"><span class="num">—</span><span class="track"><i></i></span></div></td>
      <td class="c-mem"><div class="mini"><span class="num">—</span><span class="track"><i></i></span></div></td>
      <td class="c-port"><div class="tags"></div></td>
      <td class="c-count"></td>
      <td class="c-start dim"></td>
      <td class="c-user dim"></td>
      <td class="c-ops"><div class="ops">
        <button class="act" data-act="watch"></button>
        <button class="act ghost" data-act="detail">详情</button>
      </div></td>`;
    ref = {
      tr,
      dot: tr.querySelector('.dot'),
      nm: tr.querySelector('.nm'),
      sysTag: tr.querySelector('.sys-tag'),
      cpuNum: tr.querySelector('.c-cpu .num'),
      cpuBar: tr.querySelector('.c-cpu i'),
      memNum: tr.querySelector('.c-mem .num'),
      memBar: tr.querySelector('.c-mem i'),
      tags: tr.querySelector('.tags'),
      count: tr.querySelector('.c-count'),
      start: tr.querySelector('.c-start'),
      user: tr.querySelector('.c-user'),
      watchBtn: tr.querySelector('[data-act="watch"]'),
      cache: {},
    };
    state.rows.set(name, ref);
    return ref;
  }

  function updateRow(ref, s, maxMem, alertKeys) {
    const c = ref.cache;

    if (c.name !== s.name) {
      ref.nm.textContent = s.name;
      ref.nm.title = s.exe || s.name;
      c.name = s.name;
    }
    if (c.watched !== !!s.watched) {
      c.watched = !!s.watched;
      ref.tr.classList.toggle('watched', c.watched);
      ref.dot.classList.toggle('off', !c.watched);
      ref.watchBtn.textContent = c.watched ? '取消' : '监控';
      ref.watchBtn.classList.toggle('on', c.watched);
      ref.watchBtn.title = c.watched ? '从监控名单移除' : '加入监控名单并告警';
    }
    if (c.sys !== !!s.system) {
      c.sys = !!s.system;
      ref.sysTag.classList.toggle('hide', !c.sys);
    }

    const cpu = s.cpu || 0;
    const cpuTxt = `${cpu >= 100 ? cpu.toFixed(0) : cpu.toFixed(1)}%`;
    if (c.cpuTxt !== cpuTxt) { ref.cpuNum.textContent = cpuTxt; c.cpuTxt = cpuTxt; }
    const cpuW = Math.round(Math.min(100, Math.max(0, cpu)) * 10) / 10;
    if (c.cpuW !== cpuW) { ref.cpuBar.style.width = `${cpuW}%`; c.cpuW = cpuW; }
    const cpuCls = levelOf(cpu, s.thresholds && s.thresholds.cpu);
    if (c.cpuCls !== cpuCls) { ref.cpuBar.className = cpuCls; c.cpuCls = cpuCls; }

    const memTxt = s.mem_mb >= 1024 ? `${(s.mem_mb / 1024).toFixed(2)}G` : `${s.mem_mb.toFixed(0)}M`;
    if (c.memTxt !== memTxt) { ref.memNum.textContent = memTxt; c.memTxt = memTxt; }
    const memW = Math.round(Math.min(100, (s.mem_mb / maxMem) * 100));
    if (c.memW !== memW) { ref.memBar.style.width = `${memW}%`; c.memW = memW; }
    const memCls = levelOf(s.mem_mb, s.thresholds && s.thresholds.mem_mb);
    if (c.memCls !== memCls) { ref.memBar.className = memCls; c.memCls = memCls; }

    const portKey = `${s.ports.slice(0, 3).join(',')}|${s.ports.length}`;
    if (c.portKey !== portKey) {
      c.portKey = portKey;
      ref.tags.innerHTML = s.ports.length
        ? s.ports.slice(0, 3).map((x) => `<span class="tag">${x}</span>`).join('')
          + (s.ports.length > 3 ? `<span class="tag">+${s.ports.length - 3}</span>` : '')
        : '<span class="dim">—</span>';
    }

    if (c.count !== s.count) { ref.count.textContent = s.count; c.count = s.count; }
    const startTxt = fmtStart(s.oldest_start);
    if (c.startTxt !== startTxt) { ref.start.textContent = startTxt; c.startTxt = startTxt; }
    const userTxt = (s.username || '—').slice(0, 16);
    if (c.userTxt !== userTxt) { ref.user.textContent = userTxt; ref.user.title = s.username || ''; c.userTxt = userTxt; }

    const alerting = alertKeys.has(`svc:${s.name}:cpu`) || alertKeys.has(`svc:${s.name}:mem`);
    if (c.alerting !== alerting) { ref.tr.classList.toggle('alerting', alerting); c.alerting = alerting; }
  }

  function filterServices(snap) {
    const q = state.q.trim().toLowerCase();
    const list = snap.services.filter((s) => {
      if (!state.showSystem && s.system) return false;
      if (state.onlyWatched && !s.watched) return false;
      if (state.onlyPorts && !(s.ports && s.ports.length)) return false;
      if (!q) return true;
      return s.name.toLowerCase().includes(q)
        || (s.ports || []).some((p) => String(p).includes(q))
        || (s.pids || []).some((p) => String(p).includes(q))
        || (s.username || '').toLowerCase().includes(q);
    });
    const key = state.sort;
    list.sort((a, b) => {
      if (key === 'name') return a.name.localeCompare(b.name) * state.dir;
      return ((a[key] || 0) - (b[key] || 0)) * state.dir;
    });
    return list;
  }

  function updateTable(snap) {
    const tbody = $('svcBody');
    const placeholder = tbody.querySelector('.placeholder');
    if (placeholder) placeholder.remove();
    const list = filterServices(snap);
    const keep = new Set();
    const maxMem = Math.max(1, ...list.map((s) => s.mem_mb));
    const alertKeys = new Set(snap.alerts.map((a) => a.key));

    list.forEach((s) => {
      keep.add(s.name);
      updateRow(ensureRow(s.name), s, maxMem, alertKeys);
    });

    state.rows.forEach((ref, name) => {
      if (!keep.has(name)) { ref.tr.remove(); state.rows.delete(name); }
    });

    if (!list.length) {
      if (!state.emptyRow) {
        state.emptyRow = document.createElement('tr');
        state.emptyRow.innerHTML = '<td colspan="8" class="empty">没有匹配的服务</td>';
      }
      if (!state.emptyRow.isConnected) tbody.appendChild(state.emptyRow);
    } else if (state.emptyRow && state.emptyRow.isConnected) {
      state.emptyRow.remove();
    }

    const orderKey = list.map((s) => s.name).join('|');
    if (orderKey !== state.orderKey) {
      state.orderKey = orderKey;
      const frag = document.createDocumentFragment();
      list.forEach((s) => {
        const ref = state.rows.get(s.name);
        if (ref) frag.appendChild(ref.tr);
      });
      tbody.appendChild(frag);
    }
  }

  function resetOrder() { state.orderKey = ''; }

  // ---------------------------------------------------------------- 告警记录
  function renderEvents(snap) {
    const events = snap.events || [];
    const key = events.length ? `${events[events.length - 1].id}:${events.length}` : '0';
    setText($('eventCount'), String(events.length));
    if (key === state.eventsKey) return;
    state.eventsKey = key;
    const list = $('eventList');
    if (!events.length) {
      list.innerHTML = '<li class="empty">暂无告警记录</li>';
      return;
    }
    list.innerHTML = events.slice().reverse().map((e) => `
      <li${e.muted ? ' class="muted"' : ''}>
        <span class="t">${esc(e.time)}</span>
        <span class="lvl ${esc(e.level)}"></span>
        <span class="msg">${esc(e.message)}${e.muted ? '<em class="mtag">静音期</em>' : ''}</span>
      </li>`).join('');
  }

  // ---------------------------------------------------------------- 总渲染
  function render(snap) {
    state.snap = snap;
    updateStats(snap);
    updateKpis(snap);
    renderAlertBar(snap);
    updateTable(snap);
    renderEvents(snap);
    updateMuteUI();
    handleEvents(snap);
    document.title = `${snap.alerts.length ? `(${snap.alerts.length}) ` : ''}Pulse · 服务监控`;
  }

  // ---------------------------------------------------------------- 事件推送
  function handleEvents(snap) {
    const events = snap.events || [];
    if (!state.eventInit) {
      // 首屏不重复推送历史事件，但要记住游标，之后的新事件才弹
      state.eventInit = true;
      state.lastEventId = events.length ? Math.max(...events.map((e) => e.id)) : 0;
      return;
    }
    if (!events.length) return;
    const fresh = events.filter((e) => e.id > state.lastEventId);
    if (!fresh.length) return;
    state.lastEventId = Math.max(...fresh.map((e) => e.id));
    // muted=true 表示这条事件产生时正处于静音期，只留痕不打扰
    fresh.filter((e) => !e.muted).forEach((e) => { showToast(e); browserNotify(e); });
  }

  const TOAST_ICON = { warn: '#i-alert', critical: '#i-alert', ok: '#i-check', info: '#i-info' };
  const TOAST_TITLE = { warn: '阈值告警', critical: '严重告警', ok: '已恢复', info: '服务变动' };

  function showToast(e) {
    const box = $('toasts');
    const ttl = e.level === 'critical' ? 11000 : 6500;
    // 最多保留 4 条：必须同步从 DOM 摘掉最老的，dismiss() 只打标记、动画结束才移除，
    // 拿它当循环条件会永远循环（第 5 条 toast 出现时页面直接卡死）
    while (box.children.length >= 4) {
      const oldest = box.firstElementChild;
      if (!oldest) break;
      oldest.remove();
    }
    const el = document.createElement('div');
    el.className = `toast ${e.level || 'info'}`;
    el.innerHTML = `
      <span class="ticon"><svg class="ico"><use href="${TOAST_ICON[e.level] || '#i-info'}"/></svg></span>
      <div class="tbody">
        <div class="tt"><span>${e.key === 'mute:summary' ? '静音' : (TOAST_TITLE[e.level] || '提示')} · ${esc(e.title || '')}</span><time>${esc(e.time || '')}</time></div>
        <div class="tm">${esc(e.message || '')}</div>
      </div>
      <span class="prog" style="animation-duration:${ttl}ms"></span>`;
    el.addEventListener('click', () => dismiss(el));
    box.appendChild(el);
    setTimeout(() => dismiss(el), ttl);
  }

  function dismiss(el) {
    if (!el || el.classList.contains('leaving')) return;
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
  }

  function browserNotify(e) {
    if (!state.cfg || !state.cfg.notify_browser) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (e.level === 'ok') return;
    try {
      new Notification(`Pulse · ${e.title}`, { body: e.message, tag: `pulse-${e.key}`, silent: false });
    } catch (_) { /* ignore */ }
  }

  // ---------------------------------------------------------------- 监控开关（乐观更新）
  async function toggleWatch(name) {
    const snap = state.snap;
    if (!snap) return;
    const svc = snap.services.find((s) => s.name === name);
    if (!svc) return;
    const next = !svc.watched;
    const prev = svc.watched;
    svc.watched = next;
    snap.watch = next
      ? [...(snap.watch || []), { name }]
      : (snap.watch || []).filter((w) => w.name !== name);
    updateTable(snap);  // 立即反馈，不等网络

    try {
      const res = next
        ? await api('/api/watch', { method: 'POST', body: JSON.stringify({ name }) })
        : await api(`/api/watch/${encodeURIComponent(name)}`, { method: 'DELETE' });
      if (res.watch) snap.watch = res.watch;
      if (state.cfg) state.cfg.watch = res.watch;
      showToast({
        level: 'ok',
        title: next ? '已加入监控' : '已移出监控',
        message: next ? `${name} 超过阈值时会推送告警` : `${name} 不再单独告警`,
        time: fmtClock(Date.now() / 1000),
      });
    } catch (err) {
      svc.watched = prev;
      snap.watch = prev
        ? [...(snap.watch || []), { name }]
        : (snap.watch || []).filter((w) => w.name !== name);
      updateTable(snap);
      showToast({ level: 'warn', title: '操作失败', message: err.message, time: '' });
    }
  }

  // ---------------------------------------------------------------- 设置
  async function loadConfig() {
    state.cfg = await api('/api/config');
    return state.cfg;
  }

  function fillSettings(cfg) {
    const th = cfg.thresholds;
    $('setInterval').value = String(cfg.interval);
    $('thSustain').value = th.sustain_seconds;
    $('thCooldown').value = cfg.cooldown;
    $('thSystemCpu').value = th.system_cpu;
    $('thSystemMem').value = th.system_mem;
    $('thDisk').value = th.disk;
    $('thSvcCpu').value = th.service_cpu;
    $('thSvcMem').value = th.service_mem_mb;
    $('thAlertAll').checked = !!th.alert_all_services;
    $('thHideSystem').checked = !!cfg.hide_system;
    $('thBrowserNotify').checked = !!cfg.notify_browser;
    renderWatchList(cfg.watch || []);
  }

  function renderWatchList(watch) {
    const box = $('watchList');
    if (!watch.length) {
      box.innerHTML = '<p class="empty">还没有监控的服务，回列表点「监控」加入</p>';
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
        btn.closest('.watch-row').remove();
        if (!box.querySelector('.watch-row')) {
          box.innerHTML = '<p class="empty">还没有监控的服务，回列表点「监控」加入</p>';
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
      interval: Number($('setInterval').value),
      cooldown: Number($('thCooldown').value),
      hide_system: $('thHideSystem').checked,
      notify_browser: $('thBrowserNotify').checked,
      watch,
      thresholds: {
        system_cpu: Number($('thSystemCpu').value),
        system_mem: Number($('thSystemMem').value),
        disk: Number($('thDisk').value),
        service_cpu: Number($('thSvcCpu').value),
        service_mem_mb: Number($('thSvcMem').value),
        sustain_seconds: Number($('thSustain').value),
        alert_all_services: $('thAlertAll').checked,
      },
    };
    try {
      state.cfg = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      state.showSystem = !state.cfg.hide_system;
      $('showSystem').checked = state.showSystem;
      resetOrder();
      if (state.snap) updateTable(state.snap);
      closeModal($('settingsModal'));
      if (state.cfg.notify_browser && 'Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
      }
      showToast({ level: 'ok', title: '设置已保存', message: '阈值与采样间隔已生效', time: fmtClock(Date.now() / 1000) });
    } catch (err) {
      showToast({ level: 'warn', title: '保存失败', message: err.message, time: '' });
    }
  }

  // ---------------------------------------------------------------- 详情
  function buildDetail(name) {
    $('detailBody').innerHTML = `
      <div class="detail-grid">
        <div class="box"><span>实例数</span><strong id="dCount">—</strong></div>
        <div class="box"><span>CPU（相对单核）</span><strong id="dCpu">—</strong></div>
        <div class="box"><span>内存</span><strong id="dMem">—</strong></div>
        <div class="box"><span>线程</span><strong id="dThreads">—</strong></div>
        <div class="box"><span>监听端口</span><strong id="dPorts" style="font-size:12.5px">—</strong></div>
        <div class="box"><span>账户</span><strong id="dUser" style="font-size:12.5px">—</strong></div>
      </div>
      <p class="detail-exe" id="dExe">—</p>
      <div class="trend-head">
        <h3>近 5 分钟走势</h3>
        <div class="legend">
          <span><i style="background:#6366f1"></i>CPU %</span>
          <span><i style="background:#0d9488"></i>内存 MB</span>
        </div>
      </div>
      <canvas class="trend" id="detailTrend"></canvas>
      <table class="table">
        <thead><tr><th>PID</th><th>CPU</th><th>内存</th><th>线程</th><th>会话</th><th>启动于</th><th>端口</th></tr></thead>
        <tbody id="detailProcs"><tr><td colspan="7" class="empty">加载中…</td></tr></tbody>
      </table>`;
    state.detailBuilt = name;
  }

  async function openDetail(name) {
    state.detailName = name;
    $('detailTitle').textContent = name;
    state.detailBuilt = false;
    buildDetail(name);
    openModal($('detailModal'));
    await refreshDetail(true);
    clearInterval(state.detailTimer);
    state.detailTimer = setInterval(() => refreshDetail(false), 3000);
  }

  let detailPoints = [];

  async function refreshDetail(initial) {
    const name = state.detailName;
    if (!name) return;
    try {
      const [detail, hist] = await Promise.all([
        api(`/api/service?name=${encodeURIComponent(name)}`),
        api(`/api/history?name=${encodeURIComponent(name)}&limit=180`),
      ]);
      const svc = detail.service;
      setText($('dCount'), String(svc.count));
      setText($('dCpu'), `${svc.cpu.toFixed(1)}%`);
      setText($('dMem'), fmtBytes(svc.mem_mb * 1024 * 1024));
      setText($('dThreads'), String(svc.threads));
      setText($('dPorts'), svc.ports.join(', ') || '—');
      setText($('dUser'), svc.username || '—');
      setText($('dExe'), `路径：${svc.exe || '（无访问权限）'}`);

      const rows = detail.processes.map((p) => `
        <tr>
          <td>${p.pid}</td>
          <td>${(p.cpu || 0).toFixed(1)}%</td>
          <td>${(p.mem_mb || 0).toFixed(1)} MB</td>
          <td>${p.threads}</td>
          <td class="dim">${p.session == null ? '—' : p.session}</td>
          <td class="dim">${fmtStart(p.started)}</td>
          <td>${(p.ports || []).length ? p.ports.map((x) => `<span class="tag">${x}</span>`).join(' ') : '<span class="dim">—</span>'}</td>
        </tr>`).join('');
      $('detailProcs').innerHTML = rows || '<tr><td colspan="7" class="empty">进程已退出</td></tr>';

      detailPoints = hist.points || [];
      drawTrend();
    } catch (err) {
      if (initial) $('detailBody').innerHTML = `<p class="empty">加载失败：${esc(err.message)}</p>`;
    }
  }

  function drawTrend() {
    const canvas = $('detailTrend');
    if (!canvas) return;
    const { ctx, w, h } = prepCanvas(canvas);
    const p = palette();
    const pts = detailPoints;
    (ctx.font = '11px -apple-system, "Microsoft YaHei", sans-serif');
    (ctx.fillStyle = p.text);
    if (!pts || pts.length < 2) {
      ctx.textAlign = 'center';
      ctx.fillText('采样中，稍等几秒…', w / 2, h / 2);
      return;
    }
    const padL = 40;
    const padR = 46;
    const padT = 12;
    const padB = 20;
    const iw = Math.max(10, w - padL - padR);
    const ih = Math.max(10, h - padT - padB);
    const cpuMax = Math.max(10, Math.ceil(Math.max(...pts.map((x) => x[1])) * 1.2));
    const memMax = Math.max(64, Math.ceil(Math.max(...pts.map((x) => x[2])) * 1.15));
    const t0 = pts[0][0];
    const t1 = pts[pts.length - 1][0];
    const span = Math.max(1, t1 - t0);
    const X = (t) => padL + ((t - t0) / span) * iw;
    const Ycpu = (v) => padT + ih - (v / cpuMax) * ih;
    const Ymem = (v) => padT + ih - (v / memMax) * ih;

    ctx.strokeStyle = p.grid;
    ctx.lineWidth = 1;
    ctx.textAlign = 'left';
    for (let i = 0; i <= 4; i += 1) {
      const y = padT + (ih / 4) * i;
      ctx.beginPath();
      ctx.moveTo(padL, y + 0.5);
      ctx.lineTo(padL + iw, y + 0.5);
      ctx.stroke();
      ctx.fillStyle = p.text;
      ctx.fillText(`${Math.round(cpuMax - (cpuMax / 4) * i)}%`, 4, y + 4);
      const memLabel = memMax - (memMax / 4) * i;
      ctx.textAlign = 'right';
      ctx.fillText(memLabel >= 1024 ? `${(memLabel / 1024).toFixed(1)}G` : `${Math.round(memLabel)}M`, w - 4, y + 4);
      ctx.textAlign = 'left';
    }

    // CPU 面积
    const grad = ctx.createLinearGradient(0, padT, 0, padT + ih);
    grad.addColorStop(0, hexA('#6366f1', 0.2));
    grad.addColorStop(1, hexA('#6366f1', 0));
    ctx.beginPath();
    ctx.moveTo(X(pts[0][0]), Ycpu(pts[0][1]));
    pts.forEach((pt) => ctx.lineTo(X(pt[0]), Ycpu(pt[1])));
    ctx.lineTo(X(pts[pts.length - 1][0]), padT + ih);
    ctx.lineTo(X(pts[0][0]), padT + ih);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // CPU 线
    ctx.beginPath();
    pts.forEach((pt, i) => (i ? ctx.lineTo(X(pt[0]), Ycpu(pt[1])) : ctx.moveTo(X(pt[0]), Ycpu(pt[1]))));
    ctx.strokeStyle = '#6366f1';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // 内存线
    ctx.beginPath();
    pts.forEach((pt, i) => (i ? ctx.lineTo(X(pt[0]), Ymem(pt[2])) : ctx.moveTo(X(pt[0]), Ymem(pt[2]))));
    ctx.strokeStyle = '#0d9488';
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);

    const last = pts[pts.length - 1];
    [[X(last[0]), Ycpu(last[1]), '#6366f1'], [X(last[0]), Ymem(last[2]), '#0d9488']].forEach(([x, y, color]) => {
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    });

    ctx.fillStyle = p.text;
    ctx.textAlign = 'left';
    ctx.fillText(fmtClock(t0), padL, h - 5);
    ctx.textAlign = 'right';
    ctx.fillText(fmtClock(t1), padL + iw, h - 5);
  }

  // ---------------------------------------------------------------- 静音
  function updateMuteUI() {
    const snap = state.snap;
    const muted = !!(snap && (snap.mute_until || 0) > Date.now() / 1000);
    const forever = muted && !!snap.mute_forever;
    const btn = $('muteBtn');
    btn.classList.toggle('active', muted);
    btn.classList.toggle('forever', forever);
    btn.querySelector('use').setAttribute('href', muted ? '#i-bell-off' : '#i-bell');
    btn.title = forever ? '永久静音中（M）'
      : muted ? `静音中，至 ${fmtClock(snap.mute_until)}（M）` : '静音告警（M）';
    // 未静音时「取消静音」没有意义，置灰避免误点
    const off = document.querySelector('#muteMenu button[data-mute="0"]');
    if (off) {
      off.disabled = !muted;
      off.textContent = muted ? '取消静音' : '当前未静音';
    }
    const always = document.querySelector('#muteMenu button[data-mute="forever"]');
    if (always) always.classList.toggle('on', forever);
    const title = document.querySelector('#muteMenu .menu-title');
    if (title) {
      title.textContent = forever ? '永久静音中'
        : muted ? `静音中，还剩 ${Math.max(1, Math.ceil(((snap.mute_until || 0) - Date.now() / 1000) / 60))} 分钟`
          : '静音告警';
    }
  }

  async function setMute(minutes, forever = false) {
    try {
      const body = forever ? { forever: true } : { minutes };
      const res = await api('/api/mute', { method: 'POST', body: JSON.stringify(body) });
      if (state.cfg) state.cfg.mute_until = res.mute_until;
      if (state.snap) {
        state.snap.mute_until = res.mute_until;
        state.snap.mute_forever = !!res.forever;
        // 取消静音的瞬间就把本帧告警恢复为正常色，不必等服务端下一帧
        state.snap.alerts.forEach((a) => { a.muted = !!res.muted; });
        state.alertSig = '';
        renderAlertBar(state.snap);
      }
      updateMuteUI();
      const n = Number(res.suppressed) || 0;
      showToast({
        level: 'ok',
        title: forever ? '已永久静音' : minutes ? `已静音 ${minutes} 分钟` : '已取消静音',
        message: forever
          ? '告警推送将一直关闭，直到你手动点「取消静音」'
          : minutes
            ? '期间不再推送告警，指标仍会继续采集'
            : (n ? `告警推送已恢复，静音期间曾有 ${n} 项告警被抑制` : '告警推送已恢复'),
        time: fmtClock(Date.now() / 1000),
      });
    } catch (err) {
      showToast({ level: 'warn', title: '操作失败', message: err.message, time: '' });
    }
  }

  // ---------------------------------------------------------------- 导出
  function csvCell(v) {
    const s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportCsv() {
    if (!state.snap) return;
    const list = filterServices(state.snap);
    const head = ['服务名', '实例数', 'CPU(单核%)', '内存(MB)', '内存占比(%)', '线程数', '端口', '启动时间', '账户', '路径', '监控中'];
    const lines = [head.join(',')];
    list.forEach((s) => {
      lines.push([
        s.name, s.count, s.cpu, s.mem_mb, s.mem_percent, s.threads,
        (s.ports || []).join(' '), s.oldest_start ? new Date(s.oldest_start * 1000).toLocaleString('zh-CN') : '',
        s.username || '', s.exe || '', s.watched ? '是' : '否',
      ].map(csvCell).join(','));
    });
    const blob = new Blob([`\ufeff${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    a.download = `pulse-services-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }

  // ---------------------------------------------------------------- 弹窗
  const openModal = (el) => el.classList.remove('hidden');
  function closeModal(el) {
    el.classList.add('hidden');
    if (el.id === 'detailModal') {
      clearInterval(state.detailTimer);
      state.detailName = null;
      state.detailBuilt = false;
    }
  }

  // ---------------------------------------------------------------- 绑定
  function bindUi() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        $('tabServices').classList.toggle('hidden', btn.dataset.tab !== 'services');
        $('tabEvents').classList.toggle('hidden', btn.dataset.tab !== 'events');
      });
    });

    $('svcBody').addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      const tr = btn.closest('tr');
      const name = tr && tr.dataset.name;
      if (!name) return;
      if (btn.dataset.act === 'detail') openDetail(name);
      else toggleWatch(name);
    });

    document.querySelectorAll('th.sortable').forEach((th) => {
      th.classList.toggle('sorted', th.dataset.sort === state.sort);
      th.classList.toggle('asc', th.dataset.sort === state.sort && state.dir === 1);
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (state.sort === key) state.dir = -state.dir;
        else { state.sort = key; state.dir = key === 'name' ? 1 : -1; }
        store.set('sort', state.sort);
        store.set('dir', state.dir);
        document.querySelectorAll('th.sortable').forEach((x) => x.classList.remove('sorted', 'asc'));
        th.classList.add('sorted');
        if (state.dir === 1) th.classList.add('asc');
        resetOrder();
        if (state.snap) updateTable(state.snap);
      });
    });

    $('searchInput').addEventListener('input', (e) => {
      state.q = e.target.value;
      resetOrder();
      if (state.snap) updateTable(state.snap);
    });
    $('showSystem').addEventListener('change', (e) => {
      state.showSystem = e.target.checked;
      resetOrder();
      if (state.snap) updateTable(state.snap);
    });
    $('onlyWatched').addEventListener('change', (e) => {
      state.onlyWatched = e.target.checked;
      store.set('onlyWatched', state.onlyWatched);
      resetOrder();
      if (state.snap) updateTable(state.snap);
    });
    $('onlyPorts').addEventListener('change', (e) => {
      state.onlyPorts = e.target.checked;
      store.set('onlyPorts', state.onlyPorts);
      resetOrder();
      if (state.snap) updateTable(state.snap);
    });
    $('exportBtn').addEventListener('click', exportCsv);

    $('themeBtn').addEventListener('click', toggleTheme);
    $('settingsBtn').addEventListener('click', async () => {
      try {
        fillSettings(await loadConfig());
        openModal($('settingsModal'));
      } catch (err) {
        showToast({ level: 'warn', title: '读取配置失败', message: err.message, time: '' });
      }
    });
    $('saveSettings').addEventListener('click', saveSettings);

    $('muteBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      $('muteMenu').classList.toggle('hidden');
    });
    $('muteMenu').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-mute]');
      if (!btn || btn.disabled) return;
      $('muteMenu').classList.add('hidden');
      const val = btn.dataset.mute;
      if (val === 'forever') setMute(0, true);
      else setMute(Number(val));
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.mute-wrap')) $('muteMenu').classList.add('hidden');
    });

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.closest('.modal')));
    });
    document.querySelectorAll('.modal').forEach((m) => {
      m.addEventListener('click', (e) => { if (e.target === m) closeModal(m); });
    });

    document.addEventListener('keydown', (e) => {
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(tag);
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal:not(.hidden)').forEach(closeModal);
        $('muteMenu').classList.add('hidden');
        if (typing) document.activeElement.blur();
        return;
      }
      if (typing) return;
      if (e.key === '/') { e.preventDefault(); $('searchInput').focus(); }
      else if (e.key === 't' || e.key === 'T') toggleTheme();
      else if (e.key === 'm' || e.key === 'M') $('muteMenu').classList.toggle('hidden');
      else if (e.key === 'r' || e.key === 'R') { scheduleRefresh(); }
    });
  }

  // ---------------------------------------------------------------- 连接
  function setConn(ok, text) {
    const pill = $('connPill');
    pill.classList.toggle('on', ok);
    pill.classList.toggle('off', !ok);
    setText($('connText'), text);
  }

  let refreshing = false;
  async function scheduleRefresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const snap = await api('/api/snapshot');
      render(snap);
    } catch (_) { /* 采集器可能还没出第一份数据 */ }
    finally { refreshing = false; }
  }

  async function seedHistory() {
    try {
      const h = await api('/api/history?name=__system__&limit=90');
      if (!h.points || h.points.length < 2) return;
      state.hist.cpu = h.points.map((p) => p[1]);
      state.hist.mem = h.points.map((p) => p[2]);
      state.hist.net = h.points.map((p) => p[3]);
      drawAllSparks();
    } catch (_) { /* ignore */ }
  }

  async function start() {
    const saved = store.get('theme', null);
    applyTheme(saved || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
    bindUi();
    $('onlyWatched').checked = !!state.onlyWatched;
    $('onlyPorts').checked = !!state.onlyPorts;

    try {
      const cfg = await loadConfig();
      state.showSystem = !cfg.hide_system;
      $('showSystem').checked = state.showSystem;
      if (cfg.notify_browser && 'Notification' in window && Notification.permission === 'default') {
        // 不主动弹权限框，等用户在设置里勾选后再申请
      }
    } catch (err) {
      console.warn('读取配置失败', err);
    }

    await scheduleRefresh();
    seedHistory();

    if (!('EventSource' in window)) {
      setConn(false, '轮询模式');
      setInterval(scheduleRefresh, 2000);
      return;
    }
    const es = new EventSource(apiUrl('/api/stream'));
    es.onopen = () => setConn(true, '实时连接');
    es.onmessage = (ev) => {
      try { render(JSON.parse(ev.data)); } catch (err) { console.error(err); }
    };
    es.onerror = () => {
      setConn(false, '重连中');
      if (!state.snap) scheduleRefresh();
    };
  }

  // 脚本可能在 DOM 就绪后才加载（缓存/延迟注入），两种入口都要覆盖
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
