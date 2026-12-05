import { onBeforeUnmount, ref, type Ref } from 'vue'
import type { SimClock } from '../../three/orbit/sim-clock'

/**
 * Reactive whole-second time from a SimClock, scoped to the calling component.
 *
 * Use it only in small leaf components: every tick re-renders the component that
 * reads it (up to every frame at high rates), which disturbs anything else in the
 * same template — e.g. an open native <select> flickers when its bindings are
 * re-applied each render.
 */
export function useSimTime(clock: SimClock): { timeMs: Ref<number> } {
  const timeMs = ref(clock.nowSecond())
  const stop = clock.onTick((t) => (timeMs.value = t))
  onBeforeUnmount(stop)
  return { timeMs }
}
