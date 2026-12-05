#!/usr/bin/env bash
# Regenerate every committed texture from local sources. Edit the paths below to
# point at your downloads (see README.md for where each comes from), then run:
#
#   ./build-textures.sh            # all
#   ./build-textures.sh moon stars # only some groups
#
# Outputs go to orbit/public/textures/. Requires basisu on PATH (or BASISU=...).
set -euo pipefail

SRC="${SRC:-$HOME/nasa}"                  # folder with the downloads
EARTH_DAY="$SRC/earth-day.png"            # Blue Marble (Next Generation), any size >= 8192 wide
EARTH_NIGHT="$SRC/earth-night.png"        # Black Marble 2016
EARTH_CLOUDS="$SRC/earth-clouds.png"      # Blue Marble 2002 clouds
EARTH_WATER="$SRC/earth-water.png"        # water mask, white = water
EARTH_ELEV="$SRC/earth-elev.tif"          # elevation (16-bit / float preferred)
EARTH_ELEV_ARGS=(--units-km 0.001)        # metres -> km; for a 0..1 normalised image use: --range-km 0 8.848
MOON_COLOR="$SRC/lroc_color.tif"          # CGI Moon Kit colour, largest available (>= 8192 wide)
MOON_HEIGHT="$SRC/ldem_64.tif"            # CGI Moon Kit displacement, float km; 64 px/deg (23040 wide) for the 8k tier
MOON_HI_COLOR_SIZE="${MOON_HI_COLOR_SIZE:-8192x4096}"  # 4096x2048 saves ~30 MB GPU with little visible loss
STARS="$SRC/starmap_8k.exr"               # SVS 4851, celestial coordinates

HERE="$(cd "$(dirname "$0")" && pwd)"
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
      "${TOOL[@]}" gray "$EARTH_CLOUDS" "$OUT/earth-clouds.ktx2" --size 8192x4096
      "${TOOL[@]}" gray "$EARTH_WATER" "$OUT/earth-water.ktx2" --size 4096x2048
      "${TOOL[@]}" normal "$EARTH_ELEV" "$OUT/earth-normal.ktx2" --size 4096x2048 \
        --body earth "${EARTH_ELEV_ARGS[@]}" --flatten-mask "$EARTH_WATER"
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
