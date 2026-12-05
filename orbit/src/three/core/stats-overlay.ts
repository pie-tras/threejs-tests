import Stats from 'three/addons/libs/stats.module.js'
import type { Viewport } from './viewport'

/**
 * Performance overlay pinned to the viewport's corners (inside its container, so it
 * moves and resizes with the view rather than sticking to the page):
 *   top-left    — three.js Stats (click to cycle FPS / MS / MB)
 *   bottom-left — renderer.info: draw calls, triangles, lines, GPU resources, buffer size
 *
 * Rendering is on demand, so FPS is *draws per second*: it drops toward 0 when nothing
 * moves, and MS is the CPU time of a single draw.
 */
export class StatsOverlay {
  private readonly stats = new Stats()
  private readonly info = document.createElement('pre')
  private unsubscribe: (() => void) | null = null
  private lastInfoUpdate = 0

  constructor(
    private readonly viewport: Viewport,
    private readonly container: HTMLElement,
  ) {
    Object.assign(this.stats.dom.style, {
      position: 'absolute',
      top: '4px',
      left: '4px',
      zIndex: '1',
    } satisfies Partial<CSSStyleDeclaration>)

    Object.assign(this.info.style, {
      position: 'absolute',
      left: '4px',
      bottom: '4px',
      zIndex: '1',
      margin: '0',
      padding: '4px 6px',
      font: '10px/1.35 ui-monospace, monospace',
      color: '#0f0',
      background: 'rgba(0, 16, 0, 0.75)',
      pointerEvents: 'none',
      whiteSpace: 'pre',
    } satisfies Partial<CSSStyleDeclaration>)
  }

  setVisible(visible: boolean): void {
    if (visible === (this.unsubscribe !== null)) return
    if (visible) {
      this.container.append(this.stats.dom, this.info)
      this.unsubscribe = this.viewport.onRender(this.before, this.after)
      this.updateInfo()
      this.viewport.requestRender()
    } else {
      this.unsubscribe?.()
      this.unsubscribe = null
      this.stats.dom.remove()
      this.info.remove()
    }
  }

  dispose(): void {
    this.setVisible(false)
  }

  private readonly before = (): void => {
    this.stats.begin()
  }

  private readonly after = (): void => {
    this.stats.end()
    // Text updates are throttled; layout churn every frame would itself cost time.
    const now = performance.now()
    if (now - this.lastInfoUpdate > 250) this.updateInfo()
  }

  private updateInfo(): void {
    this.lastInfoUpdate = performance.now()
    const { render, memory } = this.viewport.renderer.info
    const s = this.viewport.size
    this.info.textContent = [
      `calls ${render.calls}  tris ${render.triangles.toLocaleString()}  lines ${render.lines}`,
      `geom ${memory.geometries}  tex ${memory.textures}`,
      `buffer ${s.pixelWidth}×${s.pixelHeight} @${s.pixelRatio.toFixed(2)}x  (${Math.round(s.width)}×${Math.round(s.height)} css)`,
    ].join('\n')
  }
}
