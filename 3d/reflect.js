// 床や台の映り込み。焼き付けの絵はそのまま見せ、その上に周りの映り込みだけを足す。
// 目印(glb の extras → mesh.userData): refl 0〜1(粗さ) / metal 1=金属 / mirror 1=鏡(名前 mirror_ も鏡)。
// 目印が無い古い glb では floor_ の面を refl 0.3 とみなす。
import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';

// 部屋ごとの撮影点(m)。高さ 1.2m。box は視差補正(box projection)に使う部屋の箱。
const PROBES = [
  { id: 'DK',   pos: [1.9, 1.2, 3.3],   min: [0, -0.05, 2.255],     max: [3.835, 2.25, 4.455] },
  { id: '洋室', pos: [2.24, 1.2, 1.34], min: [0, -0.05, 0],         max: [3.835, 2.25, 2.08] },
  { id: '廊下', pos: [1.8, 1.2, 5.5],   min: [0.575, -0.05, 4.4],   max: [2.515, 2.25, 6.285] },
  { id: '玄関', pos: [1.26, 1.2, 6.7],  min: [0, -0.1, 6.285],      max: [2.515, 2.25, 7.15] },
];
const MIRROR_COLOR = new THREE.Color().setRGB(0.42, 0.42, 0.42); // Reflector は overlay 合成。0.5 で無加工、これで少し暗く

const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));

function readMarks(m) {
  const mat = Array.isArray(m.material) ? m.material[0] : m.material;
  const srcs = [m.userData, mat && mat.userData, m.parent && m.parent.userData];
  const pick = (k) => { for (const u of srcs) if (u && num(u[k]) !== undefined) return num(u[k]); return undefined; };
  const name = (m.name || '').toLowerCase();
  let refl = pick('refl');
  const metal = pick('metal') === 1;
  const mirror = pick('mirror') === 1 || name.startsWith('mirror_');
  if (refl === undefined && name.startsWith('floor_')) refl = 0.3; // 古い版
  return { refl, metal, mirror };
}

// 鏡のメッシュから、一番大きい面（法線ごとに面積を集計）の位置・向き・大きさを取る
function mirrorFrame(mesh) {
  mesh.updateWorldMatrix(true, false);
  const g = mesh.geometry, pos = g.attributes.position, idx = g.index;
  const v = (i) => new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
  const nTri = (idx ? idx.count : pos.count) / 3;
  const groups = new Map();
  for (let t = 0; t < nTri; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3, i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1, i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    const a = v(i0), b = v(i1), c = v(i2);
    const n = new THREE.Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a));
    const area = n.length() / 2; if (area < 1e-9) continue;
    n.normalize();
    const key = `${n.x.toFixed(1)},${n.y.toFixed(1)},${n.z.toFixed(1)}`;
    const gr = groups.get(key) || { n: new THREE.Vector3(), area: 0, pts: [] };
    gr.n.addScaledVector(n, area); gr.area += area; gr.pts.push(a, b, c);
    groups.set(key, gr);
  }
  let best = null; for (const gr of groups.values()) if (!best || gr.area > best.area) best = gr;
  if (!best) return null;
  const n = best.n.normalize();
  const up = Math.abs(n.y) > 0.9 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, 1, 0);
  const tx = new THREE.Vector3().crossVectors(up, n).normalize();
  const ty = new THREE.Vector3().crossVectors(n, tx).normalize();
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; const c = new THREE.Vector3();
  for (const p of best.pts) { const a = p.dot(tx), b = p.dot(ty); x0 = Math.min(x0, a); x1 = Math.max(x1, a); y0 = Math.min(y0, b); y1 = Math.max(y1, b); c.add(p); }
  c.multiplyScalar(1 / best.pts.length);
  const w = x1 - x0, h = y1 - y0;
  const ctr = tx.clone().multiplyScalar((x0 + x1) / 2).add(ty.clone().multiplyScalar((y0 + y1) / 2)).add(n.clone().multiplyScalar(c.dot(n)));
  return { n, tx, ty, w, h, center: ctr };
}

// 視差補正つきの映り込み（onBeforeCompile）。点が箱の外のときは補正しない。
const BOX_FN = `
uniform vec3 probePos;
uniform vec3 boxMin;
uniform vec3 boxMax;
vec3 boxCorrect( vec3 rd ) {
	vec3 wp = ( inverse( viewMatrix ) * vec4( - vViewPosition, 1.0 ) ).xyz;
	if ( any( lessThan( wp, boxMin - 0.1 ) ) || any( greaterThan( wp, boxMax + 0.1 ) ) ) return rd;
	vec3 d = vec3( abs( rd.x ) < 1e-4 ? 1e-4 : rd.x, abs( rd.y ) < 1e-4 ? 1e-4 : rd.y, abs( rd.z ) < 1e-4 ? 1e-4 : rd.z );
	vec3 t1 = ( boxMax - wp ) / d;
	vec3 t2 = ( boxMin - wp ) / d;
	vec3 tf = max( t1, t2 );
	float t = max( min( min( tf.x, tf.y ), tf.z ), 0.0 );
	return normalize( wp + d * t - probePos );
}
`;
const ENV_CHUNK = BOX_FN + THREE.ShaderChunk.envmap_physical_pars_fragment.replace(
  'reflectVec = inverseTransformDirection( reflectVec, viewMatrix );',
  'reflectVec = inverseTransformDirection( reflectVec, viewMatrix );\n\t\t\treflectVec = boxCorrect( reflectVec );');
let boxOK = ENV_CHUNK.includes('boxCorrect( reflectVec )'); // three のバージョンで文字列が変わったら補正なしで動く

function boxProject(mat, probe) {
  if (!boxOK) return;
  mat.customProgramCacheKey = () => 'boxproj1';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.probePos = { value: new THREE.Vector3(...probe.pos) };
    shader.uniforms.boxMin = { value: new THREE.Vector3(...probe.min) };
    shader.uniforms.boxMax = { value: new THREE.Vector3(...probe.max) };
    shader.fragmentShader = shader.fragmentShader.replace('#include <envmap_physical_pars_fragment>', ENV_CHUNK);
  };
}

// room: 読み込んだ glb の scene。scene: 描画する scene。
// 返り値 { count, mirrors, setLite(bool) }。呼ぶのは glb を scene に足したあと・最初の描画の前。
export function setupReflections(room, scene, renderer, { touch = false } = {}) {
  const items = [], mirrors = [];
  room.updateWorldMatrix(true, true);
  room.traverse((m) => {
    if (!m.isMesh) return;
    const k = readMarks(m);
    if (k.mirror) mirrors.push(m);
    else if (k.refl !== undefined && k.refl > 0) items.push({ m, k });
  });
  const out = { count: items.length, mirrors: mirrors.length, lite: false, probes: PROBES.length, setLite() {} };
  if (!items.length && !mirrors.length) return out;

  // 1) 撮影点ごとに、いまの見た目(焼き付けのまま)を一度だけ撮ってぼかす
  const pm = new THREE.PMREMGenerator(renderer);
  const envs = PROBES.map((p) => {
    const rt = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType });
    const cam = new THREE.CubeCamera(0.05, 30, rt);
    cam.position.set(...p.pos);
    cam.update(renderer, scene);
    const env = pm.fromCubemap(rt.texture).texture;
    rt.dispose();
    return env;
  });
  pm.dispose();
  const box = new THREE.Box3(), ctr = new THREE.Vector3();
  const nearest = (m) => {
    box.setFromObject(m).getCenter(ctr);
    let bi = 0, bd = 1e9;
    PROBES.forEach((p, i) => { const d = Math.hypot(p.pos[0] - ctr.x, p.pos[2] - ctr.z); if (d < bd) { bd = d; bi = i; } });
    return bi;
  };

  // 2) refl が付いた面: 焼き付けの絵を emissive に、周りを envMap の鏡面反射に
  for (const { m, k } of items) {
    const orig = m.material;
    if (Array.isArray(orig)) continue;
    const i = nearest(m);
    const mat = new THREE.MeshStandardMaterial({
      color: k.metal ? 0x8c8c8c : 0x000000,
      emissive: orig.map ? 0xffffff : orig.color,
      emissiveMap: orig.map || null,
      roughness: k.refl,
      metalness: k.metal ? 1 : 0,
      envMap: envs[i],
      envMapIntensity: 1.0,
      side: orig.side, transparent: orig.transparent, opacity: orig.opacity, alphaTest: orig.alphaTest,
      vertexColors: orig.vertexColors,
    });
    boxProject(mat, PROBES[i]);
    m.userData.__origMat = orig; m.userData.__reflMat = mat;
    m.material = mat;
  }

  // 3) 鏡: そのメッシュの大きさ・向きの Reflector に置き換える
  const reflectors = [];
  for (const m of mirrors) {
    const f = mirrorFrame(m); if (!f) continue;
    const r = new Reflector(new THREE.PlaneGeometry(f.w, f.h), {
      color: MIRROR_COLOR, textureWidth: touch ? 384 : 768, textureHeight: touch ? 384 : 768, clipBias: 0.003, multisample: touch ? 0 : 2,
    });
    r.name = 'reflector_' + m.name;
    r.position.copy(f.center).addScaledVector(f.n, 0.004);
    r.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(f.tx, f.ty, f.n));
    scene.add(r);
    m.visible = false;
    reflectors.push({ r, m });
  }

  out.mirrors = reflectors.length;
  out.setLite = (lite) => {
    out.lite = lite;
    for (const { m } of items) m.material = lite ? m.userData.__origMat : m.userData.__reflMat;
    for (const { r, m } of reflectors) { r.visible = !lite; m.visible = lite; }
  };
  return out;
}
