// 当たり判定と床の高さ。DOM に依存しない（node でも動く）。
import * as THREE from 'three';

const COLLIDE_PREFIX = ['wall_', 'door_', 'furn_', 'fix_'];

// メッシュ自身か祖先の名前の接頭辞で種別を決める
export function classify(obj) {
  for (let o = obj; o; o = o.parent) {
    const n = (o.name || '').toLowerCase();
    if (n.startsWith('floor_')) return 'floor';
    if (n.startsWith('ceil_')) return 'ceil';
    if (COLLIDE_PREFIX.some((p) => n.startsWith(p))) return 'collide';
  }
  return null;
}

// レイ判定用: 材質が片面でも裏からも当たるようにする（見た目は変えない）
const DS = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
const meshRaycast = THREE.Mesh.prototype.raycast;
function makeDoubleSidedRaycast(mesh) {
  mesh.raycast = function (rc, hits) {
    const m = this.material;
    this.material = DS;
    meshRaycast.call(this, rc, hits);
    this.material = m;
  };
}

export function collectParts(root) {
  root.updateMatrixWorld(true);
  const floors = [], colliders = [], ceils = [];
  root.traverse((o) => {
    if (!o.isMesh) return;
    const k = classify(o);
    if (k === 'floor') floors.push(o);
    else if (k === 'ceil') ceils.push(o);
    else if (k === 'collide') { makeDoubleSidedRaycast(o); colliders.push(o); }
  });
  return { floors, colliders, ceils };
}

export class Walker {
  // radius は体の半径。尖った角で取りこぼす分の余裕 margin(3cm) を足して判定する
  constructor({ floors, colliders, radius = 0.25, margin = 0.03, maxStep = 0.08 }) {
    radius += margin;
    this.floors = floors;
    this.colliders = colliders;
    this.R = radius;
    // 静的な箱を前計算し、近い物だけレイの相手にする（軽さのため）
    this.boxes = colliders.map((m) => new THREE.Box3().setFromObject(m));
    this._near = [];
    this.maxStep = maxStep;
    this.rc = new THREE.Raycaster();
    this.pos = new THREE.Vector3(); // y は床の高さ（目の高さは含まない）
    this.dirs = [];
    const N = 24; // 15度ごと。レイ長を R/cos7.5° にして取りこぼしを防ぐ
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2;
      this.dirs.push(new THREE.Vector3(Math.sin(a), 0, Math.cos(a)));
    }
    this.heights = [0.15, 0.5, 0.9, 1.4];
    this.rayLen = radius / Math.cos(Math.PI / 24) + 0.005;
    this._o = new THREE.Vector3();
    this._n = new THREE.Vector3();
    this._down = new THREE.Vector3(0, -1, 0);
  }

  // (x,z) の床の高さ。無ければ null。fromY の 0.5m 上から 1m 下まで見る
  // 床どうしの継ぎ目で取りこぼさないよう、外れたら 1cm ずらして見直す
  floorAt(x, z, fromY) {
    const off = [[0, 0], [0.01, 0], [-0.01, 0], [0, 0.01], [0, -0.01]];
    for (const [ox, oz] of off) {
      this._o.set(x + ox, fromY + 0.5, z + oz);
      this.rc.set(this._o, this._down);
      this.rc.near = 0; this.rc.far = 1.0;
      const h = this.rc.intersectObjects(this.floors, false);
      if (h.length) return h[0].point.y;
    }
    return null;
  }

  // 初期配置。床が見つからなければ false
  place(x, z) {
    this._o.set(x, 1.0, z);
    this.rc.set(this._o, this._down);
    this.rc.near = 0; this.rc.far = 3;
    const h = this.rc.intersectObjects(this.floors, false);
    if (!h.length) return false;
    this.pos.set(x, h[0].point.y, z);
    return true;
  }

  // 壁にめり込んだ分だけ法線方向へ押し戻す（これで壁に沿って滑る）
  _pushOut() {
    const R = this.R, p = this.pos, m = R + 0.1;
    const near = this._near; near.length = 0;
    for (let i = 0; i < this.boxes.length; i++) {
      const b = this.boxes[i];
      if (p.x > b.min.x - m && p.x < b.max.x + m && p.z > b.min.z - m && p.z < b.max.z + m) near.push(this.colliders[i]);
    }
    if (!near.length) return;
    for (let it = 0; it < 3; it++) {
      let moved = false;
      for (const h of this.heights) {
        for (const d of this.dirs) {
          this._o.set(p.x, p.y + h, p.z);
          this.rc.set(this._o, d);
          this.rc.near = 0; this.rc.far = this.rayLen;
          const hits = this.rc.intersectObjects(near, false);
          if (!hits.length) continue;
          const hit = hits[0];
          const n = this._n;
          if (hit.face) n.copy(hit.face.normal).transformDirection(hit.object.matrixWorld);
          else n.set(0, 0, 0);
          n.y = 0;
          let dist;
          if (n.lengthSq() < 1e-6) { n.copy(d).negate(); dist = hit.distance; }
          else {
            n.normalize();
            if (n.dot(d) > 0) n.negate();
            const c = -d.dot(n);
            dist = c > 0.2 ? hit.distance * c : hit.distance;
            if (c <= 0.2) n.copy(d).negate();
          }
          if (dist < R) {
            const push = Math.min(R - dist + 0.002, R);
            p.x += n.x * push; p.z += n.z * push;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
  }

  _commit(x0, z0, y0, nx, nz) {
    const p = this.pos;
    p.x = nx; p.z = nz;
    this._pushOut();
    const fy = this.floorAt(p.x, p.z, y0);
    if (fy === null || Math.abs(fy - y0) > this.maxStep) {
      p.x = x0; p.z = z0; p.y = y0;
      return false;
    }
    p.y = fy;
    return true;
  }

  _sub(sx, sz) {
    const p = this.pos, x0 = p.x, z0 = p.z, y0 = p.y;
    if (this._commit(x0, z0, y0, x0 + sx, z0 + sz)) return;
    if (sx !== 0 && this._commit(x0, z0, y0, x0 + sx, z0)) return;
    if (sz !== 0) this._commit(x0, z0, y0, x0, z0 + sz);
  }

  // dx,dz だけ動こうとする。実際に動いた距離を返す
  move(dx, dz) {
    const len = Math.hypot(dx, dz);
    if (len < 1e-9) return 0;
    const n = Math.ceil(len / 0.05); // 1回 5cm 以下に刻む（すり抜け防止）
    const sx = dx / n, sz = dz / n;
    const x0 = this.pos.x, z0 = this.pos.z;
    for (let i = 0; i < n; i++) this._sub(sx, sz);
    return Math.hypot(this.pos.x - x0, this.pos.z - z0);
  }
}

// 最初の立ち位置を floor_ から自動で決める。
// 一番低い床の中心から、他の（高い）床の重心の方へ進み、段差（上がり框）の 0.4m 手前に置く。
export function autoStart(walker) {
  const floors = walker.floors;
  const info = floors.map((m) => {
    const b = new THREE.Box3().setFromObject(m);
    return { b, top: b.max.y, area: (b.max.x - b.min.x) * (b.max.z - b.min.z) };
  });
  const low = info.reduce((a, c) => (c.top < a.top ? c : a));
  const lc = low.b.getCenter(new THREE.Vector3());
  let sx = 0, sz = 0, sa = 0;
  for (const f of info) {
    if (f.top > low.top + 0.02) {
      const c = f.b.getCenter(new THREE.Vector3());
      sx += c.x * f.area; sz += c.z * f.area; sa += f.area;
    }
  }
  let yaw = 0, x = lc.x, z = lc.z;
  if (sa > 0) {
    let dx = sx / sa - lc.x, dz = sz / sa - lc.z;
    const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
    yaw = Math.atan2(-dx, -dz);
    const y0 = walker.floorAt(lc.x, lc.z, low.top) ;
    if (y0 !== null) {
      for (let t = 0; t < 4; t += 0.05) {
        const yy = walker.floorAt(lc.x + dx * t, lc.z + dz * t, y0);
        if (yy !== null && yy > y0 + 0.02) {
          const back = Math.max(0, t - 0.4);
          x = lc.x + dx * back; z = lc.z + dz * back;
          break;
        }
      }
    }
  }
  return { x, z, yaw };
}
