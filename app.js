/* 像素墙 · 前端逻辑
 * 数据流：
 *   打开页面 → 匿名登录 → 订阅实时频道 → 读整块画布
 *   放一格   → 调用数据库函数 pixel_place（服务器检查冷却）→ 新记录通过实时推送发给所有人
 *   光标     → 通过实时广播互相发送（不存数据库）
 */
(() => {
  'use strict';

  const W = 256, H = 256;
  const PALETTE = [
    '#ffffff', '#d4d7d9', '#9aa0a6', '#5f6368', '#2e3136', '#000000',
    '#6d1a2a', '#be1e3c', '#ff4545', '#ff9aa2', '#ffd6cf',
    '#7a3a10', '#c8661a', '#ff9f1c', '#ffd23f', '#fff4a3',
    '#1d4d2b', '#2e8b45', '#7ed957', '#c9f78b',
    '#0b4a5a', '#16a0a8', '#62e3d6',
    '#1b2c7a', '#2e5bdc', '#64a9ff', '#c0e2ff',
    '#3d1d70', '#7a3fd3', '#c28cff',
    '#a32e72', '#ff73c8',
  ];
  const RGB = PALETTE.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
  const isLight = (c) => { const [r, g, b] = RGB[c]; return (r * 299 + g * 587 + b * 114) / 1000 > 150; };

  const cfg = window.APP_CONFIG || {};
  const ONLINE = !!(cfg.supabaseUrl && cfg.supabaseKey && window.supabase);
  const LOCAL_COOLDOWN = 3000;

  const $ = (s) => document.querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* 无痕模式等 */ } },
  };
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const view = $('#view'), stage = $('#stage'), board = $('#board'), ov = $('#overlay');
  const curLayer = $('#cursors'), palEl = $('#palette'), placeBtn = $('#place');
  const coordEl = $('#coord'), whoEl = $('#who'), onlineEl = $('#online');
  const bctx = board.getContext('2d');
  const octx = ov.getContext('2d');

  // ---------- 状态 ----------
  const pixels = new Uint8Array(W * H);
  let lastId = 0;
  let loaded = false;
  const pending = [];

  let scale = 2, tx = 0, ty = 0, fitted = false;
  let vw = 0, vh = 0, dpr = 1;
  let sel = null, hover = null;
  let color = clamp(Number(store.get('pw-color') ?? 5) || 0, 0, PALETTE.length - 1);
  let cooldownUntil = 0, cooldownLen = 20000, busy = false;
  let readOnly = false;

  const ADJ = ['橘色', '安静的', '跳跳', '圆滚滚的', '迷糊', '闪亮的', '慢吞吞的', '勇敢的', '软绵绵的', '好奇的', '开心的', '困困的'];
  const ANI = ['海獭', '柴犬', '企鹅', '狐狸', '水豚', '仓鼠', '章鱼', '熊猫', '刺猬', '鲸鱼', '松鼠', '猫头鹰'];
  let myName = (store.get('pw-name') || '').slice(0, 16) || pick(ADJ) + pick(ANI);
  let myHue = Number(store.get('pw-hue'));
  if (!Number.isFinite(myHue)) { myHue = Math.floor(Math.random() * 360); store.set('pw-hue', String(myHue)); }
  store.set('pw-name', myName);

  let sb = null, chan = null, myUid = null, subscribed = false;
  const cursors = new Map();

  // ---------- 绘制 ----------
  function drawAll() {
    const img = bctx.createImageData(W, H);
    const d = img.data;
    for (let i = 0; i < W * H; i++) {
      const c = RGB[pixels[i]] || RGB[0];
      d[i * 4] = c[0]; d[i * 4 + 1] = c[1]; d[i * 4 + 2] = c[2]; d[i * 4 + 3] = 255;
    }
    bctx.putImageData(img, 0, 0);
  }
  function setPixel(x, y, c) {
    pixels[y * W + x] = c;
    bctx.fillStyle = PALETTE[c] || PALETTE[0];
    bctx.fillRect(x, y, 1, 1);
  }

  const flashes = [];
  let raf = 0;
  function flash(x, y, mine) {
    flashes.push({ x, y, t0: performance.now(), mine });
    if (!raf) raf = requestAnimationFrame(tickFlash);
  }
  function tickFlash() {
    raf = 0;
    const now = performance.now();
    for (let i = flashes.length - 1; i >= 0; i--) if (now - flashes[i].t0 > 900) flashes.splice(i, 1);
    drawOverlay();
    if (flashes.length) raf = requestAnimationFrame(tickFlash);
  }

  const scr = (x, y) => [tx + x * scale, ty + y * scale];

  function drawOverlay() {
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, vw, vh);
    const bw = W * scale, bh = H * scale;

    // 画布边框和投影
    octx.save();
    octx.shadowColor = 'rgba(0,0,0,.35)';
    octx.shadowBlur = 14;
    octx.shadowOffsetY = 3;
    octx.strokeStyle = 'rgba(0,0,0,.5)';
    octx.lineWidth = 1;
    octx.strokeRect(Math.round(tx) - 0.5, Math.round(ty) - 0.5, Math.round(bw) + 1, Math.round(bh) + 1);
    octx.restore();

    // 放大后显示网格
    if (scale >= 12) {
      const x0 = Math.max(0, Math.floor(-tx / scale)), x1 = Math.min(W, Math.ceil((vw - tx) / scale));
      const y0 = Math.max(0, Math.floor(-ty / scale)), y1 = Math.min(H, Math.ceil((vh - ty) / scale));
      const top = Math.max(ty, 0), bottom = Math.min(ty + bh, vh);
      const left = Math.max(tx, 0), right = Math.min(tx + bw, vw);
      octx.beginPath();
      for (let x = x0; x <= x1; x++) { const sx = Math.round(tx + x * scale) + 0.5; octx.moveTo(sx, top); octx.lineTo(sx, bottom); }
      for (let y = y0; y <= y1; y++) { const sy = Math.round(ty + y * scale) + 0.5; octx.moveTo(left, sy); octx.lineTo(right, sy); }
      octx.strokeStyle = `rgba(0,0,0,${Math.min(0.16, 0.05 + (scale - 12) / 80)})`;
      octx.lineWidth = 1;
      octx.stroke();
    }

    // 鼠标悬停：预览要放的颜色
    if (hover && !(sel && sel.x === hover.x && sel.y === hover.y)) {
      const [sx, sy] = scr(hover.x, hover.y);
      octx.globalAlpha = 0.65;
      octx.fillStyle = PALETTE[color];
      octx.fillRect(sx, sy, scale, scale);
      octx.globalAlpha = 1;
      octx.strokeStyle = 'rgba(0,0,0,.55)';
      octx.lineWidth = 1;
      octx.strokeRect(sx + 0.5, sy + 0.5, Math.max(scale - 1, 1), Math.max(scale - 1, 1));
    }

    // 选中的格子：显示要放的颜色 + 黑白双框
    if (sel) {
      const [sx, sy] = scr(sel.x, sel.y);
      const s = Math.max(scale, 8);
      const ox = sx + scale / 2 - s / 2, oy = sy + scale / 2 - s / 2;
      octx.fillStyle = PALETTE[color];
      octx.fillRect(sx, sy, scale, scale);
      octx.lineWidth = 2;
      octx.strokeStyle = '#ffffff';
      octx.strokeRect(ox - 2, oy - 2, s + 4, s + 4);
      octx.strokeStyle = '#111111';
      octx.strokeRect(ox - 4, oy - 4, s + 8, s + 8);
    }

    // 新像素的闪光
    const now = performance.now();
    for (const f of flashes) {
      const k = clamp((now - f.t0) / 900, 0, 1);
      const [sx, sy] = scr(f.x + 0.5, f.y + 0.5);
      const r = scale * 0.7 + (reduceMotion ? 6 : 6 + k * 22);
      octx.beginPath();
      octx.arc(sx, sy, r, 0, Math.PI * 2);
      octx.strokeStyle = f.mine ? `rgba(255,255,255,${1 - k})` : `rgba(255,210,63,${1 - k})`;
      octx.lineWidth = 3;
      octx.stroke();
    }
  }

  // ---------- 视图变换 ----------
  const minScale = () => Math.max(0.25, Math.min(vw / W, vh / H) * 0.5);
  const maxScale = 48;

  function apply() {
    stage.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    view.style.backgroundPosition = `${tx}px ${ty}px`;
    drawOverlay();
    for (const c of cursors.values()) posCursor(c);
  }
  function fit() {
    const s = Math.max(minScale(), Math.min(vw / W, vh / H) * 0.92);
    scale = s;
    tx = (vw - W * s) / 2;
    ty = (vh - H * s) / 2;
    apply();
  }
  function zoomAt(f, cx, cy) {
    const ns = clamp(scale * f, minScale(), maxScale);
    const k = ns / scale;
    tx = cx - (cx - tx) * k;
    ty = cy - (cy - ty) * k;
    scale = ns;
    apply();
  }
  function rel(e) {
    const r = view.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  const toBoard = (cx, cy) => [(cx - tx) / scale, (cy - ty) / scale];

  function resize() {
    const r = view.getBoundingClientRect();
    const ow = vw, oh = vh;
    vw = r.width; vh = r.height;
    dpr = window.devicePixelRatio || 1;
    ov.width = Math.round(vw * dpr);
    ov.height = Math.round(vh * dpr);
    if (!fitted && vw > 0 && vh > 0) { fitted = true; fit(); return; }
    // 保持中心不动
    tx += (vw - ow) / 2;
    ty += (vh - oh) / 2;
    apply();
  }
  const viewObserver = new ResizeObserver(resize);
  viewObserver.observe(view);

  // ---------- 指针：拖动、缩放、点选 ----------
  const ptrs = new Map();
  let gesture = null;

  view.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.zoom')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    view.setPointerCapture(e.pointerId);
    const [cx, cy] = rel(e);
    ptrs.set(e.pointerId, { x: cx, y: cy });
    if (ptrs.size === 1) {
      gesture = { type: 'tap', sx: cx, sy: cy, tx, ty };
    } else if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      gesture = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, scale, tx, ty };
      view.classList.add('moving');
    }
  });

  view.addEventListener('pointermove', (e) => {
    const [cx, cy] = rel(e);
    if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, { x: cx, y: cy });

    if (gesture && gesture.type === 'tap' && Math.hypot(cx - gesture.sx, cy - gesture.sy) > 6) {
      gesture.type = 'pan';
      view.classList.add('grabbing', 'moving');
    }
    if (gesture && gesture.type === 'pan') {
      tx = gesture.tx + (cx - gesture.sx);
      ty = gesture.ty + (cy - gesture.sy);
      apply();
    } else if (gesture && gesture.type === 'pinch' && ptrs.size >= 2) {
      const [a, b] = [...ptrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const ns = clamp(gesture.scale * d / gesture.d, minScale(), maxScale);
      const bx = (gesture.mx - gesture.tx) / gesture.scale;
      const by = (gesture.my - gesture.ty) / gesture.scale;
      scale = ns;
      tx = mx - bx * ns;
      ty = my - by * ns;
      apply();
    }

    if (e.pointerType === 'mouse') {
      const [bx, by] = toBoard(cx, cy);
      const x = Math.floor(bx), y = Math.floor(by);
      const inside = x >= 0 && y >= 0 && x < W && y < H;
      const nh = inside && !(gesture && gesture.type !== 'tap') ? { x, y } : null;
      if ((nh?.x ?? -1) !== (hover?.x ?? -1) || (nh?.y ?? -1) !== (hover?.y ?? -1)) {
        hover = nh;
        drawOverlay();
      }
      sendCursor(bx, by);
    }
  });

  function endPointer(e) {
    if (!ptrs.has(e.pointerId)) return;
    const [cx, cy] = rel(e);
    const wasTap = gesture && gesture.type === 'tap' && ptrs.size === 1 && e.type === 'pointerup';
    ptrs.delete(e.pointerId);
    if (wasTap) tapAt(cx, cy);
    if (ptrs.size === 1) {
      const [p] = [...ptrs.values()];
      gesture = { type: 'pan', sx: p.x, sy: p.y, tx, ty };
    } else if (ptrs.size === 0) {
      gesture = null;
      view.classList.remove('grabbing', 'moving');
    }
  }
  view.addEventListener('pointerup', endPointer);
  view.addEventListener('pointercancel', endPointer);
  view.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    if (hover) { hover = null; drawOverlay(); }
    sendCursorGone();
  });

  view.addEventListener('wheel', (e) => {
    e.preventDefault();
    const [cx, cy] = rel(e);
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoomAt(Math.exp(-dy * 0.0016), cx, cy);
  }, { passive: false });

  function tapAt(cx, cy) {
    const [bx, by] = toBoard(cx, cy);
    const x = Math.floor(bx), y = Math.floor(by);
    if (x < 0 || y < 0 || x >= W || y >= H) { select(null); return; }
    if (sel && sel.x === x && sel.y === y) { place(); return; }  // 再点一次同一格 = 放下
    select({ x, y });
  }

  function select(p) {
    sel = p;
    coordEl.textContent = p ? `（${p.x}, ${p.y}）` : '点一格选中它';
    updateWho();
    updateButton();
    drawOverlay();
  }

  // 键盘
  view.addEventListener('keydown', (e) => {
    const k = e.key;
    if (k.startsWith('Arrow')) {
      e.preventDefault();
      if (!sel) {
        const [bx, by] = toBoard(vw / 2, vh / 2);
        select({ x: clamp(Math.floor(bx), 0, W - 1), y: clamp(Math.floor(by), 0, H - 1) });
        return;
      }
      const step = e.shiftKey ? 8 : 1;
      const nx = clamp(sel.x + (k === 'ArrowRight' ? step : k === 'ArrowLeft' ? -step : 0), 0, W - 1);
      const ny = clamp(sel.y + (k === 'ArrowDown' ? step : k === 'ArrowUp' ? -step : 0), 0, H - 1);
      select({ x: nx, y: ny });
      const [sx, sy] = scr(nx, ny);
      if (sx < 20 || sy < 20 || sx > vw - 20 - scale || sy > vh - 20 - scale) {
        tx += vw / 2 - sx; ty += vh / 2 - sy; apply();
      }
    } else if (k === 'Enter' || k === ' ') {
      e.preventDefault(); place();
    } else if (k === '+' || k === '=') {
      zoomAt(1.5, vw / 2, vh / 2);
    } else if (k === '-' || k === '_') {
      zoomAt(1 / 1.5, vw / 2, vh / 2);
    } else if (k === '0') {
      fit();
    } else if (k === 'Escape') {
      select(null);
    }
  });

  $('#zin').addEventListener('click', () => zoomAt(1.6, vw / 2, vh / 2));
  $('#zout').addEventListener('click', () => zoomAt(1 / 1.6, vw / 2, vh / 2));
  $('#zfit').addEventListener('click', fit);

  // ---------- 调色板 ----------
  palEl.innerHTML = PALETTE.map((h, i) =>
    `<button type="button" class="sw" role="radio" data-c="${i}" style="background:${h}" aria-label="颜色 ${i + 1}" aria-checked="${i === color}"></button>`
  ).join('');
  palEl.addEventListener('click', (e) => {
    const b = e.target.closest('.sw');
    if (b) setColor(Number(b.dataset.c));
  });
  function setColor(c) {
    color = c;
    store.set('pw-color', String(c));
    for (const b of palEl.children) b.setAttribute('aria-checked', String(Number(b.dataset.c) === c));
    updateButton();
    drawOverlay();
  }

  // ---------- 放置按钮 ----------
  function updateButton() {
    const left = cooldownUntil - Date.now();
    placeBtn.style.setProperty('--btn', PALETTE[color]);
    placeBtn.style.setProperty('--btn-ink', isLight(color) ? '#111' : '#fff');
    placeBtn.classList.toggle('cool', left > 0);
    placeBtn.style.setProperty('--p', left > 0 ? String(clamp(left / cooldownLen, 0, 1)) : '0');
    let text, disabled = true;
    if (readOnly) text = '现在只能看';
    else if (busy) text = '放置中…';
    else if (left > 0) text = `还要等 ${Math.ceil(left / 1000)} 秒`;
    else if (!sel) text = '先点一格';
    else { text = '放下这一格'; disabled = false; }
    if (placeBtn.textContent !== text) placeBtn.textContent = text;
    placeBtn.disabled = disabled;
  }
  const buttonTimer = setInterval(updateButton, 200);
  placeBtn.addEventListener('click', place);

  async function place() {
    if (!sel || busy || readOnly || Date.now() < cooldownUntil) return;
    const { x, y } = sel;
    const idx = y * W + x;
    const prev = pixels[idx];
    const c = color;
    if (prev === c) { toast('这一格已经是这个颜色了'); return; }

    setPixel(x, y, c);
    flash(x, y, true);

    if (!ONLINE) {
      cooldownLen = LOCAL_COOLDOWN;
      cooldownUntil = Date.now() + LOCAL_COOLDOWN;
      updateButton();
      return;
    }

    busy = true;
    updateButton();
    const { data, error } = await sb.rpc('pixel_place', { px: x, py: y, pcolor: c, pname: myName });
    busy = false;
    if (error || !data) {
      if (pixels[idx] === c) setPixel(x, y, prev);
      toast('没放成功：' + (error?.message || '网络问题，稍后再试'));
    } else if (!data.ok) {
      if (pixels[idx] === c) setPixel(x, y, prev);
      cooldownUntil = Date.now() + (data.wait_ms || 0);
      toast('还在冷却中');
    } else {
      cooldownLen = data.wait_ms || 20000;
      cooldownUntil = Date.now() + cooldownLen;
      updateWho();
    }
    updateButton();
  }

  // ---------- “这一格是谁画的” ----------
  let whoTimer = 0, whoSeq = 0;
  function updateWho() {
    clearTimeout(whoTimer);
    whoEl.textContent = '';
    if (!sel) return;
    if (!ONLINE) { whoEl.textContent = '本地试玩'; return; }
    const { x, y } = sel;
    const seq = ++whoSeq;
    whoTimer = setTimeout(async () => {
      const { data, error } = await sb.from('pixel_log')
        .select('nickname,placed_at')
        .eq('x', x).eq('y', y)
        .order('id', { ascending: false })
        .limit(1);
      if (seq !== whoSeq || error) return;
      whoEl.textContent = data.length
        ? `${data[0].nickname || '某人'} 画的 · ${ago(data[0].placed_at)}`
        : '还没人画过';
    }, 250);
  }
  function ago(iso) {
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return '刚刚';
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
    return `${Math.floor(s / 86400)} 天前`;
  }

  // ---------- 提示 ----------
  let toastTimer = 0;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }
  function banner(msg) {
    const el = $('#banner');
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  // ---------- 名字 ----------
  const nameBtn = $('#nameBtn'), nameDlg = $('#nameDlg'), nameInput = $('#nameInput');
  function showName() {
    nameBtn.textContent = myName;
    nameBtn.style.setProperty('--h', String(myHue));
  }
  nameBtn.addEventListener('click', () => {
    nameInput.value = myName;
    nameDlg.hidden = false;
    nameInput.focus();
    nameInput.select();
  });
  function closeName() { nameDlg.hidden = true; nameBtn.focus(); }
  $('#nameCancel').addEventListener('click', closeName);
  nameDlg.addEventListener('click', (e) => { if (e.target === nameDlg) closeName(); });
  nameDlg.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeName(); });
  $('#nameForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = nameInput.value.trim().slice(0, 16);
    if (!v) return;
    myName = v;
    store.set('pw-name', v);
    showName();
    closeName();
    if (chan && subscribed) chan.track({ name: myName, hue: myHue });
  });
  showName();

  // ---------- 别人的光标 ----------
  function posCursor(c) {
    c.el.style.transform = `translate(${tx + c.x * scale}px, ${ty + c.y * scale}px)`;
  }
  function removeCursor(id) {
    const c = cursors.get(id);
    if (c) { c.el.remove(); cursors.delete(id); }
  }
  function onCursor(p) {
    if (!p || typeof p.id !== 'string' || p.id === myUid) return;
    if (p.gone) { removeCursor(p.id); return; }
    const x = Number(p.x), y = Number(p.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    let c = cursors.get(p.id);
    if (!c) {
      const el = document.createElement('div');
      el.className = 'cur';
      el.append(document.createElement('i'), document.createElement('span'));
      curLayer.append(el);
      c = { el };
      cursors.set(p.id, c);
    }
    c.x = clamp(x, -4, W + 4);
    c.y = clamp(y, -4, H + 4);
    c.t = Date.now();
    c.el.style.setProperty('--h', String(Math.round(Number(p.hue) || 0) % 360));
    c.el.lastChild.textContent = String(p.name || '').slice(0, 16) || '路人';
    posCursor(c);
  }
  const cursorSweep = setInterval(() => {
    const now = Date.now();
    for (const [id, c] of cursors) if (now - c.t > 8000) removeCursor(id);
  }, 2000);

  // 自己的光标：每 300 毫秒最多发一次，省实时消息额度
  let lastSent = 0, nextCursor = null, cursorTimer = 0, lastCursorKey = '';
  function sendCursor(bx, by) {
    if (!chan || !subscribed || document.hidden) return;
    nextCursor = { x: Math.round(bx * 4) / 4, y: Math.round(by * 4) / 4 };
    if (cursorTimer) return;
    cursorTimer = setTimeout(flushCursor, Math.max(0, 300 - (Date.now() - lastSent)));
  }
  function flushCursor() {
    cursorTimer = 0;
    if (!nextCursor || !chan || !subscribed) return;
    const key = nextCursor.x + ',' + nextCursor.y;
    if (key === lastCursorKey) return;
    lastCursorKey = key;
    lastSent = Date.now();
    chan.send({ type: 'broadcast', event: 'cursor', payload: { id: myUid, name: myName, hue: myHue, ...nextCursor } });
    nextCursor = null;
  }
  function sendCursorGone() {
    if (!chan || !subscribed || !myUid) return;
    lastCursorKey = '';
    chan.send({ type: 'broadcast', event: 'cursor', payload: { id: myUid, gone: true } });
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) sendCursorGone(); });

  // ---------- 联网 ----------
  function setStatus(kind, n) {
    onlineEl.classList.toggle('live', kind === 'live');
    onlineEl.textContent =
      kind === 'live' ? `${n || 1} 人在线` :
      kind === 'retry' ? '连接断开，重连中…' :
      kind === 'local' ? '本地试玩' : '连接中…';
  }

  function onPixel(r) {
    if (!r || typeof r.id !== 'number') return;
    if (!loaded) { pending.push(r); return; }
    if (r.id <= lastId) return;
    const x = Number(r.x), y = Number(r.y), c = Number(r.color);
    if (!(x >= 0 && y >= 0 && x < W && y < H && c >= 0 && c < PALETTE.length)) return;
    lastId = r.id;
    setPixel(x, y, c);
    if (r.user_id !== myUid) flash(x, y, false);
    if (sel && sel.x === x && sel.y === y) {
      whoEl.textContent = `${r.nickname || '某人'} 画的 · 刚刚`;
    }
  }

  async function loadBoard() {
    loaded = false;
    const { data, error } = await sb.rpc('pixel_get_board');
    if (error || !data) {
      banner('读不到画布：' + (error?.message || '数据库还没建好') + '。请确认已经运行过 supabase/schema.sql。');
      return;
    }
    const bin = atob(String(data.data).replace(/\s/g, ''));
    const n = Math.min(bin.length, W * H);
    for (let i = 0; i < n; i++) pixels[i] = bin.charCodeAt(i);
    lastId = Number(data.last_id) || 0;
    cooldownLen = Number(data.cooldown_ms) || 20000;
    if (data.wait_ms > 0) cooldownUntil = Date.now() + Number(data.wait_ms);
    drawAll();
    loaded = true;
    const q = pending.splice(0).sort((a, b) => a.id - b.id);
    q.forEach(onPixel);
    updateButton();
    if (!readOnly) banner('');
  }

  function onPresence() {
    const st = chan.presenceState();
    const names = Object.values(st).map((a) => a && a[0] && a[0].name).filter(Boolean);
    setStatus('live', Object.keys(st).length);
    onlineEl.title = names.join('、');
  }

  async function connect() {
    sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
      auth: { persistSession: true, autoRefreshToken: true },
    });
    try {
      let { data: { session } } = await sb.auth.getSession();
      if (!session) {
        const r = await sb.auth.signInAnonymously();
        if (r.error) throw r.error;
        session = r.data.session;
      }
      myUid = session.user.id;
    } catch (err) {
      readOnly = true;
      myUid = 'guest-' + Math.random().toString(36).slice(2, 10);
      banner('没能拿到匿名身份，现在只能看不能画。（管理员：请在 Supabase 里打开 Allow anonymous sign-ins）');
      updateButton();
    }

    chan = sb.channel('pixel-wall', {
      config: { broadcast: { self: false }, presence: { key: myUid } },
    });
    chan.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'pixel_log' }, (p) => onPixel(p.new));
    chan.on('broadcast', { event: 'cursor' }, (m) => onCursor(m.payload));
    chan.on('presence', { event: 'sync' }, onPresence);
    chan.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        subscribed = true;
        setStatus('live', 1);
        chan.track({ name: myName, hue: myHue });
        loadBoard();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        subscribed = false;
        loaded = false;
        setStatus('retry');
      }
    });
  }

  // ---------- 启动 ----------
  drawAll();
  updateButton();
  if (ONLINE) {
    setStatus('connecting');
    connect().catch((err) => banner('连接失败：' + (err?.message || err)));
  } else {
    setStatus('local');
    banner('还没配置 Supabase：现在是本地试玩，别人看不到你画的东西。');
    loaded = true;
  }

  // 调试用
  window.__pixelWall = { get loaded() { return loaded; }, get lastId() { return lastId; }, timers: [buttonTimer, cursorSweep] };
})();
