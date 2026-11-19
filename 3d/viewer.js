import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { collectParts, Walker, autoStart } from './collide.js';
import { buildFallbackRoom } from './room_fallback.js';
import { setupReflections } from './reflect.js';
import { createPano } from './pano.js';
import { createMinimap } from './minimap.js';

// ===== 設定（glb の差し替えはここ1か所。?glb=URL でも上書きできる）=====
const CONFIG = {
  glb: './kamata401.glb', // index.html からの相対パス（step3_viewer フォルダに置く）
  start: null,                       // 例 { x: 0.6, z: 0.7, yaw: 0 } を書けば自動決定をやめる
  eyeHeight: 1.5,
  walkSpeed: 1.2,   // m/s
  bodyRadius: 0.25, // m
  sky: 0x2a2622, // 背景。壁の隙間から見えても目立たない暗色
};

window.__viewerStarted = true; // index.html の見張り用（モジュールの読み込みに成功した印）
const qs = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const isTouch = matchMedia('(pointer:coarse)').matches || 'ontouchstart' in window || qs.has('stick');

// ----- 描画の準備（色は焼き込みのまま: sRGB 出力・トーンマップ無し・照明無し）-----
const canvas = $('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
const scene = new THREE.Scene();
scene.background = new THREE.Color(CONFIG.sky); // 窓の外は空の色だけ
const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 60);
camera.rotation.order = 'YXZ';
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; applyFov();
}
// 基準は横画角 baseFov（既定70°）。縦長のときは横が baseFov になるよう縦 fov を計算（上限95°）
let baseFov = 70;
function applyFov() {
  camera.fov = camera.aspect < 1
    ? Math.min(95, (2 * Math.atan(Math.tan((baseFov * Math.PI) / 360) / camera.aspect) * 180) / Math.PI)
    : baseFov;
  camera.updateProjectionMatrix();
}


addEventListener('resize', resize); resize();

function fail(msg) {
  const l = $('loading');
  l.style.display = 'flex'; l.style.padding = '0 24px'; l.style.textAlign = 'center'; l.style.fontSize = '16px';
  l.textContent = msg;
}

// ----- 部屋の読み込み -----
function loadGlb(url) {
  if (url.endsWith('.b64.txt')) return loadGlbB64(url);
  return new Promise((resolve, reject) => {
    new GLTFLoader().load(url, (g) => resolve(g.scene), (e) => {
      if (e.lengthComputable && e.total) $('loading').textContent = `読み込み中… ${Math.floor((e.loaded / e.total) * 100)}%`;
      else $('loading').textContent = `読み込み中… ${(e.loaded / 1048576).toFixed(1)}MB`;
    }, reject);
  });
}

// 共有ページ（Claude の Artifact）は .glb を置けないので、base64 の文字にした glb を読む。
// 作り方: base64 -i kamata401.glb -o kamata401.glb.b64.txt。index.html で window.__glb = { url, size(文字数) } を渡す。
async function loadGlbB64(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`glb(base64) HTTP ${res.status}`);
  const total = (window.__glb && window.__glb.size) || 0;
  const reader = res.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    $('loading').textContent = total ? `読み込み中… ${Math.min(99, Math.floor((got / total) * 100))}%` : `読み込み中… ${(got / 1048576).toFixed(1)}MB`;
  }
  const text = new TextDecoder().decode(await new Blob(parts).arrayBuffer()).replace(/\s+/g, '');
  const bin = atob(text), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Promise((resolve, reject) => new GLTFLoader().parse(u8.buffer, './', (g) => resolve(g.scene), reject));
}

let walker, start, floorsAndWalls;
const state = { yaw: 0, pitch: 0, dispY: 0, eye: CONFIG.eyeHeight, vel: new THREE.Vector2(), target: null };
let pano = null, refl = null, liteNote = '', minimap = null;

async function init() {
  let room;
  if (qs.has('fallback')) room = buildFallbackRoom();
  else {
    try { room = await loadGlb(qs.get('glb') || (window.__glb && window.__glb.url) || CONFIG.glb); }
    catch (e) { console.error('glb を読めなかった:', e); fail('部屋のデータを読み込めませんでした。再読み込みしてください'); return; }
  }
  scene.add(room);
  // 床・壁を斜めに見たときのぼやけを減らす(異方性フィルタ。反射の面も同じ map を使うのでここで一度だけ。2026-11-12)
  const aniso = Math.min(isTouch ? 4 : 8, renderer.capabilities.getMaxAnisotropy());
  room.traverse((m) => { if (!m.isMesh) return; for (const mt of [].concat(m.material)) for (const k of ['map', 'emissiveMap']) if (mt && mt[k]) mt[k].anisotropy = aniso; });
  const parts = collectParts(room);
  if (!parts.floors.length) console.warn('floor_ のメッシュが無い');
  walker = new Walker({ floors: parts.floors, colliders: parts.colliders, radius: CONFIG.bodyRadius });
  floorsAndWalls = parts.floors.concat(parts.colliders);
  start = CONFIG.start || autoStart(walker);
  // 床・台の映り込みと鏡（?lite で切る。目印の無い古い glb では floor_ だけ 0.3）
  if (!qs.has('lite') && !qs.has('fallback')) {
    try { refl = setupReflections(room, scene, renderer, { touch: isTouch }); }
    catch (e) { console.warn('映り込みの準備に失敗。なしで続ける', e); refl = null; }
  }
  // 撮った地点（pano/spots.json）。読めなければ何も出さない
  try { pano = await createPano({ scene, camera, renderer, walker, state, floorsAndWalls, qs, isTouch, eyeHeight: CONFIG.eyeHeight }); }
  catch (e) { console.warn('地点の準備に失敗。写真の切り替えなしで続ける', e); pano = null; }
  if (qs.has('debug')) { window.__pano = pano; window.__state = state; } // 確かめる用（?debug のときだけ）
  resetPose();
  // ?spot=421 のように付けると、その地点の360度から始める
  const startSpot = pano && pano.byId.get(Number(qs.get('spot')));
  if (startSpot) pano.goTo(startSpot, { instant: true });
  $('loading').style.display = 'none';
  if (!qs.has('nomap')) { try { minimap = createMinimap({ camera, walker, state, pano, isTouch, qs }); } catch (e) { console.warn('図面の準備に失敗', e); } }
  showHelp();
  renderer.setAnimationLoop(frame);
}

function resetPose() {
  walker.place(start.x, start.z);
  state.yaw = start.yaw || 0; state.pitch = 0;
  state.dispY = walker.pos.y; state.vel.set(0, 0); state.target = null; state.eye = CONFIG.eyeHeight;
}
$('reset').addEventListener('click', () => { if (pano && pano.mode !== '3d') { if (pano.mode === 'pano') pano.back(true); else return; } resetPose(); });

function showHelp() {
  const h = $('help');
  h.textContent = isTouch
    ? '1本指ドラッグ：見回す\n左下のスティック：歩く\n床をタップ：そこへ歩く'
    : 'ドラッグ：見回す\nWASD・矢印キー：歩く\n床をダブルクリック：そこへ歩く';
  setTimeout(() => { h.style.opacity = 0; }, 5000);
}

// ----- 入力 -----
const keys = new Set();
addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) { keys.add(k); e.preventDefault(); }
  if (k === 'p' && qs.has('debug') && pano && !e.repeat) pano.togglePeek(); // ?debug: 写真を 50% で重ねて止める
});
addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
addEventListener('blur', () => keys.clear());

const stick = { x: 0, y: 0, id: null };
if (isTouch) $('stick').style.display = 'block';
const stickEl = $('stick'), knob = $('knob');
function stickUpdate(e) {
  const r = stickEl.getBoundingClientRect();
  let dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
  const max = r.width / 2 - 10, l = Math.hypot(dx, dy);
  if (l > max) { dx = (dx / l) * max; dy = (dy / l) * max; }
  stick.x = dx / max; stick.y = dy / max;
  knob.style.transform = `translate(${dx}px,${dy}px)`;
}
stickEl.addEventListener('pointerdown', (e) => { stick.id = e.pointerId; stickEl.setPointerCapture(e.pointerId); stickUpdate(e); state.target = null; e.preventDefault(); });
stickEl.addEventListener('pointermove', (e) => { if (e.pointerId === stick.id) stickUpdate(e); });
const stickEnd = (e) => { if (e.pointerId === stick.id) { stick.id = null; stick.x = stick.y = 0; knob.style.transform = ''; } };
stickEl.addEventListener('pointerup', stickEnd); stickEl.addEventListener('pointercancel', stickEnd);

// 見回し: ドラッグ。2本指はピンチで画角
const ptrs = new Map();
let pinch0 = 0, fov0 = 70, lastType = 'mouse';
canvas.addEventListener('pointerdown', (e) => {
  lastType = e.pointerType;
  canvas.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), moved: 0 });
  if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch0 = Math.hypot(a.x - b.x, a.y - b.y); fov0 = baseFov; }
});
canvas.addEventListener('pointermove', (e) => {
  const p = ptrs.get(e.pointerId); if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY; p.moved += Math.abs(dx) + Math.abs(dy);
  if (ptrs.size === 1) {
    const k = e.pointerType === 'touch' ? 0.005 : 0.003;
    state.yaw -= dx * k;
    state.pitch = Math.max(-1.3, Math.min(1.3, state.pitch - dy * k));
  } else if (ptrs.size === 2 && pinch0 > 0) {
    const [a, b] = [...ptrs.values()];
    baseFov = Math.max(40, Math.min(95, fov0 * (pinch0 / (Math.hypot(a.x - b.x, a.y - b.y) || pinch0))));
    applyFov();
  }
});
const ptrEnd = (e) => {
  const p = ptrs.get(e.pointerId); ptrs.delete(e.pointerId);
  if (!p || e.type === 'pointercancel') return;
  // タップ（動きが小さく短い）= 床へ歩く。マウスはダブルクリックで別処理
  const tap = ptrs.size === 0 && p.moved < 10 && performance.now() - p.t < 350;
  if (tap && pano && pano.pick(e.clientX, e.clientY)) return; // 地点の目印・扉の名札を押した
  if (e.pointerType === 'touch' && tap) walkToScreen(e.clientX, e.clientY);
};
canvas.addEventListener('pointerup', ptrEnd); canvas.addEventListener('pointercancel', ptrEnd);
canvas.addEventListener('dblclick', (e) => { if (lastType !== 'touch') walkToScreen(e.clientX, e.clientY); });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

const rcPick = new THREE.Raycaster();
function walkToScreen(cx, cy) {
  if (pano && pano.mode !== '3d') return;
  const ndc = new THREE.Vector2((cx / innerWidth) * 2 - 1, -(cy / innerHeight) * 2 + 1);
  camera.updateMatrixWorld();
  rcPick.setFromCamera(ndc, camera);
  rcPick.far = 30;
  const hits = rcPick.intersectObjects(floorsAndWalls, false); // 壁越しには選べない
  if (hits.length && walker.floors.includes(hits[0].object)) {
    state.target = { x: hits[0].point.x, z: hits[0].point.z, stall: 0 };
  }
}

// ----- 毎フレーム -----
const clock = new THREE.Clock();
let fpsAcc = 0, fpsN = 0, fps = 0;
const dbg = $('debug'); if (qs.has('debug')) dbg.style.display = 'block';
const wish = new THREE.Vector2();

// 最初の数秒の fps が低ければ自動で lite（映り込みと鏡を切る）。1.5 秒待ってから 3 秒測る
const lite = { t: 0, n: 0, done: false };
function autoLite(dt) {
  if (lite.done || !refl || !refl.count && !refl.mirrors) return;
  lite.t += dt;
  if (lite.t < 1.5) return;
  if (pano && pano.mode !== '3d') { lite.done = true; return; } // 写真に切り替わったら測らない
  lite.n++;
  if (lite.t >= 4.5) {
    lite.done = true;
    const f = lite.n / (lite.t - 1.5);
    if (f < (isTouch ? 26 : 42)) {
      refl.setLite(true);
      const nt = $('notice'); nt.textContent = `動きが重いので映り込みを切りました（${f.toFixed(0)}fps）。?lite でも切れます`; nt.style.display = 'block';
      setTimeout(() => { nt.style.display = 'none'; }, 6000);
      console.log('auto lite', f);
    }
  }
}

function frame() {
  const dt = Math.min(clock.getDelta(), 0.1);
  // 入力ベクトル（x=右, y=前、長さ 0〜1）
  let fx = 0, fy = 0;
  if (keys.has('w') || keys.has('arrowup')) fy += 1;
  if (keys.has('s') || keys.has('arrowdown')) fy -= 1;
  if (keys.has('d') || keys.has('arrowright')) fx += 1;
  if (keys.has('a') || keys.has('arrowleft')) fx -= 1;
  fx += stick.x; fy += -stick.y;
  let l = Math.hypot(fx, fy);
  if (l > 1) { fx /= l; fy /= l; l = 1; }
  const sy = Math.sin(state.yaw), cy = Math.cos(state.yaw);
  if (pano) pano.update(dt);
  const inPano = pano && pano.mode !== '3d';
  if (inPano) {
    // 写真の表示中・移動中は歩かない。移動キー・スティックを触ったら 3D へ戻る
    if (l > 0.05 && pano.mode === 'pano') pano.back();
    state.target = null; state.vel.set(0, 0); wish.set(0, 0);
  } else if (l > 0.05) {
    state.target = null; // 手動操作が優先
    wish.set((fx * cy - fy * sy) * CONFIG.walkSpeed, (-fx * sy - fy * cy) * CONFIG.walkSpeed);
  } else if (state.target) {
    const dx = state.target.x - walker.pos.x, dz = state.target.z - walker.pos.z, d = Math.hypot(dx, dz);
    if (d < 0.06) { state.target = null; wish.set(0, 0); }
    else { const s = CONFIG.walkSpeed * Math.min(1, 0.25 + d / 0.8); wish.set((dx / d) * s, (dz / d) * s); }
  } else wish.set(0, 0);
  // 滑らかに加減速
  state.vel.lerp(wish, 1 - Math.exp(-10 * dt));
  const cmd = state.vel.length() * dt;
  if (cmd > 1e-5 && !inPano) {
    const moved = walker.move(state.vel.x * dt, state.vel.y * dt);
    if (state.target) { // 壁に詰まったら諦める
      state.target.stall = moved < cmd * 0.25 ? state.target.stall + dt : 0;
      if (state.target.stall > 0.4) { state.target = null; state.vel.set(0, 0); }
    }
  }
  // 段差は見た目も滑らかに
  state.dispY += (walker.pos.y - state.dispY) * Math.min(1, dt * 14);
  camera.position.set(walker.pos.x, state.dispY + state.eye, walker.pos.z);
  camera.rotation.set(state.pitch, state.yaw, 0);
  if (pano) pano.render(); else renderer.render(scene, camera);
  autoLite(dt);
  if (minimap) minimap.update();

  if (qs.has('debug')) {
    fpsAcc += dt; fpsN++;
    if (fpsAcc >= 0.5) { fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0; }
    dbg.textContent = `fps ${fps.toFixed(0)}${refl ? (refl.lite ? '  lite' : `  映り込み ${refl.count}面 鏡${refl.mirrors}`) : ''}${pano ? '  [' + pano.mode + (pano.peek ? ' 50%' : '') + ']  P:写真を重ねる' : ''}\nx ${walker.pos.x.toFixed(2)}  y ${walker.pos.y.toFixed(3)}  z ${walker.pos.z.toFixed(2)}\nyaw ${(state.yaw * 57.3).toFixed(0)}°`;
  }
}

if (qs.has('selftest')) {
  $('loading').textContent = 'selftest 実行中…';
  const { runSelftest } = await import('./selftest.js');
  setTimeout(() => {
    const r = runSelftest(console.log);
    console.log(r.summary);
    $('loading').style.fontSize = '14px'; $('loading').style.padding = '20px';
    $('loading').style.color = r.pass ? '#8f8' : '#f88'; $('loading').textContent = r.summary;
    import('./selftest.js').then((m) => m.runSpotsSelftest(qs.get('glb') || CONFIG.glb, console.log)).then((q) => {
      console.log(q.summary); $('loading').textContent += '\n' + q.summary;
      $('loading').style.color = r.pass && q.pass ? '#8f8' : '#f88'; $('loading').style.whiteSpace = 'pre-wrap';
    }).catch((e) => { console.error(e); $('loading').textContent += '\n地点データの検査を実行できなかった: ' + e; $('loading').style.color = '#f88'; });
  }, 50);
} else {
  init().catch((e) => { console.error(e); fail('部屋のデータを読み込めませんでした。再読み込みしてください'); });
}
