const COMPOSER_TRAIL_NODES = 4;
const COMPOSER_PULSE_COUNT = 7;
const COMPOSER_RESIZE_PULSE = COMPOSER_PULSE_COUNT - 1;
const COMPOSER_PULSE_DURATION = 1.05;

const composerFragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

// CSS pixels, centered on the card. Keep the uniforms within WebGL 1's 16-vector minimum.
uniform vec4 u_box;   // half size, corner radius, focus
uniform vec4 u_view;  // framebuffer-to-CSS scale, card center in canvas space
uniform vec4 u_state; // phase, light theme, pulse activity, trail activity
uniform vec4 u_prism; // pointer position, accumulated flow phase, strength
uniform vec4 u_trail[${COMPOSER_TRAIL_NODES}]; // swept rim point and tangent
uniform vec4 u_energy;
uniform vec4 u_pulses[${COMPOSER_PULSE_COUNT}]; // horizontal fraction, px above bottom, age, signed strength

float roundedBox(vec2 p, out vec2 normal) {
  vec2 q = abs(p) - u_box.xy + u_box.z;
  vec2 corner = max(q, 0.0);
  float cornerLength = length(corner);
  float blend = smoothstep(-5.0, 5.0, q.x - q.y);
  vec2 axis = vec2(blend, 1.0 - blend);
  // Blend across the join too, where the radial normal has no unique limit.
  vec2 direction = mix(axis, corner / max(0.001, cornerLength), smoothstep(0.0, 5.0, cornerLength));
  normal = normalize(direction) * (2.0 * step(vec2(0.0), p) - 1.0);
  return cornerLength + min(max(q.x, q.y), 0.0) - u_box.z;
}

float trailDensity(vec2 p, vec4 node, float energy, float order) {
  vec2 delta = p - node.xy;
  vec2 tangent = node.zw;
  vec2 profile = vec2(dot(delta, tangent) / (77.0 + 28.0 * order),
    dot(delta, vec2(-tangent.y, tangent.x)) / 15.0);
  float falloff = 1.0 / (1.0 + dot(profile, profile));
  return energy * falloff * falloff;
}

void main() {
  vec2 p = gl_FragCoord.xy * u_view.xy - u_view.zw;
  vec2 normal;
  float d = roundedBox(p, normal);
  if (d > 12.0) {
    gl_FragColor = vec4(0.0);
    return;
  }

  float antialias = min(0.9, 0.54 * max(u_view.x, u_view.y));
  float rim = 1.0 - smoothstep(0.91 - antialias, 0.91 + antialias, abs(d + 0.91));
  float focus = u_box.w;
  vec3 rimBase = mix(vec3(0.40, 0.57, 0.78), vec3(0.12, 0.20, 0.34), u_state.y);
  float rimBaseAlpha = mix(0.13, 0.10, u_state.y);
  if (u_state.z == 0.0 && u_state.w == 0.0 && focus == 0.0 && u_prism.w == 0.0) {
    gl_FragColor = vec4(rimBase, 1.0) * (rim * rimBaseAlpha);
    return;
  }

  vec2 edge = p - normal * d;
  vec2 tangent = vec2(-normal.y, normal.x);
  float depth = max(0.0, -d);
  float waveHeight = 0.0;
  if (u_state.z > 0.0) {
    vec2 wavePoint = mix(edge, p, smoothstep(0.0, 18.0, depth));
    for (int i = 0; i < ${COMPOSER_PULSE_COUNT}; ++i) {
      vec4 pulse = u_pulses[i];
      if (pulse.w == 0.0) continue;
      bool slow = pulse.w < 0.0;
      vec2 origin = vec2((pulse.x * 2.0 - 1.0) * u_box.x, pulse.y - u_box.y);
      float reach = u_box.x + abs(origin.x);
      float progress = clamp(pulse.z / ${COMPOSER_PULSE_DURATION}, 0.0, 1.0);
      float radius = progress * (reach + 82.0);
      float signedBand = length(wavePoint - origin) - radius;
      float k = mix(0.072, 0.026, progress) * (slow ? 0.64 : 1.0);
      float width = mix(40.0, 128.0, progress) * (slow ? 1.45 : 1.0);
      float scaledBand = signedBand / width;
      float envelope = exp(-scaledBand * scaledBand);
      float fade = smoothstep(0.0, slow ? 0.14 : 0.085, pulse.z)
        * (1.0 - smoothstep(0.62, ${COMPOSER_PULSE_DURATION}, pulse.z));
      float packet = cos(signedBand * k) * envelope * fade * min(1.0, abs(pulse.w));
      waveHeight += packet;
    }
    waveHeight /= 1.0 + abs(waveHeight);
  }
  float waveCrest = max(0.0, waveHeight);
  float waveTrough = max(0.0, -waveHeight);

  float phase = u_state.x + u_prism.z + 0.78 * waveHeight;
  // Four coupled waves stretch and tilt together across the glass.
  float along = p.x * 0.013;
  float bend = sin(along - phase + p.y * 0.018);
  float fold = cos(along * 0.64 + phase * 0.75 + bend * 0.87);
  float sweep = sin(along * 0.78 + p.y * 0.031 - phase * 0.50 + fold * 1.18);
  float silk = sin(p.y * 0.044 + p.x * 0.003
    + 0.84 * bend + 0.42 * fold + phase * 0.25 + 0.38 * waveHeight);

  float trail = 0.0;
  if (u_state.w > 0.0) {
    vec2 warpedEdge = edge + tangent * (9.0 * bend + 5.0 * fold);
    for (int i = 0; i < ${COMPOSER_TRAIL_NODES}; ++i) {
      trail += trailDensity(warpedEdge, u_trail[i], u_energy[i], float(i) / 3.0);
    }
    trail = (1.0 - exp(-1.95 * trail)) * mix(0.92, 1.0, 0.5 + 0.5 * sweep);
  }

  vec3 cyan = vec3(108.0, 232.0, 255.0) / 255.0;
  vec3 blue = vec3(125.0, 211.0, 252.0) / 255.0;
  vec3 violet = vec3(167.0, 139.0, 250.0) / 255.0;
  vec3 magenta = vec3(240.0, 171.0, 252.0) / 255.0;
  vec3 ice = vec3(245.0, 250.0, 255.0) / 255.0;
  float dispersion = 0.5 + 0.28 * sweep + 0.22 * fold + 0.12 * waveHeight;
  vec3 spectrum = mix(cyan, blue, smoothstep(0.15, 0.50, dispersion));
  spectrum = mix(spectrum, violet, smoothstep(0.46, 0.84, dispersion));
  spectrum = mix(spectrum, magenta, 0.28 * smoothstep(0.78, 0.99, dispersion));
  spectrum = mix(spectrum, cyan, 0.24 * waveCrest);

  float lobe = smoothstep(-0.66, 0.94, sweep * 0.74 + silk * 0.26);
  float aurora = max(focus * (0.12 + 0.73 * lobe), u_prism.w * (0.09 + 0.59 * lobe));
  float activity = 1.0 - (1.0 - aurora) * (1.0 - trail) * (1.0 - 0.25 * waveCrest);
  float crest = smoothstep(0.27, 0.80, activity);
  float rimAlpha = rim * min(1.0, mix(rimBaseAlpha, 0.98, activity) + 0.30 * crest);
  vec3 rimColor = mix(rimBase, spectrum, smoothstep(0.0, 0.31, activity));
  rimColor = mix(rimColor, mix(ice, vec3(1.0), crest), crest);

  float halo = exp(-max(0.0, d) * 0.23) * (1.0 - smoothstep(6.5, 12.0, d)) * smoothstep(-1.4, 0.1, d);
  float centerFade = 1.0 - smoothstep(u_box.y * 0.72, u_box.y, depth);
  float guided = trail * exp(-depth * 0.052) * centerFade;
  float ribbon = max(focus * 0.85, u_prism.w) * smoothstep(-0.55, 0.96, silk);
  float inside = smoothstep(4.5, 11.5, depth) * (1.0 - 0.23 * u_state.y);
  float troughShade = 1.0 - 0.24 * waveTrough;
  float innerAlpha = inside * min(0.18, (0.075 * guided + 0.16 * ribbon) * troughShade + 0.055 * waveCrest);
  float haloAlpha = activity * halo * 0.34;
  vec3 haloColor = mix(spectrum, ice, 0.52 * crest + 0.12 * waveCrest);
  vec3 innerColor = mix(vec3(0.12, 0.25, 0.43), spectrum, 0.36 + 0.12 * waveCrest);
  vec4 glow = vec4(haloColor * haloAlpha + innerColor * innerAlpha, haloAlpha + innerAlpha);
  if (inside > 0.0) {
    // Shift the reflected contour in the mirror plane, below the stationary surface rim.
    vec2 pDeep = p * 1.19 - u_prism.xy * vec2(10.0, 5.5) + vec2(bend, fold) * 3.2;
    pDeep += vec2(fold, -bend) * (5.0 * waveHeight);
    vec2 deepNormal;
    float deepDistance = roundedBox(pDeep, deepNormal);
    // Recess the reflection on short cards where scaling gives little vertical separation.
    float reflectedBand = 1.0 - smoothstep(0.0, 5.2, abs(deepDistance + 6.0));
    float mirrorAlpha = inside * mix(1.0, 0.55, u_state.y) * 0.095 * reflectedBand
      * max(0.55 * focus, activity) * mix(0.56, 1.0, lobe) * troughShade;
    vec3 mirrorColor = mix(vec3(0.15, 0.29, 0.52), vec3(0.33, 0.62, 0.73), lobe);

    // Sharpen existing tilted crests in the flat plane, with no edge-normal lighting.
    float glint = max(0.0, silk);
    glint *= glint;
    glint *= glint;
    glint *= glint;
    float glintEnvelope = 0.62 + 0.38 * smoothstep(-0.65, 0.85, 0.72 * sweep + 0.28 * fold);
    float glintAlpha = inside * mix(1.0, 0.65, u_state.y)
      * 0.078 * glint * glintEnvelope * max(activity, 0.62 * focus) * troughShade;
    vec4 mirror = vec4(mirrorColor * mirrorAlpha, mirrorAlpha);
    vec4 sheen = vec4(ice * glintAlpha, glintAlpha);
    glow = sheen + (1.0 - glintAlpha) * (mirror + (1.0 - mirrorAlpha) * glow);
    glow *= 0.24 / max(0.24, glow.a);
  }
  gl_FragColor = vec4(rimColor * rimAlpha, rimAlpha) + (1.0 - rimAlpha) * glow;
}
`;

function prepareFullscreenProgram(gl, fragmentSource) {
  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const message = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(message || "Shader compilation failed.");
    }
    return shader;
  }

  const vertex = compile(gl.VERTEX_SHADER, `
    attribute vec2 a_position;
    void main() {
      gl_Position = vec4(a_position, 0.0, 1.0);
    }
  `);
  let fragment;
  let program;
  try {
    fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
    program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const message = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(message || "Shader linking failed.");
    }
  } finally {
    gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
  }

  const vertices = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.useProgram(program);
  const position = gl.getAttribLocation(program, "a_position");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  return program;
}

function createComposerPipeline(gl) {
  const program = prepareFullscreenProgram(gl, composerFragment);
  return {
    box: gl.getUniformLocation(program, "u_box"),
    view: gl.getUniformLocation(program, "u_view"),
    state: gl.getUniformLocation(program, "u_state"),
    prism: gl.getUniformLocation(program, "u_prism"),
    trail: gl.getUniformLocation(program, "u_trail[0]"),
    energy: gl.getUniformLocation(program, "u_energy"),
    pulses: gl.getUniformLocation(program, "u_pulses[0]"),
    viewportLimit: gl.getParameter(gl.MAX_VIEWPORT_DIMS),
  };
}

export function attachComposerFluid(card, { panelCovered, onPanelReveal }) {
  const canvas = card.querySelector(".composer-fluid");
  const gl = canvas.getContext("webgl", { alpha: true, antialias: false, depth: false, stencil: false });
  if (!gl) return;

  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const listeners = new AbortController();
  const signal = listeners.signal;
  const head = { x: 0, y: 0, vx: 0, vy: 0, energy: 0 };
  const trail = [head, ...Array.from({ length: COMPOSER_TRAIL_NODES - 1 },
    () => ({ x: 0, y: 0, energy: 0, age: 0 }))];
  const trailUniform = new Float32Array(COMPOSER_TRAIL_NODES * 4);
  const energies = new Float32Array(COMPOSER_TRAIL_NODES);
  const pulses = new Float32Array(COMPOSER_PULSE_COUNT * 4);
  const resizePulse = COMPOSER_RESIZE_PULSE * 4;

  let pipeline;
  let frame = 0;
  let previousFrame;
  let activeUntil = 0;
  let sizeDirty = true;
  let drawable = false;
  let box;
  let radius;
  let resolution;
  let time = 0;
  const pointerReach = 23;
  let pointerTarget;
  let pulseIndex = 0;
  let footerHeight;
  let focusTarget = Number(card.matches(":focus-within"));
  let focus = focusTarget;
  let prismX = 0;
  let prismY = 0;
  let flowOffset = 0;
  let hover = 0;
  let trailDistance = 0;
  let trailIndex = 1;

  function queueFrame() {
    if (!frame && !document.hidden && !panelCovered() && !signal.aborted && !gl.isContextLost()) {
      frame = requestAnimationFrame(render);
    }
  }

  function resize() {
    box = card.getBoundingClientRect();
    const view = canvas.getBoundingClientRect();
    if (!box.width || !box.height || !view.width || !view.height) return false;
    const scale = Math.min(1, window.devicePixelRatio || 1,
      pipeline.viewportLimit[0] / view.width, pipeline.viewportLimit[1] / view.height);
    const width = Math.max(1, Math.floor(view.width * scale));
    const height = Math.max(1, Math.floor(view.height * scale));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const bufferWidth = gl.drawingBufferWidth;
    const bufferHeight = gl.drawingBufferHeight;
    if (!bufferWidth || !bufferHeight) return false;

    const scaleX = view.width / bufferWidth;
    const scaleY = view.height / bufferHeight;
    radius = Math.min(Number.parseFloat(getComputedStyle(card).borderTopLeftRadius), box.width / 2, box.height / 2);
    gl.viewport(0, 0, bufferWidth, bufferHeight);
    gl.uniform4f(pipeline.view, scaleX, scaleY, box.left - view.left + box.width * 0.5,
      view.bottom - box.bottom + box.height * 0.5);
    return true;
  }

  function pointerDistance(x, y) {
    const outsideX = Math.max(0, box.left - x, x - box.right);
    const outsideY = Math.max(0, box.top - y, y - box.bottom);
    return Math.hypot(outsideX, outsideY);
  }

  function advance(dt, targetX, targetY, pointerEnergy) {
    const previousX = head.x;
    const previousY = head.y;
    if (pointerEnergy > 0) {
      // Critical damping keeps both position and velocity continuous when the target jumps.
      const response = 18;
      const decay = Math.exp(-response * dt);
      const dx = head.x - targetX;
      const dy = head.y - targetY;
      const stepX = (head.vx + response * dx) * dt;
      const stepY = (head.vy + response * dy) * dt;
      head.x = targetX + (dx + stepX) * decay;
      head.y = targetY + (dy + stepY) * decay;
      head.vx = (head.vx - response * stepX) * decay;
      head.vy = (head.vy - response * stepY) * decay;
      head.energy += (pointerEnergy - head.energy) * (1 - decay);
    } else {
      const decay = Math.exp(-7 * dt);
      const travel = (1 - decay) / 7;
      head.x += head.vx * travel;
      head.y += head.vy * travel;
      head.vx *= decay;
      head.vy *= decay;
      head.energy *= Math.exp(-3.1 * dt);
    }

    const travel = Math.hypot(head.x - previousX, head.y - previousY);
    flowOffset = (flowOffset + 0.008 * travel) % (8 * Math.PI);
    const fade = Math.exp(-5.2 * dt);
    for (let i = 1; i < trail.length; i++) {
      trail[i].energy *= fade;
      trail[i].age += dt;
    }
    if (pointerEnergy > 0) {
      trailDistance += travel;
      const imprint = trail[trailIndex];
      if (trailDistance >= 34 && travel > 26 * dt && imprint.energy < 0.02) {
        imprint.x = previousX;
        imprint.y = previousY;
        imprint.energy = 0.62 * head.energy;
        imprint.age = 0;
        trailIndex = trailIndex + 1 < trail.length ? trailIndex + 1 : 1;
        trailDistance = 0;
      }
    } else {
      trailDistance = 0;
    }
  }

  // Project each node onto the rounded rim once per frame, in CSS pixels.
  function packTrailNode(node, index) {
    const qx = Math.abs(node.x) - box.width * 0.5 + radius;
    const qy = Math.abs(node.y) - box.height * 0.5 + radius;
    const cornerX = Math.max(0, qx);
    const cornerY = Math.max(0, qy);
    const corner = Math.hypot(cornerX, cornerY);
    // Match the shader's smoothstep and radial blend at the rounded-corner join.
    const axisT = Math.max(0, Math.min(1, (qx - qy + 5) / 10));
    const blend = axisT * axisT * (3 - 2 * axisT);
    const cornerT = Math.min(1, corner / 5);
    const radial = cornerT * cornerT * (3 - 2 * cornerT);
    const radialScale = radial / Math.max(0.001, corner);
    const dx = (1 - radial) * blend + radialScale * cornerX;
    const dy = (1 - radial) * (1 - blend) + radialScale * cornerY;
    const length = Math.hypot(dx, dy);
    const nx = (Math.sign(node.x) || 1) * dx / length;
    const ny = (Math.sign(node.y) || 1) * dy / length;
    const distance = corner + Math.min(Math.max(qx, qy), 0) - radius;
    const offset = index * 4;
    trailUniform[offset] = node.x - nx * distance;
    trailUniform[offset + 1] = node.y - ny * distance;
    trailUniform[offset + 2] = -ny;
    trailUniform[offset + 3] = nx;
  }

  function render(now) {
    frame = 0;
    if (document.hidden || panelCovered() || gl.isContextLost()) return;
    let animating = false;
    try {
      if (!pipeline) pipeline = createComposerPipeline(gl);
      if (sizeDirty) {
        watchResolution();
        canvas.hidden = false;
        drawable = resize();
        sizeDirty = false;
      }
      if (drawable) {
        const lastFrame = previousFrame ?? now;
        previousFrame = Math.max(now, previousFrame ?? now);
        const dt = motion.matches ? 0 : Math.min(0.04, (previousFrame - lastFrame) / 1000);
        time = (time + dt * 0.86) % (8 * Math.PI);
        const pointerEnergy = pointerTarget
          ? Math.max(0, 1 - pointerDistance(pointerTarget.x, pointerTarget.y) / pointerReach)
          : 0;
        const targetX = pointerTarget ? pointerTarget.x - box.left - box.width * 0.5 : 0;
        const targetY = pointerTarget ? box.bottom - pointerTarget.y - box.height * 0.5 : 0;
        const steps = Math.ceil(dt * 120);
        for (let i = 0; i < steps; i++) advance(dt / steps, targetX, targetY, pointerEnergy);
        const blend = motion.matches ? 1 : 1 - Math.exp(-8 * dt);
        focus += (focusTarget - focus) * blend;
        if (Math.abs(focusTarget - focus) < 0.002) focus = focusTarget;
        hover += (pointerEnergy - hover) * blend;
        if (Math.abs(pointerEnergy - hover) < 0.002) hover = pointerEnergy;
        const px = hover * Math.max(-1, Math.min(1, 2 * head.x / box.width));
        const py = hover * Math.max(-1, Math.min(1, 2 * head.y / box.height));
        prismX += (px - prismX) * blend;
        prismY += (py - prismY) * blend;
        let activeEnergy = 0;
        for (let i = 0; i < trail.length; i++) {
          const node = trail[i];
          const energy = node.energy * (i === 0 ? 1 : Math.min(1, node.age / 0.06));
          if (energy > 0.002) packTrailNode(trail[i], i);
          energies[i] = energy;
          activeEnergy = Math.max(activeEnergy, energy);
        }
        let pulseActive = false;
        for (let i = 2; i < pulses.length; i += 4) {
          if (pulses[i + 1] === 0) continue;
          pulses[i] += dt * (pulses[i + 1] < 0 ? 0.60 : 1);
          if (pulses[i] >= COMPOSER_PULSE_DURATION) pulses[i + 1] = 0;
          else pulseActive = true;
        }

        gl.uniform4f(pipeline.state, time, document.documentElement.dataset.theme === "light" ? 1 : 0,
          pulseActive ? 1 : 0, activeEnergy > 0.002 ? 1 : 0);
        gl.uniform4f(pipeline.box, box.width * 0.5, box.height * 0.5, radius, focus);
        gl.uniform4f(pipeline.prism, prismX, prismY, flowOffset, hover);
        if (activeEnergy > 0.002) {
          gl.uniform4fv(pipeline.trail, trailUniform);
          gl.uniform4fv(pipeline.energy, energies);
        }
        if (pulseActive) gl.uniform4fv(pipeline.pulses, pulses);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        animating = now < activeUntil || focus !== focusTarget || hover !== pointerEnergy
          || (!pointerTarget && activeEnergy > 0.002) || pulseActive;
        if (!gl.isContextLost() && !card.hasAttribute("data-fluid")) card.setAttribute("data-fluid", "");
      }
    } catch (error) {
      listeners.abort();
      observer.disconnect();
      themeObserver.disconnect();
      showStaticBorder();
      console.warn("Composer fluid could not render.", error);
      return;
    }
    if (animating && !motion.matches) queueFrame();
    else previousFrame = undefined;
  }

  function scheduleResize() {
    sizeDirty = true;
    queueFrame();
  }

  function watchResolution() {
    const query = `(resolution: ${window.devicePixelRatio || 1}dppx)`;
    if (resolution?.media === query) return;
    resolution?.removeEventListener("change", scheduleResize);
    resolution = window.matchMedia(query);
    resolution.addEventListener("change", scheduleResize, { signal });
  }

  function resetInteraction() {
    cancelAnimationFrame(frame);
    frame = 0;
    previousFrame = undefined;
    pointerTarget = undefined;
    focusTarget = Number(card.matches(":focus-within"));
    focus = focusTarget;
    prismX = prismY = hover = 0;
    trailDistance = 0;
    trailIndex = 1;
    head.vx = head.vy = 0;
    for (const node of trail) {
      node.x = 0;
      node.y = 0;
      node.energy = 0;
    }
    pulses.fill(0);
    queueFrame();
  }

  function showStaticBorder() {
    canvas.hidden = true;
    card.removeAttribute("data-fluid");
  }

  function releasePointer() {
    if (!pointerTarget) return;
    pointerTarget = undefined;
    queueFrame();
  }

  const observer = new ResizeObserver(() => {
    const height = card.parentElement.getBoundingClientRect().height;
    if (footerHeight !== undefined && height !== footerHeight && !motion.matches && !pulses[resizePulse + 3]) {
      pulses.set([0.5, Math.max(0, (box?.height ?? card.clientHeight) - 6), 0, -0.58], resizePulse);
    }
    footerHeight = height;
    // Redraw the canvas at its new size before the animated layout is painted.
    sizeDirty = true;
    if (frame) cancelAnimationFrame(frame);
    render(performance.now());
  });
  observer.observe(card);
  observer.observe(card.parentElement);
  const themeObserver = new MutationObserver(queueFrame);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  window.addEventListener("pointermove", (event) => {
    if (document.hidden || panelCovered() || motion.matches || !event.isPrimary || event.pointerType === "touch" || gl.isContextLost()) return;
    if (sizeDirty || !drawable) return;
    const { clientX, clientY } = event;
    if (pointerDistance(clientX, clientY) >= pointerReach) {
      releasePointer();
      return;
    }
    activeUntil = performance.now() + 1000;
    pointerTarget = { x: clientX, y: clientY };
    queueFrame();
  }, { capture: true, passive: true, signal });
  window.addEventListener("pointerout", (event) => {
    if (!event.relatedTarget) releasePointer();
  }, { passive: true, signal });
  window.addEventListener("pointercancel", releasePointer, { passive: true, signal });
  window.addEventListener("blur", releasePointer, { signal });
  window.addEventListener("resize", scheduleResize, { signal });
  window.addEventListener("scroll", scheduleResize, { passive: true, signal });
  card.addEventListener("focusin", () => {
    focusTarget = 1;
    queueFrame();
  }, { signal });
  card.addEventListener("focusout", (event) => {
    focusTarget = Number(card.contains(event.relatedTarget));
    queueFrame();
  }, { signal });
  document.addEventListener("visibilitychange", resetInteraction, { signal });
  onPanelReveal(resetInteraction, { signal });
  motion.addEventListener("change", resetInteraction, { signal });
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    pipeline = undefined;
    showStaticBorder();
    resetInteraction();
  }, { signal });
  canvas.addEventListener("webglcontextrestored", scheduleResize, { signal });

  queueFrame();

  function pulse(x, y, strength) {
    if (document.hidden || motion.matches || signal.aborted) return;
    const last = ((pulseIndex + COMPOSER_RESIZE_PULSE - 1) % COMPOSER_RESIZE_PULSE) * 4;
    if (pulses[last + 3] > 0 && pulses[last + 2] < 0.09
      && Math.abs(x - pulses[last]) < 0.002 && Math.abs(y - pulses[last + 1]) < 0.35) {
      pulses[last + 3] = Math.max(pulses[last + 3], strength);
    } else {
      pulses.set([x, y, 0, strength], pulseIndex * 4);
      pulseIndex = (pulseIndex + 1) % COMPOSER_RESIZE_PULSE;
    }
    queueFrame();
  }
  pulse.disconnect = () => {
    listeners.abort();
    cancelAnimationFrame(frame);
    observer.disconnect();
    themeObserver.disconnect();
    // The canvas belongs to this mount. Losing its context releases its program and VBO.
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  return pulse;
}

function traceRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, rad);
    return;
  }
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

const FLUID_PERIM_STEPS = 128; // power of two for repeating the rim texture in WebGL 1
const CAUSTIC_REFERENCE_WIDTH = 474;
const CAUSTIC_REFERENCE_HEIGHT = 356;
const CAUSTIC_SOFT_DEPTH = 288;
const CAUSTIC_SOFT_FRACTION = 0.68;
const CAUSTIC_SIDE_DEPTH = 35;
const CAUSTIC_RAY_STEP = 2;
const CAUSTIC_RAY_MARGIN = 18;
const CAUSTIC_FILTER_MARGIN = 2;
const CAUSTIC_POOL_DEPTH = 124;
const AIR_TO_WATER = 1 / 1.333;
// Horizontal components of the two downward unit directions in air.
const CAUSTIC_LIGHTS = [[0.40, -0.15], [-0.26, 0.34]];
const CAUSTIC_RIPPLES = [
  // Wave vector, amplitude in reference pixels and initial phase.
  [ 0.063,  0.029, 1.60, 0.79],
  [-0.041,  0.082, 1.25, 4.31],
  [ 0.019, -0.099, 1.10, 1.34],
  [-0.091, -0.052, 1.00, 2.67],
  [ 0.083, -0.106, 0.60, 5.72],
  [-0.137,  0.048, 0.42, 3.11],
  [ 0.125,  0.087, 0.40, 4.94],
];
const DOT_LAYERS = [
  { move: 0.50, page: 0.25, scale: 0.72, alpha: 0.24 },
  { move: 0.68, page: 0.50, scale: 0.82, alpha: 0.38 },
  { move: 0.84, page: 0.75, scale: 0.92, alpha: 0.58 },
  { move: 1.00, page: 1.00, scale: 1.00, alpha: 1.00 },
];

// The discussion and canvas share the field, depth layers and ripple profile.
export function sampleDotField(gx, gy, now, smoothX, smoothY, magnetStrength, ripples) {
  const t=now*.001, magRadius=128, magRadius2=magRadius*magRadius;
  let staticOx = 0;
  let staticOy = 0;
  let magPull = 0;
  let rippleBoost = 0;
  let tintMix = 0;

  const breath = 0.5 + 0.5 * Math.sin(t * 0.85 + gx * 0.018 + gy * 0.014);

  if (magnetStrength > 0.01) {
    const dx = smoothX - gx;
    const dy = smoothY - gy;
    const d2 = dx * dx + dy * dy;
    if (d2 < magRadius2) {
      const d = Math.sqrt(d2) || 0.001;
      const norm = 1 - d / magRadius;
      const pull = norm * norm * magnetStrength;
      staticOx += dx * pull * 0.11;
      staticOy += dy * pull * 0.11;
      magPull = pull;
      tintMix += pull * 0.28;
    }
  }

  for (const rip of ripples) {
    const s = rip.strength ?? 1;
    const life = rip.life ?? 1.38;
    const age = (now - rip.birth) / 1000;
    const front = 4 + age * (165 + 32 * s);
    const relX = gx - rip.x;
    const relY = gy - rip.y;
    const bx = rip.hw - rip.cr;
    const by = rip.hh - rip.cr;
    const qx = Math.abs(relX) - bx;
    const qy = Math.abs(relY) - by;
    const px = Math.max(qx, 0);
    const py = Math.max(qy, 0);
    const outDist = Math.hypot(px, py) + Math.min(Math.max(qx, qy), 0) - rip.cr;
    const delta = outDist - front;
    if (outDist > -8 && Math.abs(delta) < 62) {
      const env = Math.exp(-(delta * delta) / (2 * 22 * 22)) * Math.max(0, 1 - age / life) * s;
      const wave = Math.cos(delta * 0.115) * env;
      const push = wave * 3.1;
      let nx = 0;
      let ny = 0;
      if (px > 0 || py > 0) {
        const len = Math.hypot(px, py) || 1;
        nx = (relX >= 0 ? 1 : -1) * (px / len);
        ny = (relY >= 0 ? 1 : -1) * (py / len);
      } else if (qx > qy) {
        nx = relX >= 0 ? 1 : -1;
      } else {
        ny = relY >= 0 ? 1 : -1;
      }
      staticOx += nx * push;
      staticOy += ny * push;
      rippleBoost = Math.max(rippleBoost, env * 0.82);
      tintMix += (rip.hue === "user" ? -env : env) * 0.6;
    }
  }
  return {staticOx, staticOy, magPull, rippleBoost, tintMix, breath};
}

export function paintFieldDot(ctx, gx, gy, vpX, vpY, field, radialFade, dark=true, fluid={}) {
  const {staticOx, staticOy, magPull, rippleBoost, tintMix, breath}=field;
  const {fluidOx=0,fluidOy=0,planktonWake=0,planktonPulse=0,troughShade=0,depthGain=.020}=fluid;
  const radius = (1.42 + breath * 0.14) * (0.86 + radialFade * 0.14) + magPull * 2.75 + rippleBoost * 1.45;
  const baseAlpha = (dark ? 0.095 + breath * 0.02 : 0.08 + breath * 0.018) * radialFade;
  const restFront = Math.min(dark ? 0.34 : 0.26, baseAlpha + magPull * 0.16 + rippleBoost * 0.19);
  const recessedFront = Math.min(dark ? 0.38 : 0.28, restFront + planktonPulse * 0.09);
  const activeFront = Math.min(
    dark ? 0.76 : 0.56,
    restFront + planktonWake * (dark ? 0.14 : 0.09) + planktonPulse * (dark ? 0.46 : 0.30)
  ) * (1 - 0.23 * troughShade);
  const dotFrontR = radius + planktonWake * 0.16 + planktonPulse * 0.48;

  const lit = Math.min(1, magPull * 0.4 + rippleBoost * 0.65);
  let baseR = dark ? 176 + lit * 30 : 36;
  let baseG = dark ? 194 + lit * 24 : 78;
  let baseB = dark ? 238 : 138;
  if (tintMix < -0.18) {
    baseR = dark ? 152 : 64;
    baseG = dark ? 180 : 102;
    baseB = dark ? 250 : 212;
  } else if (tintMix > 0.22 && dark) {
    baseR = 168 + lit * 34;
    baseG = 208 + lit * 26;
    baseB = 248;
  }
  const rgb = `${Math.round(baseR)}, ${Math.round(baseG)}, ${Math.round(baseB)}`;

  let frontRgb = rgb;
  const bioShift = Math.min(1, planktonWake * 0.35 + planktonPulse * 0.85);
  if (bioShift > 0.005) {
    const targetR = dark ? 228 : 16;
    const targetG = dark ? 250 : 132;
    const targetB = dark ? 255 : 218;
    frontRgb = `${Math.round(baseR + (targetR - baseR) * bioShift)}, ${Math.round(baseG + (targetG - baseG) * bioShift)}, ${Math.round(baseB + (targetB - baseB) * bioShift)}`;
  }

  for (let li = 0; li < DOT_LAYERS.length; li++) {
    const layer = DOT_LAYERS[li];
    const depth = 1 - layer.page;
    const persp = 1 - depth * depthGain;
    const fluidMove = layer.move * layer.move;
    const lx = vpX + (gx - vpX) * persp + staticOx * layer.move + fluidOx * fluidMove;
    const ly = vpY + (gy - vpY) * persp + depth * 1.45 + staticOy * layer.move + fluidOy * fluidMove;
    const isFront = li === DOT_LAYERS.length - 1;
    const la = (isFront ? activeFront : recessedFront) * layer.alpha;
    const lr = isFront ? dotFrontR : radius * layer.scale;
    if (la > 0.004) {
      ctx.fillStyle = `rgba(${isFront ? frontRgb : rgb}, ${la.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(lx, ly, lr, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function gridHash(col, row, seed) {
  let h = (Math.imul(col | 0, 374761393) + Math.imul(row | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Tight Gaussian bioluminescent plankton micro-halo sprite (strictly <= 4.6px half-width, zero polka-dot enlargement)
function createPlanktonHaloSprite(dark) {
  const size = 24;
  const c = typeof document !== "undefined" ? document.createElement?.("canvas") : null;
  const g = c?.getContext?.("2d");
  if (!g?.createImageData || !g?.putImageData) return null;
  c.width = size;
  c.height = size;
  const img = g.createImageData(size, size);
  const data = img.data;
  const half = size * 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5 - half) / half;
      const ny = (y + 0.5 - half) / half;
      const r = Math.hypot(nx, ny);
      const idx = (y * size + x) * 4;
      if (r >= 1) {
        data[idx + 3] = 0;
        continue;
      }
      const lum = Math.exp(-r * r * 6.4) * (1 - smoothstep(0.66, 1.0, r));
      data[idx] = dark ? 122 : 24;
      data[idx + 1] = dark ? 224 : 118;
      data[idx + 2] = dark ? 255 : 206;
      data[idx + 3] = Math.round(lum * 255);
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

const causticFragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec4 u_res;   // cssW, cssH, fbW, fbH
uniform vec4 u_meta;  // workEnergy, ray map depth, wakeClock, lightTheme
uniform sampler2D u_floorLight; // projected light in R/A, diffuse profiles in G/B

void main() {
  vec2 uv = gl_FragCoord.xy / max(u_res.zw, vec2(1.0));
  const float referenceHeight = ${CAUSTIC_REFERENCE_HEIGHT}.0;
  const float referenceWidth = ${CAUSTIC_REFERENCE_WIDTH}.0;
  // Use one scale in both axes so changing the panel aspect does not flatten the light.
  float panelHeight = u_res.y * (referenceWidth / max(1.0, u_res.x));
  float floorDistance = uv.y * panelHeight;
  float sideDistance = min(uv.x, 1.0 - uv.x) * referenceWidth;
  float sideScatter = 1.0 - smoothstep(0.0, 108.0, sideDistance);
  float softDepth = min(${CAUSTIC_SOFT_DEPTH}.0 + ${CAUSTIC_SIDE_DEPTH}.0 * sideScatter, panelHeight * (${CAUSTIC_SOFT_FRACTION} + 0.05 * sideScatter));
  float softFalloff = 1.0 - smoothstep(0.0, softDepth, floorDistance);
  float across = uv.x * 2.0 - 1.0;
  float wakeDelay = floorDistance / referenceHeight * 0.44 + across * across * 0.15;
  float reveal = smoothstep(wakeDelay, wakeDelay + 0.32, u_meta.z);
  float light = u_meta.x * reveal * (1.0 - 0.18 * across * across);
  float poolLight = light * softFalloff;
  if (poolLight < 0.001) {
    gl_FragColor = vec4(0.0);
    return;
  }

  vec4 floorLight = texture2D(u_floorLight, vec2(uv.x, floorDistance / u_meta.y));
  float first = floorLight.g * 1.35;
  float second = floorLight.b * 1.35;
  float pattern = mix(first, second, 0.45);
  vec2 flux = floorLight.ra / max(vec2(0.01), 1.0 - floorLight.ra);
  float irradiance = flux.x + flux.y;
  float focusedLight = irradiance / (1.0 + 0.88 * irradiance);
  float focus = smoothstep(0.12, 0.69, focusedLight);
  float fineDepth = min(252.0, panelHeight * 0.63);
  float brightFalloff = pow(1.0 - smoothstep(0.0, fineDepth, floorDistance), 0.82);

  float lightTheme = u_meta.w;
  float washAlpha = poolLight * (mix(0.18, 0.21, lightTheme) + 0.023 * sideScatter);
  float glowAlpha = poolLight * pattern * (mix(0.20, 0.21, lightTheme) + 0.023 * sideScatter);
  float coreAlpha = light * brightFalloff * focusedLight
    * (1.0 - 0.13 * sideScatter) * mix(0.66, 0.56, lightTheme);

  // Nearby folds tint the scattered light; the strongest focus approaches white.
  float scatterHue = smoothstep(-0.34, 0.34, first - second);
  float washHue = 0.36 * softFalloff + 0.34 * scatterHue + 0.067 * sideScatter;
  vec3 washDark = mix(vec3(0.045, 0.28, 0.54), vec3(0.032, 0.46, 0.61), washHue);
  vec3 washLight = mix(vec3(0.25, 0.47, 0.77), vec3(0.13, 0.63, 0.70), washHue);
  vec3 glowDark = mix(vec3(0.18, 0.50, 0.88), vec3(0.10, 0.77, 0.78), scatterHue);
  vec3 glowLight = mix(vec3(0.34, 0.52, 0.84), vec3(0.18, 0.69, 0.72), scatterHue);
  float tint = flux.y / max(0.001, irradiance);
  vec3 coreDark = mix(mix(vec3(0.44, 0.89, 0.93), vec3(0.54, 0.76, 0.99), tint), vec3(0.90, 0.98, 1.0), focus);
  vec3 coreLight = mix(mix(vec3(0.58, 0.88, 0.89), vec3(0.73, 0.85, 0.99), tint), vec3(0.98, 1.0, 0.99), focus);
  vec3 washColor = mix(washDark, washLight, lightTheme);
  vec3 glowColor = mix(glowDark, glowLight, lightTheme);
  vec3 coreColor = mix(coreDark, coreLight, lightTheme);
  vec4 diffuse = vec4(washColor * washAlpha + glowColor * glowAlpha, washAlpha + glowAlpha);
  gl_FragColor = vec4(coreColor * coreAlpha, coreAlpha) + diffuse * (1.0 - coreAlpha);
}
`;

function createCausticPipeline(gl) {
  const program = prepareFullscreenProgram(gl, causticFragment);
  const texture = gl.createTexture();
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.uniform1i(gl.getUniformLocation(program, "u_floorLight"), 0);
  return {
    program,
    texture,
    map: null,
    res: gl.getUniformLocation(program, "u_res"),
    meta: gl.getUniformLocation(program, "u_meta"),
    viewportLimit: gl.getParameter(gl.MAX_VIEWPORT_DIMS),
  };
}

function sampleCausticProfile(x, y, phase, out) {
  let px = x * 6.5;
  let py = y * 6.5;
  let diffuse = 0;
  let focus = 0;
  let strand = 0;
  for (let layer = 0; layer < 3; layer++) {
    const qx = px + 0.72 * Math.sin(py * 1.25 + phase * (0.90 + layer * 0.25));
    const qy = py + 0.72 * Math.cos(px * 1.15 - phase * (0.80 + layer * 0.22));
    const angleA = qx * 1.35 + qy * 0.85 + phase * 0.55;
    const angleB = qy * 1.40 - qx * 0.75 - phase * 0.45;
    const interference = Math.abs(Math.sin(angleA) + Math.cos(angleB));
    const ridge = Math.max(0, 1 - interference * 0.55);
    const soft = ridge ** 4.5;
    const broad = smoothstep(0.28, 0.94, ridge) / (1 + 1.35 * layer * layer);
    diffuse += 0.65 * soft + 0.35 * broad;
    focus += soft * soft * ridge;
    // Factor the interference to resolve each fold through its intersections.
    const along = Math.abs(Math.sin(0.5 * (angleA + angleB) + Math.PI / 4));
    const across = Math.abs(Math.cos(0.5 * (angleA - angleB) - Math.PI / 4));
    const distance = Math.min(along, across);
    const center = 1 - smoothstep(0.014, 0.13, distance);
    const shoulder = 1 - smoothstep(0.052, 0.205, distance);
    const line = (0.82 * center + 0.18 * shoulder) / (1 + 0.88 * layer ** 3);
    strand = Math.max(strand, line);
    px = px * 1.38 + 1.7;
    py = py * 1.38 - 2.1;
  }
  out.diffuse = Math.min(diffuse * 0.52, 1.35);
  out.irradiance = strand * (0.30 + 0.38 * smoothstep(0.18, 0.98, focus * 0.52));
}

function createCausticLightMap(rows) {
  const cols = Math.ceil(CAUSTIC_REFERENCE_WIDTH / CAUSTIC_RAY_STEP);
  const stepX = CAUSTIC_REFERENCE_WIDTH / cols;
  const rayCols = cols + 2 * CAUSTIC_RAY_MARGIN;
  const rayRows = rows + 2 * CAUSTIC_RAY_MARGIN;
  const lights = CAUSTIC_LIGHTS.map(([x, y], i) => {
    const planar = x * x + y * y;
    const flatTravel = CAUSTIC_POOL_DEPTH * AIR_TO_WATER / Math.sqrt(1 - AIR_TO_WATER ** 2 * planar);
    return {
      x, y, z: -Math.sqrt(1 - planar),
      flatX: x * flatTravel, flatY: y * flatTravel,
      channel: i * 3,
      incident: new Float32Array(rayCols * rayRows),
    };
  });
  const pixels = new Uint8Array(cols * rows * 4);
  const [firstLight, secondLight] = lights;
  const first = { diffuse: 0, irradiance: 0 };
  const second = { diffuse: 0, irradiance: 0 };

  // Calibrate the incident light from the original still before tracing any rays.
  for (let row = 0; row < rayRows; row++) {
    const y = row - CAUSTIC_RAY_MARGIN;
    const ny = 1 - (y + 0.5) * CAUSTIC_RAY_STEP / CAUSTIC_REFERENCE_HEIGHT;
    for (let col = 0; col < rayCols; col++) {
      const x = col - CAUSTIC_RAY_MARGIN;
      const nx = (x + 0.5) * stepX / CAUSTIC_REFERENCE_HEIGHT;
      sampleCausticProfile(nx, ny, 2.19, first);
      sampleCausticProfile(nx * 1.45 + 0.31, ny * 1.45 - 0.19, -2.75, second);
      const ray = row * rayCols + col;
      firstLight.incident[ray] = first.irradiance * 0.58;
      secondLight.incident[ray] = second.irradiance * 0.52;
      if (x >= 0 && x < cols && y >= 0 && y < rows) {
        const i = (y * cols + x) * 4;
        pixels[i + 1] = Math.round(first.diffuse * 255 / 1.35);
        pixels[i + 2] = Math.round(second.diffuse * 255 / 1.35);
      }
    }
  }
  const waves = CAUSTIC_RIPPLES.map(([kx, ky, amplitude, phase]) => {
    const sine = new Float32Array(rayCols * rayRows);
    const cosine = new Float32Array(sine.length);
    for (let row = 0; row < rayRows; row++) {
      const rowPhase = (row + 0.5 - CAUSTIC_RAY_MARGIN) * CAUSTIC_RAY_STEP * ky + phase;
      for (let col = 0; col < rayCols; col++) {
        const angle = (col + 0.5 - CAUSTIC_RAY_MARGIN) * stepX * kx + rowPhase;
        const i = row * rayCols + col;
        sine[i] = Math.sin(angle);
        cosine[i] = Math.cos(angle);
      }
    }
    const frequency = 1.62 * Math.sqrt(Math.hypot(kx, ky) / 0.10);
    return { sine, cosine, kx, ky, x: -kx * amplitude, y: -ky * amplitude, frequency, sinWeight: 0, cosWeight: 0 };
  });
  return {
    rows, cols, stepX, rayCols, rayRows, waves, lights, pixels,
    hits: new Float32Array((cols + 2 * CAUSTIC_FILTER_MARGIN) * (rows + 2 * CAUSTIC_FILTER_MARGIN)),
  };
}

const edgeFluidFragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec4 u_res;   // cssW, cssH, fbW, fbH
uniform vec4 u_meta;  // workEnergy, time, fade, lightTheme
uniform sampler2D u_flow; // clockwise and counterclockwise energy in R and G

vec2 sampleRimFlow(float turn) {
  float center = turn + 0.5 / ${FLUID_PERIM_STEPS}.0;
  vec2 e0 = texture2D(u_flow, vec2(center - 0.0110, 0.5)).rg;
  vec2 e1 = texture2D(u_flow, vec2(center - 0.0055, 0.5)).rg;
  vec2 e2 = texture2D(u_flow, vec2(center,          0.5)).rg;
  vec2 e3 = texture2D(u_flow, vec2(center + 0.0055, 0.5)).rg;
  vec2 e4 = texture2D(u_flow, vec2(center + 0.0110, 0.5)).rg;
  return (e0 * 0.12 + e1 * 0.22 + e2 * 0.32 + e3 * 0.22 + e4 * 0.12) * 1.65;
}

void main() {
  vec2 uv = gl_FragCoord.xy / max(u_res.zw, vec2(1.0));
  vec2 css = vec2(uv.x * u_res.x, (1.0 - uv.y) * u_res.y);
  float W = max(u_res.x, 1.0);
  float H = max(u_res.y, 1.0);
  vec2 halfSize = vec2(W, H) * 0.5;
  vec2 p = css - halfSize;
  float cr = min(16.0, min(W, H) * 0.12);
  vec2 inset = halfSize - abs(p);
  vec2 q = vec2(cr) - inset;
  float sdf = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cr;
  float dEdge = max(0.0, -sdf);
  if (dEdge > 26.0) {
    gl_FragColor = vec4(0.0);
    return;
  }

  // The perimeter starts at the top center. The corner coordinates follow the rounded bevel.
  float fromCorner = mix(-inset.x, inset.y, smoothstep(-cr, cr, inset.y - inset.x));
  float distance = p.y < 0.0 ? halfSize.x + fromCorner : halfSize.x + H - fromCorner;
  float turn = (p.x < 0.0 ? -distance : distance) / (2.0 * (W + H));
  vec2 currents = sampleRimFlow(turn);
  float total = currents.x + currents.y;
  float flow = total / (1.0 + 0.27 * total);
  float overlap = min(currents.x, currents.y);
  float meeting = overlap / (0.38 + overlap);
  float direction = (currents.x - currents.y) / (0.32 + total);
  float work = u_meta.x;
  float t = u_meta.y;
  float fade = u_meta.z;
  float dark = 1.0 - u_meta.w;
  float along = 6.2831853 * turn;

  float ambient = work * 0.032 * (0.63 + 0.37 * sin(t * 1.15 + 2.0 * along));
  float energy = clamp(flow + ambient, 0.0, 1.45);
  float phase = t * 0.72;
  float bend = sin(4.0 * along - phase + 0.7 * direction + dEdge * 0.042);
  float fold = cos(3.0 * along + phase * 0.75 + bend * 0.87);
  float sweep = sin(5.0 * along + dEdge * 0.055 - phase * 0.50 + fold * 1.18);
  float silk = sin(dEdge * 0.115 + 2.0 * along + 0.84 * bend + 0.42 * fold + phase * 0.25 + 0.45 * flow);

  vec3 cyan = vec3(108.0, 232.0, 255.0) / 255.0;
  vec3 blue = vec3(125.0, 211.0, 252.0) / 255.0;
  vec3 violet = vec3(167.0, 139.0, 250.0) / 255.0;
  vec3 magenta = vec3(240.0, 171.0, 252.0) / 255.0;
  vec3 ice = vec3(245.0, 250.0, 255.0) / 255.0;

  float dispersion = 0.5 + 0.28 * sweep + 0.22 * fold + 0.14 * flow;
  vec3 spectrum = mix(cyan, blue, smoothstep(0.15, 0.50, dispersion));
  spectrum = mix(spectrum, violet, smoothstep(0.46, 0.84, dispersion));
  spectrum = mix(spectrum, magenta, 0.24 * smoothstep(0.78, 0.99, dispersion));
  spectrum = mix(spectrum, cyan, 0.26 * clamp(flow, 0.0, 1.0));
  spectrum = mix(spectrum, ice, 0.16 * meeting);

  float lobe = smoothstep(-0.62, 0.92, sweep * 0.74 + silk * 0.26);
  float rim = exp(-dEdge / (1.05 + 0.95 * flow)) * flow * (0.28 + 0.72 * lobe) * 0.95;
  float guided = exp(-dEdge / (3.2 + 6.2 * energy + 3.5 * meeting)) * energy
    * (0.58 + 0.42 * smoothstep(-0.55, 0.96, silk)) * (0.34 + 0.13 * meeting);
  float glint = pow(max(0.0, silk), 6.0) * exp(-dEdge / 8.5) * energy * 0.22;

  vec3 rimTint = mix(spectrum, ice, 0.55 * lobe + 0.25 * clamp(flow, 0.0, 1.0));

  if (dark > 0.5) {
    vec3 light = (rimTint * rim + spectrum * guided + ice * glint) * fade;
    vec3 outRgb = clamp(light, 0.0, 1.0);
    float luma = max(outRgb.r, max(outRgb.g, outRgb.b));
    gl_FragColor = vec4(outRgb, clamp(luma * 0.86, 0.0, 1.0));
  } else {
    float lightMag = (rim * 0.72 + guided * 0.65 + glint * 0.55) * fade;
    vec3 lightCol = mix(vec3(0.16, 0.48, 0.84), vec3(0.42, 0.44, 0.86), 0.35 * smoothstep(0.46, 0.84, dispersion));
    float alpha = clamp(lightMag * 0.72, 0.0, 0.56);
    gl_FragColor = vec4(lightCol * alpha, alpha);
  }
}
`;

function createEdgeFluidPipeline(gl) {
  const program = prepareFullscreenProgram(gl, edgeFluidFragment);
  const texture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, FLUID_PERIM_STEPS, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
    new Uint8Array(FLUID_PERIM_STEPS * 4));
  gl.uniform1i(gl.getUniformLocation(program, "u_flow"), 0);
  return {
    program,
    texture,
    res: gl.getUniformLocation(program, "u_res"),
    meta: gl.getUniformLocation(program, "u_meta"),
    viewportLimit: gl.getParameter(gl.MAX_VIEWPORT_DIMS),
  };
}

export function attachThreadField(threadShell, threadDepth, threadField, thread, { panelCovered, onPanelReveal, motionPreference }, isWorking, edgeCanvas) {
  const ctx = threadField?.getContext?.("2d");
  if (!ctx || !threadShell || typeof ResizeObserver !== "function") return { disturbFromElement() {}, poke() {}, disconnect() {} };

  const edgeGl = isWorking && edgeCanvas?.getContext?.("webgl", {
    alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true,
  });
  const causticCanvas = isWorking && typeof document !== "undefined" ? document.createElement?.("canvas") : null;
  const causticGl = causticCanvas?.getContext?.("webgl", {
    alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true,
  });
  const planktonHaloDark = createPlanktonHaloSprite(true);
  const planktonHaloLight = createPlanktonHaloSprite(false);
  const listeners = new AbortController();
  const { signal } = listeners;
  const ripples = [];
  const pendingRipples = [];

  let edgePipeline;
  let causticPipeline;
  let fieldRect;
  let width = 0;
  let height = 0;
  let dpr = 1;
  let frame;
  let lastTime;
  let wasWorking = false;
  let workEnergy = 0;
  let workClock = 0;
  let wakeClock = 0;
  let edgePainted = false;
  let pointerInside = false;
  let targetX = 0;
  let targetY = 0;
  let smoothX = 0;
  let smoothY = 0;
  let magnetStrength = 0;
  let pageAimX = 0;
  let pageAimY = 0;
  let pageShiftX = 0;
  let pageShiftY = 0;

  // Per-dot spring, bioluminescent excitation & scratch cache arrays
  let gridCols = 0;
  let gridRows = 0;
  let dotEnergy = new Float32Array(0);
  let dotOx = new Float32Array(0);
  let dotOy = new Float32Array(0);
  let dotVx = new Float32Array(0);
  let dotVy = new Float32Array(0);
  let cacheGx = new Float32Array(0);
  let cacheGy = new Float32Array(0);
  let cachePulse = new Float32Array(0);
  let cacheWake = new Float32Array(0);
  let cacheFade = new Float32Array(0);
  let maxDotState = 0;

  // The same wave grid drives the dots, floor refraction and wall impacts.
  let fCols = 0;
  let fRows = 0;
  let hCurr = null;
  let hVel = null;
  let hNext = null;
  let fluidEnergy = 0;
  const fSample = { h: 0, dhdx: 0, dhdy: 0, vel: 0 };
  const clockwiseFlow = isWorking ? new Float32Array(FLUID_PERIM_STEPS) : null;
  const counterclockwiseFlow = isWorking ? new Float32Array(FLUID_PERIM_STEPS) : null;
  const flowTmp = isWorking ? new Float32Array(FLUID_PERIM_STEPS) : null;
  const flowTexData = isWorking ? new Uint8Array(FLUID_PERIM_STEPS * 4) : null;
  let edgeEnergy = 0;
  let surgeActive = false;
  let surgeAge = 0;
  let surgeSeed = 0;
  let sinceSurge = 99;
  let bottomPool = 0;

  function isDark() {
    return document.documentElement.dataset.theme !== "light";
  }

  const covered = () => panelCovered(thread);

  function ensureDotGrid() {
    if (!width || !height) return;
    const cols = Math.max(4, Math.ceil(width / 24) + 2);
    const rows = Math.max(4, Math.ceil(height / 24) + 2);
    if (cols === gridCols && rows === gridRows) return;
    gridCols = cols;
    gridRows = rows;
    const n = cols * rows;
    dotEnergy = new Float32Array(n);
    dotOx = new Float32Array(n);
    dotOy = new Float32Array(n);
    dotVx = new Float32Array(n);
    dotVy = new Float32Array(n);
    cacheGx = new Float32Array(n);
    cacheGy = new Float32Array(n);
    cachePulse = new Float32Array(n);
    cacheWake = new Float32Array(n);
    cacheFade = new Float32Array(n);
  }

  function ensureFluidGrid() {
    if (!isWorking || !width || !height) return;
    const cols = Math.max(10, Math.min(40, Math.ceil(width / 22) + 2));
    const rows = Math.max(12, Math.min(56, Math.ceil(height / 22) + 2));
    if (cols === fCols && rows === fRows && hCurr) return;
    fCols = cols;
    fRows = rows;
    hCurr = new Float32Array(cols * rows);
    hVel = new Float32Array(cols * rows);
    hNext = new Float32Array(cols * rows);
  }

  function resetFluid() {
    hCurr?.fill(0);
    hVel?.fill(0);
    hNext?.fill(0);
    clockwiseFlow?.fill(0);
    counterclockwiseFlow?.fill(0);
    flowTexData?.fill(0);
    dotEnergy.fill(0);
    dotOx.fill(0);
    dotOy.fill(0);
    dotVx.fill(0);
    dotVy.fill(0);
    maxDotState = 0;
    fluidEnergy = 0;
    edgeEnergy = 0;
    surgeActive = false;
    surgeAge = 0;
    sinceSurge = 99;
    bottomPool = 0;
  }

  function triggerOceanSurge() {
    surgeActive = true;
    surgeAge = 0;
    sinceSurge = 0;
    surgeSeed += 1.6180339;
  }

  function sampleFluid(x, y, out) {
    const u = Math.max(0, Math.min(1, x / Math.max(1, width))) * (fCols - 1);
    const v = Math.max(0, Math.min(1, y / Math.max(1, height))) * (fRows - 1);
    const c0 = Math.floor(u);
    const r0 = Math.floor(v);
    const c1 = Math.min(fCols - 1, c0 + 1);
    const r1 = Math.min(fRows - 1, r0 + 1);
    const tx = u - c0;
    const ty = v - r0;

    const i00 = r0 * fCols + c0;
    const i10 = r0 * fCols + c1;
    const i01 = r1 * fCols + c0;
    const i11 = r1 * fCols + c1;

    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;

    out.h = hCurr[i00] * w00 + hCurr[i10] * w10 + hCurr[i01] * w01 + hCurr[i11] * w11;
    out.vel = hVel[i00] * w00 + hVel[i10] * w10 + hVel[i01] * w01 + hVel[i11] * w11;

    const cL0 = c0 > 0 ? c0 - 1 : 1;
    const cR0 = c0 < fCols - 1 ? c0 + 1 : fCols - 2;
    const cL1 = c1 > 0 ? c1 - 1 : 1;
    const cR1 = c1 < fCols - 1 ? c1 + 1 : fCols - 2;
    const dhx00 = (hCurr[r0 * fCols + cR0] - hCurr[r0 * fCols + cL0]) * 0.5;
    const dhx10 = (hCurr[r0 * fCols + cR1] - hCurr[r0 * fCols + cL1]) * 0.5;
    const dhx01 = (hCurr[r1 * fCols + cR0] - hCurr[r1 * fCols + cL0]) * 0.5;
    const dhx11 = (hCurr[r1 * fCols + cR1] - hCurr[r1 * fCols + cL1]) * 0.5;
    out.dhdx = dhx00 * w00 + dhx10 * w10 + dhx01 * w01 + dhx11 * w11;

    const rU0 = r0 > 0 ? r0 - 1 : 1;
    const rD0 = r0 < fRows - 1 ? r0 + 1 : fRows - 2;
    const rU1 = r1 > 0 ? r1 - 1 : 1;
    const rD1 = r1 < fRows - 1 ? r1 + 1 : fRows - 2;
    const dhy00 = (hCurr[rD0 * fCols + c0] - hCurr[rU0 * fCols + c0]) * 0.5;
    const dhy10 = (hCurr[rD0 * fCols + c1] - hCurr[rU0 * fCols + c1]) * 0.5;
    const dhy01 = (hCurr[rD1 * fCols + c0] - hCurr[rU1 * fCols + c0]) * 0.5;
    const dhy11 = (hCurr[rD1 * fCols + c1] - hCurr[rU1 * fCols + c1]) * 0.5;
    out.dhdy = dhy00 * w00 + dhy10 * w10 + dhy01 * w01 + dhy11 * w11;
  }

  function wallImpact(edge, inside) {
    const rising = hVel[edge] - Math.max(0, hVel[inside]) * 0.6;
    return Math.max(0, hCurr[edge] - 0.025) * Math.max(0, Math.min(1, rising * 0.16));
  }

  function stepFluid(dt, working) {
    if (!isWorking) return;
    ensureFluidGrid();
    if (!hCurr) return;

    sinceSurge += dt;
    const returnArrived = sinceSurge >= 2.80 && bottomPool > 0.08;
    if (working && workEnergy > 0.10 && !surgeActive && (returnArrived || sinceSurge >= 3.80)) {
      triggerOceanSurge();
    }

    const steps = Math.max(1, Math.ceil(dt / 0.007));
    const subDt = dt / steps;
    const cols = fCols;
    const rows = fRows;
    const speed = Math.max(270, Math.min(540, height * 0.90));
    const horizontal = (speed / Math.max(8, width / (cols - 1))) ** 2;
    const vertical = (speed / Math.max(8, height / (rows - 1))) ** 2;
    const diagonalWeight = 0.20 * Math.min(horizontal, vertical);
    const horizontalWeight = horizontal - 2 * diagonalWeight;
    const verticalWeight = vertical - 2 * diagonalWeight;
    const launchDur = 0.32;
    const maxLag = 0.42;
    const perimeterScale = FLUID_PERIM_STEPS / (2 * Math.max(1, width + height));
    const perimShift = Math.max(FLUID_PERIM_STEPS / 6, speed * 0.84 * perimeterScale) * subDt;
    const wholeShift = Math.floor(perimShift);
    const fractionalShift = perimShift - wholeShift;
    const flowDecay = Math.exp(-(working ? 0.82 : 3.4) * subDt);
    const damp = Math.exp(-(working ? 0.52 : 4.5) * subDt);
    const heightDrain = Math.exp(-(working ? 0.16 : 3.4) * subDt);
    const wallLoss = Math.exp(-1.1 * subDt);
    const launchEnergy = working ? Math.min(1, workEnergy * 1.8) : workEnergy;
    const rimGain = 16.0 * subDt * workEnergy;

    let peakField = 0;
    let peakEdge = 0;

    for (let step = 0; step < steps; step++) {
      if (surgeActive) {
        surgeAge += subDt;
        if (surgeAge > launchDur + maxLag + 0.05) {
          surgeActive = false;
        } else if (workEnergy > 0.05) {
          for (let col = 0; col < cols; col++) {
            const x = (col / (cols - 1)) * 2 - 1;
            const offset = Math.abs(x);
            const lag = maxLag * offset * (0.55 + 0.45 * offset);
            const localAge = surgeAge - lag;
            if (localAge < 0 || localAge > launchDur) continue;
            const u = localAge / launchDur;
            const swell = (0.91 + 0.13 * Math.sin(x * 3.1 + surgeSeed * 2.1)
              + 0.08 * Math.cos(x * 5.4 - surgeSeed * 1.3)) * (1.38 - 0.54 * offset * offset);
            const makerRow = rows - 2.4 - u * 2.6;
            const env = Math.sin(Math.PI * u) * swell * launchEnergy;
            for (let row = rows - 7; row < rows; row++) {
              const d = row - makerRow;
              const crest = Math.exp(-d * d * 0.78);
              const trail = d - 1.8;
              const trough = Math.exp(-trail * trail * 0.62);
              const idx = row * cols + col;
              hVel[idx] += (crest - 0.68 * trough) * env * 142.0 * subDt;
            }
          }
        }
      }

      // Mirror the neighbors at each wall so the wave reflects back into the grid.
      for (let row = 0; row < rows; row++) {
        const rUp = row > 0 ? row - 1 : 1;
        const rDn = row < rows - 1 ? row + 1 : rows - 2;
        const rowOff = row * cols;
        const upOff = rUp * cols;
        const dnOff = rDn * cols;
        const rowDamping = row === 0 || row === rows - 1 ? wallLoss : 1;

        for (let col = 0; col < cols; col++) {
          const cL = col > 0 ? col - 1 : 1;
          const cR = col < cols - 1 ? col + 1 : cols - 2;
          const idx = rowOff + col;
          const center = hCurr[idx];
          const horizontalNeighbors = hCurr[rowOff + cL] + hCurr[rowOff + cR];
          const verticalNeighbors = hCurr[upOff + col] + hCurr[dnOff + col];
          const diag = hCurr[upOff + cL] + hCurr[upOff + cR] + hCurr[dnOff + cL] + hCurr[dnOff + cR];
          const lap = horizontalWeight * (horizontalNeighbors - 2 * center)
            + verticalWeight * (verticalNeighbors - 2 * center) + diagonalWeight * (diag - 4 * center);
          const edgeDamping = rowDamping * (col === 0 || col === cols - 1 ? wallLoss : 1);
          let v = (hVel[idx] + (lap - 0.55 * center) * subDt) * damp * edgeDamping;
          let h = (center + v * subDt) * heightDrain * edgeDamping;
          if (!working && Math.abs(h) < 0.001 && Math.abs(v) < 0.01) { h = 0; v = 0; }
          if (h > 2.4) { h = 2.4; v *= 0.65; }
          else if (h < -2.0) { h = -2.0; v *= 0.65; }
          hVel[idx] = v;
          hNext[idx] = h;
          if (step === steps - 1) {
            const mag = Math.abs(h) + Math.abs(v) * 0.03;
            if (mag > peakField) peakField = mag;
          }
        }
      }

      const swap = hCurr;
      hCurr = hNext;
      hNext = swap;

      // Wall impacts launch both directions onto the same closed perimeter.
      if (clockwiseFlow && counterclockwiseFlow) {
        const midCol = (cols - 1) * 0.5;
        for (let col = 0; col < cols; col++) {
          const hit = wallImpact(col, cols + col);
          if (hit <= 0) continue;
          const offset = (col / (cols - 1) - 0.5) * width;
          const slot = (Math.round(offset * perimeterScale) + FLUID_PERIM_STEPS) % FLUID_PERIM_STEPS;
          const inject = hit * rimGain;
          if (col <= midCol) counterclockwiseFlow[slot] = Math.min(1.6, counterclockwiseFlow[slot] + inject);
          if (col >= midCol) clockwiseFlow[slot] = Math.min(1.6, clockwiseFlow[slot] + inject);
        }
        for (let row = 1; row < rows - 1; row++) {
          const rightSlot = Math.round((width * 0.5 + height * row / (rows - 1)) * perimeterScale);
          const leftSlot = (FLUID_PERIM_STEPS - rightSlot) % FLUID_PERIM_STEPS;
          const left = row * cols;
          const right = left + cols - 1;
          clockwiseFlow[rightSlot] = Math.min(1.6, clockwiseFlow[rightSlot] + wallImpact(right, right - 1) * rimGain);
          counterclockwiseFlow[leftSlot] = Math.min(1.6, counterclockwiseFlow[leftSlot] + wallImpact(left, left + 1) * rimGain);
        }

        const diffuse = 0.13;
        for (const flow of [clockwiseFlow, counterclockwiseFlow]) {
          const direction = flow === clockwiseFlow ? 1 : -1;
          const offset = direction * (wholeShift % FLUID_PERIM_STEPS);
          for (let i = 0; i < FLUID_PERIM_STEPS; i++) {
            const from = (i - offset + FLUID_PERIM_STEPS) % FLUID_PERIM_STEPS;
            const upstream = (from - direction + FLUID_PERIM_STEPS) % FLUID_PERIM_STEPS;
            flowTmp[i] = flow[from] * (1 - fractionalShift) + flow[upstream] * fractionalShift;
          }
          for (let i = 0; i < FLUID_PERIM_STEPS; i++) {
            const prev = flowTmp[(i - 1 + FLUID_PERIM_STEPS) % FLUID_PERIM_STEPS];
            const next = flowTmp[(i + 1) % FLUID_PERIM_STEPS];
            const v = (flowTmp[i] * (1 - diffuse) + (prev + next) * 0.5 * diffuse) * flowDecay;
            flow[i] = v < 0.002 ? 0 : v;
            if (step === steps - 1 && flow[i] > peakEdge) peakEdge = flow[i];
          }
        }
      }
    }

    fluidEnergy = peakField;
    edgeEnergy = peakEdge;
    const floorCenter = FLUID_PERIM_STEPS / 2;
    let rawBottom = 0;
    for (let i = floorCenter - 1; i <= floorCenter + 1; i++) {
      rawBottom += (clockwiseFlow[i] + counterclockwiseFlow[i]) * 0.30;
    }
    bottomPool += (Math.min(1.3, rawBottom) - bottomPool) * (1 - Math.exp(-dt * 12));
  }

  function resizeEffectCanvas(targetCanvas, targetGl, limit, maxDpr) {
    const scale = Math.min(maxDpr, window.devicePixelRatio || 1,
      limit[0] / Math.max(1, width), limit[1] / Math.max(1, height));
    const pw = Math.max(1, Math.round(width * scale));
    const ph = Math.max(1, Math.round(height * scale));
    if (targetCanvas.width !== pw) targetCanvas.width = pw;
    if (targetCanvas.height !== ph) targetCanvas.height = ph;
    targetGl.viewport(0, 0, targetGl.drawingBufferWidth, targetGl.drawingBufferHeight);
    return scale;
  }

  function clearEdge() {
    if (!edgePainted || !edgeGl || edgeGl.isContextLost?.()) return;
    edgeGl.clearColor(0, 0, 0, 0);
    edgeGl.clear(edgeGl.COLOR_BUFFER_BIT);
    edgePainted = false;
  }

  function drawEdges(dark, t) {
    if (!edgeGl || edgeGl.isContextLost?.() || !flowTexData) return;
    if (workEnergy <= 0.004 && edgeEnergy <= 0.008 && bottomPool <= 0.01) {
      clearEdge();
      return;
    }
    if (!edgePipeline) edgePipeline = createEdgeFluidPipeline(edgeGl);
    resizeEffectCanvas(edgeCanvas, edgeGl, edgePipeline.viewportLimit, 1.5);
    const fbW = edgeGl.drawingBufferWidth;
    const fbH = edgeGl.drawingBufferHeight;
    if (!fbW || !fbH) return;

    for (let i = 0; i < FLUID_PERIM_STEPS; i++) {
      const offset = i * 4;
      flowTexData[offset] = Math.round((clockwiseFlow[i] / 1.65) * 255);
      flowTexData[offset + 1] = Math.round((counterclockwiseFlow[i] / 1.65) * 255);
      flowTexData[offset + 3] = 255;
    }

    edgeGl.activeTexture(edgeGl.TEXTURE0);
    edgeGl.bindTexture(edgeGl.TEXTURE_2D, edgePipeline.texture);
    edgeGl.texSubImage2D(edgeGl.TEXTURE_2D, 0, 0, 0, FLUID_PERIM_STEPS, 1,
      edgeGl.RGBA, edgeGl.UNSIGNED_BYTE, flowTexData);

    const fade = Math.min(1, workEnergy * 1.15 + edgeEnergy * 0.72);
    edgeGl.uniform4f(edgePipeline.res, width, height, fbW, fbH);
    edgeGl.uniform4f(edgePipeline.meta, workEnergy, t, fade, dark ? 0 : 1);
    edgeGl.drawArrays(edgeGl.TRIANGLES, 0, 3);
    edgePainted = true;
  }

  function projectCausticLight(map) {
    const { rows, cols, stepX, rayCols, rayRows, waves, lights, hits, pixels } = map;
    const margin = CAUSTIC_FILTER_MARGIN;
    const stride = cols + margin * 2;
    const lastRow = rows + margin * 2 - 2;
    const cssScale = width / CAUSTIC_REFERENCE_WIDTH;
    const heightScale = 17;
    const slopeScaleX = heightScale * (fCols - 1) / CAUSTIC_REFERENCE_WIDTH;
    const slopeScaleY = heightScale * (fRows - 1) * cssScale / height;
    const motion = smoothstep(0, 0.42, workClock);
    const eta = AIR_TO_WATER;
    for (const light of lights) {
      hits.fill(0);
      for (const wave of waves) {
        // Each incident direction passes through a different patch of the same surface.
        const phase = wave.frequency * workClock + wave.kx * light.flatX + wave.ky * light.flatY;
        wave.sinWeight = motion * Math.cos(phase);
        wave.cosWeight = -motion * Math.sin(phase);
      }

      for (let row = 0; row < rayRows; row++) {
        const y = row - CAUSTIC_RAY_MARGIN;
        const sampleY = height - ((y + 0.5) * CAUSTIC_RAY_STEP - light.flatY) * cssScale;
        for (let col = 0; col < rayCols; col++) {
          const ray = row * rayCols + col;
          const flux = light.incident[ray];
          if (flux === 0) continue;
          const x = col - CAUSTIC_RAY_MARGIN;
          sampleFluid(((x + 0.5) * stepX - light.flatX) * cssScale, sampleY, fSample);
          let slopeX = fSample.dhdx * slopeScaleX;
          let slopeY = -fSample.dhdy * slopeScaleY;
          for (const wave of waves) {
            const slope = wave.sinWeight * wave.sine[ray] + wave.cosWeight * wave.cosine[ray];
            slopeX += wave.x * slope;
            slopeY += wave.y * slope;
          }

          // Vector Snell refraction from this light direction onto the fixed floor plane.
          const normalZ = 1 / Math.sqrt(1 + slopeX * slopeX + slopeY * slopeY);
          const alignment = (light.z - light.x * slopeX - light.y * slopeY) * normalZ;
          const normalFactor = (-eta * alignment - Math.sqrt(1 - eta * eta * (1 - alignment * alignment))) * normalZ;
          const travel = -(CAUSTIC_POOL_DEPTH + fSample.h * heightScale) / (eta * light.z + normalFactor);
          const hitX = x + margin + (travel * (eta * light.x - slopeX * normalFactor) - light.flatX) / stepX;
          const hitY = y + margin + (travel * (eta * light.y - slopeY * normalFactor) - light.flatY) / CAUSTIC_RAY_STEP;
          const left = Math.floor(hitX);
          const bottom = Math.floor(hitY);
          if (left < 0 || left >= stride - 1 || bottom < 0 || bottom > lastRow) continue;

          const dx = hitX - left;
          const dy = hitY - bottom;
          const index = bottom * stride + left;
          hits[index] += flux * (1 - dx) * (1 - dy);
          hits[index + 1] += flux * dx * (1 - dy);
          hits[index + stride] += flux * (1 - dx) * dy;
          hits[index + stride + 1] += flux * dx * dy;
        }
      }

      // Resolve the finite light footprint and keep both projections for the floor shading.
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          const i = (row + margin) * stride + col + margin;
          const near = hits[i - 1] + hits[i + 1] + hits[i - stride] + hits[i + stride];
          const focus = hits[i] * 0.84 + near * 0.04;
          pixels[(row * cols + col) * 4 + light.channel] = Math.round(255 * focus / (1 + focus));
        }
      }
    }
  }

  function drawCaustics(dark) {
    if (workEnergy <= 0.004) return;

    if (causticGl && !causticGl.isContextLost?.() && causticCanvas && hCurr && fCols > 1 && fRows > 1) {
      if (!causticPipeline) causticPipeline = createCausticPipeline(causticGl);
      const { program, texture, res, meta, viewportLimit } = causticPipeline;
      resizeEffectCanvas(causticCanvas, causticGl, viewportLimit, 1.5);
      const fbW = causticGl.drawingBufferWidth;
      const fbH = causticGl.drawingBufferHeight;
      if (fbW > 0 && fbH > 0) {
        const panelDepth = height * CAUSTIC_REFERENCE_WIDTH / width;
        const visibleDepth = Math.min(CAUSTIC_SOFT_DEPTH + CAUSTIC_SIDE_DEPTH, panelDepth * (CAUSTIC_SOFT_FRACTION + 0.05));
        const rows = Math.ceil(visibleDepth / CAUSTIC_RAY_STEP);
        const resized = causticPipeline.map?.rows !== rows;
        if (resized) causticPipeline.map = createCausticLightMap(rows);
        const map = causticPipeline.map;
        projectCausticLight(map);

        const format = causticGl.RGBA;
        causticGl.useProgram(program);
        causticGl.activeTexture(causticGl.TEXTURE0);
        causticGl.bindTexture(causticGl.TEXTURE_2D, texture);
        if (resized) {
          causticGl.texImage2D(causticGl.TEXTURE_2D, 0, format, map.cols, map.rows, 0,
            format, causticGl.UNSIGNED_BYTE, map.pixels);
        } else {
          causticGl.texSubImage2D(causticGl.TEXTURE_2D, 0, 0, 0, map.cols, map.rows,
            format, causticGl.UNSIGNED_BYTE, map.pixels);
        }

        causticGl.clearColor(0, 0, 0, 0);
        causticGl.clear(causticGl.COLOR_BUFFER_BIT);
        causticGl.uniform4f(res, width, height, fbW, fbH);
        causticGl.uniform4f(meta, workEnergy, map.rows * CAUSTIC_RAY_STEP, wakeClock, dark ? 0 : 1);
        causticGl.drawArrays(causticGl.TRIANGLES, 0, 3);
        if (ctx.drawImage) {
          ctx.drawImage(causticCanvas, 0, 0, width, height);
          return;
        }
      }
    }

    if (ctx.createLinearGradient) {
      const glowDepth = Math.min(CAUSTIC_SOFT_DEPTH * width / CAUSTIC_REFERENCE_WIDTH, height * CAUSTIC_SOFT_FRACTION);
      const glowTop = height - glowDepth;
      const grad = ctx.createLinearGradient(0, glowTop, 0, height);
      const color = dark ? "16, 94, 148" : "48, 138, 178";
      const alpha = workEnergy * (dark ? 0.23 : 0.20);
      grad.addColorStop(0, `rgba(${color}, 0)`);
      grad.addColorStop(0.5, `rgba(${color}, ${(alpha * 0.43).toFixed(3)})`);
      grad.addColorStop(1, `rgba(${color}, ${alpha.toFixed(3)})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, glowTop, width, glowDepth);
    }
  }

  function resize() {
    fieldRect = threadDepth.getBoundingClientRect?.() || threadShell.getBoundingClientRect?.();
    width = fieldRect?.width || 0;
    height = fieldRect?.height || 0;
    if (!width || !height) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (threadField.width !== pixelWidth) threadField.width = pixelWidth;
    if (threadField.height !== pixelHeight) threadField.height = pixelHeight;
    ensureDotGrid();
    ensureFluidGrid();
    poke();
  }

  function poke() {
    if (frame || signal.aborted || covered() || document.hidden || motionPreference?.matches || !width || !height) return;
    frame = requestAnimationFrame(draw);
  }

  function stopFrame() {
    if (frame) cancelAnimationFrame(frame);
    frame = lastTime = undefined;
    pendingRipples.length = 0;
    clearEdge();
  }

  function disturbFromElement(element, sender = "silverwolf", strength = 1) {
    if (covered() || motionPreference?.matches || document.hidden) return;
    pendingRipples.push({ element, sender, strength });
    if (pendingRipples.length > 4) pendingRipples.shift();
    poke();
  }

  function addRipple({ element, sender, strength }, now) {
    const target = element?.querySelector?.("p, .sticker") || element;
    const box = target?.getBoundingClientRect?.();
    const hw = box?.width ? box.width / 2 : 68;
    const hh = box?.height ? box.height / 2 : 19;
    const x = box?.width ? Math.max(20, Math.min(width - 20, box.left - fieldRect.left + hw))
      : width * (sender === "user" ? 0.72 : 0.30);
    const y = box?.height ? Math.max(20, Math.min(height - 20, box.top - fieldRect.top + hh)) : height - 130;
    const s = Math.max(0.22, Math.min(1.6, Number(strength) || 1));
    ripples.push({
      x, y,
      hw: Math.max(22, hw),
      hh: Math.max(16, hh),
      cr: Math.min(16, Math.max(10, Math.min(hw, hh) * 0.85)),
      birth: now,
      hue: sender === "user" ? "user" : "sw",
      strength: s,
      life: 0.90 + 0.50 * Math.min(1.35, s),
    });
    if (ripples.length > 4) ripples.shift();
  }

  function draw(now) {
    frame = undefined;
    if (covered() || document.hidden || motionPreference?.matches || !width || !height) {
      stopFrame();
      return;
    }
    const dt = lastTime === undefined ? 1 / 60 : Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;

    for (const ripple of pendingRipples) addRipple(ripple, now);
    pendingRipples.length = 0;

    const working = Boolean(isWorking?.());
    if (working && !wasWorking) {
      wakeClock = 0;
      sinceSurge = 99;
    }
    wasWorking = working;

    if (working) wakeClock += dt;

    if (working || workEnergy > 0 || fluidEnergy > 0.008 || edgeEnergy > 0.008 || maxDotState > 0.004) {
      const target = working ? 1 : 0;
      workEnergy += (target - workEnergy) * (1 - Math.exp(-dt / (working ? 0.24 : 0.34)));
      if (Math.abs(target - workEnergy) < 0.005) workEnergy = target;
      if (workEnergy > 0 || fluidEnergy > 0.008 || edgeEnergy > 0.008) {
        workClock += dt;
        stepFluid(dt, working);
      }
      if (!working && workEnergy === 0 && fluidEnergy <= 0.008 && edgeEnergy <= 0.008 && maxDotState <= 0.004) {
        resetFluid();
        workClock = wakeClock = 0;
      }
    }

    const damp = 1 - Math.exp(-dt * 12);
    smoothX += (targetX - smoothX) * damp;
    smoothY += (targetY - smoothY) * damp;
    const targetMag = pointerInside ? 1 : 0;
    magnetStrength += (targetMag - magnetStrength) * (1 - Math.exp(-dt * 9));
    const pageDamp = 1 - Math.exp(-dt * 7);
    pageShiftX += (pageAimX - pageShiftX) * pageDamp;
    pageShiftY += (pageAimY - pageShiftY) * pageDamp;

    const dark = isDark();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    for (let i = ripples.length - 1; i >= 0; i--) {
      if (now - ripples[i].birth > (ripples[i].life ?? 1.42) * 1000) ripples.splice(i, 1);
    }

    // Subtle expanding bubble-shaped contour rings
    for (const r of ripples) {
      const s = r.strength ?? 1;
      const life = r.life ?? 1.35;
      const age = (now - r.birth) / 1000;
      const expand = 4 + age * (165 + 32 * s);
      const fade = Math.max(0, 1 - age / life);
      const alpha = fade * fade * (dark ? 0.14 : 0.10) * s;
      if (alpha > 0.005) {
        const w = (r.hw + expand) * 2;
        const h = (r.hh + expand) * 2;
        traceRoundedRect(ctx, r.x - r.hw - expand, r.y - r.hh - expand, w, h, r.cr + expand * 0.55);
        ctx.strokeStyle = r.hue === "user"
          ? (dark ? `rgba(146, 178, 255, ${alpha.toFixed(3)})` : `rgba(74, 118, 232, ${alpha.toFixed(3)})`)
          : (dark ? `rgba(146, 224, 255, ${alpha.toFixed(3)})` : `rgba(38, 134, 196, ${alpha.toFixed(3)})`);
        ctx.lineWidth = 0.85 + 0.18 * s;
        ctx.stroke();
      }
    }

    const spacing = 24;
    const scrollTop = thread.scrollTop || 0;
    const scrollShift = (scrollTop * 0.22) % spacing;
    const worldRowBase = Math.floor((scrollTop * 0.22) / spacing);
    const deepSpacing = 72;
    const deepScrollShift = (scrollTop * 0.09) % deepSpacing;
    const magRadius = 128;
    const magRadius2 = magRadius * magRadius;
    const t = now * 0.001;
    const fluidActive = Math.max(workEnergy, Math.min(1, fluidEnergy * 1.1));
    const useFluid = fluidActive > 0.005 && Boolean(hCurr);

    // Pool-floor light is drawn beneath the dots.
    drawCaustics(dark);

    // Deep abyssal sunken plane (0.09x scroll speed): quiet resting crosshairs dimly lit beneath waves
    ctx.strokeStyle = dark ? "rgba(170, 194, 232, 0.055)" : "rgba(36, 72, 128, 0.06)";
    ctx.lineWidth = 0.75;
    const deepShiftX = pageShiftX * -2.2;
    const deepShiftY = pageShiftY * -2.2;
    ctx.beginPath();
    for (let dy = -deepScrollShift + 36; dy < height + deepSpacing; dy += deepSpacing) {
      for (let dx = 36; dx < width + deepSpacing; dx += deepSpacing) {
        const cx = dx + deepShiftX;
        const cy = dy + deepShiftY;
        ctx.moveTo(cx - 2.4, cy);
        ctx.lineTo(cx + 2.4, cy);
        ctx.moveTo(cx, cy - 2.4);
        ctx.lineTo(cx, cy + 2.4);
      }
    }
    ctx.stroke();

    if (useFluid && workEnergy > 0.02) {
      for (let dy = -deepScrollShift + 36; dy < height + deepSpacing; dy += deepSpacing) {
        for (let dx = 36; dx < width + deepSpacing; dx += deepSpacing) {
          const cx = dx + deepShiftX;
          const cy = dy + deepShiftY;
          sampleFluid(cx, cy, fSample);
          if (fSample.h <= 0.08) continue;
          const subGlow = Math.min(1, (fSample.h - 0.08) * 1.1) * workEnergy;
          const subAlpha = Math.min(0.18, 0.055 + subGlow * 0.125);
          ctx.strokeStyle = dark
            ? `rgba(132, 212, 255, ${subAlpha.toFixed(3)})`
            : `rgba(36, 98, 178, ${subAlpha.toFixed(3)})`;
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(cx - 5.5, cy);
          ctx.lineTo(cx + 5.5, cy);
          ctx.moveTo(cx, cy - 5.5);
          ctx.lineTo(cx, cy + 5.5);
          ctx.moveTo(cx + 9.5, cy - 9.5);
          ctx.lineTo(cx + 12.0, cy - 12.0);
          ctx.moveTo(cx - 9.5, cy + 9.5);
          ctx.lineTo(cx - 12.0, cy + 12.0);
          ctx.stroke();

          ctx.strokeStyle = dark
            ? `rgba(132, 212, 255, ${(subAlpha * 0.55).toFixed(3)})`
            : `rgba(36, 98, 178, ${(subAlpha * 0.55).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(cx, cy, 12, -0.65, 0.85);
          ctx.stroke();
        }
      }
    }

    // Far cosmic dust plane (0.04x scroll speed): deterministic sparse deep-space pinpoints
    if (dark) {
      const starStep = 96;
      const starShift = (scrollTop * 0.04) % starStep;
      const farX = pageShiftX * -3.6;
      const farY = pageShiftY * -3.6;
      for (let sy = -starShift; sy < height + starStep; sy += starStep) {
        for (let sx = 0; sx < width + starStep; sx += starStep) {
          const idx = Math.round((sx + 17) * 13 + (sy + starShift + 31) * 29);
          const jx = ((idx * 37) % 78) + 9;
          const jy = ((idx * 53) % 78) + 9;
          const sa = 0.08 + ((idx * 19) % 10) * 0.014;
          ctx.fillStyle = `rgba(196, 216, 250, ${sa.toFixed(3)})`;
          ctx.fillRect(sx + jx + farX, sy + jy + farY, 1.1, 1.1);
        }
      }
    }

    ensureDotGrid();
    const vpX = width * 0.5 + pageShiftX * width * 0.024;
    const vpY = height * 0.46 + pageShiftY * height * 0.024;
    const waveAttack = 1 - Math.exp(-20 * dt);
    const waveDecay = Math.exp(-(working ? 1.50 : 3.2) * dt);
    const springK = 108;
    const springDamp = 15.5;
    const trackSpring = working || workEnergy > 0 || fluidEnergy > 0.008 || maxDotState > 0.004;

    let pass2Count = 0;
    let nextMaxDotState = 0;

    // Pass 1: Original 4-layer recessed precision dot-matrix + subtle bioluminescent plankton wake/disturbance
    for (let r = 0, gy = -scrollShift + 12; gy < height + spacing; gy += spacing, r++) {
      const worldRow = worldRowBase + r;
      const travelGain = 1 + 0.60 * smoothstep(356, 730, height - gy);
      const waveResponse = fluidActive * travelGain;
      for (let c = 0, gx = 12; gx < width + spacing; gx += spacing, c++) {
        const dotField = sampleDotField(gx, gy, now, smoothX, smoothY, magnetStrength, ripples);
        const {staticOx, staticOy} = dotField;

        const rxNorm = (gx / (width || 1) - 0.5) * 2;
        const ryNorm = (gy / (height || 1) - 0.45) * 2;
        const radialFade = Math.max(0.46, 1 - (rxNorm * rxNorm * 0.28 + ryNorm * ryNorm * 0.24));

        const gi = r < gridRows && c < gridCols ? r * gridCols + c : -1;
        let fluidOx = 0;
        let fluidOy = 0;
        let planktonWake = 0;
        let planktonPulse = 0;
        let troughShade = 0;
        const depthGain = 0.020;

        if (trackSpring && gi >= 0) {
          const phaseOff = (gridHash(c, worldRow, 1) - 0.5) * 0.44;
          const freqScale = 0.96 + gridHash(c, worldRow, 2) * 0.08;

          let targetFluidOx = 0;
          let targetFluidOy = 0;
          let crestNow = 0;
          if (useFluid) {
            sampleFluid(gx, gy, fSample);
            const pushX = -fSample.dhdx * 25.0;
            const pushY = -fSample.dhdy * 23.0 - fSample.h * 6.8 - fSample.vel * 0.24;
            targetFluidOx = Math.max(-10, Math.min(10, pushX * waveResponse));
            targetFluidOy = Math.max(-16, Math.min(16, pushY * waveResponse));
            const shear = Math.hypot(fSample.dhdx, fSample.dhdy);
            const crest = Math.max(0, fSample.h) * 0.65 + shear * 1.25 + Math.abs(fSample.vel) * 0.027;
            crestNow = smoothstep(0.06, 1.12, crest * travelGain) * fluidActive;
            troughShade = smoothstep(0.06, 1.10, -fSample.h * travelGain) * fluidActive;
          }
          if (workEnergy > 0.004) {
            targetFluidOx += Math.sin(workClock * freqScale * 1.02 - gy * 0.004 + phaseOff) * 0.38 * workEnergy;
            targetFluidOy += Math.cos(workClock * freqScale * 0.90 + gx * 0.004 + phaseOff) * 0.34 * workEnergy;
          }

          const ax = (targetFluidOx - dotOx[gi]) * springK - dotVx[gi] * springDamp;
          const ay = (targetFluidOy - dotOy[gi]) * springK - dotVy[gi] * springDamp;
          dotVx[gi] += ax * dt;
          dotVy[gi] += ay * dt;
          dotOx[gi] += dotVx[gi] * dt;
          dotOy[gi] += dotVy[gi] * dt;
          if (!working && Math.abs(dotOx[gi]) < 0.02 && Math.abs(dotVx[gi]) < 0.1) { dotOx[gi] = 0; dotVx[gi] = 0; }
          if (!working && Math.abs(dotOy[gi]) < 0.02 && Math.abs(dotVy[gi]) < 0.1) { dotOy[gi] = 0; dotVy[gi] = 0; }
          fluidOx = dotOx[gi];
          fluidOy = dotOy[gi];

          const wakeDelay = (1 - Math.min(1, gy / Math.max(1, height))) * 0.50
            + Math.abs(gx / Math.max(1, width) - 0.5) * 0.20
            + gridHash(c, worldRow, 4) * 0.06;
          const wakeProgress = working ? smoothstep(wakeDelay, wakeDelay + 0.36, wakeClock) : workEnergy;
          const igniteLift = working ? Math.exp(-Math.pow((wakeClock - wakeDelay - 0.16) / 0.20, 2)) * 0.40 : 0;

          if (crestNow > dotEnergy[gi]) dotEnergy[gi] += (crestNow - dotEnergy[gi]) * waveAttack;
          else {
            dotEnergy[gi] *= waveDecay;
            if (dotEnergy[gi] < 0.002) dotEnergy[gi] = 0;
          }
          const glowEnv = dotEnergy[gi];

          const planktonTwinkle = 0.76 + 0.24 * Math.sin(
            workClock * (1.35 + gridHash(c, worldRow, 5) * 0.9) + gridHash(c, worldRow, 6) * 6.283
          );
          const sensitivity = 0.72 + 0.56 * gridHash(c, worldRow, 7);
          planktonWake = wakeProgress * workEnergy * planktonTwinkle;
          planktonPulse = Math.min(1, glowEnv * sensitivity + igniteLift * 0.65);

          const st = Math.max(Math.abs(fluidOx), Math.abs(fluidOy), glowEnv);
          if (st > nextMaxDotState) nextMaxDotState = st;
        }

        paintFieldDot(ctx, gx, gy, vpX, vpY, dotField, radialFade, dark,
          {fluidOx, fluidOy, planktonWake, planktonPulse, troughShade, depthGain});

        if ((planktonPulse > 0.05 || planktonWake > 0.18) && pass2Count < cacheGx.length) {
          const k = pass2Count++;
          cacheGx[k] = gx + staticOx + fluidOx;
          cacheGy[k] = gy + staticOy + fluidOy;
          cachePulse[k] = planktonPulse;
          cacheWake[k] = planktonWake;
          cacheFade[k] = radialFade;
        }
      }
    }

    maxDotState = nextMaxDotState;

    // Pass 2: Delicate bioluminescent plankton micro-halo & crisp disturbed spark core (front layer only)
    if (pass2Count > 0) {
      const haloSprite = dark ? planktonHaloDark : planktonHaloLight;
      const canDrawSprites = Boolean(haloSprite && ctx.drawImage);
      ctx.globalCompositeOperation = dark ? "lighter" : "source-over";

      for (let k = 0; k < pass2Count; k++) {
        const lx = cacheGx[k];
        const ly = cacheGy[k];
        const pulse = cachePulse[k];
        const wake = cacheWake[k];
        const fade = cacheFade[k];

        const haloHalf = Math.min(4.6, 2.1 + 0.85 * wake + 1.65 * pulse);
        const haloAlpha = Math.min(0.42, (0.045 * wake + 0.34 * pulse) * fade);
        if (haloAlpha > 0.01 && canDrawSprites) {
          ctx.globalAlpha = dark ? haloAlpha : haloAlpha * 0.72;
          ctx.drawImage(haloSprite, lx - haloHalf, ly - haloHalf, haloHalf * 2, haloHalf * 2);
        }

        if (pulse > 0.25) {
          const sparkAlpha = Math.min(0.65, (pulse - 0.25) * 0.85 * fade);
          if (sparkAlpha > 0.01) {
            const sparkR = 1.1 + 0.4 * Math.min(1, (pulse - 0.25) / 0.75);
            ctx.globalAlpha = 1;
            ctx.fillStyle = dark ? `rgba(220, 248, 255, ${sparkAlpha.toFixed(3)})` : `rgba(18, 128, 214, ${sparkAlpha.toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(lx, ly, sparkR, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    }

    drawEdges(dark, t);

    const active = Math.hypot(targetX - smoothX, targetY - smoothY) > 0.25
      || Math.abs(targetMag - magnetStrength) > 0.015
      || Math.abs(pageShiftX - pageAimX) + Math.abs(pageShiftY - pageAimY) > 0.005
      || ripples.length > 0
      || working
      || workEnergy > 0
      || fluidEnergy > 0.008
      || edgeEnergy > 0.008
      || maxDotState > 0.004;
    if (active) {
      poke();
    } else {
      lastTime = undefined;
    }
  }

  if (!motionPreference?.matches) threadDepth.dataset.field = "true";
  const ro = new ResizeObserver(resize);
  ro.observe(threadDepth);
  resize();

  window.addEventListener("pointermove", (event) => {
    if (covered() || !width || !height || document.hidden || motionPreference?.matches || event.pointerType === "touch") return;
    if (!pointerInside && fieldRect && (event.clientX < fieldRect.left || event.clientX > fieldRect.right
      || event.clientY < fieldRect.top || event.clientY > fieldRect.bottom)) return;
    const vw = window.innerWidth || width || 1;
    const vh = window.innerHeight || height || 1;
    pageAimX = Math.max(-1, Math.min(1, (event.clientX / vw - 0.5) * 2));
    pageAimY = Math.max(-1, Math.min(1, (event.clientY / vh - 0.5) * 2));
    if (fieldRect?.width && fieldRect.height) {
      targetX = event.clientX - fieldRect.left;
      targetY = event.clientY - fieldRect.top;
      const inside = targetX >= 0 && targetX <= fieldRect.width && targetY >= 0 && targetY <= fieldRect.height;
      if (inside && !pointerInside) {
        smoothX = targetX;
        smoothY = targetY;
      }
      pointerInside = inside;
    }
    poke();
  }, { passive: true, signal });

  window.addEventListener("pointerleave", () => {
    pointerInside = false;
    pageAimX = 0;
    pageAimY = 0;
    poke();
  }, { signal });

  thread.addEventListener("scroll", poke, { passive: true, signal });
  onPanelReveal(poke, { signal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopFrame();
    else poke();
  }, { signal });
  edgeCanvas?.addEventListener?.("webglcontextlost", (event) => {
    event.preventDefault();
    edgePipeline = undefined;
    edgePainted = false;
  }, { signal });
  edgeCanvas?.addEventListener?.("webglcontextrestored", poke, { signal });
  causticCanvas?.addEventListener?.("webglcontextlost", (event) => {
    event.preventDefault();
    causticPipeline = undefined;
  }, { signal });
  causticCanvas?.addEventListener?.("webglcontextrestored", poke, { signal });
  motionPreference?.addEventListener?.("change", () => {
    if (motionPreference.matches) {
      stopFrame();
      workEnergy = workClock = wakeClock = 0;
      wasWorking = false;
      resetFluid();
      delete threadDepth.dataset.field;
      ctx.clearRect(0, 0, threadField.width, threadField.height);
    } else {
      threadDepth.dataset.field = "true";
      poke();
    }
  }, { signal });

  return { disturbFromElement, poke, disconnect() {
    listeners.abort();
    ro.disconnect();
    stopFrame();
    resetFluid();
    threadField.width = threadField.height = 1;
    if (causticCanvas) causticCanvas.width = causticCanvas.height = 1;
  } };
}
