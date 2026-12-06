// Shared pointer response for messages and canvas nodes.
export const sinkDepth = 6.2

const unit = value => Math.min(1, Math.max(0, value))

export function bubbleSurfacePoint(u, v) {
  u = unit(u)
  v = unit(v)
  const nx = u * 2 - 1, ny = v * 2 - 1
  return { u, v, nx, ny, targetRx: -ny * 4.2, targetRy: nx * 4.8, foilAngle: 118 + nx * 36 - ny * 22 }
}

// One homogeneous transform around the card center, in CSS matrix3d order.
// Recesses and waves can deform the rim before entering this same plane.
export function bubbleSurfaceMatrix(width, height, pose) {
  const { z = 0, rx = 0, ry = 0 } = pose ?? {}
  if (!z && !rx && !ry) return null
  const perspective = Math.max(640, (width + height) * .55)
  const xAngle = rx * Math.PI / 180, yAngle = ry * Math.PI / 180
  const sinX = Math.sin(xAngle), sinY = Math.sin(yAngle), cosX = Math.cos(xAngle), cosY = Math.cos(yAngle)
  return [
    cosY, sinY * sinX, 0, sinY * cosX / perspective,
    0, cosX, 0, -sinX / perspective,
    0, 0, 1, 0,
    0, z * .55, 0, 1 + z * 3.2 / perspective,
  ]
}

export function projectBubbleSurface(width, height, pose) {
  const matrix = bubbleSurfaceMatrix(width, height, pose)
  if (!matrix) return null
  const cx = width / 2, cy = height / 2
  const [xx, yx, , wx, xy, yy, , wy, , , , , tx, ty, , w0] = matrix
  return ({ x, y }) => {
    const u = x - cx, v = y - cy
    const scale = 1 / (u * wx + v * wy + w0)
    return { x: cx + (u * xx + v * xy + tx) * scale, y: cy + (u * yx + v * yy + ty) * scale }
  }
}

export function transformBubbleCanvas(ctx, width, height, pose) {
  const matrix = bubbleSurfaceMatrix(width, height, pose)
  if (!matrix) return
  // Canvas 2D uses the tangent plane at the card's center. This keeps its
  // lightweight text aligned when the interactive DOM view is unavailable.
  const [xx, yx, , wx, xy, yy, , wy, , , , , tx, ty, , w0] = matrix
  const x = tx / w0, y = ty / w0
  ctx.translate(width / 2, height / 2)
  ctx.transform((xx - x * wx) / w0, (yx - y * wx) / w0, (xy - x * wy) / w0, (yy - y * wy) / w0, x, y)
  ctx.translate(-width / 2, -height / 2)
}

export function startBubbleContact(state, point) {
  state.released = false
  state.unloading = false
  state.rippleR = 20
  state.rippleA = .10
  state.vz += 4
  state.vrx -= point.ny * 2
  state.vry += point.nx * 2.2
}

export function releaseBubbleContact(state, { nx, ny }, released) {
  state.released = true
  if (released) {
    const slosh = 2.4 + 3.8 * (state.z / sinkDepth)
    state.vrx += slosh * (.70 + .30 * nx)
    state.vry += slosh * (.62 - .32 * ny)
  }
}

export function advanceBubbleSurface(state, held, hovered, dt, now) {
  const hoverTargetRx = hovered?.targetRx ?? 0, hoverTargetRy = hovered?.targetRy ?? 0
  const hoverFollow = 1 - Math.exp(-dt * (hovered ? 24 : 9.5))
  state.hrx += (hoverTargetRx - state.hrx) * hoverFollow
  state.hry += (hoverTargetRy - state.hry) * hoverFollow

  const holdTime = held ? Math.max(0, (now - held.start) / 1000) : 0
  const load = !held ? 0 : holdTime >= .7 ? 1 : 1 - .38 * Math.exp(-holdTime / .13)
  const targetZ = sinkDepth * load
  const targetWrx = -(held?.ny ?? 0) * 3.4 * load
  const targetWry = (held?.nx ?? 0) * 4.2 * load
  const waterActive = held || state.released || Math.abs(state.z) > .001 || Math.abs(state.wrx) > .001 ||
    Math.abs(state.wry) > .001 || Math.abs(state.vz) > .01 || Math.abs(state.vrx) > .01 || Math.abs(state.vry) > .01
  if (waterActive) {
    const coupling = state.released ? 14 : 0
    const dampingZ = state.released ? 5.2 : state.unloading ? 32 : 20
    const dampingX = state.released ? 2.6 : state.unloading ? 32 : 20
    const dampingY = state.released ? 2.9 : state.unloading ? 32 : 19
    const h = dt / 2
    for (let i = 0; i < 2; i++) {
      const dx = state.wrx - targetWrx, dy = state.wry - targetWry
      state.vz += (-118 * (state.z - targetZ) - dampingZ * state.vz) * h
      state.vrx += (-136 * dx - dampingX * state.vrx - coupling * dy) * h
      state.vry += (-116 * dy - dampingY * state.vry - coupling * dx) * h
      state.z += state.vz * h
      state.wrx += state.vrx * h
      state.wry += state.vry * h
    }
  }

  if (held || state.rippleA > 0) {
    const depth = unit(state.z / sinkDepth)
    state.rippleR = held ? 26 + depth * 56 : state.rippleR + dt * 135
    state.rippleA = held ? .18 + depth * .40 : Math.max(0, state.rippleA - dt * 1.15)
  }
  const waterSettled = (held ? holdTime >= .7 : state.rippleA === 0)
    && Math.abs(state.z - targetZ) < .015 && Math.abs(state.vz) < .10
    && Math.abs(state.wrx - targetWrx) < .018 && Math.abs(state.vrx) < .15
    && Math.abs(state.wry - targetWry) < .018 && Math.abs(state.vry) < .15
  if (waterSettled && !held) {
    state.released = false
    state.z = 0; state.vz = 0
    state.wrx = 0; state.vrx = 0
    state.wry = 0; state.vry = 0
  }
  const hoverSettled = Math.abs(state.hrx - hoverTargetRx) < .018 && Math.abs(state.hry - hoverTargetRy) < .018
  const moving = !waterSettled || !hoverSettled
  return {
    moving,
    z: moving ? state.z : targetZ,
    rx: moving ? state.hrx + state.wrx : hoverTargetRx + targetWrx,
    ry: moving ? state.hry + state.wry : hoverTargetRy + targetWry,
  }
}
