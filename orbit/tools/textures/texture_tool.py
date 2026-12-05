#!/usr/bin/env python3
"""
Convert source imagery (TIFF / PNG / JPG / EXR) into the KTX2 textures the orbit
viewer loads. Only the generated .ktx2 files are committed; sources stay local.

Subcommands (see README.md for the recommended command per asset):

  color     sRGB colour map (Earth day / night, Moon colour)  -> UASTC or ETC1S
  gray      single-channel data map (clouds, water mask)      -> ETC1S or UASTC, linear
  normal    height map -> tangent-space normal map            -> UASTC, linear, normal-map tuned
  starcube  HDR equirectangular sky (EXR) -> HDR cube map     -> UASTC HDR 4x4

Compression is done by Basis Universal's `basisu` CLI (must be on PATH or given
with --basisu). Only formats three.js's KTX2Loader transcodes are produced:
ETC1S, UASTC LDR 4x4 and UASTC HDR 4x4.

Conventions shared with the viewer's shaders:
  * Equirectangular maps: column 0 = 180 deg W (longitude -180), increasing east;
    row 0 = north pole. (Standard NASA layout: 0 deg longitude at the centre.)
  * Normal maps: R = east, G = north, B = up (local surface frame), each stored as
    0.5 + 0.5 * component. The shader rebuilds east / north from the sphere.
  * Star cube map: faces in +X, -X, +Y, -Y, +Z, -Z order using the OpenGL cube map
    face convention, in the EME2000 / ICRF frame (+X -> RA 0h, +Z -> north
    celestial pole). Sample it with the EME2000 view direction directly.
"""

from __future__ import annotations

import argparse
import math
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

import numpy as np

# --------------------------------------------------------------------------------------
# Image I/O
# --------------------------------------------------------------------------------------


def load_array(path: Path) -> np.ndarray:
    """Load an image as a numpy array (H, W) or (H, W, C), keeping its native dtype."""
    suffix = path.suffix.lower()
    if suffix in (".tif", ".tiff"):
        import tifffile

        arr = tifffile.imread(path)
    elif suffix == ".exr":
        arr = _load_exr(path)
    else:
        from PIL import Image

        Image.MAX_IMAGE_PIXELS = None  # NASA maps exceed Pillow's bomb guard
        with Image.open(path) as im:
            if im.mode == "P":
                im = im.convert("RGBA" if "transparency" in im.info else "RGB")
            arr = np.asarray(im)
    if arr.ndim == 3 and arr.shape[0] in (1, 3, 4) and arr.shape[2] > 4:
        arr = np.moveaxis(arr, 0, -1)  # planar TIFF (C, H, W) -> (H, W, C)
    return arr


def _load_exr(path: Path) -> np.ndarray:
    import OpenEXR

    with OpenEXR.File(str(path)) as f:
        channels = f.channels()
        if "RGB" in channels:
            arr = channels["RGB"].pixels
        elif "RGBA" in channels:
            arr = channels["RGBA"].pixels[..., :3]
        elif all(c in channels for c in "RGB"):
            arr = np.stack([channels[c].pixels for c in "RGB"], axis=-1)
        elif "Y" in channels:
            arr = channels["Y"].pixels
        else:
            raise SystemExit(f"{path}: no RGB / Y channels (found {sorted(channels)})")
    return np.asarray(arr, dtype=np.float32)


def to_unit_float(arr: np.ndarray) -> np.ndarray:
    """Integer images -> float32 in [0, 1]; float images are returned as float32."""
    if np.issubdtype(arr.dtype, np.integer):
        return arr.astype(np.float32) / float(np.iinfo(arr.dtype).max)
    return arr.astype(np.float32, copy=False)


def first_channel(arr: np.ndarray) -> np.ndarray:
    return arr if arr.ndim == 2 else arr[..., 0]


def luminance(arr: np.ndarray) -> np.ndarray:
    if arr.ndim == 2:
        return arr
    rgb = arr[..., :3].astype(np.float32)
    return rgb[..., 0] * 0.2126 + rgb[..., 1] * 0.7152 + rgb[..., 2] * 0.0722


def save_png(path: Path, arr: np.ndarray) -> None:
    """Save float [0, 1] (H, W) or (H, W, 3) as 8-bit PNG."""
    from PIL import Image

    u8 = np.clip(np.rint(arr * 255.0), 0, 255).astype(np.uint8)
    Image.fromarray(u8).save(path, compress_level=1)


def save_exr(path: Path, rgb: np.ndarray) -> None:
    """Save float32 (H, W, 3) as a ZIP-compressed EXR (readable by basisu's TinyEXR)."""
    import OpenEXR

    header = {"compression": OpenEXR.ZIP_COMPRESSION, "type": OpenEXR.scanlineimage}
    channels = {"RGB": np.ascontiguousarray(rgb, dtype=np.float32)}
    with OpenEXR.File(header, channels) as f:
        f.write(str(path))


# --------------------------------------------------------------------------------------
# Resampling
# --------------------------------------------------------------------------------------


def parse_size(text: str) -> tuple[int, int]:
    try:
        w, h = (int(v) for v in text.lower().split("x"))
    except ValueError:
        raise argparse.ArgumentTypeError(f"size must look like 4096x2048, got {text!r}")
    if w % 4 or h % 4:
        raise argparse.ArgumentTypeError("width and height must be multiples of 4 (block size)")
    return w, h


def resample(arr: np.ndarray, width: int, height: int, wrap_x: bool = True) -> np.ndarray:
    """
    Resize a float array (H, W[, C]). Downsampling averages exact pixel footprints
    (box / area filter, so point features such as stars keep their total energy);
    upsampling interpolates bilinearly.
    """
    arr = arr.astype(np.float32, copy=False)
    arr = _resample_axis(arr, height, axis=0, wrap=False)
    return _resample_axis(arr, width, axis=1, wrap=wrap_x)


def _resample_axis(arr: np.ndarray, n_out: int, axis: int, wrap: bool) -> np.ndarray:
    n_in = arr.shape[axis]
    if n_out == n_in:
        return arr
    moved = np.moveaxis(arr, axis, 0)
    if n_out < n_in:
        out = _area_down(moved, n_out)
    else:
        out = _linear_up(moved, n_out, wrap)
    return np.moveaxis(out, 0, axis)


def _area_down(arr: np.ndarray, n_out: int, budget: float = 64e6) -> np.ndarray:
    """Area-average along axis 0 using prefix sums at fractional pixel edges."""
    n_in = arr.shape[0]
    edges = np.linspace(0.0, n_in, n_out + 1)
    lo = np.floor(edges).astype(np.int64)
    frac = edges - lo
    out = np.empty((n_out,) + arr.shape[1:], dtype=np.float32)
    flat = arr.reshape(n_in, -1)
    out_flat = out.reshape(n_out, -1)
    step = max(1, int(budget // n_in))  # columns per pass (~0.5 GB of float64 work arrays)
    for c0 in range(0, flat.shape[1], step):
        block = flat[:, c0 : c0 + step].astype(np.float64)
        csum = np.zeros((n_in + 1, block.shape[1]), dtype=np.float64)
        np.cumsum(block, axis=0, out=csum[1:])
        # C(x) = csum[floor x] + frac * row[floor x]  (row index clamped at the end)
        row = np.vstack([block, block[-1:]])
        c_at = csum[lo] + frac[:, None] * row[np.minimum(lo, n_in)]
        out_flat[:, c0 : c0 + block.shape[1]] = (np.diff(c_at, axis=0) / np.diff(edges)[:, None]).astype(
            np.float32
        )
    return out


def _linear_up(arr: np.ndarray, n_out: int, wrap: bool) -> np.ndarray:
    n_in = arr.shape[0]
    x = (np.arange(n_out) + 0.5) * (n_in / n_out) - 0.5
    x0 = np.floor(x).astype(np.int64)
    t = (x - x0).astype(np.float32)
    if wrap:
        a, b = x0 % n_in, (x0 + 1) % n_in
    else:
        a, b = np.clip(x0, 0, n_in - 1), np.clip(x0 + 1, 0, n_in - 1)
    shape = (n_out,) + (1,) * (arr.ndim - 1)
    return arr[a] * (1 - t).reshape(shape) + arr[b] * t.reshape(shape)


def gaussian_blur(arr: np.ndarray, sigma: float, wrap_x: bool = True) -> np.ndarray:
    """Separable Gaussian blur of a 2D array (wraps in x, clamps in y)."""
    if sigma <= 0:
        return arr
    radius = max(1, int(math.ceil(sigma * 3)))
    k = np.exp(-0.5 * (np.arange(-radius, radius + 1) / sigma) ** 2)
    k /= k.sum()
    out = np.zeros_like(arr, dtype=np.float32)
    padded = np.pad(arr, ((0, 0), (radius, radius)), mode="wrap" if wrap_x else "edge")
    for i, w in enumerate(k):
        out += w * padded[:, i : i + arr.shape[1]]
    padded = np.pad(out, ((radius, radius), (0, 0)), mode="edge")
    out2 = np.zeros_like(out)
    for i, w in enumerate(k):
        out2 += w * padded[i : i + arr.shape[0], :]
    return out2


def srgb_to_linear(c: np.ndarray) -> np.ndarray:
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1 / 2.4) - 0.055)


# --------------------------------------------------------------------------------------
# basisu
# --------------------------------------------------------------------------------------


@dataclass
class Encoder:
    exe: str | None  # None: dry run (print the command, skip encoding)
    keep: Path | None

    @classmethod
    def from_args(cls, args: argparse.Namespace) -> "Encoder":
        if args.dry_run:
            return cls(None, Path(args.keep) if args.keep else None)
        exe = args.basisu or shutil.which("basisu")
        if not exe:
            raise SystemExit(
                "basisu not found: install Basis Universal (https://github.com/BinomialLLC/basis_universal) "
                "and put it on PATH, or pass --basisu /path/to/basisu"
            )
        return cls(exe, Path(args.keep) if args.keep else None)

    def run(self, inputs: list[Path], out: Path, flags: list[str]) -> None:
        cmd = [self.exe or "basisu", "-ktx2", *flags, "-output_file", str(out)]
        for p in inputs:
            cmd += ["-file", str(p)]
        print("+", " ".join(cmd), flush=True)
        if self.keep:
            self.keep.mkdir(parents=True, exist_ok=True)
            for p in inputs:
                shutil.copy2(p, self.keep / p.name)
            print(f"kept intermediates in {self.keep}")
        if self.exe is None:
            print("dry run: not encoding")
            return
        out.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(cmd, check=True)
        size = out.stat().st_size / 1e6
        print(f"wrote {out} ({size:.1f} MB)")


def ldr_flags(codec: str, quality: int, linear: bool, normal_map: bool = False) -> list[str]:
    flags = ["-mipmap", "-linear" if linear else "-srgb"]
    if codec == "uastc":
        # UASTC LDR 4x4 (~8 bpp before Zstandard); -lambda enables RDO for smaller files.
        flags += ["-uastc", "-uastc_level", "2"]
        if quality < 100:
            flags += ["-lambda", f"{(100 - quality) / 25:.2f}"]
    else:
        flags += ["-etc1s", "-quality", str(quality)]
    if normal_map:
        flags.append("-normal_map")
    return flags


# --------------------------------------------------------------------------------------
# Subcommands
# --------------------------------------------------------------------------------------


def cmd_color(args: argparse.Namespace) -> None:
    enc = Encoder.from_args(args)
    w, h = args.size
    from PIL import Image

    src = load_array(args.src)
    if src.ndim == 2:
        src = np.repeat(src[..., None], 3, axis=2)
    src = src[..., :3]
    with tempfile.TemporaryDirectory() as tmp:
        png = Path(tmp) / (args.out.stem + ".png")
        if src.dtype == np.uint8 and not args.linear_resize:
            # 8-bit path (memory-light for 20k+ maps): Pillow's Lanczos in sRGB space.
            im = Image.fromarray(np.ascontiguousarray(src))
            if im.size != (w, h):
                im = im.resize((w, h), Image.Resampling.LANCZOS, reducing_gap=3.0)
            im.save(png, compress_level=1)
        else:
            # Float path (16-bit / float sources or --linear-resize): average in linear
            # light, the physically right way to combine bright and dark detail.
            rgb = srgb_to_linear(np.clip(to_unit_float(src), 0, 1))
            save_png(png, linear_to_srgb(resample(rgb, w, h)))
        enc.run([png], args.out, ldr_flags(args.codec, args.quality, linear=False))


def cmd_gray(args: argparse.Namespace) -> None:
    enc = Encoder.from_args(args)
    w, h = args.size
    v = luminance(to_unit_float(load_array(args.src)))
    if args.invert:
        v = 1.0 - v
    v = np.clip(resample(v, w, h), 0, 1)
    with tempfile.TemporaryDirectory() as tmp:
        png = Path(tmp) / (args.out.stem + ".png")
        save_png(png, v)
        enc.run([png], args.out, ldr_flags(args.codec, args.quality, linear=True))


def height_km(args: argparse.Namespace) -> np.ndarray:
    raw = first_channel(load_array(args.src))
    if args.range_km is not None:
        lo, hi = args.range_km
        return lo + to_unit_float(raw) * (hi - lo)  # normalised image -> km
    return (raw.astype(np.float32) - args.offset) * args.units_km


def bake_normals(h_km: np.ndarray, radius_km: float, exaggerate: float) -> np.ndarray:
    """Equirectangular heights (km, row 0 = north) -> unit normals (east, north, up)."""
    rows, cols = h_km.shape
    dlon = 2 * math.pi / cols
    dlat = math.pi / rows
    lat = math.pi / 2 - (np.arange(rows) + 0.5) * dlat
    coslat = np.maximum(np.cos(lat), 1e-3)[:, None]
    # Central differences: east wraps around the antimeridian, north clamps at the poles.
    dh_east = (np.roll(h_km, -1, axis=1) - np.roll(h_km, 1, axis=1)) / (2 * radius_km * coslat * dlon)
    up = np.vstack([h_km[:1], h_km[:-1]])  # row above (north)
    down = np.vstack([h_km[1:], h_km[-1:]])
    dh_north = (up - down) / (2 * radius_km * dlat)
    n = np.stack([-exaggerate * dh_east, -exaggerate * dh_north, np.ones_like(h_km)], axis=-1)
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    return n.astype(np.float32)


BODY_RADIUS_KM = {"earth": 6371.0088, "moon": 1737.4}


def cmd_normal(args: argparse.Namespace) -> None:
    enc = Encoder.from_args(args)
    w, h = args.size
    hk = resample(height_km(args), w, h)
    hk = gaussian_blur(hk, args.blur)
    radius = args.radius_km or BODY_RADIUS_KM[args.body]
    n = bake_normals(hk, radius, args.exaggerate)
    if args.flatten_mask:
        m = resample(luminance(to_unit_float(load_array(args.flatten_mask))), w, h)
        if args.flatten_invert:
            m = 1.0 - m
        flat = np.clip((m - args.mask_threshold) / max(1e-6, 1 - args.mask_threshold), 0, 1)[..., None]
        n = n * (1 - flat) + np.array([0, 0, 1], np.float32) * flat
        n /= np.linalg.norm(n, axis=-1, keepdims=True)
    slope = np.degrees(np.arccos(np.clip(n[..., 2], -1, 1)))
    print(f"slopes: median {np.median(slope):.2f} deg, 99th pct {np.percentile(slope, 99):.2f} deg, max {slope.max():.1f} deg")
    with tempfile.TemporaryDirectory() as tmp:
        png = Path(tmp) / (args.out.stem + ".png")
        save_png(png, n * 0.5 + 0.5)
        if args.preview:
            save_png(args.preview, n * 0.5 + 0.5)
        enc.run([png], args.out, ldr_flags("uastc", args.quality, linear=True, normal_map=True))


# --- Star cube map --------------------------------------------------------------------

# Bright stars (J2000 RA hours, Dec degrees) used to detect the map's layout.
BRIGHT_STARS = {
    "Sirius": (6.7525, -16.716),
    "Canopus": (6.3992, -52.696),
    "Arcturus": (14.2610, 19.182),
    "Vega": (18.6156, 38.784),
    "Capella": (5.2782, 45.998),
    "Rigel": (5.2423, -8.202),
    "Procyon": (7.6550, 5.225),
    "Betelgeuse": (5.9195, 7.407),
    "Achernar": (1.6286, -57.237),
    "Altair": (19.8464, 8.868),
    "Aldebaran": (4.5987, 16.509),
    "Antares": (16.4901, -26.432),
    "Spica": (13.4199, -11.161),
    "Pollux": (7.7553, 28.026),
    "Fomalhaut": (22.9608, -29.622),
    "Deneb": (20.6905, 45.280),
    "Regulus": (10.1395, 11.967),
    "Acrux": (12.4433, -63.099),
}


@dataclass(frozen=True)
class SkyLayout:
    """How RA maps to image columns: RA at the centre column, and its direction."""

    center_hours: float
    mirrored: bool  # True: RA increases to the LEFT (sky seen from inside, NASA SVS style)

    def ra_dec_to_px(self, ra_h: np.ndarray, dec_deg: np.ndarray, w: int, h: int) -> tuple[np.ndarray, np.ndarray]:
        d = ((ra_h - self.center_hours + 12) % 24) - 12  # hours from centre, [-12, 12)
        u = 0.5 - d / 24 if self.mirrored else 0.5 + d / 24
        x = (u % 1.0) * w - 0.5
        y = (90 - dec_deg) / 180 * h - 0.5
        return x, y

    def describe(self) -> str:
        side = "left" if self.mirrored else "right"
        return f"RA {self.center_hours:g}h at centre, increasing to the {side}"


LAYOUTS = [SkyLayout(c, m) for c in (0.0, 12.0) for m in (True, False)]


def detect_layout(sky_lum: np.ndarray) -> SkyLayout:
    h, w = sky_lum.shape
    ref = float(np.percentile(sky_lum, 99.0)) or 1e-12
    win = max(2, int(round(w / 360 * 0.4)))  # +-0.4 deg search window
    ra = np.array([v[0] for v in BRIGHT_STARS.values()])
    dec = np.array([v[1] for v in BRIGHT_STARS.values()])
    scores = []
    for layout in LAYOUTS:
        xs, ys = layout.ra_dec_to_px(ra, dec, w, h)
        peaks = []
        for x, y in zip(xs, ys):
            xi, yi = int(round(x)), int(round(y))
            cols = np.arange(xi - win, xi + win + 1) % w
            rows = np.clip(np.arange(yi - win, yi + win + 1), 0, h - 1)
            peaks.append(sky_lum[np.ix_(rows, cols)].max() / ref)
        scores.append((float(np.median(np.log10(np.maximum(peaks, 1e-6)))), layout))
    scores.sort(key=lambda s: -s[0])
    print("layout detection (median log10 peak / 99th percentile at 18 bright stars):")
    for s, layout in scores:
        print(f"  {s:+6.2f}  {layout.describe()}")
    best, second = scores[0][0], scores[1][0]
    if best - second < 0.5:
        print("warning: layout detection is ambiguous; pass --ra-center/--mirror explicitly", file=sys.stderr)
    return scores[0][1]


# OpenGL cube map faces: direction for face coords (s, t) in [-1, 1], with t = -1 on
# the first (top) row in memory and s = -1 on the first column.
CUBE_FACES = {
    "px": lambda s, t: (np.ones_like(s), -t, -s),
    "nx": lambda s, t: (-np.ones_like(s), -t, s),
    "py": lambda s, t: (s, np.ones_like(s), t),
    "ny": lambda s, t: (s, -np.ones_like(s), -t),
    "pz": lambda s, t: (s, -t, np.ones_like(s)),
    "nz": lambda s, t: (-s, -t, -np.ones_like(s)),
}


def sample_equirect(sky: np.ndarray, layout: SkyLayout, dx, dy, dz) -> np.ndarray:
    """Bilinear sample of the sky at EME2000 directions (x -> RA 0h, z -> north)."""
    h, w = sky.shape[:2]
    ra_h = (np.degrees(np.arctan2(dy, dx)) / 15.0) % 24
    dec = np.degrees(np.arcsin(np.clip(dz / np.sqrt(dx * dx + dy * dy + dz * dz), -1, 1)))
    x, y = layout.ra_dec_to_px(ra_h, dec, w, h)
    x0 = np.floor(x).astype(np.int64)
    y0 = np.floor(y).astype(np.int64)
    tx = (x - x0)[..., None].astype(np.float32)
    ty = (y - y0)[..., None].astype(np.float32)
    xa, xb = x0 % w, (x0 + 1) % w
    ya, yb = np.clip(y0, 0, h - 1), np.clip(y0 + 1, 0, h - 1)
    top = sky[ya, xa] * (1 - tx) + sky[ya, xb] * tx
    bot = sky[yb, xa] * (1 - tx) + sky[yb, xb] * tx
    return top * (1 - ty) + bot * ty


def render_face(sky: np.ndarray, layout: SkyLayout, face: str, n: int, ss: int, rows_per_chunk: int = 128) -> np.ndarray:
    out = np.zeros((n, n, 3), dtype=np.float32)
    offs = (np.arange(ss) + 0.5) / ss
    for r0 in range(0, n, rows_per_chunk):
        r1 = min(n, r0 + rows_per_chunk)
        acc = np.zeros((r1 - r0, n, 3), dtype=np.float32)
        for oy in offs:
            t = ((np.arange(r0, r1) + oy) / n * 2 - 1)[:, None]
            for ox in offs:
                s = ((np.arange(n) + ox) / n * 2 - 1)[None, :]
                ss_, tt = np.broadcast_arrays(s, t)
                dx, dy, dz = CUBE_FACES[face](ss_, tt)
                acc += sample_equirect(sky, layout, dx, dy, dz)
        out[r0:r1] = acc / (ss * ss)
    return out


def tonemap_preview(rgb: np.ndarray, exposure: float) -> np.ndarray:
    x = rgb * exposure
    return linear_to_srgb(x / (1 + x))


def cmd_starcube(args: argparse.Namespace) -> None:
    sky = load_array(args.src).astype(np.float32)
    if sky.ndim == 2:
        sky = np.repeat(sky[..., None], 3, axis=2)
    sky = sky[..., :3] * args.scale
    h, w = sky.shape[:2]
    print(f"source {w}x{h}, luminance min {sky.min():.3g} median {np.median(luminance(sky)):.3g} max {sky.max():.3g}")

    if args.ra_center is None or args.mirror is None:
        layout = detect_layout(luminance(sky))
        if args.ra_center is not None:
            layout = SkyLayout(args.ra_center, layout.mirrored)
        if args.mirror is not None:
            layout = SkyLayout(layout.center_hours, args.mirror == "yes")
    else:
        layout = SkyLayout(args.ra_center, args.mirror == "yes")
    print(f"using layout: {layout.describe()}")
    if args.detect_only:
        return

    n = args.face
    # Prefilter very large sources down to ~2 source px per cube texel (area filter
    # keeps star energy), so the supersampled lookups below don't alias.
    target_w = 4 * n * 2
    if w > target_w * 1.25:
        print(f"prefiltering source to {target_w}x{target_w // 2}")
        sky = resample(sky, target_w, target_w // 2)

    enc = Encoder.from_args(args)
    with tempfile.TemporaryDirectory() as tmp:
        files = []
        faces = {}
        for face in ("px", "nx", "py", "ny", "pz", "nz"):
            print(f"rendering face {face} ({n}x{n}, {args.supersample}x{args.supersample} samples/texel)", flush=True)
            img = render_face(sky, layout, face, n, args.supersample)
            faces[face] = img
            path = Path(tmp) / f"{args.out.stem}_{face}.exr"
            save_exr(path, img)
            files.append(path)
        if args.preview:
            write_cross_preview(args.preview, faces, args.preview_exposure)
        flags = ["-hdr", "-cubemap", "-mipmap", "-uastc_level", str(args.level)]
        enc.run(files, args.out, flags)


def write_cross_preview(path: Path, faces: dict[str, np.ndarray], exposure: float) -> None:
    """Horizontal-cross unwrap (tone mapped), 512 px per face, for eyeballing alignment."""
    k = 512
    small = {f: resample(img, k, k, wrap_x=False) for f, img in faces.items()}
    canvas = np.zeros((3 * k, 4 * k, 3), dtype=np.float32)
    # Standard GL cross layout:        [py]
    #                              [nx][pz][px][nz]
    #                                  [ny]
    place = {"py": (0, 1), "nx": (1, 0), "pz": (1, 1), "px": (1, 2), "nz": (1, 3), "ny": (2, 1)}
    for f, (r, c) in place.items():
        canvas[r * k : (r + 1) * k, c * k : (c + 1) * k] = small[f]
    save_png(path, tonemap_preview(canvas, exposure))
    print(f"wrote preview {path}")


# --------------------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--basisu", help="path to the basisu executable (default: basisu on PATH)")
    p.add_argument("--keep", help="also copy the intermediate PNG / EXR inputs into this directory")
    p.add_argument("--dry-run", action="store_true", help="prepare inputs and print the basisu command, but don't encode")
    sub = p.add_subparsers(dest="cmd", required=True)

    def common(sp: argparse.ArgumentParser, size: str | None) -> None:
        sp.add_argument("src", type=Path, help="source image")
        sp.add_argument("out", type=Path, help="output .ktx2")
        if size:
            sp.add_argument("--size", type=parse_size, default=parse_size(size), help=f"output WxH (default {size})")

    c = sub.add_parser("color", help="sRGB colour map")
    common(c, "8192x4096")
    c.add_argument("--codec", choices=("uastc", "etc1s"), default="uastc")
    c.add_argument("--quality", type=int, default=90, help="1-100 (UASTC: RDO strength; ETC1S: quality)")
    c.add_argument("--linear-resize", action="store_true", help="resize in linear light (needs RAM: ~12 bytes/source px)")
    c.set_defaults(func=cmd_color)

    g = sub.add_parser("gray", help="single-channel linear data (clouds, water mask)")
    common(g, "8192x4096")
    g.add_argument("--codec", choices=("uastc", "etc1s"), default="etc1s")
    g.add_argument("--quality", type=int, default=90)
    g.add_argument("--invert", action="store_true", help="store 1 - value (e.g. land mask -> water mask)")
    g.set_defaults(func=cmd_gray)

    n = sub.add_parser("normal", help="height map -> normal map (R east, G north, B up)")
    common(n, "4096x2048")
    n.add_argument("--body", choices=sorted(BODY_RADIUS_KM), default="earth")
    n.add_argument("--radius-km", type=float, help="override the body's mean radius")
    scale = n.add_mutually_exclusive_group()
    scale.add_argument("--units-km", type=float, default=1.0, help="km per source unit (metres -> 0.001)")
    scale.add_argument("--range-km", type=float, nargs=2, metavar=("MIN", "MAX"), help="normalised image 0..1 maps to MIN..MAX km")
    n.add_argument("--offset", type=float, default=0.0, help="source value of zero height (with --units-km)")
    n.add_argument("--exaggerate", type=float, default=1.0, help="multiply slopes (relief exaggeration)")
    n.add_argument("--blur", type=float, default=0.0, help="Gaussian sigma in output px before differentiating (hides 8-bit / JPEG steps)")
    n.add_argument("--flatten-mask", type=Path, help="image whose white areas get flat normals (e.g. the water mask)")
    n.add_argument("--flatten-invert", action="store_true", help="the flatten mask is white on LAND (flatten its black areas)")
    n.add_argument("--mask-threshold", type=float, default=0.5)
    n.add_argument("--quality", type=int, default=95)
    n.add_argument("--preview", type=Path, help="also write the normal map as PNG here")
    n.set_defaults(func=cmd_normal)

    s = sub.add_parser("starcube", help="HDR equirectangular sky -> HDR cube map (EME2000)")
    common(s, None)
    s.add_argument("--face", type=int, default=2048, help="cube face size (default 2048 ~ an 8k equirectangular map)")
    s.add_argument("--supersample", type=int, default=2, help="samples per texel per axis")
    s.add_argument("--scale", type=float, default=1.0, help="multiply radiance")
    s.add_argument("--ra-center", type=float, help="RA (hours) at the image centre (default: detect)")
    s.add_argument("--mirror", choices=("yes", "no"), help="RA increases to the left (default: detect)")
    s.add_argument("--detect-only", action="store_true", help="only report the detected layout")
    s.add_argument("--level", type=int, default=2, help="UASTC HDR level 0-4 (higher = slower, better)")
    s.add_argument("--preview", type=Path, help="write a tone-mapped cross unwrap PNG here")
    s.add_argument("--preview-exposure", type=float, default=1.0)
    s.set_defaults(func=cmd_starcube)

    args = p.parse_args(argv)
    if getattr(args, "face", 4) % 4:
        p.error("--face must be a multiple of 4")
    args.func(args)


if __name__ == "__main__":
    main()
