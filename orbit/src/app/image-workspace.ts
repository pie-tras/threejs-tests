import { markRaw, ref, shallowRef, type Ref, type ShallowRef } from 'vue'
import { describeError } from './errors'
import { computeImageStats, type ImageStats } from '../three/image/image-stats'
import type { PixelInfo } from '../three/image/image-view'
import { loadRasterImage, type RasterImage } from '../three/image/raster'
import { defaultStretch, type StretchParams } from '../three/image/stretch'

/** Built-in samples (served from public/textures), keyed by id. */
export const IMAGE_SAMPLES = {
  day: { label: 'Blue Marble (RGB)', url: 'textures/day3600x1800.jpg' },
  elev: { label: 'Elevation (mono)', url: 'textures/elev3600x1800.jpg' },
  night: { label: 'Night lights (RGB)', url: 'textures/night3600x1800.jpg' },
  spec: { label: 'Specular mask (mono)', url: 'textures/specular3800x1800.jpg' },
} as const satisfies Record<string, { label: string; url: string }>
export type SampleId = keyof typeof IMAGE_SAMPLES

export interface ImageWorkspace {
  readonly image: ShallowRef<RasterImage | null>
  readonly stats: ShallowRef<ImageStats | null>
  readonly stretch: Ref<StretchParams | null>
  readonly hover: ShallowRef<PixelInfo | null>
  readonly loading: Ref<boolean>
  readonly error: Ref<string>
  loadSample(id: SampleId): Promise<void>
  loadFile(file: File): Promise<void>
}

/**
 * Image test-app state shared by every image pane and panel (module singleton).
 *
 * Statistics are computed once here and handed to every view of the image. The
 * image and stats are markRaw / shallowRef: sample arrays and histograms are
 * large typed arrays that Vue must not proxy.
 */
function createImageWorkspace(): ImageWorkspace {
  const image = shallowRef<RasterImage | null>(null)
  const stats = shallowRef<ImageStats | null>(null)
  const stretch = ref<StretchParams | null>(null)
  const hover = shallowRef<PixelInfo | null>(null)
  const loading = ref(false)
  const error = ref('')

  async function load(source: Blob | string, name?: string): Promise<void> {
    loading.value = true
    error.value = ''
    try {
      const img = await loadRasterImage(source, name)
      const s = computeImageStats(img)
      // Stats before image: views read both when the image changes.
      stats.value = markRaw(s)
      stretch.value = defaultStretch(img, s)
      image.value = markRaw(img)
    } catch (e) {
      error.value = `Could not load image: ${describeError(e)}`
    } finally {
      loading.value = false
    }
  }

  return {
    image,
    stats,
    stretch,
    hover,
    loading,
    error,
    loadSample: (id) => {
      const s = IMAGE_SAMPLES[id]
      return load(`${import.meta.env.BASE_URL}${s.url}`, s.label)
    },
    loadFile: (file) => load(file, file.name),
  }
}

let workspace: ImageWorkspace | null = null

export function useImageWorkspace(): ImageWorkspace {
  return (workspace ??= createImageWorkspace())
}
