#!/usr/bin/env bash
# Regenerate every committed texture from local sources (see README.md for where
# each comes from; paths below), then run:
#
#   ./build-textures.sh            # all
#   ./build-textures.sh moon stars # only some groups
#
# Outputs go to orbit/public/textures/. Requires basisu on PATH (or BASISU=...).
set -euo pipefail

# Sources live in orbit/texture-sources/ (gitignored; never under public/, which
# Vite copies into every build). Defaults match the NASA file names; override any
# path with an environment variable of the same name.
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="${SRC:-$HERE/../../texture-sources}"
: "${EARTH_DAY:=$SRC/earth/high_detail/world.200406.3x21600x10800_geo.tif}"  # Blue Marble NG, June 2004
: "${EARTH_NIGHT:=$SRC/earth/high_detail/BlackMarble_2016_3km_geo.tif}"      # Black Marble 2016 (colour)
: "${EARTH_CLOUDS:=$SRC/earth/cloud_combined_2048.jpg}"                       # Blue Marble 2002 clouds
: "${EARTH_CLOUDS_SIZE:=2048x1024}"   # don't upscale: set to the source size (or 8192x4096 for an 8k source)
: "${EARTH_WATER:=$SRC/earth/high_detail/ocean_21600x10800.tif}"             # white = water
WATER_ARGS=()                          # (--invert) if the mask is white on land
: "${EARTH_ELEV:=$SRC/earth/high_detail/gebco_08_rev_elev_21600x10800.tif}"  # 8-bit relief image
# The 8-bit GEBCO relief image has no stored units: map 0..255 to heights in km and
# blur away its quantisation steps. Check the printed slope stats (README).
EARTH_ELEV_ARGS=(--range-km 0 6.4 --blur 1.0)
FLATTEN_ARGS=()                        # (--flatten-invert) if the water mask is white on land
: "${MOON_COLOR:=$SRC/moon/high_detail/lroc_color_16bit_srgb_8k.tif}"         # CGI Moon Kit colour (16-bit sRGB)
: "${MOON_HEIGHT:=$SRC/moon/high_detail/ldem_64.tif}"                         # CGI Moon Kit LOLA heights, float km, 64 px/deg
: "${MOON_HI_COLOR_SIZE:=8192x4096}"   # 4096x2048 saves ~30 MB GPU with little visible loss
: "${STARS:=$SRC/star/starmap_2020_8k.exr}"                                   # SVS 4851, celestial coordinates

OUT="$HERE/../../public/textures"
TOOL=(python3 "$HERE/texture_tool.py")
[[ -n "${BASISU:-}" ]] && TOOL+=(--basisu "$BASISU")

groups=("$@")
[[ ${#groups[@]} -eq 0 ]] && groups=(earth moon stars)

for g in "${groups[@]}"; do
  case "$g" in
    earth)
      "${TOOL[@]}" color "$EARTH_DAY" "$OUT/earth-day.ktx2" --size 8192x4096
      "${TOOL[@]}" color "$EARTH_NIGHT" "$OUT/earth-night.ktx2" --size 8192x4096
      "${TOOL[@]}" gray "$EARTH_CLOUDS" "$OUT/earth-clouds.ktx2" --size "$EARTH_CLOUDS_SIZE"
      "${TOOL[@]}" gray "$EARTH_WATER" "$OUT/earth-water.ktx2" --size 4096x2048 ${WATER_ARGS[@]+"${WATER_ARGS[@]}"}
      "${TOOL[@]}" normal "$EARTH_ELEV" "$OUT/earth-normal.ktx2" --size 4096x2048 \
        --body earth "${EARTH_ELEV_ARGS[@]}" --flatten-mask "$EARTH_WATER" ${FLATTEN_ARGS[@]+"${FLATTEN_ARGS[@]}"}
      ;;
    moon)
      # Two tiers: 2k always loaded; 8k ("-hi") loaded on demand when the camera
      # focuses the Moon (the normal map carries most of the visible detail).
      "${TOOL[@]}" color "$MOON_COLOR" "$OUT/moon-color.ktx2" --size 2048x1024
      "${TOOL[@]}" normal "$MOON_HEIGHT" "$OUT/moon-normal.ktx2" --size 2048x1024 --body moon
      "${TOOL[@]}" color "$MOON_COLOR" "$OUT/moon-color-hi.ktx2" --size "$MOON_HI_COLOR_SIZE"
      "${TOOL[@]}" normal "$MOON_HEIGHT" "$OUT/moon-normal-hi.ktx2" --size 8192x4096 --body moon
      ;;
    stars)
      "${TOOL[@]}" starcube "$STARS" "$OUT/stars.ktx2" --face 2048 --preview "$HERE/stars-preview.png"
      ;;
    *)
      echo "unknown group: $g (earth | moon | stars)" >&2
      exit 1
      ;;
  esac
done
