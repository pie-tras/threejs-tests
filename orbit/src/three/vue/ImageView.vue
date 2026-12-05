<script setup lang="ts">
import { markRaw, toRaw, useTemplateRef, watch } from 'vue'
import type { ImageStats } from '../image/image-stats'
import { ImageView, type PixelInfo } from '../image/image-view'
import type { RasterImage } from '../image/raster'
import type { StretchParams } from '../image/stretch'
import { useSceneView } from './useSceneView'

const props = withDefaults(
  defineProps<{
    /** Image to show (markRaw'd — sample arrays must not be proxied). */
    image?: RasterImage | null
    /** Precomputed statistics for `image` (markRaw'd); computed by the view if absent. */
    imageStats?: ImageStats | null
    stretch?: StretchParams | null
    /** Show the performance overlay. */
    stats?: boolean
    maxPixelRatio?: number
  }>(),
  { image: null, imageStats: null, stretch: null, stats: false, maxPixelRatio: 2 },
)

const emit = defineEmits<{
  /** Statistics of a newly shown image (null when cleared or on error). */
  'image-stats': [stats: ImageStats | null]
  /** Pixel under the pointer, or null. */
  hover: [pixel: PixelInfo | null]
  error: [message: string]
}>()

const container = useTemplateRef<HTMLElement>('container')

const view = useSceneView(
  container,
  (el) =>
    new ImageView(el, {
      maxPixelRatio: props.maxPixelRatio,
      stats: props.stats,
      onHover: (p) => emit('hover', p),
    }),
  (v) => {
    showImage(v, props.image)
    if (props.stretch) v.setStretch(toRaw(props.stretch))
  },
)

function showImage(v: ImageView, img: RasterImage | null): void {
  try {
    const stats = v.setImage(img ? toRaw(img) : null, toRaw(props.imageStats) ?? undefined)
    emit('image-stats', stats ? markRaw(stats) : null)
  } catch (e) {
    emit('image-stats', null)
    emit('error', e instanceof Error ? e.message : String(e))
  }
}

watch(
  () => props.image,
  (img) => view.value && showImage(view.value, img),
)
watch(
  () => props.stretch,
  (s) => s && view.value?.setStretch(toRaw(s)),
  { deep: true },
)
watch(
  () => props.stats,
  (s) => view.value?.setStats(s),
)

defineExpose({
  /** Fit the image to the view. */
  fit: () => view.value?.fit(),
})
</script>

<template>
  <div ref="container" class="scene-view" />
</template>
