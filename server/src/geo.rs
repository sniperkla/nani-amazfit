use std::f64::consts::PI;

const EARTH_RADIUS_M: f64 = 6_371_000.0;

#[derive(Debug, Clone, Copy)]
pub struct SnapResult {
    pub snapped_lat: f64,
    pub snapped_lng: f64,
    pub segment_index: usize,
    pub distance_to_route_m: f64,
    pub remaining_distance_m: f64,
}

pub fn is_valid_coord(lat: f64, lng: f64) -> bool {
    lat.is_finite() && lng.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lng)
}

pub fn haversine_m(lat1: f64, lng1: f64, lat2: f64, lng2: f64) -> f64 {
    let d_lat = (lat2 - lat1).to_radians();
    let d_lng = (lng2 - lng1).to_radians();
    let a = (d_lat / 2.0).sin().powi(2)
        + lat1.to_radians().cos() * lat2.to_radians().cos() * (d_lng / 2.0).sin().powi(2);
    let c = 2.0 * a.sqrt().atan2((1.0 - a).sqrt());
    EARTH_RADIUS_M * c
}

pub fn bearing_deg(lat1: f64, lng1: f64, lat2: f64, lng2: f64) -> f64 {
    let phi1 = lat1.to_radians();
    let phi2 = lat2.to_radians();
    let d_lambda = (lng2 - lng1).to_radians();
    let y = d_lambda.sin() * phi2.cos();
    let x = phi1.cos() * phi2.sin() - phi1.sin() * phi2.cos() * d_lambda.cos();
    (y.atan2(x).to_degrees() + 360.0) % 360.0
}

/// Projects a GPS point onto the closest segment of a route polyline `[lat, lng]`
/// and computes exact remaining road distance from that snapped point to the end.
pub fn snap_to_polyline(lat: f64, lng: f64, points: &[[f64; 2]]) -> Option<SnapResult> {
    if points.len() < 2 {
        return None;
    }

    let cos_lat = lat.to_radians().cos().max(0.01);
    let to_xy = |p_lat: f64, p_lng: f64| -> (f64, f64) {
        ((p_lng - lng) * 111_320.0 * cos_lat, (p_lat - lat) * 110_540.0)
    };

    let mut best_dist = f64::INFINITY;
    let mut best_seg = 0usize;
    let mut best_t = 0.0f64;
    let mut best_lat = points[0][0];
    let mut best_lng = points[0][1];

    for i in 0..(points.len() - 1) {
        let a = points[i];
        let b = points[i + 1];
        let (ax, ay) = to_xy(a[0], a[1]);
        let (bx, by) = to_xy(b[0], b[1]);
        let dx = bx - ax;
        let dy = by - ay;
        let len_sq = dx * dx + dy * dy;

        let t = if len_sq < 1e-6 {
            0.0
        } else {
            ((-ax * dx - ay * dy) / len_sq).clamp(0.0, 1.0)
        };

        let px = ax + t * dx;
        let py = ay + t * dy;
        let d = (px * px + py * py).sqrt();

        if d < best_dist {
            best_dist = d;
            best_seg = i;
            best_t = t;
            best_lat = a[0] + t * (b[0] - a[0]);
            best_lng = a[1] + t * (b[1] - a[1]);
        }
    }

    // Exact remaining road distance along polyline from snapped point
    let mut rem = haversine_m(
        best_lat,
        best_lng,
        points[best_seg + 1][0],
        points[best_seg + 1][1],
    );
    // Avoid double-counting if t == 1.0
    if best_t >= 0.9999 {
        rem = 0.0;
    }
    for i in (best_seg + 1)..(points.len() - 1) {
        rem += haversine_m(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1]);
    }

    Some(SnapResult {
        snapped_lat: best_lat,
        snapped_lng: best_lng,
        segment_index: best_seg,
        distance_to_route_m: best_dist,
        remaining_distance_m: rem,
    })
}

/// Downsamples a polyline to at most `max_pts` while preserving endpoints.
pub fn downsample_polyline(points: &[[f64; 2]], max_pts: usize) -> Vec<[f64; 2]> {
    if points.len() <= max_pts || max_pts < 2 {
        return points.to_vec();
    }
    let mut out = Vec::with_capacity(max_pts);
    out.push(points[0]);
    let step = (points.len() - 1) as f64 / (max_pts - 1) as f64;
    for i in 1..(max_pts - 1) {
        let idx = (i as f64 * step).round() as usize;
        out.push(points[idx.min(points.len() - 1)]);
    }
    out.push(points[points.len() - 1]);
    out
}

/// Converts WGS-84 (lat, lng) to Web Mercator continuous tile coordinates at zoom `z`.
pub fn lat_lng_to_tile_xy(lat: f64, lng: f64, zoom: u8) -> (f64, f64) {
    let n = (1u64 << zoom) as f64;
    let x = (lng + 180.0) / 360.0 * n;
    let lat_rad = lat.clamp(-85.05112878, 85.05112878).to_radians();
    let y = (1.0 - (lat_rad.tan() + 1.0 / lat_rad.cos()).ln() / PI) / 2.0 * n;
    (x, y)
}
