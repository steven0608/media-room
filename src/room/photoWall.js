// The photo wall: your photos in real frames on wooden easels around the deck, between the
// lanterns, each with a small brass picture light. Hang a folder from the library's Photos tab
// (or the Phone tab) and it stays up, slowly changing photos, until you take it down.
//
// Real-looking on purpose (see the Quest UX standard): walnut frames and easels with a lit,
// physically based material, an off-white mat, glass that catches the sky, brass lamps with a
// little reflected world, and soft contact shadows on the planks. Seven frames are cheap: about
// four draw calls each, photos at 1024 px with mipmaps.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { link } from '../link.js';
import { demo } from '../demo.js';
import { radialTexture } from './sky.js';

// 0° = straight ahead (the screen). The lanterns stand at ±74° and ±140°; the karaoke stage
// covers ±63°. Two frames on each side between the lanterns, three behind you.
const SLOTS = [-100, 100, -120, 120, -160, 160, 180];
const RADIUS = 2.5;
const LEDGE = 0.92;           // the easel's ledge the frame rests on (deck top is y = 0)
const TILT = -0.1;            // frames lean back a little, like on a real easel
const BAR = 0.045;            // moulding width
const DEPTH = 0.035;          // moulding depth
const MAT = 0.05;             // mat border around the photo
const SWAP_SECONDS = 22;      // with more photos than frames, one frame changes this often
const STORE_KEY = 'sw.wall';
const LAMP_Y = 0.06, LAMP_Z = 0.12; // the picture light's hood, from the top of the frame

/** A procedural walnut texture: long grain, a few darker streaks. */
function woodTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 512;
  const g = c.getContext('2d');
  g.fillStyle = '#5a3a24';
  g.fillRect(0, 0, 256, 512);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 140; i++) {
    const x = rnd() * 256, w = 1 + rnd() * 3, dark = rnd() < 0.5;
    g.strokeStyle = dark ? `rgba(30,16,8,${0.12 + rnd() * 0.25})` : `rgba(140,96,60,${0.08 + rnd() * 0.15})`;
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(x, 0);
    for (let y = 0; y <= 512; y += 32) g.lineTo(x + Math.sin(y * 0.01 + i) * (2 + rnd() * 3), y);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

/** A tiny night "world" for the brass to reflect: dark blue sky, warm lantern spots, dark deck. */
function nightEnv(renderer) {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 64;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 64);
  sky.addColorStop(0, '#0b1430'); sky.addColorStop(0.48, '#24345e'); sky.addColorStop(0.52, '#1a1410'); sky.addColorStop(1, '#0a0705');
  g.fillStyle = sky;
  g.fillRect(0, 0, 128, 64);
  g.fillStyle = 'rgba(255,190,120,0.9)';
  for (const x of [14, 46, 78, 110]) { g.beginPath(); g.arc(x, 36, 3, 0, Math.PI * 2); g.fill(); }
  g.fillStyle = 'rgba(230,236,255,0.9)';
  g.beginPath(); g.arc(40, 12, 2.5, 0, Math.PI * 2); g.fill(); // the moon
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  const pm = new THREE.PMREMGenerator(renderer);
  const env = pm.fromEquirectangular(tex).texture;
  pm.dispose();
  tex.dispose();
  return env;
}

/** A thin box from a to b (for easel legs). */
function strut(a, b, w, d) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  const geo = new THREE.BoxGeometry(w, len, d);
  geo.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize()));
  geo.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  return geo;
}

function easelGeometry() {
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const parts = [
    strut(V(-0.32, 0, 0.12), V(-0.05, 1.72, -0.17), 0.034, 0.026),
    strut(V(0.32, 0, 0.12), V(0.05, 1.72, -0.17), 0.034, 0.026),
    strut(V(0, 0, -0.56), V(0, 1.62, -0.17), 0.03, 0.024),
    strut(V(-0.2, 0.55, 0.04), V(0.2, 0.55, 0.04), 0.022, 0.02), // cross brace
  ];
  const ledge = new THREE.BoxGeometry(0.78, 0.026, 0.075);
  ledge.translate(0, LEDGE - 0.013, 0.012);
  const lip = new THREE.BoxGeometry(0.78, 0.03, 0.012);
  lip.translate(0, LEDGE + 0.002, 0.046);
  parts.push(ledge, lip);
  // keep only position/normal/uv so they merge
  return mergeGeometries(parts.map((p) => p.toNonIndexed()));
}

/** One frame's moulding (4 bars) and backing for a photo area of pw × ph (mat included). */
function frameGeometry(pw, ph) {
  const bars = [];
  const add = (sx, sy, x, y) => { const b = new THREE.BoxGeometry(sx, sy, DEPTH); b.translate(x, y, DEPTH / 2 - 0.012); bars.push(b.toNonIndexed()); };
  add(pw + BAR * 2, BAR, 0, ph / 2 + BAR / 2);
  add(pw + BAR * 2, BAR, 0, -ph / 2 - BAR / 2);
  add(BAR, ph, -pw / 2 - BAR / 2, 0);
  add(BAR, ph, pw / 2 + BAR / 2, 0);
  const back = new THREE.BoxGeometry(pw, ph, 0.008);
  back.translate(0, 0, -0.016);
  bars.push(back.toNonIndexed());
  return mergeGeometries(bars);
}

function lampGeometry() {
  // a brass arm from the top of the frame out to a closed hood; the bulb strip sits under it
  const arm = new THREE.CylinderGeometry(0.008, 0.008, Math.hypot(LAMP_Y, LAMP_Z), 10);
  arm.rotateX(Math.atan2(LAMP_Z, LAMP_Y));
  arm.translate(0, LAMP_Y / 2, LAMP_Z / 2);
  const base = new THREE.BoxGeometry(0.06, 0.03, 0.014);
  base.translate(0, 0, -0.004);
  const hood = new THREE.CylinderGeometry(0.022, 0.022, 0.26, 24);
  hood.rotateZ(Math.PI / 2);
  hood.translate(0, LAMP_Y, LAMP_Z);
  const caps = [-0.132, 0.132].map((x) => { const c = new THREE.CylinderGeometry(0.025, 0.025, 0.008, 24); c.rotateZ(Math.PI / 2); c.translate(x, LAMP_Y, LAMP_Z); return c; });
  return mergeGeometries([arm, base, hood, ...caps].map((g) => g.toNonIndexed()));
}

const pictureVert = /* glsl */ `
  varying vec2 vUv; varying vec3 vWorld; varying vec3 vN;
  void main() {
    vUv = uv;
    vec4 w = modelMatrix * vec4(position, 1.0);
    vWorld = w.xyz;
    vN = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * w;
  }`;

const pictureFrag = /* glsl */ `
  uniform sampler2D map; uniform float hasMap, light, fill, moon, hover, fade;
  uniform vec2 inner; // photo size as a fraction of the plane (mat around it)
  varying vec2 vUv; varying vec3 vWorld; varying vec3 vN;
  float hash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5); }
  void main() {
    vec2 c = (vUv - 0.5) / inner + 0.5;              // photo coordinates
    float inside = step(0.0, c.x) * step(c.x, 1.0) * step(0.0, c.y) * step(c.y, 1.0);
    // mat board: warm off-white with paper tooth; a bevelled cut around the window
    vec3 mat = vec3(0.78, 0.76, 0.71) * (0.97 + 0.03 * hash(floor(vUv * 400.0)));
    vec2 e = abs(c - 0.5) - 0.5;                       // >0 outside the window
    float bevel = (1.0 - inside) * smoothstep(0.035, 0.0, max(e.x * inner.x, e.y * inner.y) / max(inner.x, inner.y));
    mat = mix(mat, vec3(0.97, 0.95, 0.9), bevel * 0.7);
    vec3 pic = hasMap > 0.5 ? texture2D(map, clamp(c, 0.0, 1.0)).rgb : vec3(0.1, 0.11, 0.14);
    vec3 base = mix(mat, pic, inside);
    // light: the brass picture light above (warm, falling off downwards), lanterns, moonlight
    float d = length((vUv - vec2(0.5, 1.12)) * vec2(0.9, 1.0));
    float lamp = light * fade * (0.25 + 1.25 * exp(-d * 1.5));
    vec3 lit = vec3(1.0, 0.86, 0.68) * lamp + vec3(1.0, 0.75, 0.5) * fill * 0.25 + vec3(0.11, 0.13, 0.2) * moon;
    vec3 col = base * lit * (1.0 + hover * 0.25);
    // the glass: a faint reflection of the night sky, stronger at grazing angles, and a soft streak
    vec3 V = normalize(cameraPosition - vWorld);
    float fres = pow(1.0 - max(dot(normalize(vN), V), 0.0), 4.0);
    float streak = smoothstep(0.12, 0.0, abs(vUv.x * 0.7 + vUv.y * 0.5 - 0.95 + V.x * 0.4)) * 0.035;
    col += vec3(0.16, 0.2, 0.32) * (0.04 + fres * 0.5) + streak;
    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }`;

export function createPhotoWall(renderer) {
  const group = new THREE.Group();
  group.visible = false;

  const wood = woodTexture();
  const woodMat = new THREE.MeshStandardMaterial({ map: wood, color: 0xffffff, roughness: 0.45, metalness: 0 });
  const easelMat = new THREE.MeshStandardMaterial({ map: wood, color: 0xe0cbb8, roughness: 0.7, metalness: 0 });
  const env = nightEnv(renderer);
  const brass = new THREE.MeshStandardMaterial({ color: 0xc9a25f, metalness: 1, roughness: 0.32, envMap: env, envMapIntensity: 1.4 });
  const glowTex = radialTexture([[0, 'rgba(255,214,160,0.8)'], [0.35, 'rgba(255,190,120,0.18)'], [1, 'rgba(255,180,110,0)']]);

  // light for the wood and brass: cool moonlight from above, warm lanterns from the deck
  const hemi = new THREE.HemisphereLight(0x5a6c9c, 0x3a2416, 0.9);
  const moonLight = new THREE.DirectionalLight(0xb8c4ff, 0.6);
  moonLight.position.set(-0.42, 0.83, 0.36);
  const lanternLight = new THREE.PointLight(0xffb070, 2.2, 7, 1.6);
  lanternLight.position.set(0, 0.6, 0);
  group.add(hemi, moonLight, lanternLight);

  // all easels in one mesh, all contact shadows in one mesh
  const easelGeo = easelGeometry();
  const shadowGeo = new THREE.PlaneGeometry(0.95, 0.85);
  shadowGeo.rotateX(-Math.PI / 2);
  shadowGeo.translate(0, 0.004, -0.18);
  const easels = [], shadows = [];
  const slots = SLOTS.map((deg) => {
    const a = THREE.MathUtils.degToRad(deg);
    const root = new THREE.Object3D();
    root.position.set(Math.sin(a) * RADIUS, 0, -Math.cos(a) * RADIUS);
    root.rotation.y = -a;
    root.updateMatrix();
    easels.push(easelGeo.clone().applyMatrix4(root.matrix));
    shadows.push(shadowGeo.clone().applyMatrix4(root.matrix));

    const board = new THREE.Group();          // the frame, leaning on the ledge
    board.rotation.x = TILT;
    root.add(board);
    const frame = new THREE.Mesh(new THREE.BufferGeometry(), woodMat);
    const uniforms = {
      map: { value: null }, hasMap: { value: 0 }, inner: { value: new THREE.Vector2(0.8, 0.8) },
      light: { value: 1 }, fill: { value: 1 }, moon: { value: 1 }, hover: { value: 0 }, fade: { value: 0 },
    };
    const picture = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({ uniforms, vertexShader: pictureVert, fragmentShader: pictureFrag }));
    const lamp = new THREE.Mesh(lampGeometry(), brass);
    const bulb = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.004, 0.014), new THREE.MeshBasicMaterial({ color: 0xffd9a0 }));
    const glow = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.22), new THREE.MeshBasicMaterial({ map: glowTex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false }));
    glow.renderOrder = 3;
    board.add(frame, picture, lamp, bulb, glow);
    group.add(root);
    return { root, board, frame, picture, lamp, bulb, glow, uniforms, item: null, hover: 0, target: 1, pending: null };
  });
  const easelMesh = new THREE.Mesh(mergeGeometries(easels), easelMat);
  const shadowMesh = new THREE.Mesh(mergeGeometries(shadows), new THREE.MeshBasicMaterial({
    map: radialTexture([[0, 'rgba(0,0,0,0.6)'], [0.6, 'rgba(0,0,0,0.25)'], [1, 'rgba(0,0,0,0)']]), transparent: true, depthWrite: false,
  }));
  group.add(easelMesh, shadowMesh);

  /** Size the frame for a photo of this aspect: landscape up to 0.6 m wide, portrait 0.48 m tall. */
  function layout(s, aspect) {
    let w, h;
    if (aspect >= 1) { w = Math.min(0.6, 0.44 * aspect); h = w / aspect; } else { h = 0.48; w = h * aspect; }
    const pw = w + MAT * 2, ph = h + MAT * 2;
    s.frame.geometry.dispose();
    s.frame.geometry = frameGeometry(pw, ph);
    s.picture.scale.set(pw, ph, 1);
    s.uniforms.inner.value.set(w / pw, h / ph);
    s.board.position.set(0, LEDGE + ph / 2 + BAR, 0);
    const top = ph / 2 + BAR;
    s.lamp.position.set(0, top, -0.006);
    s.bulb.position.set(0, top + LAMP_Y - 0.023, LAMP_Z);
    s.glow.position.set(0, top - 0.05, 0.06);
  }
  slots.forEach((s) => layout(s, 4 / 3));

  let list = [];
  let next = 0;        // index in list of the next photo to hang
  let swapSlot = 0;
  let swapT = 0;
  let key = null;
  let opener = null;

  function imageUrl(it) {
    const u = (it.url || '').replace(/([?&])w=2048\b/, '$1w=1024');
    return u.startsWith('/') ? (link.active ? null : demo.url(u)) : u;
  }

  function load(s, it, tries = 0) {
    s.pending = it;
    // a photo that's gone (deleted, renamed, hub offline): try the next one, a few times
    const failed = () => {
      if (s.pending !== it) return;
      s.pending = null;
      if (tries < 3 && list.length > 1) { const nx = list[next % list.length]; next++; load(s, nx, tries + 1); }
    };
    const img = new Image();
    img.onload = () => {
      if (s.pending !== it) return;
      s.pending = null;
      s.target = 0; // dim, swap, brighten
      s.swap = () => {
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 4;
        tex.needsUpdate = true;
        s.uniforms.map.value?.dispose();
        s.uniforms.map.value = tex;
        s.uniforms.hasMap.value = 1;
        s.item = it;
        layout(s, img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 4 / 3);
        s.target = 1;
      };
    };
    img.onerror = failed;
    const direct = imageUrl(it);
    if (direct) img.src = direct;
    else {
      // away from home: through the relay, not kept in memory once the frame has it
      link.objectUrl(it.url.replace(/([?&])w=2048\b/, '$1w=1024'), { keep: false }).then((u) => {
        if (!u) return failed();
        img.addEventListener('load', () => URL.revokeObjectURL(u), { once: true });
        img.addEventListener('error', () => URL.revokeObjectURL(u), { once: true });
        img.src = u;
      });
    }
  }

  function save() {
    try {
      // only hub photos come back next time (phone photos live in this session's memory)
      if (key && !key.startsWith('phone') && list.length) localStorage.setItem(STORE_KEY, JSON.stringify({ key, list: list.slice(0, 300) }));
      else localStorage.removeItem(STORE_KEY);
    } catch {}
  }

  const api = {
    group,
    get key() { return key; },
    get hung() { return group.visible; },
    get pictures() { return slots.map((s) => s.picture); },

    /** Hang these photos (first ones first). `k` names where they came from, for the library button. */
    hang(items, k) {
      list = items.filter((it) => it && it.url && /photo/.test(it.kind || 'photo'));
      if (!list.length) return;
      // a big folder: a varied mix, not just its first few files (IMG_0001, IMG_0002…)
      if (list.length > slots.length) for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
      key = k;
      group.visible = true;
      next = 0;
      swapSlot = 0;
      swapT = 0;
      for (const s of slots) {
        if (!list.length) break;
        load(s, list[next % list.length]);
        next++;
      }
      // fewer photos than frames: leave the rest empty and dark
      slots.forEach((s, i) => { s.root.visible = i < list.length; });
      easelMesh.visible = true;
      save();
    },

    takeDown() {
      group.visible = false;
      key = null;
      list = [];
      for (const s of slots) { s.uniforms.map.value?.dispose(); s.uniforms.map.value = null; s.uniforms.hasMap.value = 0; s.uniforms.fade.value = 0; s.item = null; s.pending = null; s.swap = null; }
      save();
    },

    /** Put back the wall from last time, if there was one. */
    restore() {
      try {
        const w = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
        if (w?.list?.length) api.hang(w.list, w.key);
      } catch {}
    },

    /** Called with (item, list) when you point at a frame and press. */
    set onOpen(fn) { opener = fn; },
    open(picture) {
      const s = slots.find((x) => x.picture === picture);
      if (s?.item && opener) opener(s.item, list);
    },
    setHover(picture) { for (const s of slots) s.hover = s.picture === picture ? 1 : 0; },

    update(t, dt, s, mode) {
      if (!group.visible) return;
      // picture lights low in the cinema (it's dark in there), lanterns follow the room
      const lampLevel = mode === 'cinema' ? 0.3 : 1;
      lanternLight.intensity = 2.2 * (0.25 + s.lanterns);
      hemi.intensity = 0.35 + 0.55 * s.sky;
      moonLight.intensity = 0.6 * s.moon;
      for (const sl of slots) {
        const u = sl.uniforms;
        u.light.value += (lampLevel - u.light.value) * Math.min(1, dt * 2);
        u.fill.value = s.lanterns;
        u.moon.value = 0.5 + 0.5 * s.moon;
        u.hover.value += (sl.hover - u.hover.value) * Math.min(1, dt * 10);
        u.fade.value += (sl.target - u.fade.value) * Math.min(1, dt * 3);
        if (sl.swap && u.fade.value < 0.03) { const f = sl.swap; sl.swap = null; f(); }
        const on = u.light.value * u.fade.value;
        sl.glow.material.opacity = 0.9 * on;
        sl.bulb.material.color.setRGB(1, 0.85, 0.63).multiplyScalar(0.25 + 0.75 * on);
      }
      // with more photos than frames, change one frame now and then
      if (list.length > slots.length) {
        swapT += dt;
        if (swapT > SWAP_SECONDS) {
          swapT = 0;
          load(slots[swapSlot], list[next % list.length]);
          next++;
          swapSlot = (swapSlot + 1) % slots.length;
        }
      }
    },
  };
  return api;
}
