use crate::geo::lat_lng_to_tile_xy;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ColorType, ImageEncoder, RgbaImage};
use lru::LruCache;
use reqwest::Client;
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tiny_skia::{Color, LineCap, LineJoin, Paint, PathBuilder, Pixmap, Stroke};
use tokio::task::JoinSet;

const MIN_MAP_SIZE: u32 = 240;
const DEFAULT_MAP_SIZE: u32 = 256;
const MAX_MAP_SIZE: u32 = 480;
const TILE_SIZE: i32 = 256;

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

type TileCache = Arc<Mutex<LruCache<(MapStyle, u8, i32, i32), RgbaImage>>>;

pub struct MapRenderer {
    tile_url_template: String,
    cache: TileCache,
    prefetch_busy: Arc<AtomicBool>,
}

impl MapRenderer {
    pub fn new(tile_url_template: String, max_cached_tiles: usize) -> Self {
        let cap = NonZeroUsize::new(max_cached_tiles.max(64)).unwrap();
        Self {
            tile_url_template,
            cache: Arc::new(Mutex::new(LruCache::new(cap))),
            prefetch_busy: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Renders a real map PNG (240..=480px, Dark / Street / Satellite) with optional Heading-Up
    /// rotation, parallel tile fetching, background neighbor prefetching, crisp vector route overlay,
    /// baked user directional arrow, circular corner mask, and fast RGBA PNG encoding.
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
        route_points: &[[f64; 2]],
        traveled_idx: usize,
        dest: Option<[f64; 2]>,
        user_pos: Option<[f64; 2]>,
        user_heading_deg: Option<f64>,
    ) -> Result<Vec<u8>, String> {
        let z = zoom.clamp(3, 18);
        let requested = if out_size_req == 0 {
            DEFAULT_MAP_SIZE
        } else {
            out_size_req
        };
        let map_size = requested.clamp(MIN_MAP_SIZE, MAX_MAP_SIZE);
        let norm_hdg = heading_deg.rem_euclid(360.0);
        let rotate = norm_hdg > 1.0 && norm_hdg < 359.0;
        let rot_buf_size = ((map_size as f64) * std::f64::consts::SQRT_2).ceil() as u32 + 4;
        let buf_size = if rotate { rot_buf_size } else { map_size };
        let half = (buf_size / 2) as f64;

        let (cx_tile, cy_tile) = lat_lng_to_tile_xy(center_lat, center_lng, z);
        let center_px_x = cx_tile * TILE_SIZE as f64;
        let center_px_y = cy_tile * TILE_SIZE as f64;

        let min_tile_x = ((center_px_x - half) / TILE_SIZE as f64).floor() as i32;
        let max_tile_x = ((center_px_x + half) / TILE_SIZE as f64).floor() as i32;
        let min_tile_y = ((center_px_y - half) / TILE_SIZE as f64).floor() as i32;
        let max_tile_y = ((center_px_y + half) / TILE_SIZE as f64).floor() as i32;

        let bg_pixel = match style {
            MapStyle::Street => image::Rgba([226, 232, 240, 255]),
            _ => image::Rgba([6, 11, 22, 255]),
        };
        let mut base = RgbaImage::from_pixel(buf_size, buf_size, bg_pixel);

        // 1. Collect cached tiles immediately and fetch misses in parallel via JoinSet
        let n = 1i32 << z;
        let mut missing = Vec::new();
        {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            for ty in min_tile_y..=max_tile_y {
                if ty < 0 || ty >= n {
                    continue;
                }
                for tx in min_tile_x..=max_tile_x {
                    let wx = tx.rem_euclid(n);
                    if let Some(hit) = cache.get(&(style, z, wx, ty)) {
                        let ox =
                            (tx as f64 * TILE_SIZE as f64 - (center_px_x - half)).round() as i64;
                        let oy =
                            (ty as f64 * TILE_SIZE as f64 - (center_px_y - half)).round() as i64;
                        image::imageops::overlay(&mut base, hit, ox, oy);
                    } else {
                        missing.push((tx, ty, wx));
                    }
                }
            }
        }

        if !missing.is_empty() {
            let mut set = JoinSet::new();
            for (tx, ty, wx) in missing {
                let (url, apply_dark_filter) = style.tile_url(&self.tile_url_template, z, wx, ty);
                let fallback_url = match style {
                    MapStyle::Dark | MapStyle::Street => Some(format!(
                        "https://a.tile.openstreetmap.fr/osmfr/{}/{}/{}.png",
                        z, wx, ty
                    )),
                    MapStyle::Satellite => None,
                };
                let cli = client.clone();
                set.spawn(async move {
                    let img = fetch_single_tile(&cli, &url, fallback_url.as_deref(), apply_dark_filter, 2500).await?;
                    Some((tx, ty, wx, img))
                });
            }

            while let Some(res) = set.join_next().await {
                if let Ok(Some((tx, ty, wx, img))) = res {
                    let ox = (tx as f64 * TILE_SIZE as f64 - (center_px_x - half)).round() as i64;
                    let oy = (ty as f64 * TILE_SIZE as f64 - (center_px_y - half)).round() as i64;
                    image::imageops::overlay(&mut base, &img, ox, oy);
                    self.cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .put((style, z, wx, ty), img);
                }
            }
        }

        // Background-warm adjacent pan tiles and z-1 / z+1 zoom tiles so next pan/zoom is instant
        self.spawn_neighbor_prefetch(client.clone(), center_lat, center_lng, z, style);

        // 2. If Heading-Up is active, rotate base tiles by -heading so direction of travel points UP
        let final_base: RgbaImage = if rotate {
            rotate_crop_center(&base, map_size, norm_hdg)
        } else {
            base
        };

        // 3. Render razor-sharp route overlay & pins directly on the final pixmap
        let mut pixmap = Pixmap::new(map_size, map_size).ok_or("Pixmap alloc failed")?;
        pixmap.data_mut().copy_from_slice(final_base.as_raw());

        let out_half = (map_size / 2) as f64;
        let s = (map_size as f32 / 480.0).clamp(0.55, 1.0);
        let rad = if rotate {
            norm_hdg.to_radians()
        } else {
            0.0
        };
        let cos_h = rad.cos();
        let sin_h = rad.sin();

        let project = |lat: f64, lng: f64| -> (f32, f32) {
            let (tx, ty) = lat_lng_to_tile_xy(lat, lng, z);
            let dx = tx * TILE_SIZE as f64 - center_px_x;
            let dy = ty * TILE_SIZE as f64 - center_px_y;
            if rotate {
                let rx = dx * cos_h + dy * sin_h;
                let ry = -dx * sin_h + dy * cos_h;
                ((out_half + rx) as f32, (out_half + ry) as f32)
            } else {
                ((out_half + dx) as f32, (out_half + dy) as f32)
            }
        };

        let mut stroke = Stroke {
            width: 8.0 * s,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            ..Stroke::default()
        };

        if route_points.len() >= 2 && traveled_idx > 0 {
            let end = traveled_idx.min(route_points.len() - 1);
            let mut pb = PathBuilder::new();
            let (x0, y0) = project(route_points[0][0], route_points[0][1]);
            pb.move_to(x0, y0);
            for pt in &route_points[1..=end] {
                let (x, y) = project(pt[0], pt[1]);
                pb.line_to(x, y);
            }
            if let Some(path) = pb.finish() {
                let mut paint = Paint::default();
                paint.set_color(Color::from_rgba8(100, 116, 139, 220));
                paint.anti_alias = true;
                pixmap.stroke_path(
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
            let mut pb = PathBuilder::new();
            let (x0, y0) = project(route_points[start][0], route_points[start][1]);
            pb.move_to(x0, y0);
            for pt in &route_points[(start + 1)..] {
                let (x, y) = project(pt[0], pt[1]);
                pb.line_to(x, y);
            }
            if let Some(path) = pb.finish() {
                let (cr, cg, cb) = style.casing_color();
                let mut casing = Paint::default();
                casing.set_color(Color::from_rgba8(cr, cg, cb, 255));
                casing.anti_alias = true;
                stroke.width = 12.0 * s;
                pixmap.stroke_path(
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
                stroke.width = 7.5 * s;
                pixmap.stroke_path(
                    &path,
                    &main_paint,
                    &stroke,
                    tiny_skia::Transform::identity(),
                    None,
                );
            }
        }

        if let Some([ulat, ulng]) = user_pos {
            let (ux, uy) = project(ulat, ulng);
            if ux >= -24.0
                && ux <= (map_size as f32 + 24.0)
                && uy >= -24.0
                && uy <= (map_size as f32 + 24.0)
            {
                if let Some(halo) = PathBuilder::from_circle(ux, uy, 19.0 * s) {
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
                let rel_hdg = user_heading_deg.unwrap_or(0.0) - if rotate { norm_hdg } else { 0.0 };
                let a_rad = (rel_hdg - 90.0).to_radians() as f32;
                let tip_x = ux + a_rad.cos() * (15.0 * s);
                let tip_y = uy + a_rad.sin() * (15.0 * s);
                let lx = ux + (a_rad + 2.45).cos() * (12.0 * s);
                let ly = uy + (a_rad + 2.45).sin() * (12.0 * s);
                let rx = ux + (a_rad - 2.45).cos() * (12.0 * s);
                let ry = uy + (a_rad - 2.45).sin() * (12.0 * s);
                let mut pb = PathBuilder::new();
                pb.move_to(tip_x, tip_y);
                pb.line_to(lx, ly);
                pb.line_to(ux, uy);
                pb.line_to(rx, ry);
                pb.close();
                if let Some(arrow_path) = pb.finish() {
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

        if let Some([dlat, dlng]) = dest {
            let (dx, dy) = project(dlat, dlng);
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

        // 4. Mask off-screen circular bezel corners + 4-bit-align RGB for ultra-fast BLE & Zepp RLE
        let mut rgba_bytes = pixmap.take();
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
                    rgba_bytes[idx] = 0;
                    rgba_bytes[idx + 1] = 0;
                    rgba_bytes[idx + 2] = 16;
                    rgba_bytes[idx + 3] = 255;
                } else {
                    rgba_bytes[idx] &= 0xF0;
                    rgba_bytes[idx + 1] &= 0xF0;
                    rgba_bytes[idx + 2] &= 0xF0;
                    rgba_bytes[idx + 3] = 255;
                }
            }
        }

        let mut png_out = Vec::with_capacity(24 * 1024);
        let encoder =
            PngEncoder::new_with_quality(&mut png_out, CompressionType::Fast, FilterType::Sub);
        encoder
            .write_image(&rgba_bytes, map_size, map_size, ColorType::Rgba8.into())
            .map_err(|e| e.to_string())?;
        Ok(png_out)
    }

    fn spawn_neighbor_prefetch(
        &self,
        client: Client,
        center_lat: f64,
        center_lng: f64,
        z: u8,
        style: MapStyle,
    ) {
        // At most 1 background prefetch task at a time to avoid upstream OSM rate-limiting
        if self
            .prefetch_busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }

        let mut candidates: Vec<(u8, i32, i32)> = Vec::with_capacity(6);
        let (cx, cy) = lat_lng_to_tile_xy(center_lat, center_lng, z);
        let ctx = cx.floor() as i32;
        let cty = cy.floor() as i32;
        let n = 1i32 << z;
        for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
            let ny = cty + dy;
            if ny >= 0 && ny < n {
                candidates.push((z, (ctx + dx).rem_euclid(n), ny));
            }
        }
        if z < 18 {
            let (zx, zy) = lat_lng_to_tile_xy(center_lat, center_lng, z + 1);
            let n_up = 1i32 << (z + 1);
            let ty = (zy.floor() as i32).clamp(0, n_up - 1);
            candidates.push((z + 1, (zx.floor() as i32).rem_euclid(n_up), ty));
        }
        if z > 3 {
            let (zx, zy) = lat_lng_to_tile_xy(center_lat, center_lng, z - 1);
            let n_dn = 1i32 << (z - 1);
            let ty = (zy.floor() as i32).clamp(0, n_dn - 1);
            candidates.push((z - 1, (zx.floor() as i32).rem_euclid(n_dn), ty));
        }

        let to_fetch: Vec<(u8, i32, i32)> = {
            let cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            candidates
                .into_iter()
                .filter(|(tz, tx, ty)| !cache.contains(&(style, *tz, *tx, *ty)))
                .take(4)
                .collect()
        };

        if to_fetch.is_empty() {
            self.prefetch_busy.store(false, Ordering::SeqCst);
            return;
        }

        let cache = self.cache.clone();
        let tmpl = self.tile_url_template.clone();
        let busy = self.prefetch_busy.clone();
        tokio::spawn(async move {
            for (tz, tx, ty) in to_fetch {
                let (url, apply_dark_filter) = style.tile_url(&tmpl, tz, tx, ty);
                let fallback_url = match style {
                    MapStyle::Dark | MapStyle::Street => Some(format!(
                        "https://a.tile.openstreetmap.fr/osmfr/{}/{}/{}.png",
                        tz, tx, ty
                    )),
                    MapStyle::Satellite => None,
                };
                if let Some(img) =
                    fetch_single_tile(&client, &url, fallback_url.as_deref(), apply_dark_filter, 2000).await
                {
                    cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .put((style, tz, tx, ty), img);
                }
            }
            busy.store(false, Ordering::SeqCst);
        });
    }
}

async fn fetch_single_tile(
    cli: &Client,
    url: &str,
    fallback_url: Option<&str>,
    apply_dark_filter: bool,
    timeout_ms: u64,
) -> Option<RgbaImage> {
    let tile_timeout = std::time::Duration::from_millis(timeout_ms);
    let mut bytes_opt = None;
    if let Ok(resp) = cli
        .get(url)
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
        if let Some(fb) = fallback_url {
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
    let bytes = bytes_opt?;
    let mut img = image::load_from_memory(&bytes).ok()?.to_rgba8();
    if apply_dark_filter {
        apply_amoled_dark_filter(&mut img);
    }
    Some(img)
}

/// Fast bilinear rotation of a centered oversized RGBA buffer into an out_size x out_size image
/// so that `heading_deg` points straight up.
fn rotate_crop_center(src: &RgbaImage, out_size: u32, heading_deg: f64) -> RgbaImage {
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
    let mut out_raw = vec![0u8; (out_size * out_size * 4) as usize];

    for oy in 0..out_size {
        let dy = oy as f64 - ocy;
        for ox in 0..out_size {
            let dx = ox as f64 - ocx;
            let sx = scx + dx * cos_h - dy * sin_h;
            let sy = scy + dx * sin_h + dy * cos_h;

            let x0 = sx.floor() as i32;
            let y0 = sy.floor() as i32;
            let dst_idx = ((oy * out_size + ox) * 4) as usize;

            if x0 >= 0 && y0 >= 0 && x0 + 1 < sw && y0 + 1 < sh {
                let fx = (sx - x0 as f64) as f32;
                let fy = (sy - y0 as f64) as f32;
                let w00 = (1.0 - fx) * (1.0 - fy);
                let w10 = fx * (1.0 - fy);
                let w01 = (1.0 - fx) * fy;
                let w11 = fx * fy;

                let i00 = ((y0 * sw + x0) * 4) as usize;
                let i10 = i00 + 4;
                let i01 = (((y0 + 1) * sw + x0) * 4) as usize;
                let i11 = i01 + 4;

                for c in 0..3 {
                    let v = src_raw[i00 + c] as f32 * w00
                        + src_raw[i10 + c] as f32 * w10
                        + src_raw[i01 + c] as f32 * w01
                        + src_raw[i11 + c] as f32 * w11;
                    out_raw[dst_idx + c] = v.round().clamp(0.0, 255.0) as u8;
                }
                out_raw[dst_idx + 3] = 255;
            } else {
                out_raw[dst_idx] = 6;
                out_raw[dst_idx + 1] = 11;
                out_raw[dst_idx + 2] = 22;
                out_raw[dst_idx + 3] = 255;
            }
        }
    }

    RgbaImage::from_raw(out_size, out_size, out_raw).expect("valid rotated buffer")
}

/// Converts a bright OSM street tile into a crisp AMOLED dark-navy navigation map in < 0.5ms.
fn apply_amoled_dark_filter(img: &mut RgbaImage) {
    for px in img.pixels_mut() {
        let r = 255 - px[0];
        let g = 255 - px[1];
        let b = 255 - px[2];
        // Cool navy-slate tint so roads, labels, and water look clean on AMOLED
        px[0] = ((r as u16 * 82) / 100) as u8;
        px[1] = ((g as u16 * 88) / 100) as u8;
        px[2] = (((b as u16 * 96) / 100).min(255)) as u8;
    }
}
