// Clean architectural rounded-rectangle depth gates for subspace entry/exit (zero fake particles).

const VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

varying vec2 v_uv;
uniform vec2 u_res;
uniform vec2 u_center;
uniform vec2 u_half;
uniform float u_radius;
uniform float u_progress;
uniform float u_dir;   // 1.0 = enter, -1.0 = exit

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  vec2 px = vec2(v_uv.x * u_res.x, (1.0 - v_uv.y) * u_res.y);
  vec2 p = px - u_center;
  float prog = clamp(u_progress, 0.0, 1.0);
  vec2 vanish = (u_res * 0.5 - u_center) * 0.22;

  vec3 teal = vec3(0.510, 0.831, 0.910);
  vec3 slate = vec3(0.608, 0.706, 0.925);
  vec3 ice = vec3(0.894, 0.961, 0.984);

  vec3 color = vec3(0.0);
  float alpha = 0.0;

  // 5 staggered architectural rounded-rectangle gates aligned to the source/target card.
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    float delay = fi * 0.068;
    float span = 0.68;
    float lt = clamp((prog - delay) / span, 0.0, 1.0);
    if (lt <= 0.0 || lt >= 1.0) continue;

    float ease = u_dir > 0.0 ? pow(lt, 1.55) : (1.0 - pow(1.0 - lt, 2.2));
    float z = u_dir > 0.0
      ? mix(1.0, 0.12, ease)
      : mix(0.14, 1.0, ease);
    float scale = 1.0 / z;

    vec2 shift = vanish * (1.0 - z);
    vec2 lp = p - shift;
    vec2 b = u_half * scale;
    float r = min(min(b.x, b.y), u_radius * scale);
    float d = sdRoundedBox(lp, b, r);

    float sw = mix(1.15, 2.75, 1.0 - z);
    float chroma = mix(0.6, 2.4, 1.0 - z);

    float core = exp(-pow(d / sw, 2.0));
    float rim = exp(-pow((d - chroma) / (sw * 1.4), 2.0));
    float outer = exp(-pow((d + chroma * 0.8) / (sw * 1.5), 2.0));

    float corner = smoothstep(0.66, 0.96, min(abs(lp.x) / max(b.x, 1.0), abs(lp.y) / max(b.y, 1.0)));
    float gleam = core * (1.0 + corner * 0.55);

    float env = smoothstep(0.0, 0.10, lt) * (1.0 - smoothstep(0.72, 1.0, lt));
    float weight = env * mix(0.92, 0.42, fi / 4.0);

    color += ice * gleam * weight * 0.78;
    color += teal * rim * weight * 0.62;
    color += slate * outer * weight * 0.46;
    alpha += (gleam * 0.54 + rim * 0.28 + outer * 0.20) * weight;
  }

  // Quiet anchor card perimeter lock flash at launch (enter) or snap-back (exit).
  float anchorDist = sdRoundedBox(p, u_half, u_radius);
  float lockEnv = u_dir > 0.0
    ? (1.0 - smoothstep(0.0, 0.24, prog)) * 0.65
    : smoothstep(0.68, 0.88, prog) * (1.0 - smoothstep(0.88, 1.0, prog)) * 0.75;
  if (lockEnv > 0.001) {
    float lockRim = exp(-pow(anchorDist / 1.8, 2.0)) * lockEnv;
    color += ice * lockRim * 0.68 + teal * lockRim * 0.42;
    alpha += lockRim * 0.55;
  }

  float finalAlpha = clamp(alpha, 0.0, 0.84);
  gl_FragColor = vec4(color * finalAlpha, finalAlpha);
}
`

function compileShader(gl, type, src) {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, src)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

function createProgram(gl) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG)
  if (!vs || !fs) return null
  const prog = gl.createProgram()
  if (!prog) return null
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog)
    return null
  }
  const buf = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buf)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const pos = gl.getAttribLocation(prog, 'a_pos')
  gl.enableVertexAttribArray(pos)
  gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0)
  return {
    prog,
    buf,
    uRes: gl.getUniformLocation(prog, 'u_res'),
    uCenter: gl.getUniformLocation(prog, 'u_center'),
    uHalf: gl.getUniformLocation(prog, 'u_half'),
    uRadius: gl.getUniformLocation(prog, 'u_radius'),
    uProgress: gl.getUniformLocation(prog, 'u_progress'),
    uDir: gl.getUniformLocation(prog, 'u_dir'),
  }
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

function resolveBox(cssW, cssH, ox, oy, rect) {
  if (rect && Number.isFinite(rect.cx) && Number.isFinite(rect.cy) &&
      Number.isFinite(rect.halfW) && Number.isFinite(rect.halfH)) {
    const halfW = Math.max(24, rect.halfW)
    const halfH = Math.max(18, rect.halfH)
    const radius = Math.min(halfW, halfH, Math.max(4, rect.radius ?? 11))
    return { cx: rect.cx, cy: rect.cy, halfW, halfH, radius }
  }
  const halfW = Math.min(200, Math.max(48, cssW * 0.16))
  const halfH = Math.min(120, Math.max(36, cssH * 0.12))
  return { cx: cssW * ox, cy: cssH * oy, halfW, halfH, radius: 11 }
}

function strokeRoundedBox(ctx, cx, cy, halfW, halfH, radius, style, lineWidth) {
  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(cx - halfW, cy - halfH, halfW * 2, halfH * 2, radius)
  } else {
    ctx.rect(cx - halfW, cy - halfH, halfW * 2, halfH * 2)
  }
  ctx.strokeStyle = style
  ctx.lineWidth = lineWidth
  ctx.stroke()
}

function paintFallback2D(ctx, cssW, cssH, dpr, box, progress, isEnter) {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, cssW * dpr, cssH * dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'

  const vanishX = (cssW * 0.5 - box.cx) * 0.22
  const vanishY = (cssH * 0.5 - box.cy) * 0.22

  for (let i = 0; i < 5; i++) {
    const delay = i * 0.068
    const span = 0.68
    const lt = Math.max(0, Math.min(1, (progress - delay) / span))
    if (lt <= 0 || lt >= 1) continue
    const ease = isEnter ? Math.pow(lt, 1.55) : (1 - Math.pow(1 - lt, 2.2))
    const z = isEnter
      ? (1 - (1 - 0.12) * ease)
      : (0.14 + (1 - 0.14) * ease)
    const scale = 1 / z
    const shiftX = vanishX * (1 - z)
    const shiftY = vanishY * (1 - z)
    const bW = box.halfW * scale
    const bH = box.halfH * scale
    const r = Math.min(bW, bH, box.radius * scale)
    const env = smoothstep(0, 0.10, lt) * (1 - smoothstep(0.72, 1, lt))
    const w = env * (1 - (i / 4) * 0.54)
    const sw = 1.15 + (1 - z) * 1.6
    strokeRoundedBox(ctx, box.cx + shiftX, box.cy + shiftY, bW + 1, bH + 1, r + 1, `rgba(130,212,232,${(0.45 * w).toFixed(3)})`, sw * 1.2)
    strokeRoundedBox(ctx, box.cx + shiftX, box.cy + shiftY, bW, bH, r, `rgba(228,245,251,${(0.72 * w).toFixed(3)})`, sw)
  }

  ctx.restore()
}

const activePortals = new WeakMap()

export function playSpacePortal(container, { direction = 'enter', originX = 0.5, originY = 0.5, rect = null, duration = 420 } = {}) {
  if (!container || !['enter', 'exit'].includes(direction)) return () => {}
  if (document.documentElement.dataset.motion === 'reduced' || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return () => {}
  }

  activePortals.get(container)?.()

  const canvas = document.createElement('canvas')
  canvas.className = 'space-portal-canvas'
  canvas.setAttribute('aria-hidden', 'true')
  container.appendChild(canvas)

  const bounds = container.getBoundingClientRect()
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const cssW = Math.max(1, bounds.width || container.clientWidth || 1)
  const cssH = Math.max(1, bounds.height || container.clientHeight || 1)
  canvas.width = Math.round(cssW * dpr)
  canvas.height = Math.round(cssH * dpr)

  const isEnter = direction === 'enter'
  const ox = Math.min(0.95, Math.max(0.05, originX))
  const oy = Math.min(0.95, Math.max(0.05, originY))
  const box = resolveBox(cssW, cssH, ox, oy, rect)

  let gl = null
  let shader = null
  try {
    gl = canvas.getContext('webgl', { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true })
    if (gl) {
      shader = createProgram(gl)
      if (!shader) gl = null
    }
  } catch { gl = null }

  const ctx2d = !gl ? canvas.getContext('2d') : null
  if (!gl && !ctx2d) {
    canvas.remove()
    return () => {}
  }

  let raf = 0
  let disposed = false
  const start = performance.now()

  const cleanup = () => {
    if (disposed) return
    disposed = true
    if (activePortals.get(container) === cleanup) activePortals.delete(container)
    if (raf) cancelAnimationFrame(raf)
    if (gl && shader) {
      gl.deleteBuffer(shader.buf)
      gl.deleteProgram(shader.prog)
    }
    canvas.width = 1
    canvas.height = 1
    canvas.remove()
  }
  activePortals.set(container, cleanup)

  const frame = now => {
    if (disposed) return
    const progress = Math.min(1, (now - start) / duration)
    if (gl && shader) {
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.useProgram(shader.prog)
      gl.uniform2f(shader.uRes, cssW, cssH)
      gl.uniform2f(shader.uCenter, box.cx, box.cy)
      gl.uniform2f(shader.uHalf, box.halfW, box.halfH)
      gl.uniform1f(shader.uRadius, box.radius)
      gl.uniform1f(shader.uProgress, progress)
      gl.uniform1f(shader.uDir, isEnter ? 1 : -1)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    } else if (ctx2d) {
      paintFallback2D(ctx2d, cssW, cssH, dpr, box, progress, isEnter)
    }

    if (progress < 1) {
      raf = requestAnimationFrame(frame)
    } else {
      cleanup()
    }
  }

  raf = requestAnimationFrame(frame)
  return cleanup
}
