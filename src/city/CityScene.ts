import * as THREE from 'three'
import type { Roads, Tree } from '../engine/roads.ts'

const LAT0 = 19.05, LNG0 = 72.88, KX = 111.32 * Math.cos((LAT0 * Math.PI) / 180), KY = 110.57
/** Kilometres east and south of the middle of the city. */
export const toWorld = (lat: number, lng: number): [number, number] => [(lng - LNG0) * KX, -(lat - LAT0) * KY]
export interface Theme { bg: string; road: string; faint: string; wave: string; coast: string }
export const DAY: Theme = { bg: '#dce5e3', road: '#0a3038', faint: '#b9c9c7', wave: '#e79a00', coast: '#8fb0b3' }
export const NIGHT: Theme = { bg: '#06191d', road: '#7fa9ac', faint: '#17393f', wave: '#ffc043', coast: '#255159' }
export interface Camera { lat: number; lng: number; dist: number; tilt: number; turn: number }
const WIDTH = [0.12, 0.1, 0.075, 0.048, 0.03]

const ROAD_V = /* glsl */ `
attribute vec2 dir; attribute float t; attribute float cls; uniform float uWidth; varying float vT; varying float vC; varying float vD;
void main(){ vec3 p = position; p.xz += dir * uWidth; vT = t; vC = cls; vec4 m = modelViewMatrix * vec4(p,1.); vD = -m.z; gl_Position = projectionMatrix * m; }`
const ROAD_F = /* glsl */ `
uniform vec3 uBg,uRoad,uFaint,uWave,uCoast; uniform float uMin,uFar,uFront; varying float vT; varying float vC; varying float vD;
void main(){ float seen = smoothstep(uMin, uMin-.8, vT); float weight = vC > 8. ? 1. : mix(1.,.5,clamp(vC/4.,0.,1.));
 vec3 c = vC > 8. ? uCoast : mix(uFaint, mix(uFaint,uRoad,weight), seen);
 float f = vC > 8. ? 0. : exp(-pow((vT-uMin)/(.35+uMin*.02),2.))*uFront; c = mix(c,uWave,clamp(f,0.,1.));
 gl_FragColor = vec4(mix(c,uBg,smoothstep(uFar*.55,uFar,vD)),1.); 
 #include <colorspace_fragment>
}`
const LINE_V = /* glsl */ `attribute vec2 dir; attribute float along; uniform float uWidth; varying float vA; void main(){ vec3 p = position; p.xz += dir*uWidth; vA = along; gl_Position = projectionMatrix * modelViewMatrix * vec4(p,1.); }`
const LINE_F = /* glsl */ `uniform vec3 uColor; uniform float uFrom,uTo,uTime,uPulse,uAlpha; varying float vA;
void main(){ if(vA>uTo) discard; float a = vA<uFrom ? .28 : 1.; if(uPulse>.5){ float d = fract(vA*.55-uTime*.9); a *= .25+.75*smoothstep(.55,1.,d); } gl_FragColor = vec4(uColor,a*uAlpha);
 #include <colorspace_fragment>
}`

export interface PathStyle { color: string; from?: number; to?: number; pulse?: boolean; width?: number; alpha?: number }
class Path {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>; km: number; key: string
  constructor(points: [number, number][], key: string, lift: number) {
    this.key = key; const { geometry, km } = ribbon(points, lift); this.km = km
    this.mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial({ vertexShader: LINE_V, fragmentShader: LINE_F, transparent: true, depthWrite: false, side: THREE.DoubleSide, uniforms: { uColor: { value: new THREE.Color() }, uFrom: { value: 0 }, uTo: { value: 1e9 }, uTime: { value: 0 }, uPulse: { value: 0 }, uWidth: { value: 1 }, uAlpha: { value: 1 } } }))
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 2
  }
  style(s: PathStyle) { const u = this.mesh.material.uniforms; u.uColor.value.set(s.color); u.uFrom.value = (s.from ?? 0) * this.km; u.uTo.value = (s.to ?? 1) * this.km + 1e-6; u.uPulse.value = s.pulse ? 1 : 0; u.uAlpha.value = s.alpha ?? 1; this.mesh.userData.w = s.width ?? 1 }
  dispose() { this.mesh.geometry.dispose(); this.mesh.material.dispose() }
}
function ribbon(points: [number, number][], y: number) {
  const pos: number[] = [], dir: number[] = [], along: number[] = [], idx: number[] = []; let km = 0
  const w = points.map(p => toWorld(p[0], p[1])).filter((p, i, a) => !i || Math.hypot(p[0] - a[i - 1][0], p[1] - a[i - 1][1]) > 1e-5)
  for (let i = 0; i < w.length; i++) {
    const a = w[Math.max(0, i - 1)], b = w[Math.min(w.length - 1, i + 1)], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / l, nz = (b[0] - a[0]) / l
    if (i) km += Math.hypot(w[i][0] - w[i - 1][0], w[i][1] - w[i - 1][1])
    for (const s of [1, -1]) { pos.push(w[i][0], y, w[i][1]); dir.push(nx * 0.07 * s, nz * 0.07 * s); along.push(km) }
    if (i) { const k = i * 2; idx.push(k - 2, k - 1, k, k - 1, k + 1, k) }
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('dir', new THREE.Float32BufferAttribute(dir, 2)); g.setAttribute('along', new THREE.Float32BufferAttribute(along, 1)); g.setIndex(idx)
  return { geometry: g, km }
}

interface Label { el: HTMLElement; at: THREE.Vector3; pole?: THREE.Mesh }
export class CityScene {
  readonly cam: Camera = { lat: 19.03, lng: 72.87, dist: 30, tilt: 48, turn: 0 }
  private gl: THREE.WebGLRenderer; private scene = new THREE.Scene(); private camera = new THREE.PerspectiveCamera(38, 1, 0.1, 300)
  private road: THREE.ShaderMaterial; private roadGeo: THREE.BufferGeometry; private ends: Int32Array; private fracs: Float32Array
  private paths = new Map<string, Path>(); private labels = new Map<string, Label>(); private van = new THREE.Group(); private lamps: THREE.MeshLambertMaterial[] = []
  private raf = 0; private visible = true; private dirty = true; private t0 = performance.now(); private host: HTMLElement; private seen: IntersectionObserver; private size: ResizeObserver
  /** Shift of the picture inside the frame, for a panel covering part of it. Share of width and height. */
  offset: [number, number] = [0, 0]; still = false; beforeFrame: ((seconds: number) => void) | null = null; theme: Theme = DAY

  constructor(host: HTMLElement, roads: Roads) {
    this.host = host
    this.gl = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' }); this.gl.setPixelRatio(Math.min(devicePixelRatio, innerWidth < 760 ? 1.75 : 2)); host.appendChild(this.gl.domElement); this.gl.domElement.setAttribute('aria-hidden', 'true')
    const pos: number[] = [], dir: number[] = [], cls: number[] = [], idx: number[] = [], ends: number[] = [], fr: number[] = []
    const strip = (pts: [number, number][], width: number, c: number, a: number, b: number) => {
      const w = pts.map(p => toWorld(p[0], p[1])), seg = w.slice(1).map((p, i) => Math.hypot(p[0] - w[i][0], p[1] - w[i][1])), total = seg.reduce((x, y) => x + y, 0) || 1; let d = 0
      for (let i = 0; i < seg.length; i++) { const l = seg[i] || 1e-6, nx = (-(w[i + 1][1] - w[i][1]) / l) * width / 2, nz = ((w[i + 1][0] - w[i][0]) / l) * width / 2, k = pos.length / 3
        for (const [p, s, f] of [[w[i], 1, d], [w[i], -1, d], [w[i + 1], 1, d + l], [w[i + 1], -1, d + l]] as const) { pos.push(p[0], (4 - Math.min(c, 4)) * 0.002, p[1]); dir.push(nx * s, nz * s); cls.push(c); ends.push(a, b); fr.push(f / total) }
        idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); d += l }
    }
    for (let i = 0; i < roads.a.length; i++) strip(roads.shape(i), WIDTH[roads.cls[i]] * (roads.link[i] ? 0.6 : 1), roads.cls[i], roads.a[i], roads.b[i])
    for (const c of roads.raw.coast) { const p: [number, number][] = []; for (let i = 0; i < c.length; i += 2) p.push([c[i] / roads.raw.q, c[i + 1] / roads.raw.q]); strip(p, 0.05, 9, 0, 0) }
    const g = (this.roadGeo = new THREE.BufferGeometry()); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('dir', new THREE.Float32BufferAttribute(dir, 2)); g.setAttribute('cls', new THREE.Float32BufferAttribute(cls, 1)); g.setAttribute('t', new THREE.BufferAttribute(new Float32Array(cls.length), 1)); g.setIndex(idx)
    this.ends = Int32Array.from(ends); this.fracs = Float32Array.from(fr)
    const c = (x: string) => ({ value: new THREE.Color(x) })
    this.road = new THREE.ShaderMaterial({ vertexShader: ROAD_V, fragmentShader: ROAD_F, side: THREE.DoubleSide, uniforms: { uBg: c(DAY.bg), uRoad: c(DAY.road), uFaint: c(DAY.faint), uWave: c(DAY.wave), uCoast: c(DAY.coast), uMin: { value: 1e6 }, uFar: { value: 60 }, uFront: { value: 0 }, uWidth: { value: 1 } } })
    const mesh = new THREE.Mesh(g, this.road); mesh.frustumCulled = false; this.scene.add(mesh); this.buildVan(); this.setTheme(DAY)
    this.size = new ResizeObserver(() => this.resize()); this.size.observe(host); this.resize()
    this.seen = new IntersectionObserver(e => { this.visible = e[0].isIntersecting; if (this.visible) this.loop() }); this.seen.observe(host); this.loop()
  }
  private buildVan() {
    const sun = new THREE.DirectionalLight('#ffffff', 2.1); sun.position.set(-3, 6, 4); this.scene.add(sun, new THREE.HemisphereLight('#ffffff', '#8fa9ab', 1.9))
    const box = (w: number, h: number, d: number, x: number, y: number, z: number, color: string) => { const mat = new THREE.MeshLambertMaterial({ color }), m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); this.van.add(m); return mat }
    box(0.24, 0.2, 0.42, 0, 0.14, 0.05, '#ffffff'); box(0.22, 0.14, 0.14, 0, 0.11, -0.23, '#eef3f2'); box(0.245, 0.05, 0.425, 0, 0.13, 0.05, '#d3281f'); box(0.2, 0.06, 0.02, 0, 0.145, -0.305, '#0a3038')
    this.lamps = [box(0.08, 0.05, 0.06, -0.06, 0.265, -0.08, '#ff3b30'), box(0.08, 0.05, 0.06, 0.06, 0.265, -0.08, '#2b7bff')]
    const shade = new THREE.Mesh(new THREE.CircleGeometry(0.42, 40), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.35, depthWrite: false })); shade.rotation.x = -Math.PI / 2; shade.position.y = 0.02; this.van.add(shade); this.van.visible = false; this.van.renderOrder = 3; this.scene.add(this.van)
  }
  /** Minutes from one junction to all others: this is what lets the city fill in as time passes. */
  setTimes(tree: Tree) { const a = this.roadGeo.getAttribute('t') as THREE.BufferAttribute, v = a.array as Float32Array; for (let i = 0; i < v.length; i++) v[i] = tree.min[this.ends[i * 2]] * (1 - this.fracs[i]) + tree.min[this.ends[i * 2 + 1]] * this.fracs[i]; a.needsUpdate = true; this.touch() }
  setMinutes(min: number, front = 1) { this.road.uniforms.uMin.value = min; this.road.uniforms.uFront.value = front; this.touch() }
  setTheme(a: Theme, b = a, k = 0) { const u = this.road.uniforms, x = new THREE.Color(); for (const [n, key] of [['uBg', 'bg'], ['uRoad', 'road'], ['uFaint', 'faint'], ['uWave', 'wave'], ['uCoast', 'coast']] as const) u[n].value.set(a[key]).lerp(x.set(b[key]), k); this.gl.setClearColor(u.uBg.value); this.theme = k > 0.5 ? b : a; this.touch() }
  setPath(id: string, key: string, points: [number, number][] | null, style?: PathStyle, lift = 0.03) {
    let p = this.paths.get(id); if (!points || points.length < 2) { if (p) { this.scene.remove(p.mesh); p.dispose(); this.paths.delete(id); this.touch() } return }
    if (!p || p.key !== key) { if (p) { this.scene.remove(p.mesh); p.dispose() } p = new Path(points, key, lift); this.paths.set(id, p); this.scene.add(p.mesh) }
    if (style) p.style(style); this.touch()
  }
  stylePath(id: string, s: PathStyle) { this.paths.get(id)?.style(s); this.touch() }
  setLabel(id: string, el: HTMLElement | null, lat = 0, lng = 0, height = 0, color = '#0a3038') {
    const old = this.labels.get(id); if (!el) { if (old?.pole) { this.scene.remove(old.pole); old.pole.geometry.dispose(); (old.pole.material as THREE.Material).dispose() } this.labels.delete(id); this.touch(); return }
    const [x, z] = toWorld(lat, lng); let pole = old?.pole
    if (height && !pole) { pole = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 1, 8), new THREE.MeshBasicMaterial()); this.scene.add(pole) }
    if (pole) { pole.scale.y = Math.max(0.001, height); pole.position.set(x, height / 2, z); (pole.material as THREE.MeshBasicMaterial).color.set(color) }
    this.labels.set(id, { el, at: new THREE.Vector3(x, height, z), pole }); this.touch()
  }
  setVan(at: [number, number] | null, heading = 0, scale = 1) { this.van.visible = !!at; if (at) { const [x, z] = toWorld(at[0], at[1]); this.van.position.set(x, 0.02, z); this.van.rotation.y = (-heading * Math.PI) / 180; this.van.scale.setScalar(scale) } this.touch() }
  /** Camera that shows all the given points inside the free part of the frame. */
  frame(points: [number, number][], pad = 1.35, tilt = this.cam.tilt): Camera {
    const w = points.map(p => toWorld(p[0], p[1])), xs = w.map(p => p[0]), zs = w.map(p => p[1]), cx = (Math.min(...xs) + Math.max(...xs)) / 2, cz = (Math.min(...zs) + Math.max(...zs)) / 2
    const { width, height } = this.host.getBoundingClientRect(), fw = Math.max(0.3, 1 - Math.abs(this.offset[0]) * 2), fh = Math.max(0.3, 1 - Math.abs(this.offset[1]) * 2), tan = Math.tan((38 * Math.PI) / 360), aspect = (width || 1) / (height || 1)
    const dist = Math.max((Math.max(...xs) - Math.min(...xs) + 0.8) / (2 * tan * aspect * fw), ((Math.max(...zs) - Math.min(...zs)) * Math.cos((tilt * Math.PI) / 180) + 0.8) / (2 * tan * fh)) * pad
    return { lat: LAT0 - cz / KY, lng: LNG0 + cx / KX, dist: Math.max(3, dist), tilt, turn: 0 }
  }
  /** The ground colour right now, for text laid over the map. */
  get ground() { return '#' + this.road.uniforms.uBg.value.getHexString() }
  touch() { this.dirty = true }
  private resize() { const w = this.host.clientWidth || 1, h = this.host.clientHeight || 1; this.gl.setSize(w, h); this.camera.aspect = w / h; this.touch() }
  private loop = () => {
    cancelAnimationFrame(this.raf); if (!this.visible) return; this.raf = requestAnimationFrame(this.loop); if (document.hidden) return
    const s = (performance.now() - this.t0) / 1000; this.beforeFrame?.(s)
    const moving = !this.still && (this.van.visible || [...this.paths.values()].some(p => p.mesh.material.uniforms.uPulse.value > 0)); if (!this.dirty && !moving) return; this.dirty = false
    const c = this.cam, [x, z] = toWorld(c.lat, c.lng), tilt = (c.tilt * Math.PI) / 180, turn = (c.turn * Math.PI) / 180, w = this.host.clientWidth, h = this.host.clientHeight
    this.camera.position.set(x + Math.sin(turn) * Math.sin(tilt) * c.dist, Math.cos(tilt) * c.dist, z + Math.cos(turn) * Math.sin(tilt) * c.dist); this.camera.lookAt(x, 0, z)
    this.camera.setViewOffset(w, h, -this.offset[0] * w, -this.offset[1] * h, w, h); this.camera.updateProjectionMatrix()
    const wide = Math.max(0.55, c.dist / 17); this.road.uniforms.uWidth.value = wide; this.road.uniforms.uFar.value = Math.max(26, c.dist * 2.6)
    for (const p of this.paths.values()) { p.mesh.material.uniforms.uTime.value = this.still ? 0 : s; p.mesh.material.uniforms.uWidth.value = wide * p.mesh.userData.w }
    const on = this.still || Math.floor(s * 5) % 2 === 0; this.lamps[0]?.color.set(on ? '#ff3b30' : '#5c1512'); this.lamps[1]?.color.set(on ? '#12305c' : '#2b7bff')
    this.gl.render(this.scene, this.camera); const v = new THREE.Vector3()
    for (const l of this.labels.values()) { v.copy(l.at).project(this.camera); const out = v.z > 1 || Math.abs(v.x) > 1.25 || Math.abs(v.y) > 1.25; l.el.style.transform = `translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px)`; l.el.style.visibility = out ? 'hidden' : 'visible' }
  }
  /** Drag to move, wheel or pinch to zoom. Calls back so a follow mode can switch itself off. */
  enableHand(onUse: () => void) {
    const el = this.gl.domElement, ps = new Map<number, [number, number]>(); el.style.touchAction = 'none' /* the map owns gestures only on the full crew screen */; let gap = 0
    const pan = (dx: number, dy: number) => { const k = (this.cam.dist * 2 * Math.tan((38 * Math.PI) / 360)) / el.clientHeight; this.cam.lng = Math.max(72.7, Math.min(73.15, this.cam.lng - (dx * k) / KX)); this.cam.lat = Math.max(18.85, Math.min(19.32, this.cam.lat + (dy * k) / KY / Math.max(0.5, Math.cos((this.cam.tilt * Math.PI) / 180)))); onUse(); this.touch() }
    const zoom = (f: number) => { this.cam.dist = Math.max(2.5, Math.min(60, this.cam.dist * f)); onUse(); this.touch() }
    el.addEventListener('pointerdown', e => { ps.set(e.pointerId, [e.clientX, e.clientY]); el.setPointerCapture(e.pointerId); gap = 0 })
    el.addEventListener('pointermove', e => { const p = ps.get(e.pointerId); if (!p) return; const dx = e.clientX - p[0], dy = e.clientY - p[1]; ps.set(e.pointerId, [e.clientX, e.clientY]); if (ps.size === 1) pan(dx, dy); else { const [a, b] = [...ps.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (gap) zoom(gap / d); gap = d } })
    for (const n of ['pointerup', 'pointercancel']) el.addEventListener(n, e => { ps.delete((e as PointerEvent).pointerId); gap = 0 })
    el.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.exp(e.deltaY * 0.0012)) }, { passive: false })
  }
  dispose() { cancelAnimationFrame(this.raf); this.visible = false; this.size.disconnect(); this.seen.disconnect(); for (const p of this.paths.values()) p.dispose(); this.roadGeo.dispose(); this.road.dispose(); this.gl.dispose(); this.gl.domElement.remove() }
}
