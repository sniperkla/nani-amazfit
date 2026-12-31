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
    lat.is_finite()
        && lng.is_finite()
        && (-90.0..=90.0).contains(&lat)
        && (-180.0..=180.0).contains(&lng)
}

pub fn haversine_m(lat1: f64, lng1: f64, lat2: f64, lng2: f64) -> f64 {
    let d_lat = (lat2 - lat1).to_radians();
    let d_lng = (lng2 - lng1).to_radians();
    let a = ((d_lat / 2.0).sin().powi(2)
        + lat1.to_radians().cos() * lat2.to_radians().cos() * (d_lng / 2.0).sin().powi(2))
    .clamp(0.0, 1.0);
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

/// Precomputes cumulative remaining road distance from each polyline vertex to the end.
/// Allows O(1) remaining-distance lookup after snapping instead of O(N) haversine loops.
pub fn build_cum_rem_dist(points: &[[f64; 2]]) -> Vec<f64> {
    let n = points.len();
    if n == 0 {
        return Vec::new();
    }
    let mut rem = vec![0.0_f64; n];
    for i in (0..(n - 1)).rev() {
        rem[i] = rem[i + 1]
            + haversine_m(
                points[i][0],
                points[i][1],
                points[i + 1][0],
                points[i + 1][1],
            );
    }
    rem
}

#[inline]
fn scan_segment_range(
    lat: f64,
    lng: f64,
    points: &[[f64; 2]],
    start_seg: usize,
    end_seg: usize,
) -> (f64, usize, f64, f64, f64) {
    let cos_lat = lat.to_radians().cos().max(0.01);
    let m_per_deg_lng = 111_320.0 * cos_lat;
    let m_per_deg_lat = 110_540.0;

    let mut best_dist_sq = f64::INFINITY;
    let mut best_seg = start_seg;
    let mut best_t = 0.0_f64;
    let mut best_lat = points[start_seg][0];
    let mut best_lng = points[start_seg][1];

    for i in start_seg..=end_seg {
        let a = points[i];
        let b = points[i + 1];
        let ax = (a[1] - lng) * m_per_deg_lng;
        let ay = (a[0] - lat) * m_per_deg_lat;
        let bx = (b[1] - lng) * m_per_deg_lng;
        let by = (b[0] - lat) * m_per_deg_lat;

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
        let d_sq = px * px + py * py;

        if d_sq < best_dist_sq {
            best_dist_sq = d_sq;
            best_seg = i;
            best_t = t;
            best_lat = a[0] + t * (b[0] - a[0]);
            best_lng = a[1] + t * (b[1] - a[1]);
        }
    }

    (best_dist_sq.sqrt(), best_seg, best_t, best_lat, best_lng)
}

#[inline]
fn remaining_from_snap(
    best_seg: usize,
    best_t: f64,
    best_lat: f64,
    best_lng: f64,
    points: &[[f64; 2]],
    rem_dist: Option<&[f64]>,
) -> f64 {
    let seg_tail = if best_t >= 0.9999 {
        0.0
    } else {
        haversine_m(
            best_lat,
            best_lng,
            points[best_seg + 1][0],
            points[best_seg + 1][1],
        )
    };
    if let Some(arr) = rem_dist {
        if arr.len() == points.len() {
            return seg_tail + arr[best_seg + 1];
        }
    }
    let mut rem = seg_tail;
    for i in (best_seg + 1)..(points.len() - 1) {
        rem += haversine_m(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1]);
    }
    rem
}

/// Projects a GPS point onto a route polyline using an optional forward progress `hint_idx`
/// and precomputed cumulative remaining distances `rem_dist`.
/// Searches a local window around `hint_idx` first (prevents jumping onto the opposite leg on
/// U-turns/overpasses/loops) and falls back to a full scan only if > 35m from the local window.
pub fn snap_to_polyline_hint(
    lat: f64,
    lng: f64,
    points: &[[f64; 2]],
    rem_dist: Option<&[f64]>,
    hint_idx: Option<usize>,
) -> Option<SnapResult> {
    if points.len() < 2 {
        return None;
    }
    let max_seg = points.len() - 2;

    let mut best = hint_idx.map(|h| {
        let clamped = h.min(max_seg);
        let win_start = clamped.saturating_sub(6);
        let win_end = (clamped + 64).min(max_seg);
        scan_segment_range(lat, lng, points, win_start, win_end)
    });

    if best.map(|b| b.0 > 35.0).unwrap_or(true) {
        let full = scan_segment_range(lat, lng, points, 0, max_seg);
        if best.map(|b| full.0 < b.0).unwrap_or(true) {
            best = Some(full);
        }
    }

    let (best_dist, best_seg, best_t, best_lat, best_lng) = best?;
    let rem = remaining_from_snap(best_seg, best_t, best_lat, best_lng, points, rem_dist);

    Some(SnapResult {
        snapped_lat: best_lat,
        snapped_lng: best_lng,
        segment_index: best_seg,
        distance_to_route_m: best_dist,
        remaining_distance_m: rem,
    })
}

/// Monotonic forward snapping starting at `min_seg` — used for precomputing step distances
/// so steps on self-intersecting / U-turn routes always map strictly in route order.
pub fn snap_to_polyline_forward(
    lat: f64,
    lng: f64,
    points: &[[f64; 2]],
    rem_dist: Option<&[f64]>,
    min_seg: usize,
) -> Option<SnapResult> {
    if points.len() < 2 {
        return None;
    }
    let max_seg = points.len() - 2;
    let start = min_seg.min(max_seg);
    let (best_dist, best_seg, best_t, best_lat, best_lng) =
        scan_segment_range(lat, lng, points, start, max_seg);
    let rem = remaining_from_snap(best_seg, best_t, best_lat, best_lng, points, rem_dist);

    Some(SnapResult {
        snapped_lat: best_lat,
        snapped_lng: best_lng,
        segment_index: best_seg,
        distance_to_route_m: best_dist,
        remaining_distance_m: rem,
    })
}

/// Projects a GPS point onto the closest segment of a route polyline `[lat, lng]`.
#[allow(dead_code)]
pub fn snap_to_polyline(lat: f64, lng: f64, points: &[[f64; 2]]) -> Option<SnapResult> {
    snap_to_polyline_hint(lat, lng, points, None, None)
}

fn perpendicular_dist_m(pt: [f64; 2], a: [f64; 2], b: [f64; 2], m_per_deg_lng: f64) -> f64 {
    let m_per_deg_lat = 110_540.0;
    let ax = (a[1] - pt[1]) * m_per_deg_lng;
    let ay = (a[0] - pt[0]) * m_per_deg_lat;
    let bx = (b[1] - pt[1]) * m_per_deg_lng;
    let by = (b[0] - pt[0]) * m_per_deg_lat;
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
    (px * px + py * py).sqrt()
}

fn rdp_mark(points: &[[f64; 2]], epsilon_m: f64, m_per_deg_lng: f64) -> Vec<bool> {
    let n = points.len();
    let mut keep = vec![false; n];
    if n == 0 {
        return keep;
    }
    keep[0] = true;
    keep[n - 1] = true;
    if n <= 2 {
        return keep;
    }

    let mut stack = vec![(0usize, n - 1)];
    while let Some((start, end)) = stack.pop() {
        if end <= start + 1 {
            continue;
        }
        let a = points[start];
        let b = points[end];
        let mut max_d = 0.0_f64;
        let mut max_idx = start;
        for (i, &pt) in points.iter().enumerate().take(end).skip(start + 1) {
            let d = perpendicular_dist_m(pt, a, b, m_per_deg_lng);
            if d > max_d {
                max_d = d;
                max_idx = i;
            }
        }
        if max_d > epsilon_m && max_idx > start && max_idx < end {
            keep[max_idx] = true;
            stack.push((start, max_idx));
            stack.push((max_idx, end));
        }
    }
    keep
}

/// Simplifies a polyline to at most `max_pts` using adaptive Ramer-Douglas-Peucker so sharp
/// intersections and turns are preserved while redundant straight-line vertices are dropped.
pub fn downsample_polyline(points: &[[f64; 2]], max_pts: usize) -> Vec<[f64; 2]> {
    if points.len() <= max_pts || max_pts < 2 {
        return points.to_vec();
    }

    let mid_lat = points[points.len() / 2][0];
    let m_per_deg_lng = 111_320.0 * mid_lat.to_radians().cos().max(0.01);

    // Binary search smallest epsilon (meters) that produces <= max_pts vertices
    let mut lo = 1.0_f64;
    let mut hi = 400.0_f64;
    let mut best_keep: Option<Vec<bool>> = None;

    for _ in 0..12 {
        let mid = (lo + hi) * 0.5;
        let keep = rdp_mark(points, mid, m_per_deg_lng);
        let count = keep.iter().filter(|&&k| k).count();
        if count <= max_pts {
            best_keep = Some(keep);
            hi = mid;
        } else {
            lo = mid;
        }
    }

    if let Some(keep) = best_keep {
        let mut out = Vec::with_capacity(max_pts);
        for (pt, k) in points.iter().zip(keep) {
            if k {
                out.push(*pt);
            }
        }
        if out.len() >= 2 && out.len() <= max_pts {
            return out;
        }
    }

    // Fallback uniform sampling if route is extreme (> 400m tolerance still > max_pts)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn haversine_handles_antipodal_and_identical() {
        assert_eq!(haversine_m(7.88, 98.39, 7.88, 98.39), 0.0);
        let anti = haversine_m(0.0, 0.0, 0.0, 180.0);
        assert!(anti.is_finite() && anti > 20_000_000.0);
    }

    #[test]
    fn snap_with_hint_respects_uturn_leg() {
        // Out-and-back U-turn route: goes north 0..1000m, then U-turns south back to start
        let pts = vec![
            [7.8800, 98.3900],
            [7.8850, 98.3900],
            [7.8900, 98.3900], // U-turn apex
            [7.8850, 98.3901], // Return leg ~11m east
            [7.8800, 98.3901],
        ];
        let rem = build_cum_rem_dist(&pts);

        // User near middle of outbound leg (segment 0/1) with hint 0 should stay on outbound leg
        let s_out = snap_to_polyline_hint(7.8840, 98.39002, &pts, Some(&rem), Some(0)).unwrap();
        assert!(s_out.segment_index <= 1);
        assert!(s_out.remaining_distance_m > 1200.0);

        // Monotonic forward snap for return step starting from seg 2 stays on return leg
        let s_ret = snap_to_polyline_forward(7.8840, 98.39008, &pts, Some(&rem), 2).unwrap();
        assert!(s_ret.segment_index >= 2);
        assert!(s_ret.remaining_distance_m < 600.0);
    }

    #[test]
    fn rdp_preserves_sharp_corner_over_straight_points() {
        let mut pts = Vec::new();
        // 150 collinear points going north
        for i in 0..150 {
            pts.push([7.8800 + i as f64 * 0.0001, 98.3900]);
        }
        // Sharp 90-degree east turn
        let corner = [7.8950, 98.3900];
        pts.push(corner);
        for i in 1..50 {
            pts.push([7.8950, 98.3900 + i as f64 * 0.0001]);
        }

        let simplified = downsample_polyline(&pts, 40);
        assert!(simplified.len() <= 40);
        assert_eq!(simplified[0], pts[0]);
        assert_eq!(*simplified.last().unwrap(), *pts.last().unwrap());
        // Corner must be preserved accurately
        assert!(simplified
            .iter()
            .any(|p| haversine_m(p[0], p[1], corner[0], corner[1]) < 2.0));
    }
}
