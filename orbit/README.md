# orbit

Three.js OEM orbit renderer (Vue test app).

## Running with ephemeris data

The renderer gets Sun/Moon positions and Earth/Moon orientation from an ephemeris API. In this
repo that API is mocked by `../anise-util`, which serves real JPL data (DE440s,
`earth_latest_high_prec.bpc`, Moon PA/FK kernels) through ANISE. Start it first; the Vite dev server
proxies `/api` to it.

```sh
cd ../anise-util && cargo run --release -- serve   # http://127.0.0.1:8787
cargo run --release -- check                       # optional: verify frame conventions
```

### OEMs

Upload a CCSDS OEM from the sidebar (or `curl --data-binary @file.oem -X POST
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
