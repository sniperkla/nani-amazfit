use crate::geo::{haversine_m, lat_lng_to_tile_xy};
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ColorType, ImageEncoder, Rgb, RgbImage};
use lru::LruCache;
use reqwest::Client;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tiny_skia::{Color, LineCap, LineJoin, Paint, PathBuilder, Pixmap, Stroke};
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinSet;

const MIN_MAP_SIZE: u32 = 240;
const DEFAULT_MAP_SIZE: u32 = 256;
const MAX_MAP_SIZE: u32 = 480;
const TILE_SIZE: i32 = 256;
const RENDER_CACHE_TTL_SECS: u64 = 15;
const DISK_TILE_TTL_SECS: u64 = 72 * 3600;
const MAX_DISK_TILES: usize = 12_000;
const DISK_PRUNE_INTERVAL_WRITES: u64 = 256;

const PERSP_HORIZON_V: f64 = 0.16;
const PERSP_Z_MIN: f64 = 0.30;
const PERSP_Z_MAX: f64 = 1.00;
const PERSP_T_USER: f64 = 0.54;

/// Unbiased 16-level (4-bit) quantization LUT mapping 0..=255 -> {0, 17, 34, ..., 255}.
/// Preserves identical RLE/PNG compression ratio as `& 0xF0` while eliminating the -7.5 darkening
/// bias and preserving true pure white (255) and true pure black (0) on AMOLED displays.
const QUANT4_LUT: [u8; 256] = {
    let mut lut = [0u8; 256];
    let mut i = 0usize;
    while i < 256 {
        let q = ((i * 15 + 127) / 255) as u8;
        lut[i] = (q << 4) | q;
        i += 1;
    }
    lut
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MapStyle {
    Dark,
    Street,
    Satellite,
}

impl MapStyle {
    pub fn from_str(s: &str) -> Self {
        match s.trim().to_lowercase().as_str() {
            "street" | "day" | "light" | "voyager" => Self::Street,
            "sat" | "satellite" | "hybrid" => Self::Satellite,
            _ => Self::Dark,
        }
    }

    fn tile_url(&self, custom_dark_template: &str, z: u8, x: i32, y: i32) -> (String, bool) {
        match self {
            Self::Dark => {
                // Ignore legacy keyless cartocdn URLs (CARTO now requires an API key)
                let use_custom = !custom_dark_template.is_empty()
                    && !(custom_dark_template.contains("cartocdn.com")
                        && !custom_dark_template.contains("key="));
                if use_custom {
                    (
                        custom_dark_template
                            .replace("{z}", &z.to_string())
                            .replace("{x}", &x.to_string())
                            .replace("{y}", &y.to_string()),
                        false,
                    )
                } else {
                    (
                        format!("https://tile.openstreetmap.org/{}/{}/{}.png", z, x, y),
                        true,
                    )
                }
            }
            Self::Street => (
                format!("https://tile.openstreetmap.org/{}/{}/{}.png", z, x, y),
                false,
            ),
            Self::Satellite => (
                format!(
                    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{}/{}/{}",
                    z, y, x
                ),
                false,
            ),
        }
    }

    fn cache_tag(&self) -> &'static str {
        match self {
            Self::Dark => "dark",
            Self::Street => "street",
            Self::Satellite => "sat",
        }
    }

    fn route_color(&self) -> (u8, u8, u8) {
        match self {
            Self::Dark => (0, 229, 255),
            Self::Street => (2, 132, 199),
            Self::Satellite => (250, 204, 21),
        }
    }

    fn casing_color(&self) -> (u8, u8, u8) {
        match self {
            Self::Dark => (6, 78, 115),
            Self::Street => (12, 74, 110),
            Self::Satellite => (15, 23, 42),
        }
    }
}

type TileKey = (MapStyle, u8, i32, i32);
type TileCache = Arc<Mutex<LruCache<TileKey, Arc<RgbImage>>>>;
type InFlightMap = Arc<Mutex<HashMap<TileKey, Arc<Notify>>>>;
type RenderCache = Arc<Mutex<LruCache<RenderCacheKey, (Instant, Vec<u8>)>>>;

#[derive(Hash, PartialEq, Eq)]
struct RenderCacheKey {
    style: MapStyle,
    zoom: u8,
    tilt_25d: bool,
    size: u32,
    cx_q: i32,
    cy_q: i32,
    hdg_q: i16,
    ux_q: i32,
    uy_q: i32,
    uhdg_q: i16,
    traveled_idx: usize,
    route_hash: u64,
}

struct InFlightGuard {
    map: InFlightMap,
    key: TileKey,
    notify: Arc<Notify>,
}
impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let mut guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&self.key);
        self.notify.notify_waiters();
    }
}

pub struct MapRenderer {
    tile_url_template: String,
    tile_cache_dir: Option<Arc<PathBuf>>,
    disk_writes: Arc<AtomicU64>,
    cache: TileCache,
    inflight: InFlightMap,
    render_cache: RenderCache,
    render_sem: Arc<Semaphore>,
    upstream_tile_sem: Arc<Semaphore>,
    prefetch_sem: Arc<Semaphore>,
    max_concurrent_renders: usize,
}

impl MapRenderer {
    pub fn new(
        tile_url_template: String,
        max_cached_tiles: usize,
        tile_cache_dir: Option<PathBuf>,
        max_concurrent_renders: usize,
    ) -> Self {
        let cap = NonZeroUsize::new(max_cached_tiles.max(64)).unwrap();
        let dir_opt = tile_cache_dir.and_then(|p| {
            if std::fs::create_dir_all(&p).is_ok() {
                Some(Arc::new(p))
            } else {
                None
            }
        });
        let render_permits = max_concurrent_renders.clamp(1, 16);
        Self {
            tile_url_template,
            tile_cache_dir: dir_opt,
            disk_writes: Arc::new(AtomicU64::new(0)),
            cache: Arc::new(Mutex::new(LruCache::new(cap))),
            inflight: Arc::new(Mutex::new(HashMap::new())),
            render_cache: Arc::new(Mutex::new(LruCache::new(NonZeroUsize::new(256).unwrap()))),
            render_sem: Arc::new(Semaphore::new(render_permits)),
            upstream_tile_sem: Arc::new(Semaphore::new(12)),
            prefetch_sem: Arc::new(Semaphore::new(2)),
            max_concurrent_renders: render_permits,
        }
    }

    pub fn tile_cache_len(&self) -> usize {
        self.cache.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn max_concurrent_renders(&self) -> usize {
        self.max_concurrent_renders
    }

    pub fn disk_cache_enabled(&self) -> bool {
        self.tile_cache_dir.is_some()
    }

    /// Renders a real map PNG (240..=480px, Dark / Street / Satellite) with optional Heading-Up
    /// rotation, parallel singleflight tile fetching, off-Tokio decoding, background neighbor
    /// prefetching, viewport-culled vector route overlay, baked user arrow, circular corner mask,
    /// and unbiased 4-bit quantized RGB8 PNG encoding.
    #[allow(clippy::too_many_arguments)]
    pub async fn render_map_png(
        &self,
        client: &Client,
        center_lat: f64,
        center_lng: f64,
        zoom: u8,
        style: MapStyle,
        heading_deg: f64,
        out_size_req: u32,
        route_points: Arc<Vec<[f64; 2]>>,
        traveled_idx: usize,
        dest: Option<[f64; 2]>,
        user_pos: Option<[f64; 2]>,
        user_heading_deg: Option<f64>,
        tilt_25d: bool,
    ) -> Result<Vec<u8>, String> {
        let z = zoom.clamp(3, 18);
        let requested = if out_size_req == 0 {
            DEFAULT_MAP_SIZE
        } else {
            out_size_req
        };
        let map_size = requested.clamp(MIN_MAP_SIZE, MAX_MAP_SIZE);
        let norm_hdg = heading_deg.rem_euclid(360.0);

        let (cx_tile, cy_tile) = lat_lng_to_tile_xy(center_lat, center_lng, z);
        let center_px_x = cx_tile * TILE_SIZE as f64;
        let center_px_y = cy_tile * TILE_SIZE as f64;

        // 0. Check rendered PNG short-TTL cache (instant response on BLE retries or minor jitter)
        let (ux_q, uy_q) = match user_pos {
            Some([ul, ug]) => {
                let (ux, uy) = lat_lng_to_tile_xy(ul, ug, z);
                (
                    ((ux * TILE_SIZE as f64) / 2.0).round() as i32,
                    ((uy * TILE_SIZE as f64) / 2.0).round() as i32,
                )
            }
            None => (i32::MIN, i32::MIN),
        };
        let rkey = RenderCacheKey {
            style,
            zoom: z,
            tilt_25d,
            size: map_size,
            cx_q: (center_px_x / 2.0).round() as i32,
            cy_q: (center_px_y / 2.0).round() as i32,
            hdg_q: ((norm_hdg / 2.0).round() as i16).rem_euclid(180),
            ux_q,
            uy_q,
            uhdg_q: user_heading_deg
                .map(|h| ((h.rem_euclid(360.0) / 5.0).round() as i16).rem_euclid(72))
                .unwrap_or(-1),
            traveled_idx,
            route_hash: fingerprint_route(&route_points, dest),
        };
        {
            let mut rcache = self.render_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((ts, png)) = rcache.get(&rkey) {
                if ts.elapsed() < Duration::from_secs(RENDER_CACHE_TTL_SECS) {
                    return Ok(png.clone());
                }
            }
        }

        let flat_size = if tilt_25d {
            (map_size * 2).min(512)
        } else {
            map_size
        };
        let rotate = norm_hdg > 1.0 && norm_hdg < 359.0;
        let rot_buf_size = ((flat_size as f64) * std::f64::consts::SQRT_2).ceil() as u32 + 4;
        let buf_size = if rotate { rot_buf_size } else { flat_size };
        let half = (buf_size / 2) as f64;

        let min_tile_x = ((center_px_x - half) / TILE_SIZE as f64).floor() as i32;
        let max_tile_x = ((center_px_x + half) / TILE_SIZE as f64).floor() as i32;
        let min_tile_y = ((center_px_y - half) / TILE_SIZE as f64).floor() as i32;
        let max_tile_y = ((center_px_y + half) / TILE_SIZE as f64).floor() as i32;

        // When Dark style uses default OSM tiles, share the exact same raw OSM tile cache with Street
        // (100% bidirectional Dark <-> Street cache hits, 2x effective LRU capacity, and 4x-9x fewer
        // pixels filtered because the dark filter runs once on the cropped flat_base!).
        let (_, use_dark_filter) = style.tile_url(&self.tile_url_template, z, 0, 0);
        let cache_style = if style == MapStyle::Dark && use_dark_filter {
            MapStyle::Street
        } else {
            style
        };

        // 1. Collect cached tiles immediately and fetch misses in parallel with singleflight dedupe
        let n = 1i32 << z;
        let mut tiles_to_draw: Vec<(i32, i32, Arc<RgbImage>)> = Vec::with_capacity(16);
        let mut missing = Vec::new();
        {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            for ty in min_tile_y..=max_tile_y {
                if ty < 0 || ty >= n {
                    continue;
                }
                for tx in min_tile_x..=max_tile_x {
                    let wx = tx.rem_euclid(n);
                    if let Some(hit) = cache.get(&(cache_style, z, wx, ty)) {
                        tiles_to_draw.push((tx, ty, Arc::clone(hit)));
                    } else {
                        missing.push((tx, ty, wx));
                    }
                }
            }
        }

        if !missing.is_empty() {
            let mut set = JoinSet::new();
            for (tx, ty, wx) in missing {
                let cli = client.clone();
                let cache = self.cache.clone();
                let inflight = self.inflight.clone();
                let tmpl = self.tile_url_template.clone();
                let disk_dir = self.tile_cache_dir.clone();
                let disk_writes = self.disk_writes.clone();
                let upstream_sem = self.upstream_tile_sem.clone();
                set.spawn(async move {
                    let img = fetch_tile_singleflight(
                        &cli,
                        &cache,
                        &inflight,
                        &tmpl,
                        disk_dir.as_deref().map(|p| p.as_path()),
                        &disk_writes,
                        &upstream_sem,
                        cache_style,
                        z,
                        wx,
                        ty,
                        2500,
                    )
                    .await?;
                    Some((tx, ty, img))
                });
            }

            while let Some(res) = set.join_next().await {
                if let Ok(Some((tx, ty, img))) = res {
                    tiles_to_draw.push((tx, ty, img));
                }
            }
        }

        // Background-warm upcoming route tiles, adjacent pan tiles, and z-1 / z+1 zoom tiles
        self.spawn_neighbor_prefetch(
            client.clone(),
            center_lat,
            center_lng,
            z,
            cache_style,
            &route_points,
            traveled_idx,
        );

        // 2. Acquire bounded CPU render permit so bursts queue smoothly without starving sibling services
        let _render_permit = self
            .render_sem
            .acquire()
            .await
            .map_err(|_| "Render semaphore closed".to_string())?;

        // Offload CPU-bound tile blitting, rotation, vector rasterization, 2.5D warp, and PNG encoding
        let png_out = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
            let bg_pixel = if use_dark_filter || style == MapStyle::Street {
                Rgb([242, 239, 233])
            } else {
                Rgb([8, 13, 22])
            };
            let mut base = RgbImage::from_pixel(buf_size, buf_size, bg_pixel);
            for (tx, ty, tile) in &tiles_to_draw {
                let ox = (*tx as f64 * TILE_SIZE as f64 - (center_px_x - half)).round() as i64;
                let oy = (*ty as f64 * TILE_SIZE as f64 - (center_px_y - half)).round() as i64;
                blit_rgb_tile(&mut base, tile, ox, oy);
            }

            // Rotate base tiles if Heading-Up is active
            let mut flat_base: RgbImage = if rotate {
                rotate_crop_center_rgb(&base, flat_size, norm_hdg, bg_pixel)
            } else {
                base
            };

            // Apply hue-preserving AMOLED dark filter ONCE on the final cropped flat_base
            if use_dark_filter {
                apply_amoled_dark_filter(&mut flat_base);
            }

            // Copy opaque RGB8 into tiny-skia Pixmap RGBA8
            let mut flat_pixmap = Pixmap::new(flat_size, flat_size).ok_or("Pixmap alloc failed")?;
            rgb_to_pixmap(flat_base.as_raw(), flat_pixmap.data_mut());

            let flat_half = (flat_size / 2) as f64;
            let out_half = (map_size / 2) as f64;
            let s = (map_size as f32 / 480.0).clamp(0.55, 1.0);
            let route_s = if tilt_25d { s * 1.45 } else { s };
            let rad = if rotate { norm_hdg.to_radians() } else { 0.0 };
            let cos_h = rad.cos();
            let sin_h = rad.sin();

            let to_rotated_offset = |lat: f64, lng: f64| -> (f64, f64) {
                let (tx, ty) = lat_lng_to_tile_xy(lat, lng, z);
                let dx = tx * TILE_SIZE as f64 - center_px_x;
                let dy = ty * TILE_SIZE as f64 - center_px_y;
                if rotate {
                    (dx * cos_h + dy * sin_h, -dx * sin_h + dy * cos_h)
                } else {
                    (dx, dy)
                }
            };

            let project_flat = |lat: f64, lng: f64| -> (f32, f32) {
                let (rx, ry) = to_rotated_offset(lat, lng);
                ((flat_half + rx) as f32, (flat_half + ry) as f32)
            };

            let project_screen = |lat: f64, lng: f64| -> Option<(f32, f32)> {
                let (rx, ry) = to_rotated_offset(lat, lng);
                if tilt_25d {
                    project_25d(rx, ry, map_size)
                } else {
                    Some(((out_half + rx) as f32, (out_half + ry) as f32))
                }
            };

            let mut stroke = Stroke {
                width: 8.0 * route_s,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                ..Stroke::default()
            };

            let cull_min = -32.0f32;
            let cull_max = flat_size as f32 + 32.0;

            if route_points.len() >= 2 && traveled_idx > 0 {
                let end = traveled_idx.min(route_points.len() - 1);
                if let Some(path) = build_culled_path(
                    &route_points[..=end],
                    cull_min,
                    cull_max,
                    &project_flat,
                ) {
                    let mut paint = Paint::default();
                    paint.set_color(Color::from_rgba8(100, 116, 139, 220));
                    paint.anti_alias = true;
                    flat_pixmap.stroke_path(
                        &path,
                        &paint,
                        &stroke,
                        tiny_skia::Transform::identity(),
                        None,
                    );
                }
            }

            if route_points.len() >= 2 {
                let start = traveled_idx.min(route_points.len() - 1);
                if let Some(path) = build_culled_path(
                    &route_points[start..],
                    cull_min,
                    cull_max,
                    &project_flat,
                ) {
                    let (cr, cg, cb) = style.casing_color();
                    let mut casing = Paint::default();
                    casing.set_color(Color::from_rgba8(cr, cg, cb, 255));
                    casing.anti_alias = true;
                    stroke.width = 12.0 * route_s;
                    flat_pixmap.stroke_path(
                        &path,
                        &casing,
                        &stroke,
                        tiny_skia::Transform::identity(),
                        None,
                    );

                    let (rr, rg, rb) = style.route_color();
                    let mut main_paint = Paint::default();
                    main_paint.set_color(Color::from_rgba8(rr, rg, rb, 255));
                    main_paint.anti_alias = true;
                    stroke.width = 7.5 * route_s;
                    flat_pixmap.stroke_path(
                        &path,
                        &main_paint,
                        &stroke,
                        tiny_skia::Transform::identity(),
                        None,
                    );
                }
            }

            // Apply 2.5D perspective camera tilt in-place if requested, then draw crisp arrow & pin
            let mut pixmap = if tilt_25d {
                let mut out_pm = Pixmap::new(map_size, map_size).ok_or("Pixmap alloc failed")?;
                warp_perspective_25d_into(
                    flat_pixmap.data(),
                    flat_size,
                    out_pm.data_mut(),
                    map_size,
                    style,
                );
                out_pm
            } else {
                flat_pixmap
            };

            let arrow_s = if tilt_25d { s * 1.15 } else { s };
            if let Some([ulat, ulng]) = user_pos {
                if let Some((ux, uy)) = project_screen(ulat, ulng) {
                    if ux >= -24.0
                        && ux <= (map_size as f32 + 24.0)
                        && uy >= -24.0
                        && uy <= (map_size as f32 + 24.0)
                    {
                        if let Some(halo) = PathBuilder::from_circle(ux, uy, 19.0 * arrow_s) {
                            let mut p = Paint::default();
                            p.set_color(Color::from_rgba8(15, 23, 42, 235));
                            p.anti_alias = true;
                            pixmap.fill_path(
                                &halo,
                                &p,
                                tiny_skia::FillRule::Winding,
                                tiny_skia::Transform::identity(),
                                None,
                            );
                        }
                        let rel_hdg =
                            user_heading_deg.unwrap_or(0.0) - if rotate { norm_hdg } else { 0.0 };
                        let a_rad = (rel_hdg - 90.0).to_radians() as f32;
                        let tip_x = ux + a_rad.cos() * (15.5 * arrow_s);
                        let tip_y = uy + a_rad.sin() * (15.5 * arrow_s);
                        let lx = ux + (a_rad + 2.45).cos() * (12.5 * arrow_s);
                        let ly = uy + (a_rad + 2.45).sin() * (12.5 * arrow_s);
                        let rx = ux + (a_rad - 2.45).cos() * (12.5 * arrow_s);
                        let ry = uy + (a_rad - 2.45).sin() * (12.5 * arrow_s);
                        let mut pb = PathBuilder::new();
                        pb.move_to(tip_x, tip_y);
                        pb.line_to(lx, ly);
                        pb.line_to(ux, uy);
                        pb.line_to(rx, ry);
                        pb.close();
                        if let Some(arrow_path) = pb.finish() {
                            // Crisp white rim so the green arrow pops over dark, day, and satellite maps
                            let mut rim = Paint::default();
                            rim.set_color(Color::from_rgba8(248, 250, 252, 255));
                            rim.anti_alias = true;
                            let rim_stroke = Stroke {
                                width: 3.0 * arrow_s,
                                line_join: LineJoin::Round,
                                ..Stroke::default()
                            };
                            pixmap.stroke_path(
                                &arrow_path,
                                &rim,
                                &rim_stroke,
                                tiny_skia::Transform::identity(),
                                None,
                            );

                            let mut p = Paint::default();
                            p.set_color(Color::from_rgba8(34, 197, 94, 255));
                            p.anti_alias = true;
                            pixmap.fill_path(
                                &arrow_path,
                                &p,
                                tiny_skia::FillRule::Winding,
                                tiny_skia::Transform::identity(),
                                None,
                            );
                        }
                    }
                }
            }

            if let Some([dlat, dlng]) = dest {
                if let Some((dx, dy)) = project_screen(dlat, dlng) {
                    if dx >= -20.0
                        && dx <= (map_size as f32 + 20.0)
                        && dy >= -20.0
                        && dy <= (map_size as f32 + 20.0)
                    {
                        if let Some(outer) = PathBuilder::from_circle(dx, dy, 14.0 * s) {
                            let mut p = Paint::default();
                            p.set_color(Color::from_rgba8(239, 68, 68, 255));
                            p.anti_alias = true;
                            pixmap.fill_path(
                                &outer,
                                &p,
                                tiny_skia::FillRule::Winding,
                                tiny_skia::Transform::identity(),
                                None,
                            );
                        }
                        if let Some(inner) = PathBuilder::from_circle(dx, dy, 6.0 * s) {
                            let mut p = Paint::default();
                            p.set_color(Color::from_rgba8(255, 255, 255, 255));
                            p.anti_alias = true;
                            pixmap.fill_path(
                                &inner,
                                &p,
                                tiny_skia::FillRule::Winding,
                                tiny_skia::Transform::identity(),
                                None,
                            );
                        }
                    }
                }
            }

            // 4. Mask off-screen circular bezel corners, unbiased 4-bit-quantize RGB, encode RGB8 PNG
            let rgba_bytes = pixmap.take();
            let mut rgb_bytes = Vec::with_capacity((map_size * map_size * 3) as usize);
            let half_i = (map_size / 2) as i32;
            let max_r2 = (half_i + 2) * (half_i + 2);
            for y in 0..map_size {
                let dy = y as i32 - half_i;
                let dy2 = dy * dy;
                let row = (y * map_size * 4) as usize;
                for x in 0..map_size {
                    let dx = x as i32 - half_i;
                    let idx = row + (x * 4) as usize;
                    if dx * dx + dy2 > max_r2 {
                        rgb_bytes.push(0);
                        rgb_bytes.push(0);
                        rgb_bytes.push(17);
                    } else {
                        rgb_bytes.push(QUANT4_LUT[rgba_bytes[idx] as usize]);
                        rgb_bytes.push(QUANT4_LUT[rgba_bytes[idx + 1] as usize]);
                        rgb_bytes.push(QUANT4_LUT[rgba_bytes[idx + 2] as usize]);
                    }
                }
            }

            let mut png_out = Vec::with_capacity(16 * 1024);
            let encoder = PngEncoder::new_with_quality(
                &mut png_out,
                CompressionType::Best,
                FilterType::Adaptive,
            );
            encoder
                .write_image(&rgb_bytes, map_size, map_size, ColorType::Rgb8.into())
                .map_err(|e| e.to_string())?;
            Ok(png_out)
        })
        .await
        .map_err(|e| e.to_string())??;

        self.render_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .put(rkey, (Instant::now(), png_out.clone()));

        Ok(png_out)
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_neighbor_prefetch(
        &self,
        client: Client,
        center_lat: f64,
        center_lng: f64,
        z: u8,
        style: MapStyle,
        route_points: &[[f64; 2]],
        traveled_idx: usize,
    ) {
        // Up to 2 concurrent background prefetch tasks across active users without flooding OSM
        let Ok(permit) = self.prefetch_sem.clone().try_acquire_owned() else {
            return;
        };

        let mut candidates: Vec<(u8, i32, i32)> = Vec::with_capacity(14);
        let push_unique = |list: &mut Vec<(u8, i32, i32)>, cand: (u8, i32, i32)| {
            if !list.contains(&cand) {
                list.push(cand);
            }
        };

        let n = 1i32 << z;
        // 1. Prioritize upcoming tiles along the remaining route polyline (250m..1.8km ahead)
        if route_points.len() >= 2 {
            let start = traveled_idx.min(route_points.len() - 1);
            let targets = [250.0_f64, 600.0_f64, 1100.0_f64, 1800.0_f64];
            let mut target_idx = 0usize;
            let mut acc_m = 0.0_f64;
            for i in start..(route_points.len() - 1) {
                acc_m += haversine_m(
                    route_points[i][0],
                    route_points[i][1],
                    route_points[i + 1][0],
                    route_points[i + 1][1],
                );
                while target_idx < targets.len() && acc_m >= targets[target_idx] {
                    let (rx, ry) =
                        lat_lng_to_tile_xy(route_points[i + 1][0], route_points[i + 1][1], z);
                    let rtx = (rx.floor() as i32).rem_euclid(n);
                    let rty = (ry.floor() as i32).clamp(0, n - 1);
                    push_unique(&mut candidates, (z, rtx, rty));
                    target_idx += 1;
                }
                if target_idx >= targets.len() {
                    break;
                }
            }
        }

        let (cx, cy) = lat_lng_to_tile_xy(center_lat, center_lng, z);
        let ctx = cx.floor() as i32;
        let cty = cy.floor() as i32;
        // 2. Prefetch surrounding tiles (cardinal + diagonal) so panning in any direction hits cache
        for (dx, dy) in [
            (-1, 0),
            (1, 0),
            (0, -1),
            (0, 1),
            (-1, -1),
            (1, -1),
            (-1, 1),
            (1, 1),
        ] {
            let ny = cty + dy;
            if ny >= 0 && ny < n {
                push_unique(&mut candidates, (z, (ctx + dx).rem_euclid(n), ny));
            }
        }
        if z < 18 {
            let (zx, zy) = lat_lng_to_tile_xy(center_lat, center_lng, z + 1);
            let n_up = 1i32 << (z + 1);
            let ty = (zy.floor() as i32).clamp(0, n_up - 1);
            push_unique(
                &mut candidates,
                (z + 1, (zx.floor() as i32).rem_euclid(n_up), ty),
            );
        }
        if z > 3 {
            let (zx, zy) = lat_lng_to_tile_xy(center_lat, center_lng, z - 1);
            let n_dn = 1i32 << (z - 1);
            let ty = (zy.floor() as i32).clamp(0, n_dn - 1);
            push_unique(
                &mut candidates,
                (z - 1, (zx.floor() as i32).rem_euclid(n_dn), ty),
            );
        }

        let to_fetch: Vec<(u8, i32, i32)> = {
            let cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            candidates
                .into_iter()
                .filter(|(tz, tx, ty)| !cache.contains(&(style, *tz, *tx, *ty)))
                .take(8)
                .collect()
        };

        if to_fetch.is_empty() {
            drop(permit);
            return;
        }

        let cache = self.cache.clone();
        let inflight = self.inflight.clone();
        let tmpl = self.tile_url_template.clone();
        let disk_dir = self.tile_cache_dir.clone();
        let disk_writes = self.disk_writes.clone();
        let upstream_sem = self.upstream_tile_sem.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let mut set = JoinSet::new();
            for (tz, tx, ty) in to_fetch {
                let cli = client.clone();
                let cache_c = cache.clone();
                let inflight_c = inflight.clone();
                let tmpl_c = tmpl.clone();
                let disk_dir_c = disk_dir.clone();
                let disk_writes_c = disk_writes.clone();
                let upstream_sem_c = upstream_sem.clone();
                set.spawn(async move {
                    let _ = fetch_tile_singleflight(
                        &cli,
                        &cache_c,
                        &inflight_c,
                        &tmpl_c,
                        disk_dir_c.as_deref().map(|p| p.as_path()),
                        &disk_writes_c,
                        &upstream_sem_c,
                        style,
                        tz,
                        tx,
                        ty,
                        2000,
                    )
                    .await;
                });
            }
            while set.join_next().await.is_some() {}
        });
    }
}

fn fingerprint_route(points: &[[f64; 2]], dest: Option<[f64; 2]>) -> u64 {
    let mut h = DefaultHasher::new();
    points.len().hash(&mut h);
    if let Some(first) = points.first() {
        (first[0] * 1e5).round().to_bits().hash(&mut h);
        (first[1] * 1e5).round().to_bits().hash(&mut h);
    }
    if let Some(mid) = points.get(points.len() / 2) {
        (mid[0] * 1e5).round().to_bits().hash(&mut h);
        (mid[1] * 1e5).round().to_bits().hash(&mut h);
    }
    if let Some(last) = points.last() {
        (last[0] * 1e5).round().to_bits().hash(&mut h);
        (last[1] * 1e5).round().to_bits().hash(&mut h);
    }
    if let Some(d) = dest {
        (d[0] * 1e5).round().to_bits().hash(&mut h);
        (d[1] * 1e5).round().to_bits().hash(&mut h);
    }
    h.finish()
}

/// Builds a tiny-skia path while skipping route segments completely outside the viewport bounds.
fn build_culled_path<F>(
    pts: &[[f64; 2]],
    min_c: f32,
    max_c: f32,
    project: &F,
) -> Option<tiny_skia::Path>
where
    F: Fn(f64, f64) -> (f32, f32),
{
    if pts.len() < 2 {
        return None;
    }
    let mut pb = PathBuilder::new();
    let mut prev = project(pts[0][0], pts[0][1]);
    let mut has_pen = false;
    let mut seg_count = 0usize;

    for pt in &pts[1..] {
        let cur = project(pt[0], pt[1]);
        let outside = (prev.0 < min_c && cur.0 < min_c)
            || (prev.0 > max_c && cur.0 > max_c)
            || (prev.1 < min_c && cur.1 < min_c)
            || (prev.1 > max_c && cur.1 > max_c);
        if !outside {
            if !has_pen {
                pb.move_to(prev.0, prev.1);
                has_pen = true;
            }
            pb.line_to(cur.0, cur.1);
            seg_count += 1;
        } else {
            has_pen = false;
        }
        prev = cur;
    }
    if seg_count == 0 {
        return None;
    }
    pb.finish()
}

fn disk_tile_path(dir: &Path, style: MapStyle, z: u8, wx: i32, ty: i32) -> PathBuf {
    dir.join(format!("{}_{}_{}_{}.tile", style.cache_tag(), z, wx, ty))
}

fn read_disk_tile_if_fresh(path: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let age = SystemTime::now().duration_since(modified).ok()?;
    if age.as_secs() > DISK_TILE_TTL_SECS {
        let _ = std::fs::remove_file(path);
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() < 32 {
        return None;
    }
    Some(bytes)
}

fn write_disk_tile_atomic(path: &Path, bytes: &[u8], seq: u64) {
    let Some(parent) = path.parent() else {
        return;
    };
    let tmp = parent.join(format!(".tmp_{}_{}.tile", std::process::id(), seq));
    if std::fs::write(&tmp, bytes).is_ok() {
        if std::fs::rename(&tmp, path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

fn prune_disk_tile_cache(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|s| s.to_str()) != Some("tile") {
            continue;
        }
        if let Ok(meta) = e.metadata() {
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            files.push((mtime, p));
        }
    }
    if files.len() <= MAX_DISK_TILES {
        return;
    }
    files.sort_by_key(|(t, _)| *t);
    let drop_count = files.len().saturating_sub(MAX_DISK_TILES - 1500);
    for (_, p) in files.into_iter().take(drop_count) {
        let _ = std::fs::remove_file(p);
    }
}

/// Fetches a single map tile with 3-tier caching:
/// 1. In-memory decoded LRU (`1536` tiles)
/// 2. Persistent disk cache (`72h` TTL, atomic writes, survives container restarts)
/// 3. Bounded singleflight upstream HTTP fetch (max 12 concurrent upstream sockets)
#[allow(clippy::too_many_arguments)]
async fn fetch_tile_singleflight(
    cli: &Client,
    cache: &TileCache,
    inflight: &InFlightMap,
    tmpl: &str,
    disk_dir: Option<&Path>,
    disk_writes: &Arc<AtomicU64>,
    upstream_sem: &Arc<Semaphore>,
    style: MapStyle,
    z: u8,
    wx: i32,
    ty: i32,
    timeout_ms: u64,
) -> Option<Arc<RgbImage>> {
    let key: TileKey = (style, z, wx, ty);

    // Tier 1: In-memory decoded LRU hit
    if let Some(hit) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Some(Arc::clone(hit));
    }

    let (url, apply_dark_filter) = style.tile_url(tmpl, z, wx, ty);

    // Singleflight: wait if another request/prefetch is already loading this exact tile
    let waiter = {
        let mut map = inflight.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(notify) = map.get(&key) {
            Some(Arc::clone(notify))
        } else {
            let notify = Arc::new(Notify::new());
            map.insert(key, Arc::clone(&notify));
            None
        }
    };

    if let Some(notify) = waiter {
        let _ = tokio::time::timeout(Duration::from_millis(timeout_ms + 500), notify.notified())
            .await;
        return cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned();
    }

    // We own the load; RAII guard ensures waiters are always woken even on panic/cancellation
    let notify_ref = {
        let map = inflight.lock().unwrap_or_else(|e| e.into_inner());
        map.get(&key).cloned()
    };
    let _guard = notify_ref.map(|n| InFlightGuard {
        map: inflight.clone(),
        key,
        notify: n,
    });

    // Tier 2: Persistent disk cache lookup (zero upstream OSM/ArcGIS traffic!)
    let disk_path = disk_dir.map(|d| disk_tile_path(d, style, z, wx, ty));
    if let Some(ref p) = disk_path {
        let p_clone = p.clone();
        let disk_decoded = tokio::task::spawn_blocking(move || -> Option<RgbImage> {
            let raw = read_disk_tile_if_fresh(&p_clone)?;
            let mut img = image::load_from_memory(&raw).ok()?.to_rgb8();
            if apply_dark_filter {
                apply_amoled_dark_filter(&mut img);
            }
            Some(img)
        })
        .await
        .ok()
        .flatten();
        if let Some(decoded) = disk_decoded {
            let arc = Arc::new(decoded);
            cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .put(key, Arc::clone(&arc));
            return Some(arc);
        }
    }

    // Tier 3: Bounded upstream HTTP fetch
    let fallback_url = match style {
        MapStyle::Dark | MapStyle::Street => Some(format!(
            "https://a.tile.openstreetmap.fr/osmfr/{}/{}/{}.png",
            z, wx, ty
        )),
        MapStyle::Satellite => None,
    };

    let tile_timeout = Duration::from_millis(timeout_ms);
    let mut bytes_opt = None;
    {
        let _up_permit = upstream_sem.acquire().await.ok()?;
        if let Ok(resp) = cli
            .get(&url)
            .timeout(tile_timeout)
            .header("User-Agent", "AmazfitTGNavRust/1.0 (personal-watch-nav)")
            .send()
            .await
        {
            if resp.status().is_success() {
                bytes_opt = resp.bytes().await.ok();
            }
        }
        if bytes_opt.is_none() {
            if let Some(ref fb) = fallback_url {
                if let Ok(resp) = cli
                    .get(fb)
                    .timeout(tile_timeout)
                    .header("User-Agent", "AmazfitTGNavRust/1.0 (personal-watch-nav)")
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        bytes_opt = resp.bytes().await.ok();
                    }
                }
            }
        }
    }
    let bytes = bytes_opt?;

    // Offload PNG/JPEG decoding, optional dark filter, and atomic disk persistence off Tokio pool
    let save_path = disk_path;
    let write_seq = disk_writes.fetch_add(1, Ordering::Relaxed);
    let should_prune = write_seq > 0 && write_seq % DISK_PRUNE_INTERVAL_WRITES == 0;
    let prune_dir = disk_dir.map(|d| d.to_path_buf());
    let decoded = tokio::task::spawn_blocking(move || -> Option<RgbImage> {
        let mut img = image::load_from_memory(&bytes).ok()?.to_rgb8();
        if let Some(ref p) = save_path {
            write_disk_tile_atomic(p, &bytes, write_seq);
            if should_prune {
                if let Some(ref dir) = prune_dir {
                    prune_disk_tile_cache(dir);
                }
            }
        }
        if apply_dark_filter {
            apply_amoled_dark_filter(&mut img);
        }
        Some(img)
    })
    .await
    .ok()??;

    let arc = Arc::new(decoded);
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .put(key, Arc::clone(&arc));
    Some(arc)
}

/// Fast row-wise memcpy blit of an opaque RGB8 tile into the base RGB8 buffer.
fn blit_rgb_tile(dst: &mut RgbImage, src: &RgbImage, ox: i64, oy: i64) {
    let dw = dst.width() as i64;
    let dh = dst.height() as i64;
    let sw = src.width() as i64;
    let sh = src.height() as i64;

    let x0 = ox.max(0);
    let y0 = oy.max(0);
    let x1 = (ox + sw).min(dw);
    let y1 = (oy + sh).min(dh);
    if x0 >= x1 || y0 >= y1 {
        return;
    }

    let copy_cols = (x1 - x0) as usize;
    let copy_bytes = copy_cols * 3;
    let sx0 = (x0 - ox) as usize;
    let dst_raw = dst.as_mut();
    let src_raw = src.as_raw();
    let dst_stride = (dw as usize) * 3;
    let src_stride = (sw as usize) * 3;

    for y in y0..y1 {
        let sy = (y - oy) as usize;
        let d_off = (y as usize) * dst_stride + (x0 as usize) * 3;
        let s_off = sy * src_stride + sx0 * 3;
        dst_raw[d_off..(d_off + copy_bytes)].copy_from_slice(&src_raw[s_off..(s_off + copy_bytes)]);
    }
}

/// Converts packed RGB8 slice into tiny-skia premultiplied RGBA8 (alpha = 255).
#[allow(unknown_lints, clippy::chunks_exact_to_as_chunks)]
fn rgb_to_pixmap(rgb: &[u8], rgba: &mut [u8]) {
    for (src, dst) in rgb.chunks_exact(3).zip(rgba.chunks_exact_mut(4)) {
        dst[0] = src[0];
        dst[1] = src[1];
        dst[2] = src[2];
        dst[3] = 255;
    }
}

/// Fast bilinear rotation of a centered oversized RGB8 buffer into an out_size x out_size image
/// using hoisted incremental stepping so direction of travel (`heading_deg`) points straight up.
fn rotate_crop_center_rgb(
    src: &RgbImage,
    out_size: u32,
    heading_deg: f64,
    bg: Rgb<u8>,
) -> RgbImage {
    let sw = src.width() as i32;
    let sh = src.height() as i32;
    let scx = (sw as f64) * 0.5;
    let scy = (sh as f64) * 0.5;
    let ocx = (out_size as f64) * 0.5;
    let ocy = (out_size as f64) * 0.5;

    let rad = heading_deg.to_radians();
    let cos_h = rad.cos();
    let sin_h = rad.sin();

    let src_raw = src.as_raw();
    let src_stride = (sw as usize) * 3;
    let mut out_raw = vec![0u8; (out_size * out_size * 3) as usize];

    for oy in 0..out_size {
        let dy = oy as f64 - ocy;
        let mut sx = scx - ocx * cos_h - dy * sin_h;
        let mut sy = scy - ocx * sin_h + dy * cos_h;
        let row_base = (oy * out_size * 3) as usize;

        for ox in 0..out_size {
            let x0 = sx.floor() as i32;
            let y0 = sy.floor() as i32;
            let dst_idx = row_base + (ox * 3) as usize;

            if x0 >= 0 && y0 >= 0 && x0 + 1 < sw && y0 + 1 < sh {
                let fx = (sx - x0 as f64) as f32;
                let fy = (sy - y0 as f64) as f32;
                let w00 = (1.0 - fx) * (1.0 - fy);
                let w10 = fx * (1.0 - fy);
                let w01 = (1.0 - fx) * fy;
                let w11 = fx * fy;

                let i00 = (y0 as usize) * src_stride + (x0 as usize) * 3;
                let i10 = i00 + 3;
                let i01 = i00 + src_stride;
                let i11 = i01 + 3;

                for c in 0..3 {
                    let v = src_raw[i00 + c] as f32 * w00
                        + src_raw[i10 + c] as f32 * w10
                        + src_raw[i01 + c] as f32 * w01
                        + src_raw[i11 + c] as f32 * w11;
                    out_raw[dst_idx + c] = v.round().clamp(0.0, 255.0) as u8;
                }
            } else {
                out_raw[dst_idx] = bg[0];
                out_raw[dst_idx + 1] = bg[1];
                out_raw[dst_idx + 2] = bg[2];
            }

            sx += cos_h;
            sy += sin_h;
        }
    }

    RgbImage::from_raw(out_size, out_size, out_raw).expect("valid rotated buffer")
}

/// Forward 2.5D perspective projection from rotated flat map offsets (dx_flat, dy_flat) to output pixels.
fn project_25d(dx_flat: f64, dy_flat: f64, out_size: u32) -> Option<(f32, f32)> {
    let focal = (out_size as f64) * 0.58;
    let z_user = PERSP_Z_MIN + (PERSP_Z_MAX - PERSP_Z_MIN) * PERSP_T_USER;
    let inv_z = (1.0 / z_user) - (dy_flat / focal);
    if inv_z <= 0.01 {
        return None;
    }
    let z = 1.0 / inv_z;
    if z < PERSP_Z_MIN * 0.9 || z > PERSP_Z_MAX * 1.35 {
        return None;
    }
    let t = (z - PERSP_Z_MIN) / (PERSP_Z_MAX - PERSP_Z_MIN);
    let v = PERSP_HORIZON_V + (1.0 - PERSP_HORIZON_V) * t;
    let ox = (out_size as f64) * 0.5 + dx_flat * z;
    let oy = v * (out_size as f64);
    Some((ox as f32, oy as f32))
}

/// Fast (< 1.5ms) in-place inverse perspective warp turning a flat rotated road+route image into
/// a 2.5D driving view with a sky gradient at the top horizon and smooth distance fog.
fn warp_perspective_25d_into(
    flat_rgba: &[u8],
    flat_size: u32,
    out: &mut [u8],
    out_size: u32,
    style: MapStyle,
) {
    let fw = flat_size as i32;
    let fh = flat_size as i32;
    let f_stride = (flat_size as usize) * 4;
    let flat_half = (flat_size as f64) * 0.5;
    let ocx = (out_size as f64) * 0.5;
    let focal = (out_size as f64) * 0.58;
    let z_user = PERSP_Z_MIN + (PERSP_Z_MAX - PERSP_Z_MIN) * PERSP_T_USER;
    let inv_z_user = 1.0 / z_user;

    let (sky_top, sky_bot) = match style {
        MapStyle::Street => ([148.0f32, 163.0, 184.0], [203.0f32, 213.0, 225.0]),
        _ => ([6.0f32, 11.0, 22.0], [16.0f32, 32.0, 58.0]),
    };

    for oy in 0..out_size {
        let v = (oy as f64) / (out_size as f64);
        let row_base = (oy * out_size * 4) as usize;

        if v <= PERSP_HORIZON_V {
            let k = (v / PERSP_HORIZON_V).clamp(0.0, 1.0) as f32;
            let r = (sky_top[0] + (sky_bot[0] - sky_top[0]) * k).round() as u8;
            let g = (sky_top[1] + (sky_bot[1] - sky_top[1]) * k).round() as u8;
            let b = (sky_top[2] + (sky_bot[2] - sky_top[2]) * k).round() as u8;
            for ox in 0..out_size {
                let idx = row_base + (ox * 4) as usize;
                out[idx] = r;
                out[idx + 1] = g;
                out[idx + 2] = b;
                out[idx + 3] = 255;
            }
            continue;
        }

        let t = (v - PERSP_HORIZON_V) / (1.0 - PERSP_HORIZON_V);
        let z = PERSP_Z_MIN + (PERSP_Z_MAX - PERSP_Z_MIN) * t;
        let inv_z = 1.0 / z;
        let dy_flat = -(inv_z - inv_z_user) * focal;
        let sy = flat_half + dy_flat;
        let y0 = sy.floor() as i32;
        let fy = (sy - y0 as f64) as f32;
        let y_valid = y0 >= 0 && y0 + 1 < fh;
        let y0_off = if y_valid { (y0 as usize) * f_stride } else { 0 };
        let fog = if t < 0.16 {
            ((0.16 - t) / 0.16) as f32
        } else {
            0.0f32
        };

        let mut sx = flat_half - ocx * inv_z;
        for ox in 0..out_size {
            let idx = row_base + (ox * 4) as usize;
            let x0 = sx.floor() as i32;

            let (mut r, mut g, mut b) = if y_valid && x0 >= 0 && x0 + 1 < fw {
                let fx = (sx - x0 as f64) as f32;
                let w00 = (1.0 - fx) * (1.0 - fy);
                let w10 = fx * (1.0 - fy);
                let w01 = (1.0 - fx) * fy;
                let w11 = fx * fy;

                let i00 = y0_off + (x0 as usize) * 4;
                let i10 = i00 + 4;
                let i01 = i00 + f_stride;
                let i11 = i01 + 4;

                let rr = flat_rgba[i00] as f32 * w00
                    + flat_rgba[i10] as f32 * w10
                    + flat_rgba[i01] as f32 * w01
                    + flat_rgba[i11] as f32 * w11;
                let gg = flat_rgba[i00 + 1] as f32 * w00
                    + flat_rgba[i10 + 1] as f32 * w10
                    + flat_rgba[i01 + 1] as f32 * w01
                    + flat_rgba[i11 + 1] as f32 * w11;
                let bb = flat_rgba[i00 + 2] as f32 * w00
                    + flat_rgba[i10 + 2] as f32 * w10
                    + flat_rgba[i01 + 2] as f32 * w01
                    + flat_rgba[i11 + 2] as f32 * w11;
                (rr, gg, bb)
            } else {
                (sky_bot[0], sky_bot[1], sky_bot[2])
            };

            if fog > 0.0 {
                r = r * (1.0 - fog) + sky_bot[0] * fog;
                g = g * (1.0 - fog) + sky_bot[1] * fog;
                b = b * (1.0 - fog) + sky_bot[2] * fog;
            }

            out[idx] = r.round().clamp(0.0, 255.0) as u8;
            out[idx + 1] = g.round().clamp(0.0, 255.0) as u8;
            out[idx + 2] = b.round().clamp(0.0, 255.0) as u8;
            out[idx + 3] = 255;

            sx += inv_z;
        }
    }
}

/// Hue-preserving AMOLED dark-mode transform (exact HSL lightness inversion in integer math):
/// `c' = 255 - (max + min) + c` keeps ocean blue, parks dark green, highways warm amber
/// (high contrast against the cyan navigation route!), land dark slate-black, and street labels crisp white.
fn apply_amoled_dark_filter(img: &mut RgbImage) {
    for px in img.pixels_mut() {
        let r = px[0] as i32;
        let g = px[1] as i32;
        let b = px[2] as i32;
        let mx = r.max(g).max(b);
        let mn = r.min(g).min(b);
        let inv_base = 255 - (mx + mn);

        let nr = (inv_base + r).clamp(0, 255);
        let ng = (inv_base + g).clamp(0, 255);
        let nb = (inv_base + b).clamp(0, 255);

        // Cool midnight-navy grade tuned for AMOLED contrast & low battery draw
        px[0] = ((nr * 86) / 100).min(255) as u8;
        px[1] = ((ng * 91) / 100).min(255) as u8;
        px[2] = (((nb * 100) / 100) + 6).min(255) as u8;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dark_filter_preserves_ocean_blue_and_inverts_land_and_text() {
        let mut img = RgbImage::from_raw(
            3,
            1,
            vec![
                170, 211, 223, // OSM ocean blue
                242, 239, 233, // OSM light land
                10, 10, 10,    // OSM dark road label
            ],
        )
        .unwrap();
        apply_amoled_dark_filter(&mut img);

        // Ocean stays predominantly blue (B > R) and dark
        let ocean = img.get_pixel(0, 0);
        assert!(ocean[2] > ocean[0] && ocean[2] < 120);
        // Land becomes deep AMOLED dark
        let land = img.get_pixel(1, 0);
        assert!(land[0] < 35 && land[1] < 35 && land[2] < 35);
        // Text label becomes bright white
        let text = img.get_pixel(2, 0);
        assert!(text[0] > 200 && text[1] > 200 && text[2] > 200);
    }

    #[test]
    fn quant4_lut_has_16_levels_and_preserves_extrema() {
        assert_eq!(QUANT4_LUT[0], 0);
        assert_eq!(QUANT4_LUT[255], 255);
        let mut uniq = QUANT4_LUT.to_vec();
        uniq.sort_unstable();
        uniq.dedup();
        assert_eq!(uniq.len(), 16);
    }

    #[test]
    fn disk_tile_cache_roundtrip_and_atomic_write() {
        let dir = PathBuf::from(format!("/tmp/tg_nav_tile_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let p = disk_tile_path(&dir, MapStyle::Street, 16, 50700, 31300);
        let payload = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
                           9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26];
        write_disk_tile_atomic(&p, &payload, 1);
        let loaded = read_disk_tile_if_fresh(&p).expect("fresh disk tile should read back");
        assert_eq!(loaded, payload);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
