// 画面左上の図面ミニマップ（紺地・白線）。いまの部屋を橙で塗り、現在地と向き（橙の点と光の扇）・歩いた跡（点線）を出す。
// 図面を押すとそこへ（地点なら360度写真へ）移動する。2026-11-13 新規、2026-11-16 紺地・左上・部屋塗り・跡に作り直し。
// viewer.js から createMinimap() を1回呼び、毎フレーム update() を呼ぶ。?nomap で出さない。
const FONT = '"Hiragino Sans","Hiragino Kaku Gothic ProN",sans-serif';
const IMG_W = 620, IMG_H = 1048;                 // map/plan401_blue.png の画素
const MM = 7.54265, U0 = 55.49, V0 = 56.0;       // 画素 u = U0 + x_mm/MM, v = V0 + y_mm/MM（x=東, y=南。glb の x[m], z[m] と同じ向き）
const PAD = 4, HEAD = 16;                        // 板の余白と見出しの高さ
const FAN_HALF = (33 * Math.PI) / 180;           // 扇形: 開き 66°
const FAN_M = 1.2;                               // 扇の長さ（m）
const NAVY = '#18274a';
const ROOMS = [                                  // [x0,y0,x1,y1] mm。上から順に判定（廊下・洗面は最後）
  { name: '洋室', r: [[0, 0, 3835, 2080]] },
  { name: 'DK', r: [[0, 2255, 3835, 4400]] },
  { name: '洗面脱衣室', r: [[2395, 4510, 3835, 5355]] },
  { name: '浴室', r: [[2595, 5445, 3835, 7150]] },
  { name: 'トイレ', r: [[0, 5430, 1240, 6215]] },
  { name: '玄関', r: [[0, 6215, 2515, 7150]] },
  { name: '廊下・洗面', r: [[540, 4400, 2515, 5430], [1240, 5430, 2515, 6215]] },
];
const HEAD_DEFAULT = '図面（押すと移動）';
const TRAIL_STEP = 0.15, TRAIL_CUT = 0.6, TRAIL_MAX = 400; // m, m, 点の数
const NS = 'http://www.w3.org/2000/svg';
const KEY = 'kamata401_map_zoom';

export function createMinimap({ camera, walker, state, pano, isTouch, qs, spotsUrl = './pano/spots.json', plan = './map/plan401_blue.png' }) {
  const $ = (id) => document.getElementById(id);
  let zoom = false;
  try { zoom = localStorage.getItem(KEY) === '1'; } catch (e) { /* 使えなくても動く */ }

  // ---- 板 ----
  const box = document.createElement('div');
  box.id = 'minimap';
  box.style.cssText = `position:fixed;left:12px;top:12px;z-index:5;background:rgba(24,39,74,.95);border-radius:12px;
    box-shadow:0 2px 12px rgba(0,0,0,.35);padding:${PAD}px;box-sizing:content-box;touch-action:none;color:#fff;font-family:${FONT}`;
  const head = document.createElement('div');
  head.id = 'minimap-head';
  head.textContent = HEAD_DEFAULT;
  head.style.cssText = `height:${HEAD}px;line-height:${HEAD}px;font-size:11px;text-align:center;white-space:nowrap;overflow:hidden;pointer-events:none`;
  const zb = document.createElement('button');
  zb.id = 'minimap-zoom';
  zb.textContent = '⤢'; zb.setAttribute('aria-label', '図面を拡大・縮小');
  zb.style.cssText = `position:absolute;left:${PAD}px;top:${PAD}px;width:${HEAD}px;height:${HEAD}px;padding:0;border:0;border-radius:4px;
    background:rgba(255,255,255,.16);color:#fff;font:12px/${HEAD}px ${FONT};cursor:pointer`;
  const img = document.createElement('img');
  img.src = plan; img.draggable = false; img.alt = '図面';
  img.style.cssText = 'display:block;pointer-events:none';
  const svg = document.createElementNS(NS, 'svg');
  svg.id = 'minimap-svg';
  svg.style.cssText = `position:absolute;left:${PAD}px;top:${PAD + HEAD}px;pointer-events:none;overflow:hidden`;
  const mk = (tag, attrs, parent = svg) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); parent.appendChild(e); return e; };
  const defs = mk('defs', {});
  const grad = mk('radialGradient', { id: 'minimap-fan-grad', gradientUnits: 'userSpaceOnUse', cx: 0, cy: 0, r: 30 }, defs);
  mk('stop', { offset: '0', 'stop-color': 'rgb(255,140,40)', 'stop-opacity': '0.85' }, grad);
  mk('stop', { offset: '1', 'stop-color': 'rgb(255,140,40)', 'stop-opacity': '0' }, grad);
  const gRoom = mk('g', { id: 'minimap-room' });
  const roomRects = [0, 1].map(() => mk('rect', { fill: 'rgba(255,140,40,.35)', stroke: 'rgba(255,140,40,.85)', 'stroke-width': 1.5, visibility: 'hidden' }, gRoom));
  const trail = mk('path', { id: 'minimap-trail', fill: 'none', stroke: '#ffd2a0', 'stroke-width': 1.4, 'stroke-dasharray': '3 3', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', opacity: '.9' });
  const gSpots = mk('g', {});
  const ring = mk('circle', { r: 8, fill: 'none', stroke: '#ff9a3c', 'stroke-width': 2, visibility: 'hidden' });
  const fan = mk('path', { id: 'minimap-fan', fill: 'url(#minimap-fan-grad)', stroke: 'none' });
  const me = mk('circle', { id: 'minimap-me', r: 4.5, fill: '#ff8a1f', stroke: '#fff', 'stroke-width': 1.2 });
  const bad = mk('circle', { r: 7, fill: 'rgba(220,30,30,.35)', stroke: '#ff6a6a', 'stroke-width': 2, visibility: 'hidden' });
  box.append(head, zb, img, svg);
  document.body.appendChild(box);

  // 暗転用（移動の瞬間だけ。操作は受けない）
  const fade = document.createElement('div');
  fade.style.cssText = 'position:fixed;inset:0;background:#000;opacity:0;pointer-events:none;z-index:4;transition:opacity .075s linear';
  document.body.appendChild(fade);

  // ---- 大きさと置き場所 ----
  let iw = 0, ih = 0, sc = 1;
  const mmToPx = (xm, zm) => [(U0 + (xm * 1000) / MM) * sc, (V0 + (zm * 1000) / MM) * sc];
  const pxToM = (px, py) => [((px / sc - U0) * MM) / 1000, ((py / sc - V0) * MM) / 1000];
  const spotsMap = []; // { id, x, z(m), el }

  function size(maxH) {
    let w = (isTouch ? 120 : 180) * (zoom ? 2 : 1);
    w = Math.min(w, innerWidth * (zoom ? 0.9 : 0.45)) - 2 * PAD;
    let h = (w * IMG_H) / IMG_W;
    const lim = maxH - 2 * PAD - HEAD;
    if (h > lim) { h = Math.max(40, lim); w = (h * IMG_W) / IMG_H; }
    return [w, h];
  }
  const rectsOverlap = (a, b, m = 4) => a.right > b.left - m && a.left < b.right + m && a.bottom > b.top - m && a.top < b.bottom + m;
  const dbgEl = $('debug'), helpEl = $('help');
  let sig = '';
  function layout() {
    // 左上。?debug のときは #debug の下、拡大中は右上の #reset の下へずらす
    let top = 12;
    if (zoom) top = 48;
    if (dbgEl && getComputedStyle(dbgEl).display !== 'none') top = Math.max(top, dbgEl.getBoundingClientRect().bottom + 8);
    box.style.top = top + 'px';
    const [w, h] = size(Math.min(innerHeight * (zoom ? 0.8 : 0.46), innerHeight - top - 12));
    img.style.width = w + 'px'; img.style.height = h + 'px';
    iw = w; ih = h; sc = w / IMG_W;
    svg.setAttribute('width', w); svg.setAttribute('height', h);
    box.style.width = w + 'px';
    box.style.height = (h + HEAD) + 'px';
    for (const s of spotsMap) { const [px, py] = mmToPx(s.x, s.z); s.el.setAttribute('cx', px); s.el.setAttribute('cy', py); }
    drawRoom(); drawTrail();
    // 上中央の #help と重なるなら、板の下へずらす（重ならなければ元の位置）
    if (helpEl) {
      helpEl.style.top = '';
      if (rectsOverlap(box.getBoundingClientRect(), helpEl.getBoundingClientRect())) helpEl.style.top = (box.getBoundingClientRect().bottom + 8) + 'px';
    }
    last.k = ''; // 位置の描き直しを強制
  }
  function sigNow() {
    return [innerWidth, innerHeight, zoom, pano ? pano.mode : '', dbgEl ? dbgEl.style.display + (qs.has('debug') ? dbgEl.offsetHeight : '') : '', helpEl ? helpEl.textContent.length : ''].join('|');
  }

  // ---- 部屋の塗り ----
  let room = null; // ROOMS の要素
  function roomAt(xm, zm) {
    const x = xm * 1000, y = zm * 1000;
    for (const r of ROOMS) for (const q of r.r) if (x >= q[0] && x <= q[2] && y >= q[1] && y <= q[3]) return r;
    return null;
  }
  function drawRoom() {
    roomRects.forEach((el, i) => {
      const q = room && room.r[i];
      if (!q) { el.setAttribute('visibility', 'hidden'); return; }
      const [x0, y0] = mmToPx(q[0] / 1000, q[1] / 1000), [x1, y1] = mmToPx(q[2] / 1000, q[3] / 1000);
      el.setAttribute('x', x0); el.setAttribute('y', y0); el.setAttribute('width', x1 - x0); el.setAttribute('height', y1 - y0);
      el.setAttribute('visibility', 'visible');
    });
  }
  function setRoom(r) {
    if (!r || r === room) return;
    room = r; head.textContent = r.name + '・押すと移動'; drawRoom();
  }

  // ---- 歩いた跡（m。線ごとの配列）----
  let segs = [], nPts = 0;
  let lastPt = null;
  function drawTrail() {
    let d = '';
    for (const sg of segs) {
      if (sg.length < 2) continue;
      sg.forEach((p, i) => { const [px, py] = mmToPx(p[0], p[1]); d += (i ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1); });
    }
    trail.setAttribute('d', d);
  }
  function addTrail(x, z) {
    if (lastPt) {
      const dd = Math.hypot(x - lastPt[0], z - lastPt[1]);
      if (dd < TRAIL_STEP) return;
      if (dd >= TRAIL_CUT) segs.push([]);
    } else segs.push([]);
    segs[segs.length - 1].push([x, z]); lastPt = [x, z]; nPts++;
    while (nPts > TRAIL_MAX) {
      segs[0].shift(); nPts--;
      if (!segs[0].length) segs.shift();
    }
    drawTrail();
  }

  // ---- 地点（spots.json の全地点）----
  fetch(spotsUrl).then((r) => r.json()).then((d) => {
    for (const s of d.spots) {
      const el = document.createElementNS(NS, 'circle');
      el.setAttribute('r', 4); el.setAttribute('fill', '#9db0cc'); el.setAttribute('stroke', NAVY); el.setAttribute('stroke-width', 1);
      gSpots.appendChild(el);
      spotsMap.push({ id: s.id, x: s.pos_mm[0] / 1000, z: s.pos_mm[1] / 1000, el });
    }
    layout();
  }).catch((e) => console.warn('図面の地点を読めなかった', e));

  // ---- 毎フレーム ----
  const dirVec = camera.position.clone(); // getWorldDirection の受け皿（Vector3）
  const last = { px: -99, py: -99, a: -99, k: '' };
  let ang = 0;
  function update() {
    const sg = sigNow();
    if (sg !== sig) { sig = sg; layout(); }
    if (!iw) return;
    const inPano = pano && pano.mode === 'pano' && pano.current;
    const cx = inPano ? pano.current.x : camera.position.x, cz = inPano ? pano.current.z : camera.position.z;
    camera.getWorldDirection(dirVec);
    if (Math.hypot(dirVec.x, dirVec.z) > 1e-3) ang = Math.atan2(dirVec.z, dirVec.x);
    const [px, py] = mmToPx(cx, cz);
    const deg = (ang * 180) / Math.PI;
    let dA = Math.abs(deg - last.a); if (dA > 180) dA = 360 - dA;
    const cur = inPano ? String(pano.current.id) : '';
    const k = cur;
    if (Math.hypot(px - last.px, py - last.py) < 0.5 && dA < 0.5 && k === last.k) return;
    const moved = Math.hypot(px - last.px, py - last.py) >= 0.5;
    last.px = px; last.py = py; last.a = deg; last.k = k;
    // 写真へ飛ぶ・戻る動き（wait/move/back）は歩いた跡に入れず、線を切る
    const flying = pano && pano.mode !== '3d' && pano.mode !== 'pano';
    if (moved) { setRoom(roomAt(cx, cz)); if (flying) lastPt = null; else addTrail(cx, cz); }
    me.setAttribute('cx', px); me.setAttribute('cy', py);
    const R = ((FAN_M * 1000) / MM) * sc;
    grad.setAttribute('cx', px); grad.setAttribute('cy', py); grad.setAttribute('r', R);
    const a1 = ang - FAN_HALF, a2 = ang + FAN_HALF;
    fan.setAttribute('d', `M${px} ${py}L${px + R * Math.cos(a1)} ${py + R * Math.sin(a1)}A${R} ${R} 0 0 1 ${px + R * Math.cos(a2)} ${py + R * Math.sin(a2)}Z`);
    const hs = spotsMap.find((s) => s.id === cur);
    if (hs) { ring.setAttribute('cx', hs.el.getAttribute('cx')); ring.setAttribute('cy', hs.el.getAttribute('cy')); ring.setAttribute('visibility', 'visible'); }
    else ring.setAttribute('visibility', 'hidden');
  }
  // ---- 押したとき ----
  let busy = false;
  const valid = (x, z) => { // 体が入る空いた床か（Walker の置き方と押し戻しをそのまま使い、位置は元に戻す）
    const p = walker.pos, sx = p.x, sy = p.y, sz = p.z;
    let ok = false;
    if (walker.place(x, z)) {
      const bx = p.x, bz = p.z;
      walker._pushOut();
      ok = Math.hypot(p.x - bx, p.z - bz) < 0.02 && walker.floorAt(p.x, p.z, p.y) !== null;
    }
    p.set(sx, sy, sz);
    return ok;
  };
  function findFree(x, z) {
    if (valid(x, z)) return [x, z];
    const c = [];
    for (let i = -6; i <= 6; i++) for (let j = -6; j <= 6; j++) { const d = Math.hypot(i, j) * 0.1; if (d > 0 && d <= 0.6 + 1e-6) c.push([d, x + i * 0.1, z + j * 0.1]); }
    c.sort((a, b) => a[0] - b[0]);
    for (const [, cx, cz] of c) if (valid(cx, cz)) return [cx, cz];
    return null;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function teleport(x, z) {
    fade.style.opacity = '1'; await sleep(80);
    if (walker.place(x, z)) { state.dispY = walker.pos.y; }
    state.target = null; state.vel.set(0, 0);
    fade.style.opacity = '0';
  }
  function flashBad(px, py) {
    bad.setAttribute('cx', px); bad.setAttribute('cy', py); bad.setAttribute('visibility', 'visible');
    setTimeout(() => bad.setAttribute('visibility', 'hidden'), 700);
  }
  async function press(cx, cy) {
    if (busy) return;
    const r = img.getBoundingClientRect();
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return;
    const px = cx - r.left, py = cy - r.top;
    // 地点の点に近ければ360度写真へ
    let best = null, bd = 14;
    for (const s of spotsMap) { const [sx, sy] = mmToPx(s.x, s.z); const d = Math.hypot(sx - px, sy - py); if (d <= bd) { bd = d; best = s; } }
    if (best) {
      if (!pano || pano.mode === 'wait' || pano.mode === 'move' || pano.mode === 'back') return;
      const sp = pano.byId.get(best.id);
      if (sp) pano.goTo(sp);
      return;
    }
    if (pano && pano.mode !== '3d' && pano.mode !== 'pano') return; // 動いている最中
    const [mx, mz] = pxToM(px, py);
    busy = true;
    try {
      if (pano && pano.mode === 'pano') {
        pano.back();
        const t0 = performance.now();
        while (pano.mode !== '3d') { if (performance.now() - t0 > 3000) return; await sleep(50); }
      }
      const f = findFree(mx, mz);
      if (!f) { flashBad(px, py); return; }
      await teleport(f[0], f[1]);
    } finally { busy = false; }
  }

  // ---- 入力（地図の上の操作は下へ伝えない）----
  let down = null;
  const stop = (e) => e.stopPropagation();
  for (const t of ['pointermove', 'click', 'dblclick', 'touchstart', 'touchmove', 'touchend', 'wheel', 'mousedown', 'mouseup']) box.addEventListener(t, stop);
  box.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });
  box.addEventListener('pointerdown', (e) => { e.stopPropagation(); if (e.target === zb) return; down = { id: e.pointerId, x: e.clientX, y: e.clientY }; e.preventDefault(); });
  box.addEventListener('pointerup', (e) => {
    e.stopPropagation();
    if (!down || down.id !== e.pointerId) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y); down = null;
    if (moved < 8) press(e.clientX, e.clientY);
  });
  box.addEventListener('pointercancel', () => { down = null; });
  zb.addEventListener('click', (e) => {
    e.stopPropagation();
    zoom = !zoom;
    try { localStorage.setItem(KEY, zoom ? '1' : '0'); } catch (err) { /* 使えなくても動く */ }
    sig = ''; layout();
  });
  addEventListener('resize', () => { sig = ''; });

  const api = { update, box, press, layout, findFree, valid, spots: spotsMap, get zoom() { return zoom; } };
  if (qs.has('debug')) window.__map = api;
  layout();
  return api;
}
