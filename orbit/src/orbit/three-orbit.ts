import { Color, PerspectiveCamera, Scene } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { Earth } from './three-earth'
import { EARTH_RADIUS_KM } from './three-util'
import { Viewport, type ViewportOptions } from './three-viewport'

/**
 * Camera interaction tuning, kept in one place.
 *  - dampingFactor: fraction of remaining motion applied per frame. Higher = stops
 *    sooner (snappier); 0.05 is three's default "floaty" feel.
 *  - zoomSpeed: OrbitControls zoom isn't damped, so this sets how far each wheel
 *    notch / pinch moves. 1.0 = 5% of distance per notch.
 */
const CONTROL_SETTINGS = {
  enableDamping: true,
  dampingFactor: 0.2,
  rotateSpeed: 0.9,
  zoomSpeed: 1.6,
  enablePan: false,
  minDistance: EARTH_RADIUS_KM * 1.1,
  maxDistance: EARTH_RADIUS_KM * 60,
} satisfies Partial<OrbitControls>

export interface OrbitRendererOptions extends ViewportOptions {
  /** Base URL for texture assets, e.g. `${import.meta.env.BASE_URL}textures/`. */
  textureBaseUrl: string
  background?: number
}

/**
 * Framework-agnostic entry point: give it a sized container element, call
 * `dispose()` when done. Hosts (Vue, React, plain DOM) wrap only this class.
 *
 * Composition:
 *   Viewport — renderer, canvas sizing, on-demand render loop
 *   Earth    — globe in its body-fixed frame
 *   OrbitControls — camera interaction around the Earth's centre
 */
export class OrbitRenderer {
  readonly viewport: Viewport
  readonly scene = new Scene()
  readonly camera: PerspectiveCamera
  readonly controls: OrbitControls
  readonly earth: Earth

  private readonly unsubscribers: Array<() => void> = []

  constructor(container: HTMLElement, options: OrbitRendererOptions) {
    this.viewport = new Viewport(container, options)
    const { renderer } = this.viewport

    if (!options.alpha) this.scene.background = new Color(options.background ?? 0x000000)

    // Distances are km. Near/far bracket LEO through beyond-GEO comfortably.
    this.camera = new PerspectiveCamera(45, 1, 10, 2_000_000)
    this.camera.up.set(0, 0, 1) // Z-up world; must be set before OrbitControls is built
    this.camera.position.set(EARTH_RADIUS_KM * 3.2, EARTH_RADIUS_KM * 1.2, EARTH_RADIUS_KM * 1.2)
    this.camera.lookAt(0, 0, 0)

    this.controls = new OrbitControls(this.camera, renderer.domElement)
    Object.assign(this.controls, CONTROL_SETTINGS)

    this.earth = new Earth({
      dayTextureUrl: joinUrl(options.textureBaseUrl, 'day3600x1800.jpg'),
      anisotropy: renderer.capabilities.getMaxAnisotropy(),
    })
    this.scene.add(this.earth.object)
    this.earth.ready.then(
      () => this.viewport.requestRender(),
      (err: unknown) => console.error('[OrbitRenderer] failed to load Earth texture', err),
    )

    // Two paths are needed to catch every camera change:
    //  - Input handlers (wheel, drag, keys) call controls.update() synchronously and
    //    emit 'change'. That update also records the "last position", so the frame
    //    loop's update() below would return false for it — wheel zoom in particular
    //    is undamped and would never be drawn without this listener.
    //  - Damping glides happen only in the frame loop's update(), which returns true
    //    while the camera is still moving.
    const onControlsChange = () => this.viewport.requestRender()
    this.controls.addEventListener('change', onControlsChange)
    this.unsubscribers.push(
      () => this.controls.removeEventListener('change', onControlsChange),
      this.viewport.onFrame((dt) => this.controls.update(dt)),
    )

    this.viewport.setView(this.scene, this.camera)
  }

  dispose(): void {
    this.unsubscribers.forEach((u) => u())
    this.controls.dispose()
    this.earth.dispose()
    this.viewport.dispose()
  }
}

function joinUrl(base: string, path: string): string {
  return base.endsWith('/') ? base + path : `${base}/${path}`
}
