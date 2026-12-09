import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// In-memory patches for the installed, MIT-licensed Canvas Harness 0.2.0 ESM
// bundles. Each edit must match exactly once. Input and editing still use
// the upstream Canvas and store, and npm's installed files stay untouched.
function replace(source, before, after) {
  const first = source.indexOf(before)
  if (first < 0 || source.indexOf(before, first + before.length) >= 0) {
    throw Error(`Canvas Harness 0.2.0 patch no longer matches: ${before.split('\n')[0]}`)
  }
  return source.slice(0, first) + after + source.slice(first + before.length)
}

function patchCore(source) {
  source = 'import { advanceFluid, bindFluidRenderer, presentFluid, visualEdgeGeometry, restingEdgeGeometry, surfaceContains, paintWorkspaceField, prismEdgeState } from "../../../../src/node-fluid.mjs";\nimport { paintPrismEdge, inlineEdgeLabel, arcMetric } from "../../../../src/prism.mjs";\nimport { hitPenPath } from "../../../../src/pen-path.mjs";\n' + source
  source = replace(source, 'const offset = Math.min(CONTROL_MAX, CONTROL_FRACTION * dist);',
    'const offset = Math.min(180, Math.max(18, dist * .38));')
  // Uniform parameter samples keep the fluid endpoint displacement and label
  // arc metrics consistent. Bound chord error by the cubic's second derivative,
  // rather than using only 32 segments even on long or tightly curved edges.
  source = replace(source, 'var sampleBezier = (p0, c1, c2, p1, segments = BEZIER_SEGMENTS) => {\n  const points = new Array(segments + 1);',
    `var sampleBezier = (p0, c1, c2, p1, segments) => {
  if (segments === undefined) {
    const curvatureBound = 6 * Math.max(
      Math.hypot(p0.x - 2 * c1.x + c2.x, p0.y - 2 * c1.y + c2.y),
      Math.hypot(c1.x - 2 * c2.x + p1.x, c1.y - 2 * c2.y + p1.y)
    );
    segments = Math.max(BEZIER_SEGMENTS, Math.min(256, Math.ceil(Math.sqrt(curvatureBound / (8 * .035)))));
  }
  const points = new Array(segments + 1);`)
  source = replace(source, `    drawEdge(ctx, edge, geom, sourceNode, targetNode, scale, theme, {
      roughEnabled,
      zoom,`, `    drawEdge(ctx, edge, geom, sourceNode, targetNode, scale, theme, {
      prism: prismEdgeState(store, edge),
      roughEnabled,
      zoom,`)
  source = replace(source, '  const onSelectionChange = () => {\n    interactiveDirty = true;', '  const onSelectionChange = () => {\n    staticDirty = true;\n    interactiveDirty = true;')
  source = replace(source, '        style: { strokeColor: selectionColor }', '        style: { strokeColor: selectionColor, strokeWidth: 1.8, targetArrowhead: "none" }')
  source = replace(source, '      drawMarquee(ctx, interaction.createDraftRect, scale, selectionColor);',
    '      drawMarquee(ctx, interaction.createDraftRect, scale, interaction.createDraftColor ?? selectionColor);')
  source = replace(source, '      const dragEnv = {\n        zoom: camera.z,', '      const dragEnv = {\n        fluidStore: store,\n        zoom: camera.z,')
  source = replace(source, '    const renderEnv = {\n      zoom: camera.z,', '    const renderEnv = {\n      fluidStore: store,\n      zoom: camera.z,')
  // Use the same fragment geometry for the active stroke and the committed
  // nodes. Keep the replacements in the original ink layer and z-order.
  source = replace(source, `        if (camera.z < inkMinZoom) continue;
        const ink = readInkData(node);`, `        if (camera.z < inkMinZoom) continue;
        const replacements = directScene && interaction.draftEraser?.replacements?.get(node.id);
        if (replacements) {
          for (const fragment of replacements) {
            if (fragment.w * camera.z < minOnScreen && fragment.h * camera.z < minOnScreen) continue;
            drawWithNodeTransform(surface.ctx, fragment, () => drawInkNode(surface.ctx, fragment));
            drawn++;
          }
          continue;
        }
        const ink = readInkData(node);`)
  source = replace(source, '      for (const id of erasedIds) {', '      for (const id of directScene && interaction.draftEraser.replacements ? [] : erasedIds) {')
  source = replace(source, `      ctx.save();
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(239, 68, 68, 0.12)";
      ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
      ctx.lineWidth = 1.5 / Math.max(0.01, camera.z);
      ctx.fill();
      ctx.stroke();
      ctx.restore();`, `      if (!directScene || !["mouse", "pen"].includes(interaction.draftEraser.pointerType)) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(239, 68, 68, 0.12)";
        ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
        ctx.lineWidth = 1.5 / Math.max(0.01, camera.z);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }`)
  source = replace(source, '  let eraserPreviewKey = "";', `  let eraserPreviewKey = "";
  let eraserReplacements;
  const dirtyErasedStrokes = new Set();`)
  source = replace(source, '    eraserPreviewKey = nextEraserPreviewKey;', `    eraserPreviewKey = nextEraserPreviewKey;
    if (directScene) {
      const replacements = state.mode === "erasing-ink" ? state.draftEraser?.replacements : undefined;
      if (replacements !== eraserReplacements) {
        for (const [id, nodes] of replacements ?? []) if (eraserReplacements?.get(id) !== nodes) dirtyErasedStrokes.add(id);
        for (const id of eraserReplacements?.keys() ?? []) if (!replacements?.has(id)) dirtyErasedStrokes.add(id);
        eraserReplacements = replacements;
      }
    }`)
  source = replace(source, 'state.mode === "erasing-ink" && eraserPreviewChanged',
    '!directScene && state.mode === "erasing-ink" && eraserPreviewChanged')
  source = replace(source, '  const paintEraserPreviewPatch = (camera) => {',
    '  const paintEraserPreviewPatch = (camera, changedStrokes) => {')
  source = replace(source, `    const excludedNodes = new Set(interaction.draftEraser.erasedIds);
    if (excludedNodes.size === 0) return;`, `    const strokeIds = changedStrokes ?? new Set(interaction.draftEraser.erasedIds);
    if (strokeIds.size === 0) return;`)
  source = replace(source, `    const margin = 2 / Math.max(0.01, camera.z);
    const bounds = [];
    for (const id of excludedNodes) {
      const node = store.getNode(id);
      if (node?.type === "ink") bounds.push(inflateRect(nodeAABB(node), margin));
    }`, `    const margin = 2 / Math.max(0.01, camera.z);
    const bounds = [];
    for (const id of strokeIds) {
      const node = store.getNode(id);
      if (node?.type !== "ink") continue;
      const ink = readInkData(node);
      // A new cap or starting tangent can change the outline just outside
      // its former AABB. Include the scaled stroke width in the repair.
      const cap = directScene && ink ? ink.size * Math.max(node.w / ink.intrinsicWidth, node.h / ink.intrinsicHeight) : 0;
      bounds.push(inflateRect(nodeAABB(node), margin + cap));
    }`)
  const erasePatchStart = source.indexOf('  const paintEraserPreviewPatch = ')
  const erasePatchEnd = source.indexOf('  const snapshotCacheCamera = ', erasePatchStart)
  if (erasePatchStart < 0 || erasePatchEnd < 0) throw Error('Canvas Harness eraser preview patch no longer matches')
  const erasePatch = source.slice(erasePatchStart, erasePatchEnd)
  source = replace(source, erasePatch, erasePatch
    .replace('const scale = camera.z * staticSurface.dpr;', `const scaleX = camera.z * staticSurface.canvas.width / staticSurface.cssWidth;
    const scaleY = camera.z * staticSurface.canvas.height / staticSurface.cssHeight;`)
    .replace('(x - camera.x) * scale', '(x - camera.x) * scaleX')
    .replace('(y - camera.y) * scale', '(y - camera.y) * scaleY')
    .replace('(right - camera.x) * scale', '(right - camera.x) * scaleX')
    .replace('(bottom - camera.y) * scale', '(bottom - camera.y) * scaleY')
    .replace('px / scale', 'px / scaleX').replace('py / scale', 'py / scaleY')
    .replace('(pr - px) / scale', '(pr - px) / scaleX').replace('(pb - py) / scale', '(pb - py) / scaleY')
    .replace('paintSceneBody(staticSurface, camera, paintedRect, false, excludedNodes, false);',
      `const area = directScene ? inflateRect(paintedRect, 24 / camera.z) : paintedRect;
      paintSceneBody(staticSurface, camera, area, false, directScene ? null : strokeIds, false);`))
  source = replace(source, '    paintBackground(surface.ctx, { viewport, zoom: camera.z, background });',
    '    paintBackground(surface.ctx, { viewport, zoom: camera.z, background });\n    if (directScene) paintWorkspaceField(surface.ctx, store, worldViewport(surface, camera), camera.z, viewport);')
  source = replace(source, '    const geom = store.getEdgeGeometry(edge.id);\n    if (!geom) return;',
    '    const geom = visualEdgeGeometry(store, edge, store.getEdgeGeometry(edge.id));\n    if (!geom) return;')
  source = replace(source, 'const clip = geom.isSelfLoop ? fullVisibleClipResult(samples) : clipSamples(samples, sourceNode, targetNode);',
    'const clip = geom.isSelfLoop || geom.workbenchSurface ? fullVisibleClipResult(samples) : clipSamples(samples, sourceNode, targetNode);')
  // Only Workbench connections get the optical guide renderer. Native
  // geometry, clipping, labels and interaction remain authoritative.
  source = replace(source, '  if (!clip.visible) return;\n  const headStartWorld', `  if (!clip.visible) return;
  if (opts?.prism && (sourceNode?.type === "research-note" || targetNode?.type === "research-note")) {
    const path = [clip.startPoint, ...samples.slice(clip.startIndex + 1, clip.endIndex), clip.endPoint];
    paintPrismEdge(ctx, path, edge, sourceNode, targetNode, { ...opts.prism, zoom: opts.zoom ?? scale, labelMetric: arcMetric(samples) });
    return;
  }
  const headStartWorld`)
  // Drawing, hit testing and the text editor use one label layout.
  source = replace(source, 'var edgeLabelBoundsWorld = (edge, geom) => {', `var edgeLabelBoundsWorld = (edge, geom, zoom = 1) => {
  if (edge.style?.labelBackground === "none") {
    const label = inlineEdgeLabel(edge, arcMetric(geom.samples), zoom);
    return label?.box ?? null;
  }`)
  source = replace(source, 'const bounds = edgeLabelBoundsWorld(edge, geom);', 'const bounds = edgeLabelBoundsWorld(edge, geom, cameraZ);')
  // A label's horizontal text can extend beyond a narrow vertical curve.
  // Query its whole possible width, then use the exact bounds above.
  source = replace(source, `    x: worldPoint.x - slopWorld,
    y: worldPoint.y - slopWorld,
    w: slopWorld * 2,
    h: slopWorld * 2`, `    x: worldPoint.x - Math.max(slopWorld, 120 / cameraZ) - 24,
    y: worldPoint.y - Math.max(slopWorld, 16 / cameraZ) - 24,
    w: (Math.max(slopWorld, 120 / cameraZ) + 24) * 2,
    h: (Math.max(slopWorld, 16 / cameraZ) + 24) * 2`)
  source = replace(source, `          drawEdge(ctx, edge, geom, sourceNode, targetNode, scale, theme, {
            zoom: camera.z,`, `          drawEdge(ctx, edge, geom, sourceNode, targetNode, scale, theme, {
            prism: prismEdgeState(store, edge),
            zoom: camera.z,`)
  source = replace(source, `          drawEdge(ctx, draftEdge, geom, sourceNode, targetNode, scale, theme, {
            zoom: camera.z,`, `          drawEdge(ctx, draftEdge, geom, sourceNode, targetNode, scale, theme, {
            prism: prismEdgeState(store, draftEdge),
            zoom: camera.z,`)
  source = replace(source, `        drawEdge(ctx, draft, geom, sNode, tNode, scale, theme, {
          zoom: camera.z,`, `        drawEdge(ctx, draft, geom, sNode, tNode, scale, theme, {
          prism: prismEdgeState(store, draft),
          zoom: camera.z,`)
  // Reconnection handles use the same optical language as labeled ports.
  source = replace(source, `  ctx.fillStyle = "#fff";
  ctx.strokeStyle = color;
  ctx.lineWidth = SELECTION_OUTLINE_PX / scale;
  for (const p of [source, target]) {`, `  ctx.fillStyle = "#101824";
  ctx.strokeStyle = "#b8deec";
  ctx.lineWidth = 1.15 / scale;
  for (const p of [source, target]) {`)
    // Ordinary selection uses the node's own material, not an extra rectangle.
  // A small bottom-right resize grip remains available on a single selection.
  source = replace(source, 'var drawSelectionOutline = (ctx, node, scale, color) => {',
    'var drawSelectionOutline = (ctx, node, scale, color) => {\n  if (node.type === "research-note") return;')
  source = replace(source, 'var hitTestRotateHandle = (node, worldPoint, cameraZ) => {',
    'var hitTestRotateHandle = (node, worldPoint, cameraZ) => {\n  if (node.type === "research-note") return false;')
  source = replace(source, 'var drawRotateHandle = (ctx, node, scale, cameraZ, color) => {',
    'var drawRotateHandle = (ctx, node, scale, cameraZ, color) => {\n  if (node.type === "research-note") return;')
  source = replace(source, 'var hitTestHandles = (node, worldPoint, cameraZ) => {', `var hitTestHandles = (node, worldPoint, cameraZ) => {
  if (node.type === "research-note") {
    const p = worldToNodeLocal(worldPoint, node), inset = Math.min(9 / cameraZ, node.w / 4, node.h / 4);
    return Math.abs(p.x - (node.w - inset)) <= 9 / cameraZ && Math.abs(p.y - (node.h - inset)) <= 9 / cameraZ ? "se" : null;
  }`)
  source = replace(source, 'var drawResizeHandles = (ctx, node, scale, color) => {', `var drawResizeHandles = (ctx, node, scale, color) => {
  if (node.type === "research-note") {
    drawWithNodeTransform(ctx, node, () => {
      const inset = Math.min(9 / scale, node.w / 4, node.h / 4);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.globalAlpha = .82;
      ctx.lineWidth = 1.15 / scale;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(node.w - inset * 1.6, node.h - inset * .65);
      ctx.lineTo(node.w - inset * .65, node.h - inset * 1.6);
      ctx.moveTo(node.w - inset, node.h - inset * .55);
      ctx.lineTo(node.w - inset * .55, node.h - inset);
      ctx.stroke();
      ctx.restore();
    });
    return;
  }`)
  source = replace(source, 'const geom = store.getEdgeGeometry(id);\n      if (geom) {\n        drawEdgeEndpointHandles',
    'const geom = visualEdgeGeometry(store, store.getEdge(id), store.getEdgeGeometry(id));\n      if (geom) {\n        drawEdgeEndpointHandles')
  // The painted wire is elastic; hit tests remain on its resting route.
  const hitStart = source.indexOf('var hitTestEdge = (store, worldPoint, cameraZ,')
  const hitEnd = source.indexOf('var nearestSampleDistance =',hitStart)
  const hitSource = source.slice(hitStart,hitEnd)
  if (hitStart < 0 || hitEnd < 0 || hitSource.split('const geom = store.getEdgeGeometry(id);').length !== 4) throw Error('Canvas Harness hit test patch no longer matches')
  source = source.slice(0,hitStart) + hitSource.replaceAll('const geom = store.getEdgeGeometry(id);','const geom = restingEdgeGeometry(store, store.getEdge(id), store.getEdgeGeometry(id));') + source.slice(hitEnd)
  source = replace(source, 'const candidates = store.querySpatial({ point: worldPoint }).nodes;\n  let best = null;',
    `const slop = Math.max(24, 4 / cameraZ);
  const candidates = store.querySpatial({ rect: { x: worldPoint.x - slop, y: worldPoint.y - slop, w: 2 * slop, h: 2 * slop } }).nodes;
  let best = null;`)
  source = replace(source, `    if (!pointInNode(worldPoint, n)) continue;
    const def = store.getNodeTypeDef(n.type);
    if (def?.hitTest && !def.hitTest(n, worldToNodeLocal(worldPoint, n))) continue;`, `    if (n.type === "path") {
      if (!hitPenPath(n.data.drawing, { x: 0, y: 0, w: n.w, h: n.h }, worldToNodeLocal(worldPoint, n), 4 / cameraZ)) continue;
    } else {
      const actual = n.type === "research-note" ? surfaceContains(store, n, worldToNodeLocal(worldPoint, n)) : null;
      if (actual === null ? !pointInNode(worldPoint, n) : !actual) continue;
      const def = store.getNodeTypeDef(n.type);
      if (def?.hitTest && !def.hitTest(n, worldToNodeLocal(worldPoint, n))) continue;
    }`)
  const clipStart = source.indexOf('var segmentRectExit =')
  const clipEnd = source.indexOf('// src/edges/aabb.ts')
  if (clipStart < 0 || clipEnd <= clipStart || !source.slice(clipStart, clipEnd).includes('if (t > 0 && t <= 1')) {
    throw Error('Canvas Harness 0.2.0 edge clip patch no longer matches')
  }
  // Only intersect boundaries the segment crosses outwards. A segment
  // starting on the boundary can exit at t=0, including rotated ports.
  source = replace(source, source.slice(clipStart, clipEnd), `var segmentRectExit = (inside, outside, w, h) => {
  const dx = outside.x - inside.x;
  const dy = outside.y - inside.y;
  const tx = outside.x < 0 ? -inside.x / dx : outside.x > w ? (w - inside.x) / dx : 1;
  const ty = outside.y < 0 ? -inside.y / dy : outside.y > h ? (h - inside.y) / dy : 1;
  const t = Math.max(0, Math.min(tx, ty, 1));
  return { x: inside.x + t * dx, y: inside.y + t * dy };
};

`)
  // An explicitly attached border port sets the route direction even when
  // the other node lies on the opposite side. Interior anchors retain auto-route.
  source = replace(source, 'var computeEdgeGeometry = (edge, getNode) => {', `var attachedSide = (end, node, toward) => {
  const { x, y } = end.localOffset;
  if (Math.min(x, y, node.w - x, node.h - y) <= 1e-6) return sideOf(node, x, y);
  return sideToward(node, toward);
};
var computeEdgeGeometry = (edge, getNode) => {`)
  source = replace(source, 'sideToward(sourceNode, targetWorld)', 'attachedSide(edge.source, sourceNode, targetWorld)')
  source = replace(source, 'sideToward(targetNode, sourceWorld)', 'attachedSide(edge.target, targetNode, sourceWorld)')
  source = replace(source, `  const sx = camera.z * surface.dpr;
  const sy = camera.z * surface.dpr;`, `  const sx = camera.z * surface.canvas.width / surface.cssWidth;
  const sy = camera.z * surface.canvas.height / surface.cssHeight;`)
  source = replace(source, 'const { store, theme, onOverlayChange } = opts;',
    'const { store, theme, onOverlayChange, onPresent, directScene } = opts;')
  source = replace(source, '  const drawFrame = () => {\n', `  const drawFrame = () => {
    const camera = store.getCamera();
    const interaction = store.getInteractionState();
    const erasing = directScene && interaction.mode === "erasing-ink";
    const fluid = directScene && !erasing ? advanceFluid(store, mapDragPositions(interaction)) : null;
    if (fluid?.changed) staticDirty = interactiveDirty = true;
    if (directScene && sizeSurface(staticSurface, staticSurface.cssWidth, staticSurface.cssHeight, maxDpr)) {
      sizeSurface(interactiveSurface, staticSurface.cssWidth, staticSurface.cssHeight, maxDpr);
      staticDirty = interactiveDirty = true;
    }
`)
  source = replace(source, '      paintStatic();\n      staticDirty = false;\n    }', `      paintStatic(camera);
      dirtyErasedStrokes.clear();
      staticDirty = false;
    } else if (erasing && dirtyErasedStrokes.size) {
      paintEraserPreviewPatch(camera, dirtyErasedStrokes);
      dirtyErasedStrokes.clear();
    }`)
  source = replace(source, '      paintInteractive();\n      interactiveDirty = false;\n    }',
    '      paintInteractive(camera);\n      interactiveDirty = false;\n    }\n    onPresent?.(camera);\n    if (directScene && !erasing) presentFluid(store);\n    if (fluid?.running) loop.requestFrame();')
  // Scaled scene bitmaps carry the previous zoom's DOM/Canvas membership.
  // The workbench paints just its viewport with the engine's spatial culling.
  source = replace(source, `  const paintStatic = () => {
    const camera = store.getCamera();`, `  const paintStatic = (camera) => {
    if (directScene) {
      clearSurface(staticSurface);
      applyCameraTransform(staticSurface, camera);
      paintSceneBody(staticSurface, camera, worldViewport(staticSurface, camera));
      lastDrawPath = "full";
      return;
    }`)
  source = replace(source, `  const paintInteractive = () => {
    const camera = store.getCamera();`, '  const paintInteractive = (camera) => {')
  // Committed offsets are updated by the workbench when the resize ends.
  // Project their relative positions onto the preview bounds while resizing.
  source = replace(source, '          const geom = computeEdgeGeometry(edge, wrapGetNode);', `          const resizeEnd = end => {
            const draft = inDragMap.get(end.nodeId);
            if (!draft) return end;
            const node = store.getNode(end.nodeId);
            return { ...end, localOffset: {
              x: end.localOffset.x * draft.w / node.w,
              y: end.localOffset.y * draft.h / node.h
            } };
          };
          const geometryEdge = interaction.mode === "resizing"
            ? { ...edge, source: resizeEnd(edge.source), target: resizeEnd(edge.target) }
            : edge;
          const geom = visualEdgeGeometry(store, geometryEdge, computeEdgeGeometry(geometryEdge, wrapGetNode), wrapGetNode);`)
  source = replace(source, '      const geom = computeEdgeGeometry(draft, (id) => store.getNode(id));',
    '      const geom = visualEdgeGeometry(store, draft, computeEdgeGeometry(draft, (id) => store.getNode(id)));')
  source = replace(source, '  const loop = createFrameLoop({ draw: drawFrame });',
    '  const loop = createFrameLoop({ draw: drawFrame });\n  const unbindFluid = directScene ? bindFluidRenderer(store, () => loop.requestFrame()) : () => {};')
  source = replace(source, '    dispose() {\n      loop.stop();\n      unsubChange();',
    '    dispose() {\n      unbindFluid();\n      loop.stop();\n      unsubChange();')
  // Connections belong below node surfaces at every LOD, including
  // dragging previews. Move whole native blocks, not duplicate overlays.
  const edgesStart = source.indexOf('    const visEdges = visibleEdges(viewport);')
  const edgesEnd = source.indexOf('    if (!fullRender) return;', edgesStart)
  const afterFrames = source.indexOf('    for (const node of visible) {\n      if (node.type === "frame") continue;', source.indexOf('const paintSceneBody'))
  if (edgesStart < 0 || edgesEnd < 0 || afterFrames < 0 || afterFrames > edgesStart) throw Error('Canvas Harness layer ordering patch no longer matches')
  const edgeBlock = source.slice(edgesStart, edgesEnd)
  source = source.slice(0, afterFrames) + edgeBlock + source.slice(afterFrames, edgesStart) + source.slice(edgesEnd)
  const dragNodes = source.indexOf('      for (const node of inDragMap.values()) {', source.indexOf('const paintInteractive'))
  const dragEdges = source.indexOf('      const wrapGetNode = (id) => inDragMap.get(id) ?? store.getNode(id);', dragNodes)
  const dragEnd = source.indexOf('\n    }\n    if (interaction.midpointDraft)', dragEdges)
  if (dragNodes < 0 || dragEdges < 0 || dragEnd < 0) throw Error('Canvas Harness preview layer ordering patch no longer matches')
  source = source.slice(0, dragNodes) + source.slice(dragEdges, dragEnd) + '\n' + source.slice(dragNodes, dragEdges).trimEnd() + source.slice(dragEnd)
  source = replace(source, '    return edgeZ >= nodeZ ? edgeHit : nodeHit;', '    return store.getNode(nodeHit.nodeId)?.type === "research-note" ? nodeHit : edgeZ >= nodeZ ? edgeHit : nodeHit;')
  return source
}

function patchReact(source) {
  source = 'import { flushSync } from "react-dom";\nimport { visualEdgeGeometry } from "../../../../src/node-fluid.mjs";\nimport { resolveDrawingResize } from "../../../../src/drawing-resize.mjs";\n' + source
  const resizeStart = source.indexOf('var computeResizeGeometry = (orig, handle, pointer, modifiers) => {')
  const resizeEnd = source.indexOf('var useOverlayHost = ', resizeStart)
  if (resizeStart < 0 || resizeEnd < 0) throw Error('Canvas Harness resize geometry no longer matches')
  source = source.slice(0, resizeStart) + 'var computeResizeGeometry = resolveDrawingResize;\n' + source.slice(resizeEnd)
  source = replace(source, '    const updateResize = (worldPoint, modifiers) => {', `    let lastResizePoint;
    const updateResize = (worldPoint, modifiers) => {
      lastResizePoint = worldPoint;`)
  source = replace(source, `        case "resize":
          commitResize();
          break;`, `        case "resize":
          if (e.type === "pointercancel") store.resetInteractionState();
          else {
            if (lastResizePoint) updateResize(worldFromEvent(e), { shift: e.shiftKey, alt: e.altKey });
            commitResize();
          }
          lastResizePoint = undefined;
          break;`)
  source = replace(source, `    el.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("keydown", onKeyDown);`, `    const updateResizeModifiers = e => {
      if (activeGesture === "resize" && lastResizePoint && (e.key === "Shift" || e.key === "Alt")) {
        updateResize(lastResizePoint, { shift: e.shiftKey, alt: e.altKey });
      }
    };
    el.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keydown", updateResizeModifiers);
    window.addEventListener("keyup", updateResizeModifiers);`)
  source = replace(source, `      el.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("keydown", onKeyDown);`, `      el.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keydown", updateResizeModifiers);
      window.removeEventListener("keyup", updateResizeModifiers);`)
  source = replace(source, 'var synthesizeLabelNode = (edge, geom) => {', 'var synthesizeLabelNode = (edge, geom, zoom) => {')
  source = replace(source, 'const bounds = edgeLabelBoundsWorld(edge, geom);', 'const bounds = edgeLabelBoundsWorld(edge, geom, zoom);')
  source = replace(source, 'if (edge && geom) editorNode = synthesizeLabelNode(edge, geom);', 'if (edge && geom) editorNode = synthesizeLabelNode(edge, visualEdgeGeometry(store, edge, geom), store.getCamera().z);')
  // A wheel or pinch queued before entering edit mode must not move the editor.
  source = replace(source, `      rafId = 0;
      if (pendingZoomFactor`, `      rafId = 0;
      if (isEditing()) {
        pendingDx = pendingDy = 0;
        pendingZoomFactor = 1;
        pendingZoomAnchor = null;
        return;
      }
      if (pendingZoomFactor`)
  source = replace(source, 'setSize({ w: Math.round(width), h: Math.round(height) });', 'setSize({ w: width, h: height });')
  source = replace(source, `  maxDpr,
  renderCustomNodeView,`, `  maxDpr,
  onPresent,
  renderCustomNodeView,`)
  source = replace(source, `  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    const apply = (c) => {
      el.style.transform = \`translate(\${-c.x * c.z}px, \${-c.y * c.z}px) scale(\${c.z})\`;
    };
    apply(store.getCamera());
    return store.subscribe("camera", apply);
  }, [store]);
`, '')
  source = replace(source, '    const r = createRenderer({', `    let mountedIdsToPresent;
    let lastCamera;
    const r = createRenderer({`)
  source = replace(source, '      onOverlayChange: (ids) => setMountedIds(ids)', `      directScene: true,
      onOverlayChange: ids => { mountedIdsToPresent = ids; },
      onPresent: camera => {
        const overlay = overlayRef.current;
        const host = wrapRef.current;
        if (!overlay || !host) return;
        let commitView;
        if (camera !== lastCamera) {
          const { x, y, z } = camera;
          const tx = -x * z + "px", ty = -y * z + "px";
          overlay.style.transform = "translate(" + tx + ", " + ty + ") scale(" + z + ")";
          const style = host.style;
          style.setProperty("--scene-x", tx);
          style.setProperty("--scene-y", ty);
          style.setProperty("--scene-zoom", z);
          commitView = onPresent?.(camera, lastCamera);
          lastCamera = camera;
        }
        if (mountedIdsToPresent || commitView) {
          const ids = mountedIdsToPresent;
          mountedIdsToPresent = undefined;
          flushSync(() => {
            if (ids) setMountedIds(ids);
            commitView?.();
          });
        }
      }`)
  source = replace(source, `    r.start();
    rendererRef.current = r;`, `    const resize = () => r.setSize(w, h);
    window.addEventListener("resize", resize);
    r.start();
    rendererRef.current = r;`)
  source = replace(source, '      r.dispose();\n      rendererRef.current = null;',
    '      window.removeEventListener("resize", resize);\n      r.dispose();\n      rendererRef.current = null;')
  source = replace(source, '[store, theme, w, h, maxDpr, onRenderer, setMountedIds]',
    '[store, theme, w, h, maxDpr, onRenderer, onPresent, setMountedIds]')
  source = replace(source, `  const initialCamera = store.getCamera();
  const overlayTransform = \`translate(\${-initialCamera.x * initialCamera.z}px, \${-initialCamera.y * initialCamera.z}px) scale(\${initialCamera.z})\`;
`, '')
  source = replace(source, '              transform: overlayTransform,\n', '')
  source = replace(source, `  const [node, setNode] = useState(() => store.getNode(id));
  useEffect(() => {
    return store.subscribe("change", () => setNode(store.getNode(id)));
  }, [id, store]);`, `  const node = useSyncExternalStore(
    listener => store.subscribe("change", listener),
    () => store.getNode(id)
  );`)
  return source
}

export const harnessRendering = {
  name: 'workbench-harness-rendering',
  setup(build) {
    build.onLoad({ filter: /[\\/]@canvas-harness[\\/](core|react)[\\/]dist[\\/]index\.js$/ }, async ({ path }) => {
      const root = dirname(dirname(path))
      const { name, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
      if (version !== '0.2.0') throw Error(`Unsupported ${name} version ${version}`)
      const source = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n')
      const patch = name === '@canvas-harness/core' ? patchCore : patchReact
      return { contents: patch(source), resolveDir: dirname(path), watchFiles: [path, join(root, 'package.json')] }
    })
  },
}
