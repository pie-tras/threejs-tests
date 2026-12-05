# Texture pipeline

Converts NASA source imagery (TIFF / PNG / JPG / EXR) into the compressed **KTX2**
textures the orbit viewer loads from `orbit/public/textures/`. Only the generated
`.ktx2` files are committed; the (large) sources stay on your machine.

KTX2 (Basis Universal) textures stay compressed on the GPU: roughly 4–8× less
memory than a decoded JPEG/PNG of the same size, and far smaller downloads. three.js's
`KTX2Loader` transcodes them at load time to whatever the GPU supports (BC7 / BC6H on
desktop, ASTC / ETC on mobile).

## Setup

1. **Python 3.10+** with the packages in `requirements.txt`:

   ```bash
   python3 -m venv .venv && . .venv/bin/activate
   pip install -r requirements.txt
   ```

2. **`basisu`**, the Basis Universal encoder
   ([BinomialLLC/basis_universal](https://github.com/BinomialLLC/basis_universal)),
   on your `PATH` (or pass `--basisu /path/to/basisu`, or `BASISU=...` for the
   build script). Build it from source:

   ```bash
   git clone https://github.com/BinomialLLC/basis_universal.git
   cmake -S basis_universal -B basis_universal/build -DCMAKE_BUILD_TYPE=Release
   cmake --build basis_universal/build -j
   # binary: basis_universal/bin/basisu
   ```

   The scripts use only the formats three.js transcodes: **ETC1S**, **UASTC LDR 4×4**
   and **UASTC HDR 4×4**. Don't switch to basisu's newer XUASTC / ASTC 6×6 modes: the
   transcoder bundled with three.js can't read them.

## Sources folder

Put the downloads in `orbit/texture-sources/`. It's gitignored, and it's outside
`public/`, which Vite copies wholesale into every build: multi-GB TIFFs there would
end up in the COSMOS plugin. The build script's defaults expect the NASA file names
in this layout (override any path with an environment variable of the same name,
e.g. `EARTH_DAY=... ./build-textures.sh earth`):

```text
texture-sources/
  earth/high_detail/world.200406.3x21600x10800_geo.tif   day (Blue Marble NG)
  earth/high_detail/BlackMarble_2016_3km_geo.tif         night
  earth/high_detail/ocean_21600x10800.tif                water mask
  earth/high_detail/gebco_08_rev_elev_21600x10800.tif    elevation (8-bit relief)
  earth/cloud_combined_2048.jpg                          clouds
  moon/high_detail/lroc_color_16bit_srgb_8k.tif          colour
  moon/high_detail/ldem_64.tif                           heights (float km)
  star/starmap_2020_8k.exr                               stars
```

Only the largest version of each source is needed: the script downsizes, including
the 2k Moon tier, so there's no need to resize in GIMP or keep separate low-detail
copies.

## Usage

Edit the source paths at the top of `build-textures.sh`, then:

```bash
./build-textures.sh              # everything
./build-textures.sh moon stars   # some groups (earth | moon | stars)
```

Or run single conversions with `texture_tool.py` (`--help` on each subcommand):

| Subcommand         | For                                      | Output                                        |
| ------------------ | ---------------------------------------- | --------------------------------------------- |
| `color SRC OUT`    | sRGB colour maps                         | UASTC (default) or `--codec etc1s`, mipmapped |
| `gray SRC OUT`     | single-channel data (clouds, water mask) | ETC1S (default) or UASTC, linear              |
| `normal SRC OUT`   | height map → normal map                  | UASTC, linear, normal-map tuned               |
| `starcube SRC OUT` | HDR equirectangular sky → cube map       | UASTC HDR 4×4 cube map                        |

Useful global options:

- `--dry-run` prepares the encoder input and prints the `basisu` command without
  encoding.
- `--keep DIR` saves the intermediate PNG / EXR files. With `--dry-run` that lets you
  inspect a resize or normal bake before spending time on compression.

## Assets

| Output                | Source                                                                                                            | Size                     | Command               |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------ | --------------------- |
| `earth-day.ktx2`      | [Blue Marble Next Generation](https://visibleearth.nasa.gov/collection/1484/blue-marble) (pick a month)           | 8192×4096                | `color`               |
| `earth-night.ktx2`    | [Black Marble 2016](https://earthobservatory.nasa.gov/features/NightLights)                                       | 8192×4096                | `color`               |
| `earth-clouds.ktx2`   | [Blue Marble 2002 clouds](https://visibleearth.nasa.gov/images/57747/blue-marble-clouds)                          | 8192×4096                | `gray`                |
| `earth-water.ktx2`    | water mask (white = water), e.g. the current `specular` map                                                       | 4096×2048                | `gray`                |
| `earth-normal.ktx2`   | elevation: [ETOPO 2022](https://www.ncei.noaa.gov/products/etopo-global-relief-model) or Visible Earth topography | 4096×2048                | `normal --body earth` |
| `moon-color.ktx2`     | [CGI Moon Kit](https://svs.gsfc.nasa.gov/4720) colour (LROC WAC), largest TIFF                                    | 2048×1024                | `color`               |
| `moon-normal.ktx2`    | CGI Moon Kit displacement (LOLA, float km), 64 px/deg                                                             | 2048×1024                | `normal --body moon`  |
| `moon-color-hi.ktx2`  | same as `moon-color`                                                                                              | 8192×4096 (or 4096×2048) | `color`               |
| `moon-normal-hi.ktx2` | same as `moon-normal`                                                                                             | 8192×4096                | `normal --body moon`  |
| `stars.ktx2`          | [Deep Star Maps 2020](https://svs.gsfc.nasa.gov/4851): 8k EXR, **celestial** coordinates                          | 2048 per face            | `starcube`            |

The Moon has two tiers. The 2k pair is always loaded; it's plenty while the Moon is
a small disc. The `-hi` pair is loaded on demand when the camera focuses on the Moon
(about 2 km of surface per screen pixel when it fills a 1080p view; 8k is 1.3 km per
texel). The normal map carries most of the visible detail, so the hi colour map can
be 4096×2048 (`MOON_HI_COLOR_SIZE`) with little visible loss. The 8k normal map
needs the 64 px/degree LOLA file: the 16 px/degree one is only 5760 wide.

Expected GPU memory (decoded to BC7 / BC6H at 1 byte per pixel, plus a third for
mipmaps): about 43 MB per 8192×4096 map, 11 MB per 4096×2048 map, and 32 MB for the
2048 star cube.

- **Sizes.** WebGL's practical ceiling is 8192: integrated and mobile GPUs often
  can't go higher. Sources larger than the output are box-filtered down, so download
  the biggest version; never upscale a smaller source (the tool will, bilinearly, but
  it only adds blur).
- **ETC1S vs UASTC.** UASTC is near-lossless; ETC1S is several times smaller on disk
  but blotchy on smooth gradients. ETC1S suits clouds and masks. Keep UASTC for the
  day / night maps and the normal maps.
- **Colour maps** are resized with Lanczos in sRGB for 8-bit sources (memory-light for
  20k+ maps). 16-bit / float sources, or `--linear-resize`, are averaged in linear
  light instead (more accurate, needs about 12 bytes per source pixel of RAM).

Credit these in the app's about / README when the textures ship: NASA Visible Earth,
NASA Earth Observatory (Black Marble), NOAA NCEI (ETOPO), NASA SVS (CGI Moon Kit:
LRO LROC / LOLA; Deep Star Maps 2020).

## Normal maps (`normal`)

The height map is downsampled to the output size (area filter), then each pixel's
slope is computed in real kilometres: east–west pixel spacing is `R·cos(lat)·Δlon`,
so slopes stay correct toward the poles. The tangent-space normal is written as:

- R = east
- G = north
- B = up

Each component is stored as `0.5 + 0.5 × value`. The viewer's shader rebuilds the
east / north directions from the sphere, so meshes need no tangent attributes.

Height units:

- `--units-km K` (with `--offset`) scales raw values. Examples:
  - ETOPO in metres: `--units-km 0.001`
  - LOLA displacement already in km: the default, 1
- `--range-km MIN MAX` maps a normalised image (0 = black … 1 = white) to heights.
  This is for 8-bit / 16-bit "relief" images whose units aren't stored in the file.

Other options:

- `--flatten-mask water.png` makes oceans perfectly flat, ignoring any bathymetry in
  the elevation source.
- `--blur SIGMA` smooths before differentiating. Use it for 8-bit or JPEG sources,
  whose quantisation steps otherwise show up as terraces.
- `--exaggerate K` multiplies slopes. True scale is subtle on Earth (Everest is 0.14%
  of the radius), so 2–4 can read better at globe scale.

The tool prints slope statistics, as a sanity check on units:

| Body              | Expected median slope | Expected 99th percentile |
| ----------------- | --------------------- | ------------------------ |
| Earth (4096 wide) | ≈ 0.1°                | a few degrees            |
| Moon (2048 wide)  | a few degrees         | ≈ 10–20°                 |

If everything comes out at tens of degrees, or 0.00°, the height scale is off by a
large factor.

`--preview out.png` writes the normal map as a PNG to eyeball. Flat ground is
lavender (128, 128, 255); east-facing slopes are redder, north-facing ones greener.

## Star cube map (`starcube`)

Converts the equirectangular HDR sky into a 6-face cube map in the viewer's world
frame, EME2000 / ICRF:

- +X points to RA 0h.
- +Y points to RA 6h.
- +Z points to the north celestial pole.

The viewer samples it with the EME2000 view direction directly. Faces follow the
OpenGL cube map convention (order +X, −X, +Y, −Y, +Z, −Z).

**Layout detection.** Sky maps differ in where RA 0h sits and which way RA runs:
"seen from inside", RA increases to the left. The tool looks for 18 bright stars
(Sirius, Canopus, Vega, …) under each of the four possible layouts and picks the
one where they land on bright pixels:

```text
layout detection (median log10 peak / 99th percentile at 18 bright stars):
   +2.10  RA 0h at centre, increasing to the left
   +0.05  RA 0h at centre, increasing to the right
   ...
```

A clear winner (a gap of about 0.5 or more) is reliable. If it warns about
ambiguity, pass `--ra-center HOURS` and `--mirror yes|no` explicitly. Use
`--detect-only` to run just this step (fast).

**Resolution.** A 2048 face matches an 8k equirectangular map: 22.7 px per degree,
about what the viewer's 45° field of view shows on a 1080p screen. Larger sources
are box-filtered first, which preserves each star's total brightness. Each cube
texel averages 2×2 samples (`--supersample`).

**Brightness.** Radiance values are kept as-is (HDR); `--scale` multiplies them if
needed. The viewer's exposure / bloom pipeline sets the final brightness.

`--preview out.png` writes a tone-mapped cross unwrap for a quick visual check (+Y
on top, then −X +Z +X −Z across, −Y below). `--preview-exposure` brightens it.

## Loading in the viewer (for reference)

- **Asset URLs.** Textures are loaded from `<base>/textures/`. The base is
  `import.meta.env.BASE_URL` here, and the `__BASE_URL__` define
  (`/tools/<name>`) in a COSMOS tool plugin. COSMOS tools build into `tools/<name>/`
  and Vite copies `public/` there, so the same relative layout works in both.
- **Transcoder.** `KTX2Loader` needs its transcoder (`basis_transcoder.js` +
  `.wasm`, from `three/examples/jsm/libs/basis/`) served next to the app.
- **CSP.** COSMOS's Content-Security-Policy allows what the loader needs:
  `'wasm-unsafe-eval'` for WebAssembly, and `blob:` workers.
