use crate::geo::lat_lng_to_tile_xy;
use image::{ImageFormat, RgbaImage};
use lru::LruCache;
use reqwest::Client;
use std::io::Cursor;
use std::num::NonZeroUsize;
use std::sync::Mutex;
use tiny_skia::{Color, LineCap, LineJoin, Paint, PathBuilder, Pixmap, Stroke};

const MAP_SIZE: u32 = 480;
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

    fn tile_url(&self, default_dark_template: &str, z: u8, x: i32, y: i32) -> String {
        match self {
            Self::Dark => default_dark_template
                .replace("{z}", &z.to_string())
                .replace("{x}", &x.to_string())
                .replace("{y}", &y.to_string()),
            Self::Street => format!(
                "https://a.basemaps.cartocdn.com/rastertiles/voyager/{}/{}/{}.png",
                z, x, y
            ),
            Self::Satellite => format!(
                "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{}/{}/{}",
                z, y, x
            ),
        }
    }

    fn route_color(&self) -> (u8, u8, u8) {
        match self {
            Self::Dark => (0, 229, 255),      // Bright cyan on dark AMOLED
            Self::Street => (2, 132, 199),    // Google-Maps-style vivid blue on light streets
            Self::Satellite => (250, 204, 21), // High-contrast yellow on satellite imagery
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

pub struct MapRenderer {
    tile_url_template: String,
    cache: Mutex<LruCache<(MapStyle, u8, i32, i32), RgbaImage>>,
}

impl MapRenderer {
    pub fn new(tile_url_template: String, max_cached_tiles: usize) -> Self {
        let cap = NonZeroUsize::new(max_cached_tiles.max(64)).unwrap();
        Self {
            tile_url_template,
            cache: Mutex::new(LruCache::new(cap)),
        }
    }

    async fn fetch_tile(
        &self,
        client: &Client,
        style: MapStyle,
        z: u8,
        x: i32,
        y: i32,
    ) -> Option<RgbaImage> {
        let n = 1i32 << z;
        if y < 0 || y >= n {
            return None;
        }
        let wrapped_x = x.rem_euclid(n);

        if let Some(hit) = self
            .cache
            .lock()
            .unwrap()
            .get(&(style, z, wrapped_x, y))
            .cloned()
        {
            return Some(hit);
        }

        let url = style.tile_url(&self.tile_url_template, z, wrapped_x, y);
        let resp = client
            .get(&url)
            .header("User-Agent", "AmazfitTGNavRust/1.0")
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let bytes = resp.bytes().await.ok()?;
        let img = image::load_from_memory(&bytes).ok()?.to_rgba8();

        self.cache
            .lock()
            .unwrap()
            .put((style, z, wrapped_x, y), img.clone());
        Some(img)
    }

    /// Renders a 480x480 real map PNG (Dark / Street / Satellite) centered on `(center_lat, center_lng)`
    /// with gray traveled path, bright remaining route, destination pin, and user arrow.
    pub async fn render_map_png(
        &self,
        client: &Client,
        center_lat: f64,
        center_lng: f64,
        zoom: u8,
        style: MapStyle,
        heading_deg: f64,
        route_points: &[[f64; 2]],
        traveled_idx: usize,
        dest: Option<[f64; 2]>,
    ) -> Result<Vec<u8>, String> {
        let z = zoom.clamp(11, 18);
        let (cx_tile, cy_tile) = lat_lng_to_tile_xy(center_lat, center_lng, z);
        let center_px_x = cx_tile * TILE_SIZE as f64;
        let center_px_y = cy_tile * TILE_SIZE as f64;

        let half = (MAP_SIZE / 2) as f64;
        let min_tile_x = ((center_px_x - half) / TILE_SIZE as f64).floor() as i32;
        let max_tile_x = ((center_px_x + half) / TILE_SIZE as f64).floor() as i32;
        let min_tile_y = ((center_px_y - half) / TILE_SIZE as f64).floor() as i32;
        let max_tile_y = ((center_px_y + half) / TILE_SIZE as f64).floor() as i32;

        // 1. Composite base map tiles
        let bg_pixel = match style {
            MapStyle::Street => image::Rgba([226, 232, 240, 255]),
            _ => image::Rgba([6, 11, 22, 255]),
        };
        let mut base = RgbaImage::from_pixel(MAP_SIZE, MAP_SIZE, bg_pixel);
        for ty in min_tile_y..=max_tile_y {
            for tx in min_tile_x..=max_tile_x {
                if let Some(tile) = self.fetch_tile(client, style, z, tx, ty).await {
                    let ox = (tx as f64 * TILE_SIZE as f64 - (center_px_x - half)).round() as i64;
                    let oy = (ty as f64 * TILE_SIZE as f64 - (center_px_y - half)).round() as i64;
                    image::imageops::overlay(&mut base, &tile, ox, oy);
                }
            }
        }

        // 2. Transfer into tiny-skia Pixmap for crisp anti-aliased route & markers
        let mut pixmap = Pixmap::new(MAP_SIZE, MAP_SIZE).ok_or("Pixmap alloc failed")?;
        pixmap.data_mut().copy_from_slice(base.as_raw());

        let project = |lat: f64, lng: f64| -> (f32, f32) {
            let (tx, ty) = lat_lng_to_tile_xy(lat, lng, z);
            let sx = (tx * TILE_SIZE as f64 - (center_px_x - half)) as f32;
            let sy = (ty * TILE_SIZE as f64 - (center_px_y - half)) as f32;
            (sx, sy)
        };

        let mut stroke = Stroke {
            width: 8.0,
            line_cap: LineCap::Round,
            line_join: LineJoin::Round,
            ..Stroke::default()
        };

        // Traveled route segment (muted gray)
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

        // Remaining route segment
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
                stroke.width = 12.0;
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
                stroke.width = 7.5;
                pixmap.stroke_path(
                    &path,
                    &main_paint,
                    &stroke,
                    tiny_skia::Transform::identity(),
                    None,
                );
            }
        }

        // Destination pin
        if let Some([dlat, dlng]) = dest {
            let (dx, dy) = project(dlat, dlng);
            if dx >= -20.0
                && dx <= (MAP_SIZE as f32 + 20.0)
                && dy >= -20.0
                && dy <= (MAP_SIZE as f32 + 20.0)
            {
                if let Some(outer) = PathBuilder::from_circle(dx, dy, 13.0) {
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
                if let Some(inner) = PathBuilder::from_circle(dx, dy, 5.5) {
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

        // User directional arrow at map center (240, 240)
        let cx = (MAP_SIZE / 2) as f32;
        let cy = (MAP_SIZE / 2) as f32;
        if let Some(halo) = PathBuilder::from_circle(cx, cy, 18.0) {
            let mut p = Paint::default();
            p.set_color(Color::from_rgba8(15, 23, 42, 210));
            p.anti_alias = true;
            pixmap.fill_path(
                &halo,
                &p,
                tiny_skia::FillRule::Winding,
                tiny_skia::Transform::identity(),
                None,
            );
        }
        let rad = ((heading_deg - 90.0) as f32).to_radians();
        let tip_x = cx + rad.cos() * 16.0;
        let tip_y = cy + rad.sin() * 16.0;
        let lx = cx + (rad + 2.45).cos() * 13.0;
        let ly = cy + (rad + 2.45).sin() * 13.0;
        let rx = cx + (rad - 2.45).cos() * 13.0;
        let ry = cy + (rad - 2.45).sin() * 13.0;
        let mut arrow_pb = PathBuilder::new();
        arrow_pb.move_to(tip_x, tip_y);
        arrow_pb.line_to(lx, ly);
        arrow_pb.line_to(cx, cy);
        arrow_pb.line_to(rx, ry);
        arrow_pb.close();
        if let Some(arrow_path) = arrow_pb.finish() {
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

        // Encode final PNG
        let out_img = RgbaImage::from_raw(MAP_SIZE, MAP_SIZE, pixmap.take())
            .ok_or("Failed to build output RGBA image")?;
        let mut buf = Cursor::new(Vec::new());
        out_img
            .write_to(&mut buf, ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        Ok(buf.into_inner())
    }
}
