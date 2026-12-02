//! In-memory store of uploaded images with server-side statistics.
//!
//! Test-app stand-in for an image service: images are decoded once on upload (PNG,
//! JPEG, TIFF — incl. 16-bit and float, which browsers can't decode), their
//! statistics computed and cached, and both served by key:
//!   - stats as JSON, in exactly the shape of the frontend's `ImageStats`
//!     (orbit/src/three/image/image-stats.ts) with the same binning, so server and
//!     browser results are identical for the same samples (note JPEG decoders may
//!     differ by a level or so on a small fraction of pixels);
//!   - samples as raw little-endian binary (`u8` / `u16` / `f32`, interleaved,
//!     row 0 = top), so the client displays full bit depth with no decoding.
//!
//! Alpha is dropped; RGB images whose channels are identical become mono (matching
//! the browser loader).

use std::collections::BTreeMap;
use std::time::Instant;

use image::DynamicImage;
use serde_json::{Value, json};

pub const MAX_IMAGE_BYTES: usize = 256 * 1024 * 1024;

/// Bins for float data; integer data gets one bin per value up to MAX_INT_BINS.
const FLOAT_BINS: usize = 1024;
const MAX_INT_BINS: f64 = 4096.0;

pub enum Samples {
    U8(Vec<u8>),
    U16(Vec<u16>),
    F32(Vec<f32>),
}

impl Samples {
    fn sample_type(&self) -> &'static str {
        match self {
            Samples::U8(_) => "u8",
            Samples::U16(_) => "u16",
            Samples::F32(_) => "f32",
        }
    }

    fn nominal_range(&self, stats: &ChannelStats) -> [f64; 2] {
        match self {
            Samples::U8(_) => [0.0, 255.0],
            Samples::U16(_) => [0.0, 65535.0],
            Samples::F32(_) => [stats.min, stats.max],
        }
    }

    /// Raw little-endian bytes.
    pub fn to_le_bytes(&self) -> Vec<u8> {
        match self {
            Samples::U8(v) => v.clone(),
            Samples::U16(v) => v.iter().flat_map(|x| x.to_le_bytes()).collect(),
            Samples::F32(v) => v.iter().flat_map(|x| x.to_le_bytes()).collect(),
        }
    }
}

struct StoredImage {
    summary: Value,
    stats: Value,
    samples: Samples,
}

#[derive(Default)]
pub struct ImageStore {
    images: BTreeMap<String, StoredImage>,
}

impl ImageStore {
    /// Decode `bytes`, compute statistics and store under `key` (replacing).
    pub fn insert(&mut self, key: &str, name: Option<&str>, bytes: &[u8]) -> Result<Value, String> {
        crate::oem::validate_key(key)?;
        let t0 = Instant::now();
        let format = image::guess_format(bytes)
            .map(|f| format!("{f:?}").to_lowercase())
            .unwrap_or_else(|_| "unknown".into());
        let (width, height, channels, samples) = match image::load_from_memory(bytes) {
            Ok(img) => {
                let (w, h) = (img.width(), img.height());
                let (c, s) = to_samples(img);
                (w, h, c, s)
            }
            // `image` has no mono-float type (common for scientific TIFFs); read those
            // with the tiff crate directly.
            Err(e) if format == "tiff" => decode_tiff(bytes)
                .map_err(|t| format!("could not decode TIFF: {e}; direct read also failed: {t}"))?,
            Err(e) => return Err(format!("could not decode image: {e}")),
        };
        let decode_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = Instant::now();
        let (per_channel, combined) = match &samples {
            Samples::U8(v) => int_stats(v, channels),
            Samples::U16(v) => int_stats(v, channels),
            Samples::F32(v) => float_stats(v, channels),
        };
        let stats_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let summary = json!({
            "key": key,
            "name": name.unwrap_or(key),
            "format": format,
            "width": width,
            "height": height,
            "channels": channels,
            "sampleType": samples.sample_type(),
            "nominalRange": samples.nominal_range(&combined),
            "encodedBytes": bytes.len(),
            "decodeMs": decode_ms,
            "statsMs": stats_ms,
        });
        let stats = json!({
            "channels": per_channel.iter().map(ChannelStats::to_json).collect::<Vec<_>>(),
            "combined": combined.to_json(),
        });
        self.images.insert(
            key.to_string(),
            StoredImage {
                summary: summary.clone(),
                stats,
                samples,
            },
        );
        Ok(summary)
    }

    pub fn list(&self) -> Value {
        Value::Array(self.images.values().map(|i| i.summary.clone()).collect())
    }

    pub fn summary(&self, key: &str) -> Option<Value> {
        self.images.get(key).map(|i| i.summary.clone())
    }

    pub fn stats(&self, key: &str) -> Option<Value> {
        self.images.get(key).map(|i| i.stats.clone())
    }

    pub fn samples(&self, key: &str) -> Option<&Samples> {
        self.images.get(key).map(|i| &i.samples)
    }

    pub fn remove(&mut self, key: &str) -> bool {
        self.images.remove(key).is_some()
    }
}

/// Interleaved samples without alpha; mono when R = G = B everywhere.
fn to_samples(img: DynamicImage) -> (usize, Samples) {
    use DynamicImage::*;
    match img {
        ImageLuma8(b) => (1, Samples::U8(b.into_raw())),
        ImageLuma16(b) => (1, Samples::U16(b.into_raw())),
        ImageLumaA8(_) => (1, Samples::U8(img.to_luma8().into_raw())),
        ImageLumaA16(_) => (1, Samples::U16(img.to_luma16().into_raw())),
        ImageRgb8(_) | ImageRgba8(_) => mono_or_rgb(img.to_rgb8().into_raw(), Samples::U8),
        ImageRgb16(_) | ImageRgba16(_) => mono_or_rgb(img.to_rgb16().into_raw(), Samples::U16),
        ImageRgb32F(_) | ImageRgba32F(_) => mono_or_rgb(img.to_rgb32f().into_raw(), Samples::F32),
        other => mono_or_rgb(other.to_rgb32f().into_raw(), Samples::F32),
    }
}

/// Gray or RGB TIFF of any sample type the tiff crate reads. Integer types wider
/// than 16 bits and f64 become f32 (exact for i8/i16; ≥ 2²⁴ integers lose precision).
fn decode_tiff(bytes: &[u8]) -> Result<(u32, u32, usize, Samples), String> {
    use tiff::ColorType;
    use tiff::decoder::{Decoder, DecodingResult as R};
    let mut dec = Decoder::new(std::io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let (w, h) = dec.dimensions().map_err(|e| e.to_string())?;
    let channels = match dec.colortype().map_err(|e| e.to_string())? {
        ColorType::Gray(_) => 1,
        ColorType::RGB(_) => 3,
        other => return Err(format!("unsupported TIFF colour type {other:?}")),
    };
    fn f32s<T: Copy>(v: Vec<T>, f: fn(T) -> f32) -> Vec<f32> {
        v.into_iter().map(f).collect()
    }
    let samples = match dec.read_image().map_err(|e| e.to_string())? {
        R::U8(v) => Samples::U8(v),
        R::U16(v) => Samples::U16(v),
        R::F32(v) => Samples::F32(v),
        R::F64(v) => Samples::F32(f32s(v, |x| x as f32)),
        R::F16(v) => Samples::F32(f32s(v, |x| x.to_f32())),
        R::U32(v) => Samples::F32(f32s(v, |x| x as f32)),
        R::U64(v) => Samples::F32(f32s(v, |x| x as f32)),
        R::I8(v) => Samples::F32(f32s(v, |x| x as f32)),
        R::I16(v) => Samples::F32(f32s(v, |x| x as f32)),
        R::I32(v) => Samples::F32(f32s(v, |x| x as f32)),
        R::I64(v) => Samples::F32(f32s(v, |x| x as f32)),
    };
    if channels == 3 {
        let (c, s) = match samples {
            Samples::U8(v) => mono_or_rgb(v, Samples::U8),
            Samples::U16(v) => mono_or_rgb(v, Samples::U16),
            Samples::F32(v) => mono_or_rgb(v, Samples::F32),
        };
        return Ok((w, h, c, s));
    }
    Ok((w, h, channels, samples))
}

fn mono_or_rgb<T: Copy + PartialEq>(rgb: Vec<T>, wrap: fn(Vec<T>) -> Samples) -> (usize, Samples) {
    let mono = rgb.chunks_exact(3).all(|p| p[0] == p[1] && p[0] == p[2]);
    if mono {
        (1, wrap(rgb.chunks_exact(3).map(|p| p[0]).collect()))
    } else {
        (3, wrap(rgb))
    }
}

// --- Statistics (mirror of image-stats.ts) -----------------------------------------

struct ChannelStats {
    min: f64,
    max: f64,
    mean: f64,
    std: f64,
    count: u64,
    histogram: Vec<u32>,
    hist_min: f64,
    bin_width: f64,
}

impl ChannelStats {
    fn to_json(&self) -> Value {
        json!({
            "min": self.min,
            "max": self.max,
            "mean": self.mean,
            "std": self.std,
            "count": self.count,
            "histogram": self.histogram,
            "histMin": self.hist_min,
            "binWidth": self.bin_width,
        })
    }
}

/// (bins, hist_min, bin_width) — same rules as `emptyHistogram` in image-stats.ts.
fn bin_layout(min: f64, max: f64, is_int: bool) -> (usize, f64, f64) {
    if !min.is_finite() || !max.is_finite() {
        return (1, 0.0, 1.0);
    }
    if is_int {
        let span = max - min + 1.0;
        let bin_width = (span / MAX_INT_BINS).ceil().max(1.0);
        ((span / bin_width).ceil() as usize, min, bin_width)
    } else {
        let span = if max - min != 0.0 { max - min } else { 1.0 };
        (FLOAT_BINS, min, span / FLOAT_BINS as f64)
    }
}

/// Per-channel accumulators shared by both paths.
struct Moments {
    min: f64,
    max: f64,
    sum: f64,
    sum_sq: f64,
    count: u64,
}

impl Moments {
    fn new() -> Self {
        Moments {
            min: f64::INFINITY,
            max: f64::NEG_INFINITY,
            sum: 0.0,
            sum_sq: 0.0,
            count: 0,
        }
    }

    fn into_stats(self) -> ChannelStats {
        let (mean, std) = if self.count > 0 {
            let n = self.count as f64;
            let mean = self.sum / n;
            (mean, (self.sum_sq / n - mean * mean).max(0.0).sqrt())
        } else {
            (f64::NAN, f64::NAN)
        };
        ChannelStats {
            min: self.min,
            max: self.max,
            mean,
            std,
            count: self.count,
            histogram: Vec::new(),
            hist_min: 0.0,
            bin_width: 1.0,
        }
    }
}

/// Integer data (u8 / u16): one pass counting each value per channel; every
/// statistic and the binned histogram then come from those counts, with no
/// per-sample float work. Bin assignment uses the same formula as the float path
/// and the frontend, so histograms are identical; mean and σ are too, because sums
/// of integers are exact in f64 whatever the order (while they stay below 2⁵³ —
/// beyond that, e.g. Σv² of a huge 16-bit image, they agree to rounding).
fn int_stats<T: Copy + Into<u32>>(s: &[T], channels: usize) -> (Vec<ChannelStats>, ChannelStats) {
    let levels = 1usize << (std::mem::size_of::<T>() * 8);
    let mut counts = vec![vec![0u64; levels]; channels];
    for px in s.chunks_exact(channels) {
        for (c, &v) in px.iter().enumerate() {
            counts[c][v.into() as usize] += 1;
        }
    }

    let mut per: Vec<ChannelStats> = counts
        .iter()
        .map(|cnt| {
            let mut m = Moments::new();
            for (v, &n) in cnt.iter().enumerate().filter(|(_, n)| **n > 0) {
                let (v, nf) = (v as f64, n as f64);
                m.min = m.min.min(v);
                m.max = m.max.max(v);
                m.sum += v * nf;
                m.sum_sq += v * v * nf;
                m.count += n;
            }
            m.into_stats()
        })
        .collect();

    let (bins, hist_min, bin_width) = shared_layout(&per, true);
    let inv = 1.0 / bin_width;
    let last = bins as i64 - 1;
    for (ch, cnt) in per.iter_mut().zip(&counts) {
        let mut h = vec![0u32; bins];
        for (v, &n) in cnt.iter().enumerate().filter(|(_, n)| **n > 0) {
            let b = ((v as f64 - hist_min) * inv).floor() as i64;
            h[b.clamp(0, last) as usize] += n as u32;
        }
        ch.histogram = h;
        ch.hist_min = hist_min;
        ch.bin_width = bin_width;
    }
    let combined = combine(&per, bins, hist_min, bin_width);
    (per, combined)
}

/// Float data: one pass for moments, one for the histogram (NaN / ±Inf skipped).
fn float_stats(s: &[f32], channels: usize) -> (Vec<ChannelStats>, ChannelStats) {
    let mut moments: Vec<Moments> = (0..channels).map(|_| Moments::new()).collect();
    for px in s.chunks_exact(channels) {
        for (m, &v) in moments.iter_mut().zip(px) {
            let v = v as f64;
            if v.is_finite() {
                m.min = m.min.min(v);
                m.max = m.max.max(v);
                m.sum += v;
                m.sum_sq += v * v;
                m.count += 1;
            }
        }
    }
    let mut per: Vec<ChannelStats> = moments.into_iter().map(Moments::into_stats).collect();

    let (bins, hist_min, bin_width) = shared_layout(&per, false);
    let inv = 1.0 / bin_width;
    let last = bins as i64 - 1;
    let mut hists = vec![vec![0u32; bins]; channels];
    for px in s.chunks_exact(channels) {
        for (h, &v) in hists.iter_mut().zip(px) {
            let v = v as f64;
            if v.is_finite() {
                let b = ((v - hist_min) * inv).floor() as i64;
                h[b.clamp(0, last) as usize] += 1;
            }
        }
    }
    for (ch, h) in per.iter_mut().zip(hists) {
        ch.histogram = h;
        ch.hist_min = hist_min;
        ch.bin_width = bin_width;
    }
    let combined = combine(&per, bins, hist_min, bin_width);
    (per, combined)
}

/// Shared bins across channels so they can be overlaid and combined.
fn shared_layout(per: &[ChannelStats], is_int: bool) -> (usize, f64, f64) {
    let g_min = per.iter().map(|c| c.min).fold(f64::INFINITY, f64::min);
    let g_max = per.iter().map(|c| c.max).fold(f64::NEG_INFINITY, f64::max);
    bin_layout(g_min, g_max, is_int)
}

/// Combined histogram and pooled moments over all channels.
fn combine(per: &[ChannelStats], bins: usize, hist_min: f64, bin_width: f64) -> ChannelStats {
    let mut histogram = vec![0u32; bins];
    for ch in per {
        for (acc, v) in histogram.iter_mut().zip(&ch.histogram) {
            *acc += v;
        }
    }
    let total: u64 = per.iter().map(|c| c.count).sum();
    let denom = if total > 0 { total as f64 } else { 1.0 };
    let mean = per.iter().fold(0.0, |m, c| m + c.mean * c.count as f64) / denom;
    let variance = per.iter().fold(0.0, |v, c| {
        v + c.count as f64 * (c.std * c.std + (c.mean - mean).powi(2))
    }) / denom;
    ChannelStats {
        min: per.iter().map(|c| c.min).fold(f64::INFINITY, f64::min),
        max: per.iter().map(|c| c.max).fold(f64::NEG_INFINITY, f64::max),
        mean,
        std: variance.sqrt(),
        count: total,
        histogram,
        hist_min,
        bin_width,
    }
}
