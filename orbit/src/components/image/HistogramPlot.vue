<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import type { ImageStats } from '../../three/image/image-stats'
import { buildCurveLut, type StretchParams } from '../../three/image/stretch'

/**
 * Histogram of an image (per channel, raw units) with the stretch's black / white
 * points as draggable handles and its transfer curve drawn between them.
 * Plain 2D canvas — no three.js needed for a chart.
 */
const props = defineProps<{
  stats: ImageStats
  stretch: StretchParams
  logScale?: boolean
}>()
const emit = defineEmits<{ 'update:black': [value: number]; 'update:white': [value: number] }>()

const canvas = useTemplateRef<HTMLCanvasElement>('canvas')
const width = ref(0)
const HEIGHT = 120
const PAD = 6
const CHANNEL_FILL = ['rgba(255,80,80,0.22)', 'rgba(80,220,80,0.22)', 'rgba(90,140,255,0.22)']
const CHANNEL_LINE = ['rgba(255,110,110,0.9)', 'rgba(110,230,110,0.9)', 'rgba(120,160,255,0.9)']

let ro: ResizeObserver | null = null
onMounted(() => {
  const parent = canvas.value?.parentElement
  if (!parent) return
  ro = new ResizeObserver((entries) => {
    const entry = entries[0]
    if (entry) width.value = Math.floor(entry.contentRect.width)
  })
  ro.observe(parent)
})
onBeforeUnmount(() => ro?.disconnect())

/** Plotted value range: the data range, widened to include the black/white points. */
function range(): [number, number] {
  const c = props.stats.combined
  const lo = Math.min(c.min, props.stretch.black)
  const hi = Math.max(c.max, props.stretch.white)
  return hi > lo ? [lo, hi] : [lo, lo + 1]
}
const toX = (v: number, [lo, hi]: [number, number], w: number): number =>
  PAD + ((v - lo) / (hi - lo)) * (w - 2 * PAD)
const fromX = (x: number, [lo, hi]: [number, number], w: number): number =>
  lo + ((x - PAD) / (w - 2 * PAD)) * (hi - lo)

function draw(): void {
  const el = canvas.value
  const w = width.value
  if (!el || w <= 0) return
  const ctx = el.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
  el.width = Math.round(w * dpr)
  el.height = Math.round(HEIGHT * dpr)
  el.style.width = `${w}px`
  el.style.height = `${HEIGHT}px`
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, HEIGHT)
  ctx.fillStyle = 'rgba(0, 0, 0, 0.35)'
  ctx.fillRect(0, 0, w, HEIGHT)

  const r = range()
  const plotH = HEIGHT - 2 * PAD
  const scale = (n: number): number => (props.logScale ? Math.log1p(n) : n)

  // Each channel as a filled step outline: bin i spans its true x extent, so any bin
  // count (256 for 8-bit, up to 4096 for 16-bit / float) draws without gaps.
  const chans = props.stats.channels
  let peak = 0
  for (const ch of chans) for (const n of ch.histogram) peak = Math.max(peak, scale(n))
  const baseY = PAD + plotH
  chans.forEach((ch, c) => {
    ctx.beginPath()
    ctx.moveTo(toX(ch.histMin, r, w), baseY)
    for (let i = 0; i < ch.histogram.length; i++) {
      const y = baseY - (peak > 0 ? (scale(ch.histogram[i]!) / peak) * plotH : 0)
      ctx.lineTo(toX(ch.histMin + i * ch.binWidth, r, w), y)
      ctx.lineTo(toX(ch.histMin + (i + 1) * ch.binWidth, r, w), y)
    }
    ctx.lineTo(toX(ch.histMin + ch.histogram.length * ch.binWidth, r, w), baseY)
    ctx.closePath()
    ctx.fillStyle = chans.length > 1 ? CHANNEL_FILL[c]! : 'rgba(210,210,210,0.6)'
    ctx.fill()
    ctx.strokeStyle = chans.length > 1 ? CHANNEL_LINE[c]! : 'rgba(230,230,230,0.9)'
    ctx.lineWidth = 1
    ctx.stroke()
  })

  // Transfer curve between black and white.
  const xb = toX(props.stretch.black, r, w)
  const xw = toX(props.stretch.white, r, w)
  const lut = buildCurveLut(props.stretch, props.stats, new Float32Array(256))
  ctx.strokeStyle = '#ffcc80'
  ctx.lineWidth = 1.5
  ctx.beginPath()
  lut.forEach((y, i) => {
    const x = xb + (i / (lut.length - 1)) * (xw - xb)
    const py = PAD + plotH - y * plotH
    if (i === 0) ctx.moveTo(x, py)
    else ctx.lineTo(x, py)
  })
  ctx.stroke()

  // Handles
  for (const [x, label] of [
    [xb, 'B'],
    [xw, 'W'],
  ] as const) {
    ctx.strokeStyle = '#fff'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(x + 0.5, PAD)
    ctx.lineTo(x + 0.5, HEIGHT - PAD)
    ctx.stroke()
    ctx.fillStyle = '#fff'
    ctx.font = '10px system-ui'
    ctx.fillText(label, x + 3, PAD + 9)
  }
}

watch(() => [props.stats, props.stretch, props.logScale, width.value], draw, { deep: true })
onMounted(draw)

// Drag the nearer handle.
let dragging: 'black' | 'white' | null = null
function pointerValue(el: HTMLCanvasElement, e: PointerEvent): number {
  return fromX(e.clientX - el.getBoundingClientRect().left, range(), width.value)
}
function onDown(e: PointerEvent): void {
  const el = canvas.value
  if (!el) return
  const r = range()
  const x = e.clientX - el.getBoundingClientRect().left
  const db = Math.abs(x - toX(props.stretch.black, r, width.value))
  const dw = Math.abs(x - toX(props.stretch.white, r, width.value))
  dragging = db <= dw ? 'black' : 'white'
  el.setPointerCapture(e.pointerId)
  onMove(e)
}
function onMove(e: PointerEvent): void {
  const el = canvas.value
  if (dragging === null || !el) return
  const v = pointerValue(el, e)
  if (dragging === 'black') emit('update:black', Math.min(v, props.stretch.white))
  else emit('update:white', Math.max(v, props.stretch.black))
}
function onUp(): void {
  dragging = null
}
</script>

<template>
  <div class="histogram">
    <canvas
      ref="canvas"
      @pointerdown="onDown"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onUp"
    />
  </div>
</template>

<style scoped>
.histogram {
  width: 100%;
}
canvas {
  display: block;
  cursor: ew-resize;
  touch-action: none;
  border: 1px solid #333;
}
</style>
