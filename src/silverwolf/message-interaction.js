import { advanceBubbleSurface, bubbleSurfacePoint, releaseBubbleContact, sinkDepth, startBubbleContact } from './bubble-surface.js'
// A point on the existing cubic and its outward normal, in the panel's viewBox.
function arcContact(start, end, t) {
  const mix = (a, b) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const first = [start[0] + start[2], start[1] + start[3]];
  const last = [end[0] - end[2], end[1] - end[3]];
  const middle = mix(first, last);
  const from = mix(mix(start, first), middle);
  const to = mix(middle, mix(last, end));
  const [x, y] = mix(from, to);
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  return { x, y, nx: dy / length, ny: -dx / length };
}

function bendArcKnot([x, y, dx, dy], { x: edgeX, y: edgeY, nx, ny }, depth) {
  // Stretch a broad part of the existing surface along its normal. The inner side stays anchored.
  const weight = Math.max(0, 1 + ((x - edgeX) * nx + (y - edgeY) * ny) / depth);
  const lift = 3;
  const offset = lift * weight * weight;
  // Transform the tangent with the same field so the curve bends continuously through each knot.
  const slope = 2 * lift * weight * (dx * nx + dy * ny) / depth;
  return [x + nx * offset, y + ny * offset, dx + nx * slope, dy + ny * slope];
}

function messageArcOutline(knots) {
  let path = `M ${knots[0][0]} ${knots[0][1]}`;
  for (let i = 0; i < knots.length; i++) {
    const j = (i + 1) % knots.length;
    const [x, y, dx, dy] = knots[i];
    const [endX, endY, endDx, endDy] = knots[j];
    // Reflect each handle at its knot so both segments share the same tangent.
    path += " C " + [x + dx, y + dy, endX - endDx, endY - endDy, endX, endY]
      .map(value => +value.toFixed(3)).join(" ");
  }
  return `path("${path} Z")`;
}

export function messageToolsGeometry(bubbleHeight = 0) {
  const width = 44;
  const height = Math.max(88, Math.min(116, Math.round(bubbleHeight * 0.82)));
  const center = height / 2, ry = center - 2;
  const xCap = 17.2, xOuter = 39.2, xInnerEnd = 6.8, xInnerMid = 9;
  const rx = xOuter - xCap;
  const sinA = 0.669, cosA = 0.743;
  const shoulderOffset = ry * sinA;
  const shoulderX = xCap + rx * cosA;
  const knots = [
    [xCap, 2, rx * 0.30, 0],
    [shoulderX, center - shoulderOffset, rx * sinA * 0.285, ry * cosA * 0.285],
    [xOuter, center, 0, ry * 0.285],
    [shoulderX, center + shoulderOffset, -rx * sinA * 0.285, ry * cosA * 0.285],
    [xCap, height - 2, -rx * 0.30, 0],
    [xInnerEnd, center + shoulderOffset, 0, -ry * 0.22],
    [xInnerMid, center, 0, -ry * 0.26],
    [xInnerEnd, center - shoulderOffset, 0, -ry * 0.22],
  ];
  const top = arcContact(knots[0], knots[1], 2 / 3);
  const contacts = [top, { x: xOuter, y: center, nx: 1, ny: 0 },
    { ...top, y: height - top.y, ny: -top.ny }];
  const actions = contacts.map((edge, index) => {
    const depth = (edge.x - xCap) * edge.nx + (edge.y - center) * edge.ny;
    const bend = knot => bendArcKnot(knot, edge, depth);
    const inset = index === 1 ? (xOuter - xInnerMid) / 2 : 11;
    const x = edge.x - edge.nx * inset, y = edge.y - edge.ny * inset;
    const [bentX, bentY] = bend([x, y, 0, 0]);
    return { x, y, followX: bentX - x, followY: bentY - y, outline: messageArcOutline(knots.map(bend)) };
  });
  const gap = Math.min(actions[1].y - actions[0].y, actions[2].y - actions[1].y);
  return { width, height, hitWidth: width, hitHeight: Math.min(26, gap - 2), rest: messageArcOutline(knots), actions };
}

export function placeMessageMenu({ viewport, anchor, point, width, height }) {
  const margin = 4, gap = 6;
  const leftEdge = viewport.left + margin;
  const topEdge = viewport.top + margin;
  const rightEdge = Math.max(leftEdge, viewport.right - margin);
  const bottomEdge = Math.max(topEdge, viewport.bottom - margin);
  const above = Math.max(0, (point?.y ?? anchor.top) - gap - topEdge);
  const below = Math.max(0, bottomEdge - (point?.y ?? anchor.bottom) - gap);
  const opensAbove = height > below && above > below;
  // Retain room for at least one action when the anchor fills a short thread.
  const maxHeight = Math.min(bottomEdge - topEdge, Math.max(36, opensAbove ? above : below));
  const visibleHeight = Math.min(height, maxHeight);
  const desiredTop = opensAbove ? (point?.y ?? anchor.top) - visibleHeight - gap : (point?.y ?? anchor.bottom) + gap;
  const top = Math.max(topEdge, Math.min(desiredTop, bottomEdge - visibleHeight));
  const left = Math.max(leftEdge, Math.min(point?.x ?? anchor.right - width, rightEdge - width));
  const pivot = point?.x ?? (anchor.left + anchor.right) / 2;
  const originX = Math.max(0, Math.min(width, pivot - left));
  return { left, top, maxHeight, originX, side: opensAbove ? 'above' : 'below' };
}

export function attachBubbleFoilInspect(messages, codexPearl, field, selectRow, closeMenu, {
  panelCovered, motionPreference, touchPreference, signal, surfaceMotion = true, openContextMenu,
  surfaceSelector = ".bubble p, .codex-approval-head, .codex-approval-description, .codex-request:not(.codex-approval)",
  controlSelector = ".message-tools, .context-chips, .mini-avatar, .message-status-action, .diff-card",
}) {
  const moving = new Map();
  const poseProperties = ["--buoy-z", "--buoy-rx", "--buoy-ry", "--rim-x", "--rim-y", "--rim-dx", "--rim-dy", "--rim-dx2", "--rim-dy2"];
  const foilProperties = ["--foil-x", "--foil-y", "--foil-angle"];
  const rippleProperties = ["--press-x", "--press-y", "--buoy-ripple-r", "--buoy-ripple-alpha"];
  let hover = null;
  let press = null;
  let hold;
  let suppressClick;
  let clickSelection;
  let frame = 0;
  let lastTime = 0;
  let pointerFrame = 0, pointerEvent;

  function cancelPointer() {
    if (pointerFrame) cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    pointerEvent = undefined;
  }

  function clearProperties(el, names) {
    for (const name of names) {
      if (el.style?.removeProperty) el.style.removeProperty(name);
      else el.style?.setProperty(name, "");
    }
  }

  function clearPose(el) {
    delete el.dataset.buoy;
    clearProperties(el, poseProperties);
    codexPearl?.render?.(el, { rx: 0, ry: 0, z: 0 });
  }

  function resetBubble(el) {
    delete el.dataset.foil;
    clearPose(el);
    clearProperties(el, foilProperties);
    clearProperties(el, rippleProperties);
  }

  function resetMotion() {
    cancelPointer();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    const bubbles = new Set(moving.keys());
    if (hover) bubbles.add(hover.el);
    if (press) bubbles.add(press.el);
    for (const el of bubbles) resetBubble(el);
    moving.clear();
    hover = null;
    press = null;
  }

  function writePose(el, state) {
    el.dataset.buoy = "true";
    el.style.setProperty("--buoy-z", state.z.toFixed(3));
    el.style.setProperty("--buoy-rx", state.rx.toFixed(3) + "deg");
    el.style.setProperty("--buoy-ry", state.ry.toFixed(3) + "deg");
    const rimX = Math.max(66, Math.min(99, 90 - state.ry * 2.8));
    const rimY = Math.max(2, Math.min(34, 12 + state.rx * 2.6));
    const dx = -3.6 - state.ry * 0.24;
    const dy = 3.0 - state.rx * 0.22;
    el.style.setProperty("--rim-x", rimX.toFixed(1) + "%");
    el.style.setProperty("--rim-y", rimY.toFixed(1) + "%");
    el.style.setProperty("--rim-dx", dx.toFixed(2) + "px");
    el.style.setProperty("--rim-dy", dy.toFixed(2) + "px");
    el.style.setProperty("--rim-dx2", (dx * 1.45).toFixed(2) + "px");
    el.style.setProperty("--rim-dy2", (dy * 1.4).toFixed(2) + "px");
    codexPearl?.render?.(el, state);
  }

  function wake(el) {
    let state = moving.get(el);
    if (!state) {
      // A settled hover or hold keeps its rendered pose without a running simulation.
      const read = name => parseFloat(el.style.getPropertyValue?.(name) ?? el.style[name]) || 0;
      const held = press?.el === el ? press : null;
      const initRx = read("--buoy-rx");
      const initRy = read("--buoy-ry");
      state = {
        z: read("--buoy-z"),
        hrx: held ? (hover?.el === el ? hover.targetRx : 0) : initRx,
        hry: held ? (hover?.el === el ? hover.targetRy : 0) : initRy,
        wrx: held ? initRx - (hover?.el === el ? hover.targetRx : 0) : 0,
        wry: held ? initRy - (hover?.el === el ? hover.targetRy : 0) : 0,
        vz: 0, vrx: 0, vry: 0, released: false, unloading: false,
        rippleR: read("--buoy-ripple-r"), rippleA: read("--buoy-ripple-alpha"),
      };
      moving.set(el, state);
    }
    if (!frame) {
      lastTime = performance.now();
      frame = requestAnimationFrame(step);
    }
    return state;
  }

  function step(now) {
    frame = 0;
    if (document.hidden || panelCovered()) { reset(); return; }
    const dt = Math.min(0.032, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;

    for (const [el, state] of moving) {
      if (!messages.contains(el)) {
        resetBubble(el);
        moving.delete(el);
        if (hover?.el === el) hover = null;
        if (press?.el === el) press = null;
        continue;
      }

      const held = press?.el === el ? press : null;
      const hovered = hover?.el === el ? hover : null;
      const hadRipple = held || state.rippleA > 0;
      const pose = advanceBubbleSurface(state, held, hovered, dt, now);
      if (hadRipple) {
        el.style.setProperty("--buoy-ripple-r", state.rippleR.toFixed(1) + "px");
        el.style.setProperty("--buoy-ripple-alpha", state.rippleA.toFixed(3));
      }

      if (pose.moving) {
        writePose(el, pose);
        continue;
      }

      if (held || hovered) writePose(el, pose);
      else clearPose(el);
      if (!held) clearProperties(el, rippleProperties);
      if (!hovered) clearProperties(el, foilProperties);
      moving.delete(el);
    }

    if (moving.size) frame = requestAnimationFrame(step);
  }

  function pointOnBubble(el, event) {
    const box = el?.getBoundingClientRect?.();
    if (!box?.width || !box.height) return null;
    return bubbleSurfacePoint((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
  }

  function setPressPoint(point) {
    press.nx = point.nx;
    press.ny = point.ny;
    press.el.style.setProperty("--press-x", (point.u * 100).toFixed(1) + "%");
    press.el.style.setProperty("--press-y", (point.v * 100).toFixed(1) + "%");
  }

  function leaveHover() {
    if (!hover) return;
    const { el } = hover;
    hover = null;
    delete el.dataset.foil;
    wake(el);
  }

  function disturbPress(el, depth) {
    const draft = Math.max(0, Math.min(1, depth / sinkDepth));
    const row = el.closest?.(".message");
    field?.disturbFromElement(el, row?.dataset.sender, .26 + draft * 1.12);
  }

  function endPress(event, released) {
    if (!press || event.pointerId !== press.pointerId) return;
    if (pointerFrame && pointerEvent?.pointerId === event.pointerId) {
      cancelAnimationFrame(pointerFrame);
      movePointer();
    }
    const { el, nx, ny, start, selectedOnHold } = press;
    const state = wake(el);
    press = null;
    if (selectedOnHold) {
      state.released = false;
      state.unloading = true;
      state.vz = state.vrx = state.vry = 0;
      return;
    }
    releaseBubbleContact(state, { nx, ny }, released);
    if (released) {
      if (messages.dataset.selecting === "true" || performance.now() - start > 35) {
        disturbPress(el, state.z);
      }
    }
  }

  function cancelHold() {
    clearTimeout(hold?.timer);
    hold = undefined;
  }

  function reset() {
    cancelHold();
    suppressClick = undefined;
    clickSelection = undefined;
    resetMotion();
  }

  function hasTextSelection() {
    const selection = window.getSelection?.();
    return selection?.isCollapsed === false && (messages.contains(selection.anchorNode) || messages.contains(selection.focusNode));
  }

  function isRowControl(target) {
    return target?.closest?.(controlSelector);
  }

  const updatePointerPreference = () => messages.toggleAttribute("data-touch-controls", Boolean(touchPreference?.matches));
  updatePointerPreference();
  touchPreference?.addEventListener?.("change", updatePointerPreference, { signal });

  window.addEventListener("pointerdown", event => {
    if (event.button !== 0 || event.isPrimary === false) return;
    cancelHold();
    suppressClick = undefined;
    clickSelection = undefined;
  }, { capture: true, passive: true, signal });
  messages.addEventListener("pointerdown", event => {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (event.pointerType === "touch") messages.toggleAttribute("data-touch-controls", true);
    const row = event.target?.closest?.(".message");
    if (row?.parentNode !== messages || isRowControl(event.target)) return;
    cancelHold();
    const gesture = { row, x: event.clientX, y: event.clientY, pointerId: event.pointerId,
      touch: event.pointerType === "touch", shiftKey: event.shiftKey };
    if (messages.dataset.selecting === "true" || event.ctrlKey || event.metaKey || event.shiftKey) {
      clickSelection = gesture;
    } else {
      hold = gesture;
      hold.timer = setTimeout(() => {
        cancelHold();
        if (row.parentNode !== messages || hasTextSelection()) return;
        closeMenu();
        suppressClick = gesture;
        selectRow(row);
        if (press?.pointerId === gesture.pointerId) {
          press.selectedOnHold = true;
          disturbPress(press.el, wake(press.el).z);
        } else {
          disturbPress(row.querySelector(".bubble") ?? row, 0);
        }
        leaveHover();
      }, 460);
    }

    if (!surfaceMotion || motionPreference?.matches || press) return;
    const el = event.target?.closest?.(surfaceSelector) ?? row.querySelector(surfaceSelector);
    const point = pointOnBubble(el, event);
    if (!point) return;
    press = { el, pointerId: event.pointerId, start: performance.now() };
    setPressPoint(point);
    startBubbleContact(wake(el), point);
  }, { passive: true, signal });

  window.addEventListener("pointermove", event => {
    if (event.pointerType === "mouse" && !event.sourceCapabilities?.firesTouchEvents && messages.hasAttribute("data-touch-controls"))
      messages.toggleAttribute("data-touch-controls", false);
    const gesture = hold ?? clickSelection;
    if (!gesture || gesture.pointerId !== event.pointerId || Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 8) return;
    if (hold) cancelHold();
    else clickSelection.moved = true;
  }, { passive: true, signal });
  window.addEventListener("pointerup", event => {
    if (event.pointerId === hold?.pointerId) cancelHold();
    endPress(event, true);
  }, { passive: true, signal });
  window.addEventListener("pointercancel", event => {
    if (event.pointerId === hold?.pointerId) cancelHold();
    if (event.pointerId === suppressClick?.pointerId) suppressClick = undefined;
    if (event.pointerId === clickSelection?.pointerId) clickSelection = undefined;
    endPress(event, false);
  }, { passive: true, signal });
  messages.addEventListener("click", event => {
    const row = event.target?.closest?.(".message");
    if (row?.parentNode !== messages || isRowControl(event.target)) return;
    const matches = gesture => gesture?.row === row && (event.pointerId == null || event.pointerId === gesture.pointerId);
    const suppressed = event.detail !== 0 && matches(suppressClick);
    const selection = event.detail !== 0 && matches(clickSelection) ? clickSelection : null;
    if (suppressed) suppressClick = undefined;
    if (selection) clickSelection = undefined;
    const keyboard = event.detail === 0 && messages.dataset.selecting === "true";
    if (!suppressed && ((!selection && !keyboard) || selection?.moved || hasTextSelection())) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!suppressed) selectRow(row, selection ?? event);
  }, { capture: true, signal });
  messages.addEventListener("contextmenu", event => {
    const row = event.target?.closest?.(".message");
    if (event.defaultPrevented || row?.parentNode !== messages || isRowControl(event.target) || hasTextSelection()) return;
    const touching = event.pointerType === "touch" || event.sourceCapabilities?.firesTouchEvents ||
      [hold, clickSelection, suppressClick].some(gesture => gesture?.row === row && gesture.touch);
    if (!touching && !openContextMenu) return;
    event.preventDefault();
    if (!touching) openContextMenu(row, event);
  }, { capture: true, signal });
  window.addEventListener("blur", reset, { signal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) reset();
  }, { signal });
  motionPreference?.addEventListener?.("change", () => { if (motionPreference.matches) resetMotion(); }, { signal });

  function movePointer() {
    pointerFrame = 0;
    const event = pointerEvent;
    pointerEvent = undefined;
    if (!event || !messages.contains(event.target)) return;
    if (motionPreference?.matches || event.isPrimary === false) return;
    if (messages.dataset.selecting) {
      if (press && press.pointerId === event.pointerId) {
        const point = pointOnBubble(press.el, event);
        if (point) setPressPoint(point);
      }
      return;
    }
    const el = event.target?.closest?.(surfaceSelector);
    const point = pointOnBubble(el, event);
    const touching = event.pointerType === "touch";
    if (!touching && (!point || hover?.el !== el)) leaveHover();
    if (!point) return;

    const holding = press?.el === el && press.pointerId === event.pointerId;
    if (holding) setPressPoint(point);
    if (!touching) {
      const { u, v, foilAngle } = point;
      hover = { el, ...point };
      el.dataset.foil = "true";
      el.style.setProperty("--foil-x", (u * 100).toFixed(1) + "%");
      el.style.setProperty("--foil-y", (v * 100).toFixed(1) + "%");
      el.style.setProperty("--foil-angle", foilAngle.toFixed(1) + "deg");
    }
    if (holding || !touching) wake(el);
  }

  messages.addEventListener("pointermove", event => {
    if (!surfaceMotion) return;
    pointerEvent = event;
    if (!pointerFrame) pointerFrame = requestAnimationFrame(movePointer);
  }, { passive: true, signal });

  messages.addEventListener("pointerleave", event => {
    cancelPointer();
    if (event.pointerType !== "touch") leaveHover();
  }, { passive: true, signal });
  signal.addEventListener("abort", reset, { once: true });
}
