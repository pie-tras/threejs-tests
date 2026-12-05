import { markRaw, onBeforeUnmount, onMounted, shallowRef, type Ref, type ShallowRef } from 'vue'
import type { SceneView } from '../core/scene-view'
import './scene-container.css'

/**
 * Mount a SceneView into a container element for the lifetime of the calling
 * component.
 *
 *   <div ref="container" class="scene-view" />      (class from scene-container.css)
 *
 *   const container = useTemplateRef<HTMLDivElement>('container')
 *   const view = useSceneView(container, (el) => new OrbitView(el, {...}))
 *   watch(() => props.debug, (d) => view.value?.setDebug(d))
 *
 * The view lives in a shallowRef and is marked raw: Vue must never deep-proxy
 * three.js objects (proxies break identity checks and are slow). `onReady` runs
 * once after creation — use it to push initial prop values.
 *
 * Works with <KeepAlive>: a deactivated component keeps its view (camera, loaded
 * data, GPU resources). While detached its container is 0×0, so the viewport keeps
 * its buffer and stops drawing; it resumes and resizes when re-attached.
 */
export function useSceneView<V extends SceneView>(
  container: Readonly<Ref<HTMLElement | null>>,
  create: (el: HTMLElement) => V,
  onReady?: (view: V) => void,
): ShallowRef<V | null> {
  const view: ShallowRef<V | null> = shallowRef(null)

  onMounted(() => {
    const el = container.value
    if (!el) throw new Error('useSceneView: container element is not mounted')
    const v = create(el)
    markRaw(v) // flags the instance in place; keep the original (typed) reference
    view.value = v
    onReady?.(v)
  })

  onBeforeUnmount(() => {
    view.value?.dispose()
    view.value = null
  })

  return view
}
