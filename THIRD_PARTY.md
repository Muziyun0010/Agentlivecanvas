# 来源与归属

## Canvas Harness

工作台使用已安装的 `@canvas-harness/core`、`@canvas-harness/react` 0.2.0。两个包均附 MIT 许可证，版权为 © 2026 canvas-harness contributors。包清单与本机发行包的 source map 均已核对。[官方 v0.2.0](https://github.com/winlp4ever/canvas-harness/tree/v0.2.0) · [许可证](https://github.com/winlp4ever/canvas-harness/blob/v0.2.0/LICENSE)

- 核对了 React 包的 `Canvas.tsx`、`editor-mount.tsx`、`use-interaction-gesture.ts`、`use-pan-zoom.ts`、`use-arrow-tool.ts` 和 OverlayItem，以及 core 的 renderer、frame-loop、edge geometry cache、store-query、clipboard、store 和 inverse-op。工作台调用已安装的实现。
- 官方 playground 的双击空白创建流程先做命中测试，再执行 addNode/beginEdit。工作台沿用同一入口。端口手势采用库的 draftEdge、空间索引、屏幕坐标变换和 batch。端口方向、落空建点和项目关系校验属于工作台。[Playground Canvas](https://github.com/winlp4ever/canvas-harness/blob/v0.2.0/examples/playground/src/components/Canvas.tsx)
- Dim0 为 MIT，© 2026 vcmf。已阅读其画布组合、文本焦点与快捷键、创建回调、分空间视口恢复和 Link 到 Edge 的转换，仅作为设计参考。工作台使用自己的 SQLite 修订协议。[画布组合](https://github.com/vcmf/dim0/blob/main/webui/src/features/board/harness/canvas/harness-canvas.tsx) · [快捷键](https://github.com/vcmf/dim0/blob/main/webui/src/features/board/harness/canvas/use-board-keyboard.ts) · [创建回调](https://github.com/vcmf/dim0/blob/main/webui/src/features/board/harness/canvas/use-create-handlers.ts) · [视口](https://github.com/vcmf/dim0/blob/main/webui/src/features/board/harness/canvas/use-viewport-persistence.ts) · [连接转换](https://github.com/vcmf/dim0/blob/main/webui/src/features/board/harness/convert/link-to-edge.ts) · [许可证](https://github.com/vcmf/dim0/blob/main/LICENSE)

构建时 `scripts/harness-rendering.mjs` 对 Canvas Harness 0.2.0 ESM 实现应用版本限定的内存适配，让 Canvas 与 DOM 同帧呈现，校正连线裁剪和预览锚点。
