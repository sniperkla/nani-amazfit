use crate::geo::{haversine_m, lat_lng_to_tile_xy};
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

const PERSP_HORIZON_V: f64 = 0.16;
const PERSP_Z_MIN: f64 = 0.30;
const PERSP_Z_MAX: f64 = 1.00;
const PERSP_T_USER: f64 = 0.54;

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

type TileCache = Arc<Mutex<LruCache<(MapStyle, u8, i32, i32), Arc<RgbaImage>>>>;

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
        let flat_size = if tilt_25d {
            (map_size * 2).min(512)
        } else {
            map_size
        };
        let norm_hdg = heading_deg.rem_euclid(360.0);
        let rotate = norm_hdg > 1.0 && norm_hdg < 359.0;
        let rot_buf_size = ((flat_size as f64) * std::f64::consts::SQRT_2).ceil() as u32 + 4;
        let buf_size = if rotate { rot_buf_size } else { flat_size };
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

        // 1. Collect cached tile Arcs in nanoseconds (zero pixel work under lock) and fetch misses in parallel
        let n = 1i32 << z;
        let mut tiles_to_blit: Vec<(i64, i64, Arc<RgbaImage>)> = Vec::with_capacity(16);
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
                        tiles_to_blit.push((ox, oy, Arc::clone(hit)));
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
                    Some((tx, ty, wx, Arc::new(img)))
                });
            }

            while let Some(res) = set.join_next().await {
                if let Ok(Some((tx, ty, wx, img))) = res {
                    let ox = (tx as f64 * TILE_SIZE as f64 - (center_px_x - half)).round() as i64;
                    let oy = (ty as f64 * TILE_SIZE as f64 - (center_px_y - half)).round() as i64;
                    tiles_to_blit.push((ox, oy, Arc::clone(&img)));
                    self.cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .put((style, z, wx, ty), img);
                }
            }
        }

        // Background-warm upcoming route tiles, adjacent pan tiles, and z-1 / z+1 zoom tiles
        self.spawn_neighbor_prefetch(
            client.clone(),
            center_lat,
            center_lng,
            z,
            style,
            &route_points,
            traveled_idx,
        );

        // Offload tile blitting, rotation, vector rasterization, 2.5D warp, and PNG encoding off Tokio workers
        tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let mut base = RgbaImage::from_pixel(buf_size, buf_size, bg_pixel);
        for (ox, oy, tile) in &tiles_to_blit {
            blit_opaque_rgba(&mut base, tile, *ox, *oy);
        }
        let route_points = route_points.as_slice();

        // 2. If Heading-Up is active, rotate base tiles by -heading so direction of travel points UP
        let flat_base: RgbaImage = if rotate {
            rotate_crop_center(&base, flat_size, norm_hdg)
        } else {
            base
        };

        // 3. Render route polyline onto the flat plane (so in 2.5D it tilts naturally with the road)
        let mut flat_pixmap = Pixmap::new(flat_size, flat_size).ok_or("Pixmap alloc failed")?;
        flat_pixmap.data_mut().copy_from_slice(flat_base.as_raw());

        let flat_half = (flat_size / 2) as f64;
        let out_half = (map_size / 2) as f64;
        let s = (map_size as f32 / 480.0).clamp(0.55, 1.0);
        let route_s = if tilt_25d { s * 1.45 } else { s };
        let rad = if rotate {
            norm_hdg.to_radians()
        } else {
            0.0
        };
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

        let build_visible_route_path = |pts: &[[f64; 2]]| -> Option<tiny_skia::Path> {
            if pts.len() < 2 {
                return None;
            }
            let min_c = -32.0f32;
            let max_c = flat_size as f32 + 32.0;
            let mut pb = PathBuilder::new();
            let mut has_seg = false;
            let mut pen_down = false;
            let mut last_drawn_x = 0.0f32;
            let mut last_drawn_y = 0.0f32;
            let (mut prev_x, mut prev_y) = project_flat(pts[0][0], pts[0][1]);
            for pt in &pts[1..] {
                let (x, y) = project_flat(pt[0], pt[1]);
                let seg_visible = prev_x.max(x) >= min_c
                    && prev_x.min(x) <= max_c
                    && prev_y.max(y) >= min_c
                    && prev_y.min(y) <= max_c;
                if seg_visible {
                    if !pen_down {
                        pb.move_to(prev_x, prev_y);
                        last_drawn_x = prev_x;
                        last_drawn_y = prev_y;
                        pen_down = true;
                    }
                    let dx = x - last_drawn_x;
                    let dy = y - last_drawn_y;
                    if dx * dx + dy * dy >= 2.25 {
                        pb.line_to(x, y);
                        last_drawn_x = x;
                        last_drawn_y = y;
                        has_seg = true;
                    }
                } else {
                    pen_down = false;
                }
                prev_x = x;
                prev_y = y;
            }
            if pen_down {
                let dx = prev_x - last_drawn_x;
                let dy = prev_y - last_drawn_y;
                if dx * dx + dy * dy > 0.01 {
                    pb.line_to(prev_x, prev_y);
                    has_seg = true;
                }
            }
            if has_seg { pb.finish() } else { None }
        };

        if route_points.len() >= 2 && traveled_idx > 0 {
            let end = traveled_idx.min(route_points.len() - 1);
            if let Some(path) = build_visible_route_path(&route_points[..=end]) {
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
            if let Some(path) = build_visible_route_path(&route_points[start..]) {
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

        // 3b. Apply 2.5D perspective camera tilt in-place if requested, then draw crisp undistorted arrow & pin
        let mut pixmap = if tilt_25d {
            let mut out_pm = Pixmap::new(map_size, map_size).ok_or("Pixmap alloc failed")?;
            warp_perspective_25d_into(flat_pixmap.data(), flat_size, out_pm.data_mut(), map_size, style);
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
                let rel_hdg = user_heading_deg.unwrap_or(0.0) - if rotate { norm_hdg } else { 0.0 };
                let a_rad = (rel_hdg - 90.0).to_radians() as f32;
                let tip_x = ux + a_rad.cos() * (15.0 * arrow_s);
                let tip_y = uy + a_rad.sin() * (15.0 * arrow_s);
                let lx = ux + (a_rad + 2.45).cos() * (12.0 * arrow_s);
                let ly = uy + (a_rad + 2.45).sin() * (12.0 * arrow_s);
                let rx = ux + (a_rad - 2.45).cos() * (12.0 * arrow_s);
                let ry = uy + (a_rad - 2.45).sin() * (12.0 * arrow_s);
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

        // 4. Mask off-screen circular bezel corners, 4-bit-align RGB, and drop constant alpha (RGB8)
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
                    rgb_bytes.push(16);
                } else {
                    rgb_bytes.push(rgba_bytes[idx] & 0xF0);
                    rgb_bytes.push(rgba_bytes[idx + 1] & 0xF0);
                    rgb_bytes.push(rgba_bytes[idx + 2] & 0xF0);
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
        .map_err(|e| e.to_string())?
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
        // At most 1 background prefetch task at a time to avoid upstream OSM rate-limiting
        if self
            .prefetch_busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }

        let mut candidates: Vec<(u8, i32, i32)> = Vec::with_capacity(14);
        let push_unique = |list: &mut Vec<(u8, i32, i32)>, cand: (u8, i32, i32)| {
            if !list.contains(&cand) {
                list.push(cand);
            }
        };

        let n = 1i32 << z;
        // 1. Prioritize upcoming tiles along the remaining route polyline (~250m, 600m, 1100m ahead)
        if route_points.len() >= 2 {
            let start = traveled_idx.min(route_points.len() - 1);
            let targets = [250.0_f64, 600.0_f64, 1100.0_f64];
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
                    let (rx, ry) = lat_lng_to_tile_xy(route_points[i + 1][0], route_points[i + 1][1], z);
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
            push_unique(&mut candidates, (z + 1, (zx.floor() as i32).rem_euclid(n_up), ty));
        }
        if z > 3 {
            let (zx, zy) = lat_lng_to_tile_xy(center_lat, center_lng, z - 1);
            let n_dn = 1i32 << (z - 1);
            let ty = (zy.floor() as i32).clamp(0, n_dn - 1);
            push_unique(&mut candidates, (z - 1, (zx.floor() as i32).rem_euclid(n_dn), ty));
        }

        let to_fetch: Vec<(u8, i32, i32)> = {
            let cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            candidates
                .into_iter()
                .filter(|(tz, tx, ty)| !cache.contains(&(style, *tz, *tx, *ty)))
                .take(6)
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
            let mut set = JoinSet::new();
            for (tz, tx, ty) in to_fetch {
                let (url, apply_dark_filter) = style.tile_url(&tmpl, tz, tx, ty);
                let fallback_url = match style {
                    MapStyle::Dark | MapStyle::Street => Some(format!(
                        "https://a.tile.openstreetmap.fr/osmfr/{}/{}/{}.png",
                        tz, tx, ty
                    )),
                    MapStyle::Satellite => None,
                };
                let cli = client.clone();
                set.spawn(async move {
                    let img = fetch_single_tile(
                        &cli,
                        &url,
                        fallback_url.as_deref(),
                        apply_dark_filter,
                        2000,
                    )
                    .await?;
                    Some((tz, tx, ty, img))
                });
            }

            while let Some(res) = set.join_next().await {
                if let Ok(Some((tz, tx, ty, img))) = res {
                    cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .put((style, tz, tx, ty), Arc::new(img));
                }
            }
            busy.store(false, Ordering::SeqCst);
        });
    }
}

/// Fast row-slice copy for 100% opaque map tiles (avoids per-pixel alpha blending in imageops::overlay).
fn blit_opaque_rgba(dst: &mut RgbaImage, src: &RgbaImage, ox: i64, oy: i64) {
    let dst_w = dst.width() as i64;
    let dst_h = dst.height() as i64;
    let src_w = src.width() as i64;
    let src_h = src.height() as i64;

    let x0 = ox.max(0);
    let y0 = oy.max(0);
    let x1 = (ox + src_w).min(dst_w);
    let y1 = (oy + src_h).min(dst_h);
    if x0 >= x1 || y0 >= y1 {
        return;
    }

    let copy_w = (x1 - x0) as usize;
    let row_bytes = copy_w * 4;
    let src_x0 = (x0 - ox) as usize;
    let dst_x0 = x0 as usize;
    let src_stride = src.width() as usize * 4;
    let dst_stride = dst.width() as usize * 4;
    let src_raw = src.as_raw();
    let dst_raw = dst.as_mut();

    for y in y0..y1 {
        let sy = (y - oy) as usize;
        let dy = y as usize;
        let s_off = sy * src_stride + src_x0 * 4;
        let d_off = dy * dst_stride + dst_x0 * 4;
        dst_raw[d_off..d_off + row_bytes].copy_from_slice(&src_raw[s_off..s_off + row_bytes]);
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

/// Fast (< 2ms) inverse perspective warp turning a flat rotated road+route image into a 2.5D driving view
/// with a sky gradient at the top horizon and smooth distance fog.
fn warp_perspective_25d_into(
    flat_rgba: &[u8],
    flat_size: u32,
    out: &mut [u8],
    out_size: u32,
    style: MapStyle,
) {
    let fw = flat_size as i32;
    let fh = flat_size as i32;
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
        let dy_flat = -((1.0 / z) - inv_z_user) * focal;
        let sy = flat_half + dy_flat;
        let y0 = sy.floor() as i32;
        let fy = (sy - y0 as f64) as f32;
        let fog = if t < 0.16 {
            ((0.16 - t) / 0.16) as f32
        } else {
            0.0f32
        };

        for ox in 0..out_size {
            let idx = row_base + (ox * 4) as usize;
            let dx_flat = ((ox as f64) - ocx) / z;
            let sx = flat_half + dx_flat;
            let x0 = sx.floor() as i32;

            let (mut r, mut g, mut b) = if x0 >= 0 && y0 >= 0 && x0 + 1 < fw && y0 + 1 < fh {
                let fx = (sx - x0 as f64) as f32;
                let w00 = (1.0 - fx) * (1.0 - fy);
                let w10 = fx * (1.0 - fy);
                let w01 = (1.0 - fx) * fy;
                let w11 = fx * fy;

                let i00 = ((y0 * fw + x0) * 4) as usize;
                let i10 = i00 + 4;
                let i01 = (((y0 + 1) * fw + x0) * 4) as usize;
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
        }
    }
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
