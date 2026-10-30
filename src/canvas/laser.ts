/**
 * Laser scan-in for appearing windows, drawn by ONE shared WebGL canvas that
 * overlays the canvas viewport. Each appearing window registers a short-lived
 * effect; the layer draws one quad per active effect (fragment work is limited
 * to those windows) and stops its frame loop when nothing is active.
 *
 * The look: two laser heads start at opposite corners and trace the window's
 * outline (bright head, fading tail, a thin line left behind), while a crisp
 * scan line sweeps across the window in step with the CSS reveal. Everything
 * is closed-form distance math: no noise or loops, so it's cheap per pixel.
 */

const VERT = `
attribute vec2 a_pos;
uniform vec4 u_rect;   // quad in device px: x, y, w, h (includes glow margin)
uniform vec2 u_res;
uniform float u_margin;
varying vec2 v_px;     // px relative to the window's top-left
void main() {
  vec2 px = u_rect.xy + a_pos * u_rect.zw;
  v_px = a_pos * u_rect.zw - u_margin;
  vec2 clip = px / u_res * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
}`

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_px;
uniform vec2 u_size;    // window size in device px
uniform float u_life;   // 0..1 over the effect
uniform float u_dir;    // 1 = sweep down, -1 = sweep up
uniform float u_scale;  // device px per CSS px at the current zoom
uniform vec3 u_beam;    // main laser color
uniform vec3 u_head;    // hot head color

float easeOut(float x) { x = clamp(x, 0.0, 1.0); return 1.0 - (1.0 - x) * (1.0 - x) * (1.0 - x); }

// Clockwise perimeter coordinate of the closest edge point, and distance to it.
vec2 perimeter(vec2 p) {
  vec2 s = u_size;
  float dt = abs(p.y), dr = abs(s.x - p.x), db = abs(s.y - p.y), dl = abs(p.x);
  float m = min(min(dt, dr), min(db, dl));
  float c;
  if (m == dt) c = clamp(p.x, 0.0, s.x);
  else if (m == dr) c = s.x + clamp(p.y, 0.0, s.y);
  else if (m == db) c = s.x + s.y + (s.x - clamp(p.x, 0.0, s.x));
  else c = 2.0 * s.x + s.y + (s.y - clamp(p.y, 0.0, s.y));
  // Outside the rect, use true distance so the glow wraps corners smoothly.
  vec2 q = abs(p - s * 0.5) - s * 0.5;
  float outside = length(max(q, 0.0));
  return vec2(c, outside > 0.0 ? outside : m);
}

void main() {
  vec2 p = v_px;
  float w = max(u_scale, 0.6);
  float per = 2.0 * (u_size.x + u_size.y);
  float fade = 1.0 - smoothstep(0.55, 0.95, u_life);

  // ---- Outline trace: two heads from opposite corners, each covers half ----
  float trace = easeOut(u_life / 0.42) * per * 0.5;
  vec2 pc = perimeter(p);
  float tail = per * 0.07;
  float line = 0.0;
  float head = 0.0;
  for (int i = 0; i < 2; i++) {
    float start = float(i) * per * 0.5 + (u_dir < 0.0 ? per * 0.25 : 0.0);
    float rel = mod(pc.x - start, per);
    if (rel <= trace) {
      float age = trace - rel;                      // distance behind the head
      line += 0.35 + 0.65 * exp(-age / tail);       // bright tail settling to a thin line
    }
    // The head itself: a hot dot riding the edge.
    float hc = mod(start + trace, per);
    float dHead = abs(mod(pc.x - hc + per * 0.5, per) - per * 0.5);
    head += exp(-(dHead * dHead + pc.y * pc.y) / (w * w * 18.0)) * step(trace, per * 0.5 - 1.0);
  }
  float edgeCore = exp(-pc.y / (0.9 * w));
  float edgeGlow = exp(-pc.y / (7.0 * w)) * 0.35;
  float outline = min(line, 1.0) * (edgeCore + edgeGlow);

  // ---- Scan line sweeping across the window ----
  float sweep = easeOut(u_life / 0.44);
  float y = u_dir > 0.0 ? sweep * u_size.y : (1.0 - sweep) * u_size.y;
  float inX = smoothstep(-2.0 * w, 6.0 * w, p.x) * smoothstep(-2.0 * w, 6.0 * w, u_size.x - p.x);
  float dy = p.y - y;
  float scanCore = exp(-abs(dy) / (0.8 * w));
  float scanGlow = exp(-abs(dy) / (10.0 * w)) * 0.4;
  // Soft wake on the already-revealed side.
  float behind = u_dir > 0.0 ? -dy : dy;
  float wake = behind > 0.0 ? exp(-behind / (60.0 * w)) * 0.12 : 0.0;
  float scanOn = 1.0 - smoothstep(0.40, 0.48, u_life);
  float scan = (scanCore + scanGlow + wake) * inX * scanOn;

  float beamA = clamp(outline + scan, 0.0, 1.0);
  float headA = clamp(head * 1.4, 0.0, 1.0);
  float coreMix = clamp(edgeCore * min(line, 1.0) + scanCore * inX * scanOn, 0.0, 1.0);
  vec3 col = mix(u_beam, vec3(0.9, 1.0, 1.0), coreMix * 0.55);
  col = mix(col, u_head, headA);
  float a = clamp(max(beamA, headA), 0.0, 1.0) * fade;
  gl_FragColor = vec4(col * a, a);   // premultiplied
}`

interface Effect {
  el: HTMLElement
  start: number
  duration: number
  up: boolean
}

const MAX_DPR = 1.5
const MARGIN_CSS = 16
const DURATION_MS = 1400

class LaserLayer {
  private gl: WebGLRenderingContext | null = null
  private canvas: HTMLCanvasElement | null = null
  private host: HTMLElement | null = null
  private loc: Record<string, WebGLUniformLocation | null> = {}
  private effects = new Set<Effect>()
  private raf = 0
  private resizeObs: ResizeObserver | null = null
  private dirty = false
  private beam: [number, number, number] = [0.0, 0.67, 1.0]
  private head: [number, number, number] = [0.55, 1.0, 0.9]

  attach(canvas: HTMLCanvasElement, host: HTMLElement) {
    this.canvas = canvas
    this.host = host
    const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false, depth: false })
    if (!gl) return
    const prog = link(gl, VERT, FRAG)
    if (!prog) return
    this.gl = gl
    gl.useProgram(prog)
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW)
    const aPos = gl.getAttribLocation(prog, 'a_pos')
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
    for (const n of ['u_rect', 'u_res', 'u_margin', 'u_size', 'u_life', 'u_dir', 'u_scale', 'u_beam', 'u_head']) {
      this.loc[n] = gl.getUniformLocation(prog, n)
    }
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    this.readColors()
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault()
      this.gl = null // the CSS reveal still runs without the laser
    })
    this.resizeObs = new ResizeObserver(() => this.resize())
    this.resizeObs.observe(host)
    this.resize()
  }

  detach() {
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.resizeObs?.disconnect()
    this.effects.clear()
    this.gl = null
  }

  /** Run the laser scan-in over an element. Returns a cancel function. */
  fire(el: HTMLElement, delayMs: number, up = false): () => void {
    if (!this.gl) return () => {}
    const fx: Effect = { el, start: performance.now() + delayMs, duration: DURATION_MS, up }
    this.effects.add(fx)
    if (!this.raf) this.raf = requestAnimationFrame(this.frame)
    return () => this.effects.delete(fx)
  }

  private readColors() {
    // Follow the theme's --holo / --holo-head colors (rgb(r g b) or rgb(r, g, b)).
    const css = getComputedStyle(document.documentElement)
    const parse = (v: string) => v.match(/(\d+)[,\s]+(\d+)[,\s]+(\d+)/)
    const b = parse(css.getPropertyValue('--holo'))
    if (b) this.beam = [Number(b[1]) / 255, Number(b[2]) / 255, Number(b[3]) / 255]
    const h = parse(css.getPropertyValue('--holo-head'))
    if (h) this.head = [Number(h[1]) / 255, Number(h[2]) / 255, Number(h[3]) / 255]
  }

  private resize() {
    if (!this.canvas || !this.host) return
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR)
    const r = this.host.getBoundingClientRect()
    this.canvas.width = Math.max(1, Math.round(r.width * dpr))
    this.canvas.height = Math.max(1, Math.round(r.height * dpr))
    this.gl?.viewport(0, 0, this.canvas.width, this.canvas.height)
  }

  private frame = (now: number) => {
    this.raf = 0
    const gl = this.gl
    const canvas = this.canvas
    if (!gl || !canvas || !this.host) return
    gl.clear(gl.COLOR_BUFFER_BIT)
    this.dirty = false

    const dpr = canvas.width / Math.max(1, this.host.clientWidth)
    const hostRect = this.host.getBoundingClientRect()
    gl.uniform2f(this.loc.u_res, canvas.width, canvas.height)
    gl.uniform3f(this.loc.u_beam, ...this.beam)
    gl.uniform3f(this.loc.u_head, ...this.head)

    let pending = false
    for (const fx of this.effects) {
      const t = now - fx.start
      if (t > fx.duration || !fx.el.isConnected) {
        this.effects.delete(fx)
        continue
      }
      pending = true
      if (t < 0) continue // still in its stagger delay
      const r = fx.el.getBoundingClientRect()
      if (r.right < hostRect.left || r.left > hostRect.right || r.bottom < hostRect.top || r.top > hostRect.bottom) continue
      const scale = dpr * (r.width / Math.max(1, fx.el.offsetWidth))
      const margin = MARGIN_CSS * dpr
      gl.uniform4f(
        this.loc.u_rect,
        (r.left - hostRect.left) * dpr - margin,
        (r.top - hostRect.top) * dpr - margin,
        r.width * dpr + margin * 2,
        r.height * dpr + margin * 2,
      )
      gl.uniform1f(this.loc.u_margin, margin)
      gl.uniform2f(this.loc.u_size, r.width * dpr, r.height * dpr)
      gl.uniform1f(this.loc.u_life, t / fx.duration)
      gl.uniform1f(this.loc.u_dir, fx.up ? -1 : 1)
      gl.uniform1f(this.loc.u_scale, Math.max(0.35, scale))
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      this.dirty = true
    }
    if (pending) this.raf = requestAnimationFrame(this.frame)
    else if (this.dirty) gl.clear(gl.COLOR_BUFFER_BIT)
  }
}

function link(gl: WebGLRenderingContext, vs: string, fs: string) {
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.warn('Laser shader failed to compile:', gl.getShaderInfoLog(s))
      return null
    }
    return s
  }
  const v = compile(gl.VERTEX_SHADER, vs)
  const f = compile(gl.FRAGMENT_SHADER, fs)
  if (!v || !f) return null
  const p = gl.createProgram()!
  gl.attachShader(p, v)
  gl.attachShader(p, f)
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    console.warn('Laser shader failed to link:', gl.getProgramInfoLog(p))
    return null
  }
  return p
}

export const laser = new LaserLayer()
