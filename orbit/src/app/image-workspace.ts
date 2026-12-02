import { markRaw, ref, shallowRef } from 'vue'
import { ImageClient, type ImageSummary } from '../three/image/image-client'
import { sanitizeKey } from '../three/keys'
import { computeImageStats, type ImageStats } from '../three/image/image-stats'
import type { PixelInfo } from '../three/image/image-view'
import { loadRasterImage, type RasterImage } from '../three/image/raster'
import { defaultStretch, type StretchParams } from '../three/image/stretch'

/** Built-in samples (served from public/textures). */
export const IMAGE_SAMPLES = [
  { id: 'day', label: 'Blue Marble (RGB)', url: 'textures/day3600x1800.jpg' },
  { id: 'elev', label: 'Elevation (mono)', url: 'textures/elev3600x1800.jpg' },
  { id: 'night', label: 'Night lights (RGB)', url: 'textures/night3600x1800.jpg' },
  { id: 'spec', label: 'Specular mask (mono)', url: 'textures/specular3800x1800.jpg' },
] as const
export type SampleId = (typeof IMAGE_SAMPLES)[number]['id']

/**
 * Where decoding + statistics happen:
 *  - 'server':  upload once; the API decodes (8/16-bit, float), computes stats and
 *               serves them + raw samples. The UI thread only copies typed arrays.
 *  - 'browser': decode with the browser (8-bit formats only) and compute stats on
 *               the UI thread. Kept for comparison and offline use.
 */
export type StatsSource = 'server' | 'browser'

/** Timings of the last load, for comparing the two paths. */
export interface LoadTimings {
  source: StatsSource
  /** Wall time from request to image + stats ready. */
  totalMs: number
  /** Main-thread time spent on statistics (browser path) — 0 for the server path. */
  uiStatsMs: number
  /** Server-side decode / stats time (server path). */
  serverDecodeMs?: number
  serverStatsMs?: number
}

/**
 * Image test-app state shared by every image pane and panel (module singleton).
 * Image and stats are markRaw / shallowRef: big typed arrays Vue must not proxy.
 */
function createImageWorkspace() {
  const client = markRaw(new ImageClient('/api'))
  const source = ref<StatsSource>('server')
  const image = shallowRef<RasterImage | null>(null)
  const stats = shallowRef<ImageStats | null>(null)
  const stretch = ref<StretchParams | null>(null)
  const hover = shallowRef<PixelInfo | null>(null)
  const timings = shallowRef<LoadTimings | null>(null)
  const serverImages = ref<ImageSummary[]>([])
  const loading = ref(false)
  const error = ref('')

  function show(img: RasterImage, s: ImageStats, t: LoadTimings) {
    // Stats before image: views read both when the image changes.
    stats.value = markRaw(s)
    stretch.value = defaultStretch(img, s)
    image.value = markRaw(img)
    timings.value = t
  }

  async function run(task: () => Promise<void>) {
    loading.value = true
    error.value = ''
    try {
      await task()
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loading.value = false
    }
  }

  async function refreshServerImages() {
    try {
      serverImages.value = await client.list()
    } catch {
      serverImages.value = []
    }
  }

  /** Fetch an image that's already on the server: stats + samples in parallel. */
  async function openServerImage(summary: ImageSummary, t0 = performance.now()) {
    const [s, img] = await Promise.all([client.stats(summary.key), client.data(summary)])
    show(img, s, {
      source: 'server',
      totalMs: performance.now() - t0,
      uiStatsMs: 0,
      serverDecodeMs: summary.decodeMs,
      serverStatsMs: summary.statsMs,
    })
  }

  async function loadBlob(blob: Blob, key: string, name: string) {
    const t0 = performance.now()
    if (source.value === 'server') {
      const summary = await client.upload(key, blob, name)
      await openServerImage(summary, t0)
      await refreshServerImages()
    } else {
      const img = await loadRasterImage(blob, name)
      const ts = performance.now()
      const s = computeImageStats(img)
      const uiStatsMs = performance.now() - ts
      show(img, s, { source: 'browser', totalMs: performance.now() - t0, uiStatsMs })
    }
  }

  return {
    source,
    image,
    stats,
    stretch,
    hover,
    timings,
    serverImages,
    loading,
    error,
    refreshServerImages,
    loadSample: (id: SampleId) =>
      run(async () => {
        const s = IMAGE_SAMPLES.find((x) => x.id === id)!
        const res = await fetch(`${import.meta.env.BASE_URL}${s.url}`)
        if (!res.ok) throw new Error(`could not fetch sample (${res.status})`)
        await loadBlob(await res.blob(), `sample-${s.id}`, s.label)
      }),
    loadFile: (file: File) => run(() => loadBlob(file, sanitizeKey(file.name, 'image'), file.name)),
    openServer: (key: string) =>
      run(async () => {
        const summary = serverImages.value.find((i) => i.key === key) ?? (await client.summary(key))
        await openServerImage(summary)
      }),
    removeServer: (key: string) =>
      run(async () => {
        await client.remove(key)
        await refreshServerImages()
      }),
  }
}

let workspace: ReturnType<typeof createImageWorkspace> | null = null

export function useImageWorkspace() {
  return (workspace ??= createImageWorkspace())
}
