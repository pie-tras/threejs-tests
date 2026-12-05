# orbit

Mission viewer: three.js scenes (3D globe, ground track, image processor) in a
Vue 3 + Vuetify app, structured to drop into an OpenC3 COSMOS tool plugin.

## Structure

```
src/three/              framework-agnostic three.js code
  core/                 shared by every scene
    viewport.ts         renderer, canvas sizing (ResizeObserver, DPR), on-demand loop,
                        camera projection on resize (perspective + orthographic)
    scene-view.ts       SceneView base: viewport + scene + camera, controls wiring,
                        stats overlay, ordered disposal
    stats-overlay.ts    three.js Stats + renderer.info in the view's corners
    label-layer.ts      HTML labels at world points (host markup, scene placement,
                        optional line-of-sight occluder)
    hdr-pipeline.ts     HDR rendering: float target, bloom, exposure + tone curve,
                        overlay pass after tone mapping (render layers)
    ktx2.ts             shared KTX2 (Basis Universal) texture loader
    util.ts             disposal, reusable line buffers
  orbit/
    globe-view.ts       GlobeView: Earth, Moon, Sun, stars, OEM spacecraft in 3D (EME2000)
    starfield.ts        star cube map background (HDR, EME2000)
    auto-exposure.ts    analytic exposure meter + eye-like adaptation
    ground-track-view.ts GroundTrackView: day map + night overlay, sub-satellite tracks
    ephemeris*.ts       ephemeris API client, chunk cache, per-view follower
    geo.ts              EME2000 → Earth-fixed near an epoch, ECEF ↔ geodetic (WGS84)
    orbit-math.ts       two-body helpers: period, Kepler propagation, osculating
                        orbit, classical elements
    target-stats.ts     altitude / speed / sub-point / elements of a spacecraft at a time
    labels.ts           label ids shared by views and hosts, GroundStation
    satellite-track.ts  OEM states per spacecraft (chunked, Hermite-interpolated)
  image/                ImageView (raster on a quad, GPU stretch), stats, stretch LUTs
  vue/useSceneView.ts   mounts a SceneView for a component's lifetime
src/components/
  orbit/OrbitView.vue   Orbit tool: owns clock, ephemeris cache, OEM library, ground
                        stations and target; mode select between OrbitGlobe.vue (3D)
                        and GroundTrack.vue (2D)
  orbit/TargetCard.vue  target picker, follow-camera switch, live stats table
  image/ImageProcessor.vue  Image tool: owns image, stats, stretch and its ImageView
src/plugins/vuetify.ts  Vuetify (dark theme, compact defaults; components auto-imported)
src/App.vue             tool tabs
```

Each tab is one tool that owns its state (there is one instance of each); child
components get what they need as props. A scene component is ~50 lines: a
container `<div class="scene-view">`, `useSceneView(container, el => new XView(el,
…))`, and watchers forwarding props to the view's methods. Tabs and the orbit mode
switch use `<KeepAlive>`, so a hidden scene keeps its camera, data and GPU
resources, stops drawing while hidden, and resizes correctly when shown again.

The two orbit modes read the same `SimClock` and share the `EphemerisCache` and the
`SatelliteTrack`s (created per OEM by `useOemLibrary`), so switching mode refetches
nothing.

### HDR rendering (3D globe)

The globe is rendered with real brightness ratios and then exposed like a camera
(`core/hdr-pipeline.ts`, hooked in through `Viewport.setRenderFunction`):

1. The scene (Earth, Moon, Sun, stars) is drawn into a half-float target (4× MSAA).
   Values are linear radiance with a sunlit white surface at about 1; the Sun's
   disc is 300.
2. Bloom (`UnrealBloomPass`): whatever exceeds a display-brightness threshold glows.
   The threshold is divided by the exposure, so the same on-screen brightness
   blooms at any exposure.
3. Exposure (2^EV), then a tone curve, into a second half-float target. The curve
   defaults to Khronos PBR Neutral, which keeps the NASA imagery's colours; AgX and
   ACES are selectable.
4. Overlays are drawn after tone mapping, so their colours match the panel legend
   whatever the exposure. That covers orbit lines, markers and debug axes:
   `LAYER.OVERLAY` objects. They still hide behind Earth and the Moon: those are
   also on `LAYER.OCCLUDER` and redrawn depth-only first.
5. Output to the screen with sRGB encoding.

**Auto-exposure** (`auto-exposure.ts`): each frame, a 24 × 14 grid of view rays
is cast on the CPU against the Earth and Moon spheres. Each hit is given a rough
radiance: the sunlit day albedo × cos(Sun angle), a faint value for the night side,
or the Moon's albedo. An unhidden Sun in frame counts for a little more. From the
mean, the exposure opens up from 0 EV (sunlit Earth fills the view) to +3 EV (deep
space), at half the metered difference so a lit crescent doesn't blow out. It eases
there (0.5 s brightening, 0.25 s darkening) and the render loop idles once it has
settled. No GPU readback is needed. With lit ground in view the stars fall below
black; on the night side and in deep space they come out.

**View options → Rendering (3D)** has auto-exposure (on by default), exposure
(−4…+4 EV; compensation on top of auto-exposure while it's on; click the value
to reset), bloom strength (0 = off), the atmosphere and the tone curve. They're saved in `localStorage` under
`orbit-tool.orbit-view.graphics.v1`.

**Earth surface** (`earth.ts`), in the same radiance units:

- **Land:** the day map × the cosine of the Sun's angle to the terrain normal × the
  sunlight that gets through the atmosphere. Terrain normals come from
  `earth-normal.ktx2`, with relief exaggerated 3× (`EarthLook.relief`); their
  east / north frame is rebuilt from the sphere.
- **Ocean** (from `earth-water.ktx2`): adds Sun glint with a GGX microfacet model.
  Roughness is 0.42, close to measured (Cox–Munk) wave slopes in moderate wind: a
  broad, soft glint rather than a mirror spot. Fresnel uses water's F0 of
  0.02, so it brightens toward the limb at sunrise / sunset.
- **No NaN / Inf in the HDR buffer.** Dot products are clamped before `pow`, NaN /
  Inf pixels are zeroed, and the output is then clamped, in that order: `min(NaN, x)`
  may return `x`. One bad pixel otherwise smears through the bloom blur into a
  flickering black block, or a Sun-like spot.
- **Night:** city lights fade in through civil twilight.

**Atmosphere** (`atmosphere.ts`): single scattering, ray-marched per pixel.

- Rayleigh and Mie scattering plus ozone absorption, with standard Earth
  coefficients (scale heights 8 km and 1.2 km, Mie g 0.8). The top is at 100 km.
- One GLSL model is used in two places:
  - The Earth shader reddens and dims the sunlight reaching the ground, then applies
    haze along the view ray (surface × transmittance + inscattered light).
  - A shell mesh adds the sky glow for view rays that miss the planet. It draws its
    inside faces, so it works with the camera inside the atmosphere too.
- **Transmittance lookup texture.** How much sunlight reaches each point, and how
  reddened it is, is precomputed once into a 256×64 half-float texture (Bruneton's
  (r, μ) parameterisation, 64 samples per texel). Each view sample then costs one
  texture read instead of a march toward the Sun. The edge of the planet's shadow
  is softened over the Sun's angular size.
- **Samples per pixel:** 16 along limb / sky rays, 12 over the surface. Rays
  entirely in the night take a 4-sample transmittance-only path.
- **Cost:** about 40% less than the first version, measured in software rendering
  (where shader cost dominates).
- The blue band and orange sunsets are prominent from low orbit. From a
  whole-Earth view the glow is physically thin (about a pixel), as in DSCOVR
  photos.

Stars come from NASA's Deep Star Maps 2020 as an HDR cube map in the EME2000 frame,
sampled with the view direction, so constellations sit where they are in the sky.
They're scaled to vanish next to the sunlit Earth at 0 EV and show at the +2…+3 EV
that auto-exposure uses away from it.

### Labels, ground stations, target

Both views label the Sun, Moon, spacecraft and ground stations with Vuetify markup
in an overlay; the scene positions each `[data-label]` element every render through
`LabelLayer`, so three.js code stays UI-agnostic. On the globe a label shows only
while there is a direct line of sight from the camera (the segment to the object
misses the Earth — `sphereOccluder`): corner-bracket reticles for spacecraft and, larger
so the disc clears them, for the Sun and Moon (name only, no icon). Ground stations are plain data in `OrbitView.vue`
(`GROUND_STATIONS`: name, geodetic lat / lon); they turn with the globe and sit on
the ground-track map.

View options → Labels has, per group (spacecraft, Sun & Moon, ground stations), a
**Show** toggle (both modes) and an **Occluded** toggle (3D): with it on, a label
stays visible while its object is hidden by the Earth, greyed and italic. The host
opts in per element with `data-label-occluded="show"`; LabelLayer then marks the
element `data-occluded` while blocked instead of hiding it.

The **target** spacecraft is picked in the top bar (or by clicking an OEM in the
list). Its live state is broadcast-style telemetry centred at the top of the scene
(speed km/h, altitude above WGS84, OEM data vs two-body estimate). Every
spacecraft label carries its geodetic latitude / longitude. The panel's orbit card lists the osculating elements
(periapsis / apoapsis altitude, eccentricity, inclination, RAAN, argument of
periapsis, true anomaly, semi-major axis, period).

3D camera modes (top bar, next to the target):

- **Earth** — orbit around Earth's centre.
- **Focus** — centred on the target and carried along with it; rotate /
  zoom work around the craft (kept above the surface).
- **Track** — locked above the target looking straight down at Earth's
  centre, far enough out that the whole disk fits the view, with the craft's
  velocity pointing up the screen. Rotation is off; the mouse wheel zooms along the
  same line (camera height above the craft, from 100 km out to 6× the default).

Only shown OEMs can be targets: hiding the target (eye button on the OEM) moves the
target to the first shown OEM, or to **None** when every OEM is hidden. **None** can
also be picked in the dropdown. With no target there is no HUD and the camera returns
to Earth.

Label options are saved in `localStorage` under
`orbit-tool.orbit-view.label-options.v1` (namespaced: COSMOS tools share an origin).

### Ground track

Plate carrée map in degrees (x = lon, y = geodetic lat). Day/night is computed per
pixel from the Sun direction in the Earth-fixed frame (ANISE Sun + ITRF93
orientation): day texture above the apparent horizon, night lights below civil
twilight (−6°), blended between — the same GLSL (`DAY_NIGHT_GLSL`) shades the 3D
globe, so both views show the same terminator. Each spacecraft's track covers ± one
orbit: solid where it comes from OEM data, dashed where it is a two-body estimate
from the nearest OEM state. Colour is ramped by time — the past orbit greys and
fades out, future passes shift hue away from the satellite colour — so the order
of passes is readable. Dashes are phased by time rather than by distance from the
window start, so they stay pinned to the track instead of crawling.

Sub-solar / sub-lunar points (MDI sun and moon-phase icons), stations and
satellite names are labelled (see above); latitude / longitude graticule labels are
pinned to the visible left and top edges, so they stay readable at any pan / zoom,
and the pointer's lat / lon shows bottom right. Points are taken to the Earth-fixed frame by
spinning the Earth at the sidereal rate from the current ephemeris sample, which is
accurate to well under a metre over a day-long window (`geo.ts`), so one ephemeris
sample serves the whole track.

### Image viewer

Images are kept in raw sample units (`RasterImage`: 8-bit, 16-bit or float; mono
or RGB). Display = curve((x − black) / (white − black)) ^ (1/γ), with black/white
as shader uniforms and the curve as a 1024-entry LUT (linear, sqrt, log, asinh,
histogram equalisation — a custom curve editor would just write the LUT).
Statistics (per-channel histograms, min/max/mean/σ, percentiles) are computed once
on the CPU when an image is loaded.

## Type safety

TypeScript is configured to be as Rust-like as is worth enforcing (rationale in
`eslint.config.ts`):

- **tsconfig**: `strict` + `noUncheckedIndexedAccess` (indexing yields `T | undefined`),
  `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`,
  `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`;
  templates are type-checked (unknown components / directives are errors; declared
  props, events and v-model are typed; native fall-through attributes such as
  `title` on a `v-btn` are allowed, which full `strictTemplates` would reject).
- **ESLint**: typescript-eslint `strictTypeChecked` + `stylisticTypeChecked`, plus
  exhaustive `switch` (no `default` escape for unions), booleans-only conditions,
  no `x!` unwraps (`arr[i]!` index assertions allowed), explicit return types on
  named functions, `prefer-readonly`, no parameter reassignment, unused disable
  directives are errors.
- **No inline JavaScript in templates' event handlers** (COSMOS 7.5+ rejects
  `@click="open = !open"` / `@click="remove(item.key)"`): `v-on` must reference a
  script function (`@click="togglePanel"`); per-item actions go in a child component
  that has the item as a prop (e.g. `OemListItem.vue`). Enforced by a
  `vue/no-restricted-syntax` selector in `eslint.config.ts`.

`npm run type-check && npm run lint` must pass.

## Running with ephemeris data

The renderer gets Sun/Moon positions and Earth/Moon orientation from an ephemeris API. In this
repo that API is mocked by `../anise-util`, which serves real JPL data (DE440s,
`earth_latest_high_prec.bpc`, Moon PA/FK kernels) through ANISE. Start it first; the Vite dev server
proxies `/api` to it.

```sh
cd ../anise-util && cargo run --release -- serve   # http://127.0.0.1:8787
cargo run --release -- check                       # optional: verify frame conventions
```

### Textures

Globe, Moon and star textures are KTX2 files in `public/textures/`, generated from
NASA sources with the scripts in [`tools/textures/`](tools/textures/README.md)
(only the generated files are committed).

They stay compressed on the GPU, which needs the Basis transcoder
(`public/basis/basis_transcoder.{js,wasm}`, copied from three). Re-copy it after
upgrading three, since its version must match three's `KTX2Loader`:

```bash
npm run sync:basis
```

Views take an `assetBaseUrl` (`import.meta.env.BASE_URL` here). In a COSMOS tool,
pass the `__BASE_URL__` define plus `/`: Vite copies `public/` into the tool's
output folder, so `textures/` and `basis/` resolve the same way.

### OEMs

Upload a CCSDS OEM from the Spacecraft panel (or `curl --data-binary @file.oem -X POST
localhost:8787/oem/<key>`). The API parses it with ANISE, transforms it to EME2000
and keeps it **in memory** under `<key>` (lost on restart — production will persist
them). Views then fetch interpolated states (`GET /oem/<key>/states`) in chunks and
draw each spacecraft with its path over ± half an orbit, within the OEM's coverage.

On first run ANISE downloads the kernels from `naif.jpl.nasa.gov` and
`public-data.nyxspace.com` and caches them locally.

### Coordinate conventions

- World frame: **EME2000** (J2000), Earth-centred, kilometres, Z = celestial north.
  OEM states in EME2000 can be added to the scene as-is.
- Time: UTC Unix milliseconds everywhere in the frontend; the API converts to TDB.
- Earth mesh is in its body-fixed frame (X = 0° lon, Y = 90°E, Z = north), rotated
  into EME2000 by the ITRF93 → EME2000 rotation (IAU_EARTH outside ITRF93 coverage).
- The Moon is a physical sphere at its geometric position, oriented by MOON_ME
  (DE440; +X toward the mean sub-Earth point), and lit by the Sun.
- The Sun is drawn at its exact angular size from the camera (as a proxy just inside
  the far plane); the directional light points along Sun → Earth.
- Camera "up" defaults to the ecliptic pole (view only; the frame stays EME2000).

## Vue / Vite template notes

This template should help get you started developing with Vue 3 in Vite.

## Recommended IDE Setup

[VS Code](https://code.visualstudio.com/) + [Vue (Official)](https://marketplace.visualstudio.com/items?itemName=Vue.volar) (and disable Vetur).

## Recommended Browser Setup

- Chromium-based browsers (Chrome, Edge, Brave, etc.):
  - [Vue.js devtools](https://chromewebstore.google.com/detail/vuejs-devtools/nhdogjmejiglipccpnnnanhbledajbpd)
  - [Turn on Custom Object Formatter in Chrome DevTools](http://bit.ly/object-formatters)
- Firefox:
  - [Vue.js devtools](https://addons.mozilla.org/en-US/firefox/addon/vue-js-devtools/)
  - [Turn on Custom Object Formatter in Firefox DevTools](https://fxdx.dev/firefox-devtools-custom-object-formatters/)

## Type Support for `.vue` Imports in TS

TypeScript cannot handle type information for `.vue` imports by default, so we replace the `tsc` CLI with `vue-tsc` for type checking. In editors, we need [Volar](https://marketplace.visualstudio.com/items?itemName=Vue.volar) to make the TypeScript language service aware of `.vue` types.

## Customize configuration

See [Vite Configuration Reference](https://vite.dev/config/).

## Project Setup

```sh
npm install
```

### Compile and Hot-Reload for Development

```sh
npm run dev
```

### Type-Check, Compile and Minify for Production

```sh
npm run build
```

### Lint with [ESLint](https://eslint.org/)

```sh
npm run lint
```
