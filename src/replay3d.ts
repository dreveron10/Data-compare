// 3D flight replay: trajectory, rocket attitude (tilt + roll), events, and an attitude inset.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { Analysis } from "./analysis";
import { flightPhases, indexAt, lowerBound } from "./analysis";
import type { BlueRavenFlight } from "./parsers/blueRaven";
import { sampleAt, type ActiveCompare } from "./compare";
import { EarthTerrain } from "./earth";
import { show } from "./units";

export type CameraMode = "follow" | "overview" | "ground" | "tour";

const COLORS = {
  bg: 0x07070d,
  horizon: 0x100e2c,
  ground: 0x0a0a14,
  grid: 0x1d1d38,
  gridMajor: 0x34346e,
  descent: 0xffa64d,
  shadow: 0x5a6a8a,
};

/** soft round dot, white in the middle and clear at the edge: glows, smoke puffs, pad light */
function softDot(inner = "rgba(255,255,255,1)", mid = "rgba(255,255,255,0.35)"): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const ctx = c.getContext("2d")!;
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, inner); g.addColorStop(0.4, mid); g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
let dotTex: THREE.CanvasTexture | undefined;
const dot = () => (dotTex ??= softDot());

function buildRocket(): THREE.Group {
  // Unit rocket: length 1 along +Y, origin at the centre of mass (about 55% from the nose).
  const g = new THREE.Group();
  const r = 0.045, bodyLen = 0.74, bodyY = -0.07, noseLen = 0.24;
  const top = bodyY + bodyLen / 2, base = bodyY - bodyLen / 2;
  const paint = new THREE.MeshPhysicalMaterial({ color: 0xf1f2f8, metalness: 0.05, roughness: 0.32, clearcoat: 0.7, clearcoatRoughness: 0.25 });
  const dark = new THREE.MeshPhysicalMaterial({ color: 0x1d1b33, metalness: 0.35, roughness: 0.4, clearcoat: 0.5 });
  const trim = new THREE.MeshPhysicalMaterial({ color: 0x8b6cf0, metalness: 0.2, roughness: 0.35, clearcoat: 0.6 });
  const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r, bodyLen, 40), paint);
  body.position.y = bodyY;
  g.add(body);
  // tangent-ogive nose cone
  const rho = (r * r + noseLen * noseLen) / (2 * r);
  const prof: THREE.Vector2[] = [];
  for (let k = 0; k <= 24; k++) {
    const x = (k / 24) * noseLen; // from the tip
    prof.push(new THREE.Vector2(Math.max(0.0005, Math.sqrt(rho * rho - (noseLen - x) ** 2) + r - rho), top + noseLen - x));
  }
  g.add(new THREE.Mesh(new THREE.LatheGeometry(prof.reverse(), 40), trim));
  // bands: nose shoulder, avionics bay, fin can
  const band = (y: number, h: number, mat: THREE.Material) => {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.012, r * 1.012, h, 40), mat);
    m.position.y = y;
    g.add(m);
  };
  band(top - 0.012, 0.024, dark);
  band(bodyY + 0.06, 0.05, dark);
  band(bodyY + 0.105, 0.012, trim);
  band(base + 0.2, 0.012, trim);
  // roll reference stripe along one side of the body
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.01, bodyLen * 0.9, 0.012), new THREE.MeshStandardMaterial({ color: 0xff4d6d, roughness: 0.4 }));
  stripe.position.set(0, bodyY, r);
  g.add(stripe);
  // fins with real thickness and broken edges: one red (roll reference), three dark
  const finShape = new THREE.Shape();
  finShape.moveTo(0, 0);
  finShape.lineTo(0.115, -0.07);
  finShape.lineTo(0.115, -0.135);
  finShape.lineTo(0, -0.17);
  finShape.closePath();
  const finGeo = new THREE.ExtrudeGeometry(finShape, { depth: 0.006, bevelEnabled: true, bevelThickness: 0.002, bevelSize: 0.003, bevelSegments: 2 });
  finGeo.translate(0, 0, -0.003);
  const finRef = new THREE.MeshPhysicalMaterial({ color: 0xff4d6d, roughness: 0.4, clearcoat: 0.5, side: THREE.DoubleSide });
  const finDark = new THREE.MeshPhysicalMaterial({ color: 0x23213f, roughness: 0.4, clearcoat: 0.5, metalness: 0.2, side: THREE.DoubleSide });
  for (let k = 0; k < 4; k++) {
    const fin = new THREE.Mesh(finGeo, k === 0 ? finRef : finDark);
    const holder = new THREE.Group();
    fin.position.set(r * 0.97, base + 0.18, 0);
    holder.add(fin);
    holder.rotation.y = (k * Math.PI) / 2 - Math.PI / 2; // fin 0 lines up with the stripe
    g.add(holder);
  }
  // motor nozzle
  const nozzle = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.5, r * 0.62, 0.03, 24, 1, true), new THREE.MeshStandardMaterial({ color: 0x0c0c14, metalness: 0.6, roughness: 0.5, side: THREE.DoubleSide }));
  nozzle.position.y = base - 0.015;
  g.add(nozzle);
  // motor flame, shown during boost: a hot core inside a wider plume, plus a glow
  const flame = new THREE.Group();
  flame.name = "flame";
  flame.position.y = base - 0.03;
  const cone = (rad: number, len: number, color: number, opacity: number) => {
    const m = new THREE.Mesh(
      new THREE.ConeGeometry(rad, len, 20, 1, true),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }),
    );
    m.rotation.x = Math.PI;
    m.position.y = -len / 2;
    flame.add(m);
  };
  cone(r * 0.85, 0.42, 0xff7a2e, 0.55);
  cone(r * 0.6, 0.3, 0xffc46b, 0.8);
  cone(r * 0.32, 0.18, 0xfff4d6, 0.95);
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: dot(), color: 0xffa24a, transparent: true, opacity: 0.7, blending: THREE.AdditiveBlending, depthWrite: false }));
  glow.scale.setScalar(0.34);
  glow.position.y = -0.06;
  flame.add(glow);
  g.add(flame);
  return g;
}

/** parachute: striped canopy, shroud lines to a confluence point, and a riser down to the rocket */
function buildChute(): THREE.Group {
  const g = new THREE.Group();
  const c = document.createElement("canvas");
  c.width = 256; c.height = 4;
  const ctx = c.getContext("2d")!;
  for (let k = 0; k < 12; k++) { ctx.fillStyle = k % 2 ? "#f4f2ff" : "#8b6cf0"; ctx.fillRect((k * 256) / 12, 0, 256 / 12 + 1, 4); }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const cap = Math.PI / 2.25;
  const canopy = new THREE.Mesh(
    new THREE.SphereGeometry(1, 36, 12, 0, Math.PI * 2, 0, cap),
    new THREE.MeshStandardMaterial({ map: tex, side: THREE.DoubleSide, roughness: 0.75 }),
  );
  canopy.name = "canopy";
  canopy.scale.y = 0.72; // flatter than a ball
  g.add(canopy);
  const rimR = Math.sin(cap), rimY = Math.cos(cap) * 0.72, conf = -1.5;
  const pts: number[] = [];
  for (let k = 0; k < 12; k++) {
    const a = ((k + 0.5) / 12) * Math.PI * 2;
    pts.push(Math.cos(a) * rimR, rimY, Math.sin(a) * rimR, 0, conf, 0);
  }
  const lineMat = new THREE.LineBasicMaterial({ color: 0xe6e4f5, transparent: true, opacity: 0.7 });
  g.add(new THREE.LineSegments(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pts, 3)), lineMat));
  const riser = new THREE.Line(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute([0, conf, 0, 0, conf - 1, 0], 3)), lineMat);
  riser.name = "riser";
  riser.frustumCulled = false;
  g.add(riser);
  g.userData.conf = conf;
  return g;
}

function drawLabel(text: string, color: string): { tex: THREE.CanvasTexture; aspect: number } {
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d")!;
  const font = "600 34px Barlow, system-ui, sans-serif";
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + 28;
  c.width = w; c.height = 52;
  ctx.font = font;
  ctx.fillStyle = "rgba(7,7,13,0.74)";
  ctx.beginPath();
  ctx.roundRect(1, 1, w - 2, 50, 25);
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.7;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  ctx.fillText(text, 14, 27);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return { tex, aspect: w / 52 };
}

/** label sprite; pass a function instead of a string for text that depends on display units */
function textSprite(text: string | (() => string), color: string): THREE.Sprite {
  const str = typeof text === "function" ? text() : text;
  const { tex, aspect } = drawLabel(str, color);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  s.userData.aspect = aspect;
  s.renderOrder = 10;
  if (typeof text === "function") { s.userData.textFn = text; s.userData.color = color; }
  return s;
}

export class Replay3D {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private rocket = buildRocket();
  private worldGroup = new THREE.Group();
  private trail?: Line2;
  private trailGeo?: LineGeometry;
  private lineMats: LineMaterial[] = [];
  private labels: THREE.Sprite[] = [];
  private dropLine: THREE.Line;
  private groundRing: THREE.Mesh;
  private chute: THREE.Group;
  private mode: CameraMode = "follow";
  private tourAz = 0;
  private groundTrack?: Line2;
  private groundTrackGeo?: LineGeometry;
  private trackXZ: number[] = []; // x,z pairs of the ground track
  private trackDraped: number[] | null = null; // terrain heights under the track (Earth view)
  /** called when the user takes over the camera during a tour */
  onCameraMode?: (mode: CameraMode) => void;
  private lastRocketPos = new THREE.Vector3();
  private extent = 5000;

  // inset
  private insetRenderer: THREE.WebGLRenderer;
  private insetScene = new THREE.Scene();
  private insetCam: THREE.PerspectiveCamera;
  private insetRocket = buildRocket();

  private cmpGroup = new THREE.Group();
  private earth?: EarthTerrain;
  private earthOn = true;
  private earthReady = false;
  private grid?: THREE.GridHelper;
  private groundMesh?: THREE.Mesh;
  private skyTex: THREE.Texture;
  private nightTex: THREE.Texture;
  private padGlow?: THREE.Mesh;
  private smoke: THREE.Sprite[] = [];
  private camTween: { fromPos: THREE.Vector3; fromTarget: THREE.Vector3; toPos: THREE.Vector3; toTarget: THREE.Vector3; t0: number; dur: number } | null = null;
  /** Earth view availability and loading progress: available=false when there is no GPS */
  onSatellite?: (available: boolean, progress: number) => void;
  private cmpMarkers: { mesh: THREE.Object3D; c: ActiveCompare }[] = [];
  private a?: Analysis;
  private f?: BlueRavenFlight;
  private t = 0;
  private ro: ResizeObserver;

  constructor(private host: HTMLElement, private insetHost: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.renderer.setClearColor(COLORS.bg);
    host.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(50, 1, 1, 3000000);
    this.camera.position.set(-1500, 900, 1500);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.addEventListener("start", () => {
      this.camTween = null;
      if (this.mode === "tour") {
        this.mode = "follow";
        this.onCameraMode?.("follow");
      }
    });

    this.scene.fog = new THREE.Fog(COLORS.horizon, 20000, 120000);
    {
      // grid view sky: black overhead, deep violet at the horizon
      const c = document.createElement("canvas");
      c.width = 2; c.height = 256;
      const ctx = c.getContext("2d")!;
      const g = ctx.createLinearGradient(0, 0, 0, 256);
      g.addColorStop(0, "#04040a");
      g.addColorStop(0.42, "#0b0a20");
      g.addColorStop(0.68, "#100e2c");
      g.addColorStop(1, "#100e2c");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 2, 256);
      this.nightTex = new THREE.CanvasTexture(c);
      this.nightTex.colorSpace = THREE.SRGBColorSpace;
    }
    {
      // sky gradient for Earth view
      const c = document.createElement("canvas");
      c.width = 2; c.height = 256;
      const ctx = c.getContext("2d")!;
      const g = ctx.createLinearGradient(0, 0, 0, 256);
      g.addColorStop(0, "#3d6fb0");
      g.addColorStop(0.6, "#9cc0e6");
      g.addColorStop(1, "#dbe7f3");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 2, 256);
      this.skyTex = new THREE.CanvasTexture(c);
      this.skyTex.colorSpace = THREE.SRGBColorSpace;
    }
    this.scene.add(new THREE.HemisphereLight(0xcdd6ff, 0x1c1a34, 1.15));
    const sun = new THREE.DirectionalLight(0xffffff, 1.9);
    sun.position.set(-3, 5, 2);
    this.scene.add(sun);
    // cool rim light from behind, so the dark side of the rocket still has an edge
    const rim = new THREE.DirectionalLight(0x8f7bff, 0.9);
    rim.position.set(4, 1.5, -3);
    this.scene.add(rim);
    this.scene.add(this.worldGroup);
    this.scene.add(this.cmpGroup);
    this.scene.add(this.rocket);

    this.dropLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineDashedMaterial({ color: COLORS.shadow, dashSize: 40, gapSize: 30, transparent: true, opacity: 0.6 }),
    );
    this.scene.add(this.dropLine);
    // the rocket's spot on the ground: a soft disc of light with a thin ring
    this.groundRing = new THREE.Mesh(
      new THREE.RingGeometry(0.86, 1, 48),
      new THREE.MeshBasicMaterial({ color: 0xa9b8ff, transparent: true, opacity: 0.7, side: THREE.DoubleSide, depthWrite: false }),
    );
    this.groundRing.add(new THREE.Mesh(
      new THREE.CircleGeometry(1.6, 40),
      new THREE.MeshBasicMaterial({ map: dot(), color: 0x7f8cff, transparent: true, opacity: 0.35, depthWrite: false, blending: THREE.AdditiveBlending }),
    ));
    this.groundRing.rotation.x = -Math.PI / 2;
    this.scene.add(this.groundRing);

    this.chute = buildChute();
    this.chute.visible = false;
    this.scene.add(this.chute);
    // exhaust smoke: a string of soft puffs left along the path during the burn
    for (let k = 0; k < 56; k++) {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: dot(), color: 0xd9d6e8, transparent: true, opacity: 0, depthWrite: false }));
      sp.visible = false;
      this.smoke.push(sp);
      this.scene.add(sp);
    }

    // inset (attitude) view: rocket alone with world axes, camera fixed beside it
    this.insetRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.insetRenderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    insetHost.appendChild(this.insetRenderer.domElement);
    this.insetCam = new THREE.PerspectiveCamera(32, 1, 0.01, 50);
    this.insetCam.position.set(0, 0.35, 2.6);
    this.insetCam.lookAt(0, 0, 0);
    this.insetScene.add(new THREE.HemisphereLight(0xdde7ff, 0x22203c, 1.3));
    const rim2 = new THREE.DirectionalLight(0x8f7bff, 0.8);
    rim2.position.set(3, 1, -3);
    this.insetScene.add(rim2);
    const s2 = new THREE.DirectionalLight(0xffffff, 1.4);
    s2.position.set(-2, 3, 3);
    this.insetScene.add(s2);
    this.insetScene.add(this.insetRocket);
    const axis = (dir: THREE.Vector3, color: number) =>
      this.insetScene.add(new THREE.ArrowHelper(dir, new THREE.Vector3(0, -0.62, 0), 0.42, color, 0.07, 0.04));
    axis(new THREE.Vector3(0, 1, 0), 0x7bd88f); // up
    axis(new THREE.Vector3(1, 0, 0), 0x5cc8ff); // downrange
    axis(new THREE.Vector3(0, 0, -1), 0xf5c26b); // crossrange
    const ringGeo = new THREE.RingGeometry(0.55, 0.56, 64);
    const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0x3a3a78, side: THREE.DoubleSide }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = -0.62;
    this.insetScene.add(ring);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.ro.observe(insetHost);
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  private resize() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    for (const m of this.lineMats) m.resolution.set(w, h);
    const iw = this.insetHost.clientWidth, ih = this.insetHost.clientHeight;
    if (iw && ih) {
      this.insetRenderer.setSize(iw, ih, false);
      this.insetCam.aspect = iw / ih;
      this.insetCam.updateProjectionMatrix();
    }
  }

  setFlight(a: Analysis, f: BlueRavenFlight) {
    this.a = a;
    this.f = f;
    // clear previous world
    this.worldGroup.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose?.();
      const mat = m.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((x) => x.dispose()); else mat?.dispose?.();
    });
    this.worldGroup.clear();
    this.lineMats = [];
    this.labels = [];

    const p = a.path;
    const iA = p.apogeeIdx;
    const iL = lowerBound(p.t, a.events.find((e) => e.key === "liftoff")?.t ?? 0);
    // extent of the scene
    let maxR = 0, maxY = 0;
    for (let i = 0; i < p.t.length; i++) {
      maxR = Math.max(maxR, Math.hypot(p.x[i], p.z[i]));
      maxY = Math.max(maxY, p.y[i]);
    }
    if (a.gps) for (let i = 0; i < a.gps.x.length; i++) maxR = Math.max(maxR, Math.hypot(a.gps.x[i], a.gps.z[i]));
    this.extent = Math.max(3000, maxR * 1.6, maxY * 1.2);

    // ground + grid
    const size = Math.ceil((this.extent * 2.4) / 1000) * 1000;
    // ground and grid run well past where the haze closes in, so neither shows an edge
    const far = size * 3;
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(far, far), new THREE.MeshStandardMaterial({ color: COLORS.ground, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -1;
    this.worldGroup.add(ground);
    const grid = new THREE.GridHelper(far, far / 250, COLORS.gridMajor, COLORS.grid);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.7;
    this.worldGroup.add(grid);
    this.grid = grid;
    // a pool of light around the pad, so the field does not read as a flat sheet
    const glow = new THREE.Mesh(
      new THREE.CircleGeometry(this.extent * 0.9, 64),
      new THREE.MeshBasicMaterial({ map: softDot("rgba(140,120,255,0.55)", "rgba(90,110,255,0.16)"), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }),
    );
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.5;
    this.worldGroup.add(glow);
    this.padGlow = glow;

    this.groundMesh = ground;

    // Earth view (real terrain + imagery) needs the GPS pad position; loads in the background
    this.earth?.dispose();
    if (this.earth) this.scene.remove(this.earth.group);
    this.earth = undefined;
    this.earthReady = false;
    if (a.gps && f.gps) {
      const earth = new EarthTerrain(f.gps.padLat, f.gps.padLon);
      this.earth = earth;
      this.scene.add(earth.group);
      // centre the detail on the middle of the flight (pad to landing)
      const li = a.gps.x.length - 1;
      const cE = a.gps.x[li] / 2, cN = -a.gps.z[li] / 2;
      this.onSatellite?.(true, 0);
      earth.build(cE, cN, 16, 9, (done, total) => {
        if (this.earth !== earth) return;
        const meshes = earth.group.children.length;
        this.earthReady = meshes > 0;
        this.applySatellite();
        // if nothing could be downloaded (offline, blocked), hide the Earth option entirely
        if (done === total && meshes === 0) this.onSatellite?.(false, 0);
        else this.onSatellite?.(true, done / total);
        if (done === total && meshes > 0) { this.drapeTrack(); this.applySatellite(); }
      });
    } else {
      this.onSatellite?.(false, 0);
    }
    this.applySatellite();

    // pad
    // launch pad: a plate with a lit rim, and the rail
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(26, 30, 4, 40), new THREE.MeshStandardMaterial({ color: 0x1b1a30, metalness: 0.5, roughness: 0.5 }));
    pad.position.y = 2;
    this.worldGroup.add(pad);
    const padRim = new THREE.Mesh(new THREE.TorusGeometry(28, 1.2, 8, 48), new THREE.MeshBasicMaterial({ color: 0x7bd88f }));
    padRim.rotation.x = Math.PI / 2;
    padRim.position.y = 4.2;
    this.worldGroup.add(padRim);
    const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 46, 8), new THREE.MeshStandardMaterial({ color: 0x9a9ab5, metalness: 0.7, roughness: 0.35 }));
    rail.position.set(-5, 27, 0);
    this.worldGroup.add(rail);
    const padLabel = textSprite("Pad", "#7bd88f");
    padLabel.position.set(0, 120, 0);
    this.addLabel(padLabel);

    // axis arrows at the pad. Without GPS the Blue Raven has no compass, so directions are
    // downrange/crossrange; with GPS the scene is rotated to true east/north.
    const arrowLen = Math.min(1500, this.extent * 0.25);
    const dr = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 6, 0), arrowLen, 0x5cc8ff, arrowLen * 0.08, arrowLen * 0.04);
    const cr = new THREE.ArrowHelper(new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 6, 0), arrowLen, 0xf5c26b, arrowLen * 0.08, arrowLen * 0.04);
    this.worldGroup.add(dr, cr);
    const drL = textSprite(a.compass ? "East" : "Downrange", "#5cc8ff");
    drL.position.set(arrowLen * 1.1, 60, 0);
    const crL = textSprite(a.compass ? "North" : `Crossrange${a.frame && a.frame.crSign < 0 ? " (-)" : ""}`, "#f5c26b");
    crL.position.set(0, 60, -arrowLen * 1.1);
    this.addLabel(drL);
    this.addLabel(crL);

    // the whole flight as a faint line, and the part flown so far as a bright one with a glow.
    // Both are coloured by flight phase (the same colours as the timeline and charts).
    const phases = flightPhases(a);
    const c = new THREE.Color();
    const phaseColor = (time: number) => {
      const ph = phases.find((x) => time >= x.t0 && time < x.t1) ?? phases[phases.length - 1];
      return c.set(ph?.color ?? "#ffffff");
    };
    const step = 2; // 25 Hz is plenty for the line
    const tp: number[] = [], tc: number[] = [];
    const trailT: number[] = [];
    for (let i = Math.max(0, iL - 1); i < p.t.length; i += step) {
      tp.push(p.x[i], p.y[i], p.z[i]);
      phaseColor(p.t[i]);
      tc.push(c.r, c.g, c.b);
      trailT.push(p.t[i]);
    }
    const ghostGeo = new LineGeometry();
    ghostGeo.setPositions(tp);
    ghostGeo.setColors(tc);
    const ghostMat = new LineMaterial({ vertexColors: true, linewidth: 1.5, transparent: true, opacity: 0.3 });
    this.lineMats.push(ghostMat);
    this.worldGroup.add(new Line2(ghostGeo, ghostMat));

    this.trailGeo = new LineGeometry();
    this.trailGeo.setPositions(tp);
    this.trailGeo.setColors(tc);
    this.trailGeo.userData.t = trailT;
    const trailMat = new LineMaterial({ vertexColors: true, linewidth: 4 });
    this.lineMats.push(trailMat);
    this.trail = new Line2(this.trailGeo, trailMat);
    this.trail.frustumCulled = false;
    // the glow: a wider, faint copy. Writing depth and drawing only where nothing nearer-or-equal has
    // been drawn keeps the round joints of neighbouring segments from piling up into beads.
    const haloMat = new LineMaterial({ vertexColors: true, linewidth: 11, transparent: true, opacity: 0.22, depthWrite: true, depthFunc: THREE.LessDepth });
    this.lineMats.push(haloMat);
    const halo = new Line2(this.trailGeo, haloMat);
    halo.frustumCulled = false;
    this.worldGroup.add(halo);

    // ground track: the flight's shadow on the ground (draped on terrain in Earth view)
    this.trackXZ = [];
    for (let i = Math.max(0, iL - 1); i < p.t.length; i += step * 4) this.trackXZ.push(p.x[i], p.z[i]);
    this.trackXZ.push(p.x[p.t.length - 1], p.z[p.t.length - 1]);
    this.trackDraped = null;
    this.groundTrackGeo = new LineGeometry();
    this.groundTrackGeo.setPositions(this.trackPositions(false));
    const gtMat = new LineMaterial({ color: 0xa9b8ff, linewidth: 2.5, transparent: true, opacity: 0.6 });
    this.lineMats.push(gtMat);
    this.groundTrack = new Line2(this.groundTrackGeo, gtMat);
    this.groundTrack.frustumCulled = false;
    this.worldGroup.add(this.groundTrack);
    this.worldGroup.add(this.trail);

    // GPS track (raw GPS position and GPS altitude), for comparison with the fused path
    if (a.gps) {
      const gp: number[] = [];
      for (let i = 0; i < a.gps.x.length; i++) gp.push(a.gps.x[i], a.gps.y[i], a.gps.z[i]);
      const gGeo = new LineGeometry();
      gGeo.setPositions(gp);
      const gMat = new LineMaterial({ color: 0xffffff, linewidth: 1.5, transparent: true, opacity: 0.55, dashed: true, dashSize: 40, gapSize: 30 });
      this.lineMats.push(gMat);
      const gLine = new Line2(gGeo, gMat);
      gLine.computeLineDistances();
      this.worldGroup.add(gLine);
      // landing pin with distance
      const L = a.gps.landing;
      const li = a.gps.x.length - 1;
      const pin = new THREE.Mesh(new THREE.ConeGeometry(18, 60, 16), new THREE.MeshStandardMaterial({ color: 0xffffff }));
      pin.rotation.x = Math.PI;
      pin.position.set(a.gps.x[li], 30, a.gps.z[li]);
      this.worldGroup.add(pin);
      const gl = textSprite(() => `GPS landing  ${show(L.distance, "ft")} @ ${L.bearing.toFixed(0)}°`, "#ffffff");
      gl.position.set(a.gps.x[li], 140, a.gps.z[li]);
      gl.userData.small = true;
      this.addLabel(gl);
      const gpsApo = a.gps.rows.find((r) => r.label === "Apogee AGL")?.gps;
      let gi = 0;
      for (let i = 0; i < a.gps.y.length; i++) if (a.gps.y[i] > a.gps.y[gi]) gi = i;
      const ga = textSprite(() => `GPS apogee ${show(gpsApo, "ft")}`, "#ffffff");
      ga.position.set(a.gps.x[gi], a.gps.y[gi], a.gps.z[gi]);
      ga.userData.small = true;
      ga.userData.offset = true;
      this.addLabel(ga);
    }

    // descent: without GPS the horizontal position is unknown, so it is drawn straight down from apogee
    const apo = new THREE.Vector3(p.x[iA], p.y[iA], p.z[iA]);
    {
      // a thin plumb line from apogee to the ground, to read the height against
      const plumb = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([apo, new THREE.Vector3(apo.x, 0, apo.z)]),
        new THREE.LineDashedMaterial({ color: 0xf5c26b, dashSize: 28, gapSize: 36, transparent: true, opacity: 0.35 }),
      );
      plumb.computeLineDistances();
      this.worldGroup.add(plumb);
    }
    if (!a.gps) {
    const descGeo = new THREE.BufferGeometry().setFromPoints([apo, new THREE.Vector3(apo.x, 0, apo.z)]);
    const descLine = new THREE.Line(descGeo, new THREE.LineDashedMaterial({ color: COLORS.descent, dashSize: 60, gapSize: 50, transparent: true, opacity: 0.5 }));
    descLine.computeLineDistances();
    this.worldGroup.add(descLine);
    const noGps = textSprite("Descent: altitude only (no GPS)", "#ffa64d");
    noGps.position.set(apo.x, apo.y * 0.45, apo.z);
    noGps.userData.small = true;
    this.addLabel(noGps);
    }

    // event markers (events within 0.05 s share one marker, e.g. "Main + 4th fired")
    const groups: { t: number; color: string; fires: string[]; others: string[] }[] = [];
    for (const e of a.events) {
      if (e.key === "liftoff" || e.key === "apogee_det") continue;
      let g = groups.find((x) => Math.abs(x.t - e.t) < 0.05);
      if (!g) { g = { t: e.t, color: e.color, fires: [], others: [] }; groups.push(g); }
      if (e.key.startsWith("fire_")) g.fires.push(e.label.replace(" fired", ""));
      else g.others.push(e.label);
    }
    const markers = groups.map((g) => ({
      t: g.t, color: g.color,
      label: [...g.others, ...(g.fires.length ? [`${g.fires.join(" + ")} fired`] : [])].join(" · "),
    }));
    for (const e of markers) {
      const i = indexAt(p.t, e.t);
      const at = new THREE.Vector3(p.x[i], p.y[i], p.z[i]);
      const dot = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: e.color }));
      dot.position.copy(at);
      dot.userData.marker = true;
      const mh = new THREE.Sprite(new THREE.SpriteMaterial({ map: softDot(), color: e.color, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending }));
      mh.scale.setScalar(6);
      dot.add(mh);
      this.worldGroup.add(dot);
      const label = textSprite(`${e.label}  T+${e.t.toFixed(1)}s`, e.color);
      label.position.copy(at);
      label.userData.offset = true;
      this.addLabel(label);
    }

    this.resize();
    this.setCameraMode(this.mode, true);
    this.setTime(a.tStart);
  }

  private addLabel(s: THREE.Sprite) {
    this.labels.push(s);
    this.worldGroup.add(s);
  }

  /** redraw labels whose text depends on display units */
  refreshUnitLabels() {
    for (const s of this.labels) {
      const fn = s.userData.textFn as (() => string) | undefined;
      if (!fn) continue;
      const { tex, aspect } = drawLabel(fn(), s.userData.color as string);
      const mat = s.material as THREE.SpriteMaterial;
      mat.map?.dispose();
      mat.map = tex;
      mat.needsUpdate = true;
      s.userData.aspect = aspect;
    }
  }

  setSatellite(on: boolean) {
    this.earthOn = on;
    this.applySatellite();
  }

  /** ground track positions, on flat ground or draped on the terrain */
  private trackPositions(draped: boolean): number[] {
    const pos: number[] = [];
    for (let k = 0; k < this.trackXZ.length / 2; k++) {
      const y = draped && this.trackDraped ? this.trackDraped[k] + 6 : 2;
      pos.push(this.trackXZ[k * 2], y, this.trackXZ[k * 2 + 1]);
    }
    return pos;
  }

  /** find the terrain height under each ground-track point */
  private drapeTrack() {
    if (!this.earth) return;
    const ray = new THREE.Raycaster();
    const down = new THREE.Vector3(0, -1, 0);
    const meshes = this.earth.group.children;
    const h: number[] = [];
    for (let k = 0; k < this.trackXZ.length / 2; k++) {
      ray.set(new THREE.Vector3(this.trackXZ[k * 2], 60000, this.trackXZ[k * 2 + 1]), down);
      const hit = ray.intersectObjects(meshes, false)[0];
      h.push(hit ? hit.point.y : 0);
    }
    this.trackDraped = h;
  }

  private applySatellite() {
    const show = !!this.earth && this.earthOn && this.earthReady;
    if (this.groundTrackGeo) this.groundTrackGeo.setPositions(this.trackPositions(show));
    if (this.earth) this.earth.group.visible = show;
    if (this.grid) this.grid.visible = !show;
    if (this.groundMesh) this.groundMesh.visible = !show;
    if (this.padGlow) this.padGlow.visible = !show;
    const fog = this.scene.fog as THREE.Fog;
    if (show) {
      this.scene.background = this.skyTex;
      fog.color.set(0xc9d8ea);
      // haze fades the far edge of the terrain into the sky
      fog.near = 60000; fog.far = 520000;
      this.controls.maxDistance = 350000;
    } else {
      this.scene.background = this.nightTex;
      fog.color.set(COLORS.horizon);
      // the grid fades into the horizon instead of ending at an edge
      fog.near = this.extent * 1.5; fog.far = this.extent * 3.4;
      this.controls.maxDistance = Infinity;
    }
  }

  /** Draw comparison paths (sims or other flights), each with a marker that moves in sync. */
  setCompare(cmps: ActiveCompare[] = []) {
    this.cmpGroup.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose?.();
      const mat = m.material as THREE.Material | undefined;
      mat?.dispose?.();
    });
    this.cmpGroup.clear();
    this.lineMats = this.lineMats.filter((m) => !m.userData.cmp);
    this.labels = this.labels.filter((l) => !l.userData.cmp);
    this.cmpMarkers = [];
    if (!this.a) return;
    for (const c of cmps) {
      const p = c.trace.path;
      if (!p) continue;
      const col = new THREE.Color(c.color);
      const pos: number[] = [];
      const step = Math.max(1, Math.floor(p.t.length / 3000));
      for (let i = 0; i < p.t.length; i += step) pos.push(p.x[i], p.y[i], p.z[i]);
      const geo = new LineGeometry();
      geo.setPositions(pos);
      const mat = new LineMaterial({ color: col.getHex(), linewidth: 2.5, transparent: true, opacity: 0.85, dashed: true, dashSize: 60, gapSize: 35 });
      mat.userData.cmp = true;
      mat.resolution.set(this.host.clientWidth, this.host.clientHeight);
      this.lineMats.push(mat);
      const line = new Line2(geo, mat);
      line.computeLineDistances();
      this.cmpGroup.add(line);
      let iA = 0;
      for (let i = 0; i < p.y.length; i++) if (p.y[i] > p.y[iA]) iA = i;
      const sameFrame = c.trace.compass === this.a.compass;
      const apoFt = p.y[iA];
      const label = textSprite(() => `${c.trace.kind === "sim" ? "Sim" : c.trace.name} apogee ${show(apoFt, "ft")}${sameFrame ? "" : " (heading not aligned)"}`, c.color);
      label.position.set(p.x[iA], p.y[iA], p.z[iA]);
      label.userData.small = true;
      label.userData.offset = true;
      label.userData.cmp = true;
      this.labels.push(label);
      this.cmpGroup.add(label);
      // ghost rocket in the comparison's colour
      const mesh = buildRocket();
      const ghostMat = new THREE.MeshBasicMaterial({ color: col.getHex(), transparent: true, opacity: 0.6, depthWrite: false });
      mesh.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) m.material = ghostMat; });
      mesh.getObjectByName("flame")!.visible = false;
      this.cmpGroup.add(mesh);
      this.cmpMarkers.push({ mesh, c });
    }
    this.setTime(this.t);
  }

  setCameraMode(mode: CameraMode, reset = false) {
    const fromPos = this.camera.position.clone(), fromTarget = this.controls.target.clone();
    const glide = !reset && !!this.a && mode !== "tour" && mode !== this.mode;
    this.camTween = null;
    this.mode = mode;
    if (!this.a) return;
    const p = this.a.path;
    const iA = p.apogeeIdx;
    if (mode === "overview" || reset) {
      const cx = p.x[iA] * 0.5, cz = p.z[iA] * 0.5, cy = p.y[iA] * 0.45;
      this.controls.target.set(cx, cy, cz);
      const d = this.extent * 1.25;
      // look from the side of the trajectory, perpendicular to its ground track
      const track = new THREE.Vector3(p.x[iA], 0, p.z[iA]);
      const side = track.lengthSq() > 1 ? new THREE.Vector3(-track.z, 0, track.x).normalize() : new THREE.Vector3(0, 0, 1);
      this.camera.position.set(cx + side.x * d, cy + d * 0.35, cz + side.z * d);
    }
    if (mode === "follow") {
      const rp = this.rocket.position;
      this.controls.target.copy(rp);
      this.camera.position.copy(rp).add(new THREE.Vector3(-260, 120, 260));
    }
    if (mode === "tour") {
      // start beside the pad, looking along the flight
      const p0 = this.rocket.position;
      const track = new THREE.Vector3(p.x[iA], 0, p.z[iA]);
      this.tourAz = track.lengthSq() > 1 ? Math.atan2(track.z, track.x) + Math.PI / 2 : 0;
      this.controls.target.copy(p0);
    }
    if (mode === "ground") {
      const d = Math.max(800, this.extent * 0.3);
      this.camera.position.set(-d * 0.7, 6, d * 0.7);
      this.controls.target.copy(this.rocket.position);
    }
    this.lastRocketPos.copy(this.rocket.position);
    if (glide) {
      // start from where the camera was and ease over to the new view
      this.camTween = { fromPos, fromTarget, toPos: this.camera.position.clone(), toTarget: this.controls.target.clone(), t0: performance.now(), dur: 700 };
      this.camera.position.copy(fromPos);
      this.controls.target.copy(fromTarget);
    }
    this.controls.update();
  }

  /** world position on the path at time t */
  private pathPos(t: number, out: THREE.Vector3) {
    const p = this.a!.path;
    const i = indexAt(p.t, t);
    const j = Math.min(p.t.length - 1, i + 1);
    const span = p.t[j] - p.t[i];
    const u = span > 0 ? Math.min(1, Math.max(0, (t - p.t[i]) / span)) : 0;
    out.set(
      p.x[i] + (p.x[j] - p.x[i]) * u,
      p.y[i] + (p.y[j] - p.y[i]) * u,
      p.z[i] + (p.z[j] - p.z[i]) * u,
    );
    return out;
  }

  private quatAt(t: number, out: THREE.Quaternion) {
    const fr = this.a?.frame;
    const hr = this.f?.hr;
    if (!fr || !hr) return out.identity();
    const i = indexAt(hr.t, t);
    const j = Math.min(hr.n - 1, i + 1);
    const span = hr.t[j] - hr.t[i];
    const u = span > 0 ? Math.min(1, Math.max(0, (t - hr.t[i]) / span)) : 0;
    const q = fr.worldQuat;
    const qa = new THREE.Quaternion(q[i * 4], q[i * 4 + 1], q[i * 4 + 2], q[i * 4 + 3]);
    const qb = new THREE.Quaternion(q[j * 4], q[j * 4 + 1], q[j * 4 + 2], q[j * 4 + 3]);
    return out.slerpQuaternions(qa, qb, u);
  }

  setTime(t: number) {
    this.t = t;
    if (!this.a) return;
    const pos = this.pathPos(t, new THREE.Vector3());
    this.rocket.position.copy(pos);
    const q = this.quatAt(t, new THREE.Quaternion());
    this.rocket.quaternion.copy(q);
    this.insetRocket.quaternion.copy(q);

    const ev = (k: string) => this.a!.events.find((e) => e.key === k)?.t;
    const liftoff = ev("liftoff") ?? 0;
    const burnout = ev("burnout") ?? liftoff + 2;
    const burning = t >= liftoff && t <= burnout;
    (this.rocket.getObjectByName("flame") as THREE.Object3D).visible = burning;
    (this.insetRocket.getObjectByName("flame") as THREE.Object3D).visible = burning;

    // parachute: drogue after Apo fire, main after Main fire
    const tApoFire = ev("fire_Apo");
    const tMainFire = ev("fire_Main");
    const tLand = ev("landing") ?? Infinity;
    this.chute.visible = tApoFire !== undefined && t >= tApoFire && t < tLand;
    const mainOut = tMainFire !== undefined && t >= tMainFire;
    // the canopy takes a moment to fill: it grows from a streamer to full size
    const since = t - (mainOut ? tMainFire! : tApoFire ?? t);
    const fill = Math.min(1, Math.max(0.15, since / (mainOut ? 1.2 : 0.6)));
    this.chute.userData.size = (mainOut ? 1 : 0.4) * (mainOut ? 0.4 + 0.6 * fill : fill);
    this.chute.userData.sway = t;
    ((this.chute.getObjectByName("canopy") as THREE.Mesh).material as THREE.MeshStandardMaterial).color.set(mainOut ? 0xffffff : 0xffc9a0);

    // smoke: puffs left behind along the path while the motor burns, thinning out afterwards
    const N = this.smoke.length, gap = 0.055;
    for (let k = 0; k < N; k++) {
      const sp = this.smoke[k], age = 0.05 + k * gap, ts = t - age;
      const on = ts >= liftoff && ts <= burnout && t >= liftoff;
      sp.visible = on;
      if (!on) continue;
      this.pathPos(ts, (sp.userData.p ??= new THREE.Vector3()) as THREE.Vector3);
      sp.userData.age = age;
      // each puff has its own fixed drift direction, picked from the moment it was made
      const seed = Math.floor(ts / gap);
      sp.userData.dx = Math.sin(seed * 12.9898) * 0.5;
      sp.userData.dz = Math.cos(seed * 78.233) * 0.5;
      (sp.material as THREE.SpriteMaterial).opacity = 0.5 * (1 - k / N) ** 1.4;
    }

    // trail
    if (this.trailGeo) {
      const tt = this.trailGeo.userData.t as number[];
      const k = Math.max(0, lowerBound(tt, t) - 1);
      this.trailGeo.instanceCount = Math.max(0, k);
    }

    // drop line + ground ring
    const g = this.dropLine.geometry as THREE.BufferGeometry;
    const arr = g.attributes.position.array as Float32Array;
    arr.set([pos.x, pos.y, pos.z, pos.x, 0, pos.z]);
    g.attributes.position.needsUpdate = true;
    this.dropLine.computeLineDistances();
    this.groundRing.position.set(pos.x, 1, pos.z);

    if (this.cmpMarkers.length) {
      const lift = this.a.events.find((e) => e.key === "liftoff")?.t ?? 0;
      for (const { mesh, c } of this.cmpMarkers) {
        const p = c.trace.path!;
        const tc = Math.min(p.t[p.t.length - 1], Math.max(p.t[0], t - lift - c.offset));
        mesh.position.set(sampleAt(p.t, p.x, tc), sampleAt(p.t, p.y, tc), sampleAt(p.t, p.z, tc));
        const att = c.trace.attitude;
        if (att) {
          // the comparison flight's own attitude
          const i = indexAt(att.t, tc);
          const q = att.quat;
          mesh.quaternion.set(q[i * 4], q[i * 4 + 1], q[i * 4 + 2], q[i * 4 + 3]);
        } else {
          // sims: point along the direction of travel
          const t2 = Math.min(p.t[p.t.length - 1], tc + 0.15);
          const d = new THREE.Vector3(sampleAt(p.t, p.x, t2), sampleAt(p.t, p.y, t2), sampleAt(p.t, p.z, t2)).sub(mesh.position);
          if (d.lengthSq() > 0.5) mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
        }
      }
    }  }

  private frame() {
    if (this.a) {
      const now = performance.now();
      // an eased move between camera views instead of a jump
      const tw = this.camTween;
      if (tw) {
        const u = Math.min(1, (now - tw.t0) / tw.dur), k = u * u * (3 - 2 * u);
        if (this.mode === "follow") {
          const d = new THREE.Vector3().subVectors(this.rocket.position, this.lastRocketPos);
          tw.toPos.add(d); tw.toTarget.add(d);
        }
        this.camera.position.lerpVectors(tw.fromPos, tw.toPos, k);
        this.controls.target.lerpVectors(tw.fromTarget, tw.toTarget, k);
        if (u >= 1) this.camTween = null;
      }
      // follow mode: carry the camera along with the rocket so orbiting still works
      if (tw) {
        // the tween is driving the camera this frame
      } else if (this.mode === "follow") {
        const d = new THREE.Vector3().subVectors(this.rocket.position, this.lastRocketPos);
        this.camera.position.add(d);
        this.controls.target.add(d);
      } else if (this.mode === "ground") {
        this.controls.target.copy(this.rocket.position);
      } else if (this.mode === "tour") {
        // slow orbit around the rocket; distance grows with altitude so the path stays in view
        const rp = this.rocket.position;
        const dist = Math.min(3200, Math.max(220, 220 + rp.y * 0.55));
        const az = this.tourAz + this.t * 0.09;
        const el = 0.22 + 0.12 * Math.sin(this.t * 0.06);
        const want = new THREE.Vector3(
          rp.x + Math.cos(az) * Math.cos(el) * dist,
          Math.max(rp.y + Math.sin(el) * dist, 30),
          rp.z + Math.sin(az) * Math.cos(el) * dist,
        );
        this.camera.position.lerp(want, 0.06);
        this.controls.target.lerp(rp, 0.2);
      }
      this.lastRocketPos.copy(this.rocket.position);

      // keep the rocket and markers a readable size at any zoom
      const camDist = this.camera.position.distanceTo(this.rocket.position);
      const len = Math.max(9, camDist * 0.085);
      this.rocket.scale.setScalar(len);
      // flame flicker
      for (const r of [this.rocket, this.insetRocket]) {
        const fl = r.getObjectByName("flame");
        if (fl?.visible) fl.scale.set(1, 0.85 + 0.2 * Math.abs(Math.sin(now * 0.031)) + 0.12 * Math.random(), 1);
      }
      for (const sp of this.smoke) {
        if (!sp.visible) continue;
        const age = sp.userData.age as number, d = len * 0.35 * age;
        sp.position.copy(sp.userData.p as THREE.Vector3);
        sp.position.x += (sp.userData.dx as number) * d;
        sp.position.z += (sp.userData.dz as number) * d;
        sp.scale.setScalar(len * (0.12 + 0.6 * age));
      }
      if (this.chute.visible) {
        const s = len * (this.chute.userData.size as number) * 0.55;
        const sway = this.chute.userData.sway as number;
        // the canopy drifts a little off to one side and rocks, the way a real one breathes
        const off = new THREE.Vector3(Math.sin(sway * 0.9) * 0.12, 1, Math.cos(sway * 0.7) * 0.12).multiplyScalar(len * 0.85 + s * 1.5);
        this.chute.scale.setScalar(s);
        this.chute.position.copy(this.rocket.position).add(off);
        this.chute.rotation.set(Math.sin(sway * 1.3) * 0.1, sway * 0.15, Math.cos(sway * 1.1) * 0.1);
        // riser from the confluence point down to the rocket
        const riser = this.chute.getObjectByName("riser") as THREE.Line;
        const end = this.chute.worldToLocal(this.rocket.position.clone());
        const arr = riser.geometry.attributes.position.array as Float32Array;
        arr[3] = end.x; arr[4] = end.y; arr[5] = end.z;
        riser.geometry.attributes.position.needsUpdate = true;
      }
      this.groundRing.scale.setScalar(Math.max(15, camDist * 0.02));
      for (const { mesh } of this.cmpMarkers) mesh.scale.setScalar(Math.max(9, this.camera.position.distanceTo(mesh.position) * 0.085));
      for (const o of this.worldGroup.children) {
        if (o.userData.marker) o.scale.setScalar(Math.max(6, this.camera.position.distanceTo(o.position) * 0.006));
      }
      for (const s of this.labels) {
        const dist = this.camera.position.distanceTo(s.position);
        const h = dist * (s.userData.small ? 0.022 : 0.028);
        s.scale.set(h * (s.userData.aspect as number), h, 1);
        s.center.set(s.userData.offset ? -0.08 : 0.5, s.userData.offset ? 0.5 : 0);
      }
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.insetRenderer.render(this.insetScene, this.insetCam);
  }

  /** render now and return the two canvases, to copy from in the same task (video recording) */
  frameCanvases(): { main: HTMLCanvasElement; inset: HTMLCanvasElement } {
    this.renderer.render(this.scene, this.camera);
    this.insetRenderer.render(this.insetScene, this.insetCam);
    return { main: this.renderer.domElement, inset: this.insetRenderer.domElement };
  }

  /** current 3D view as an image (renders a frame first so the buffer is fresh) */
  snapshot(): string {
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL("image/jpeg", 0.92);
  }

  dispose() {
    this.renderer.setAnimationLoop(null);
    this.ro.disconnect();
    this.renderer.dispose();
    this.insetRenderer.dispose();
  }
}
