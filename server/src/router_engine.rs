use crate::config::Config;
use crate::geo::{bearing_deg, downsample_polyline, haversine_m};
use lru::LruCache;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::num::NonZeroUsize;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use tracing::warn;

const ROUTE_TIMEOUT_SECS: u64 = 6;
const MATRIX_TIMEOUT_SECS: u64 = 4;
const ROUTE_CACHE_TTL_SECS: u64 = 30;
const MATRIX_CACHE_TTL_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouteStep {
    pub r#type: String,
    pub r#mod: String,
    pub name: String,
    pub dist: i64,
    pub lat: f64,
    pub lng: f64,
}

#[derive(Debug, Clone, Default)]
pub struct RouteOptions {
    /// Rider's live travel heading in degrees [0, 360) when moving >= 4 km/h
    pub heading_deg: Option<f64>,
    /// True when rerouting mid-trip (biases forward along rider's chosen road; avoids U-turns)
    pub is_reroute: bool,
    /// Remaining road distance on the previous route (used to detect dead-end loops on forward reroute)
    pub prev_rem_dist_m: Option<f64>,
    /// Remaining ETA on the previous route
    pub prev_rem_dur_s: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComputedRoute {
    pub provider: String,
    pub is_direct: bool,
    pub distance_m: f64,
    pub duration_s: f64,
    /// Free-flow duration without live traffic (populated by Google Routes v2)
    #[serde(default)]
    pub static_duration_s: Option<f64>,
    /// Why this route won: "nearest", "traffic_avoid", "faster_alt", "forward_reroute", "alt_switch", etc.
    #[serde(default)]
    pub selection_reason: String,
    /// Full high-res polyline for server-side snapping & map tile rendering
    pub full_points: Vec<[f64; 2]>,
    /// Compact polyline (<= 110 points) for fast watch BLE transfer
    pub watch_points: Vec<[f64; 2]>,
    pub steps: Vec<RouteStep>,
    /// Runner-up alternative routes for instant 0ms switching when rider chooses another road
    #[serde(skip)]
    pub alternatives: Vec<ComputedRoute>,
}

type RouteCacheKey = (i32, i32, i32, i32, String, i8, bool);
type MatrixCacheKey = (i32, i32, String, u64);
type MatrixEntry = (Instant, Vec<Option<(f64, f64)>>);
type MatrixCache = Mutex<LruCache<MatrixCacheKey, MatrixEntry>>;

fn route_cache() -> &'static Mutex<LruCache<RouteCacheKey, (Instant, ComputedRoute)>> {
    static CACHE: OnceLock<Mutex<LruCache<RouteCacheKey, (Instant, ComputedRoute)>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(LruCache::new(NonZeroUsize::new(256).unwrap())))
}

fn matrix_cache() -> &'static MatrixCache {
    static CACHE: OnceLock<MatrixCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(LruCache::new(NonZeroUsize::new(128).unwrap())))
}

/// Bounds concurrent upstream routing/matrix HTTP calls so multi-user bursts queue smoothly.
fn upstream_route_sem() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(8))
}

/// Quantizes lat/lng to a grid cell (~25m for `scale=4000`, ~150m for `scale=700`).
#[inline]
fn quant_coord(v: f64, scale: f64) -> i32 {
    (v * scale).round() as i32
}

fn hash_destinations(destinations: &[[f64; 2]]) -> u64 {
    let mut h = DefaultHasher::new();
    destinations.len().hash(&mut h);
    for d in destinations {
        (d[0] * 1e5).round().to_bits().hash(&mut h);
        (d[1] * 1e5).round().to_bits().hash(&mut h);
    }
    h.finish()
}

#[inline]
fn angle_diff_deg(a: f64, b: f64) -> f64 {
    ((((a - b) % 360.0) + 540.0) % 360.0 - 180.0).abs()
}

fn first_segment_bearing(points: &[[f64; 2]]) -> Option<f64> {
    if points.len() < 2 {
        return None;
    }
    let start = points[0];
    for p in points.iter().skip(1) {
        if haversine_m(start[0], start[1], p[0], p[1]) >= 18.0 {
            return Some(bearing_deg(start[0], start[1], p[0], p[1]));
        }
    }
    let last = *points.last()?;
    if haversine_m(start[0], start[1], last[0], last[1]) >= 3.0 {
        Some(bearing_deg(start[0], start[1], last[0], last[1]))
    } else {
        None
    }
}

fn starts_with_uturn(steps: &[RouteStep]) -> bool {
    let mut acc_m = 0i64;
    for st in steps {
        if st.r#type.eq_ignore_ascii_case("depart") {
            acc_m += st.dist.max(0);
            continue;
        }
        if acc_m <= 140 && st.r#mod.to_ascii_lowercase().contains("uturn") {
            return true;
        }
        break;
    }
    false
}

/// Selects the best route from a list of alternatives:
/// - Initial route (`!opts.is_reroute`): prefers the **nearest (shortest road distance)** way first,
///   switching to a faster alternative when live traffic congestion is heavy or ETA savings are substantial.
/// - Reroute (`opts.is_reroute`): respects the rider's current heading/chosen road forward (penalizing
///   immediate U-turns back to the old route), unless continuing forward is a severe detour/dead-end.
pub fn select_optimal_route(
    mut candidates: Vec<ComputedRoute>,
    opts: &RouteOptions,
) -> ComputedRoute {
    if candidates.len() <= 1 {
        let mut only = candidates.remove(0);
        only.selection_reason = if opts.is_reroute {
            "forward_reroute".to_string()
        } else {
            "nearest".to_string()
        };
        return only;
    }

    let (chosen_idx, reason) = if !opts.is_reroute {
        // 1. Initial route: anchor on the shortest road distance ("nearest way")
        let shortest_idx = candidates
            .iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| {
                a.distance_m
                    .partial_cmp(&b.distance_m)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .map(|(i, _)| i)
            .unwrap_or(0);

        let shortest = &candidates[shortest_idx];
        let shortest_cong = shortest
            .static_duration_s
            .filter(|&s| s > 10.0)
            .map(|s| shortest.duration_s / s)
            .unwrap_or(1.0);

        let mut winner_idx = shortest_idx;
        let mut winner_dur = shortest.duration_s;
        let mut winner_reason = "nearest";

        for (i, cand) in candidates.iter().enumerate() {
            if i == shortest_idx {
                continue;
            }
            let time_saved_s = shortest.duration_s - cand.duration_s;
            if time_saved_s <= 0.0 {
                continue;
            }
            let time_saved_ratio = time_saved_s / shortest.duration_s.max(1.0);
            let extra_dist_ratio =
                (cand.distance_m - shortest.distance_m) / shortest.distance_m.max(1.0);
            let cand_cong = cand
                .static_duration_s
                .filter(|&s| s > 10.0)
                .map(|s| cand.duration_s / s)
                .unwrap_or(1.0);

            // Heavy live traffic detected on shortest road -> switch to cleaner faster route
            let heavy_traffic_bypass = shortest_cong >= 1.25
                && cand_cong + 0.08 < shortest_cong
                && time_saved_s >= 60.0
                && time_saved_ratio >= 0.10
                && extra_dist_ratio <= 0.45;

            // Major ETA advantage (works on both Google & OSRM) without excessive detour
            let major_eta_win = (time_saved_s >= 90.0
                && time_saved_ratio >= 0.14
                && extra_dist_ratio <= 0.45)
                || (time_saved_s >= 45.0
                    && time_saved_ratio >= 0.25
                    && extra_dist_ratio <= 0.30);

            if (heavy_traffic_bypass || major_eta_win) && cand.duration_s < winner_dur {
                winner_idx = i;
                winner_dur = cand.duration_s;
                winner_reason = if heavy_traffic_bypass {
                    "traffic_avoid"
                } else {
                    "faster_alt"
                };
            }
        }
        (winner_idx, winner_reason)
    } else {
        // 2. Reroute: prefer continuing smoothly forward along rider's chosen road over nagging U-turns,
        //    while still turning back if continuing forward is a severe detour/dead-end.
        let mut best_idx = 0usize;
        let mut best_score = f64::INFINITY;
        let mut best_reason = "reroute_optimal";

        for (i, cand) in candidates.iter().enumerate() {
            let mut score = cand.duration_s + cand.distance_m / 28.0;

            let uturn = starts_with_uturn(&cand.steps);
            if uturn {
                score += 110.0;
            }

            let heading_err = opts
                .heading_deg
                .and_then(|h| first_segment_bearing(&cand.full_points).map(|b| angle_diff_deg(h, b)));
            if let Some(err) = heading_err {
                if err >= 120.0 {
                    score += 120.0;
                } else if err >= 75.0 {
                    score += 45.0;
                } else if err <= 45.0 && !uturn {
                    score -= 20.0;
                }
            }

            if let Some(static_s) = cand.static_duration_s {
                if static_s > 10.0 && cand.duration_s / static_s >= 1.30 {
                    score += (cand.duration_s - static_s) * 0.5;
                }
            }

            if score < best_score {
                best_score = score;
                best_idx = i;
                best_reason = if !uturn && heading_err.map(|e| e <= 60.0).unwrap_or(false) {
                    "forward_reroute"
                } else {
                    "reroute_optimal"
                };
            }
        }
        (best_idx, best_reason)
    };

    let mut chosen = candidates.remove(chosen_idx);
    chosen.selection_reason = reason.to_string();
    // Deduplicate runner-up alternatives (keep up to 2 genuinely distinct routes for 0ms alt-switching)
    let mut distinct_alts: Vec<ComputedRoute> = Vec::with_capacity(2);
    for cand in candidates {
        let same_as_chosen = (cand.distance_m - chosen.distance_m).abs() < 30.0
            && (cand.duration_s - chosen.duration_s).abs() < 5.0;
        if same_as_chosen {
            continue;
        }
        let dup_alt = distinct_alts.iter().any(|a| {
            (cand.distance_m - a.distance_m).abs() < 30.0
                && (cand.duration_s - a.duration_s).abs() < 5.0
        });
        if !dup_alt {
            distinct_alts.push(cand);
            if distinct_alts.len() >= 2 {
                break;
            }
        }
    }
    chosen.alternatives = distinct_alts;
    chosen
}

pub async fn compute_route(
    client: &Client,
    cfg: &Config,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
    mode: &str,
    opts: &RouteOptions,
) -> ComputedRoute {
    // Include quantized heading bucket (45-deg sectors) & reroute flag so heading-aware reroutes never hit stale cache
    let heading_bucket: i8 = match opts.heading_deg {
        Some(h) if opts.is_reroute && h.is_finite() => {
            (((h.rem_euclid(360.0) / 45.0).round() as i8) % 8).max(0)
        }
        _ => -1,
    };
    let cache_key = (
        quant_coord(from_lat, 4000.0),
        quant_coord(from_lng, 4000.0),
        quant_coord(to_lat, 4000.0),
        quant_coord(to_lng, 4000.0),
        mode.to_string(),
        heading_bucket,
        opts.is_reroute,
    );
    {
        let mut guard = route_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((ts, cached)) = guard.get(&cache_key) {
            if ts.elapsed() < Duration::from_secs(ROUTE_CACHE_TTL_SECS) {
                return cached.clone();
            }
        }
    }

    let _upstream_permit = upstream_route_sem().acquire().await.ok();

    // 1. Prefer Google Routes API v2 if API key is configured (TRAFFIC_AWARE_OPTIMAL + TWO_WHEELER + alternatives)
    let _upstream_permit = upstream_route_sem().acquire().await.ok();

    if let Some(api_key) = cfg.google_maps_api_key.as_deref() {
        match fetch_google_route(
            client, api_key, from_lat, from_lng, to_lat, to_lng, mode, opts,
        )
        .await
        {
            Ok(route) => {
                route_cache()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .put(cache_key, (Instant::now(), route.clone()));
                return route;
            }
            Err(err) => warn!(error = %err, "Google Routes API failed; falling back to OSRM"),
        }
    }

    // 2. Free OSRM routing fallback (alternatives + continue_straight + heading-aware reroute)
    match fetch_osrm_route(
        client,
        &cfg.osrm_base_url,
        from_lat,
        from_lng,
        to_lat,
        to_lng,
        mode,
        opts,
    )
    .await
    {
        Ok(route) => {
            route_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .put(cache_key, (Instant::now(), route.clone()));
            return route;
        }
        Err(err) => warn!(error = %err, "OSRM routing failed; falling back to direct line"),
    }

    // 3. Direct-line emergency fallback (not cached so next tick retries real routing)
    let direct_dist = haversine_m(from_lat, from_lng, to_lat, to_lng);
    let speed = if mode == "foot" { 1.35 } else { 10.5 };
    let pts = vec![[from_lat, from_lng], [to_lat, to_lng]];
    ComputedRoute {
        provider: "direct".to_string(),
        is_direct: true,
        distance_m: direct_dist,
        duration_s: direct_dist / speed,
        static_duration_s: None,
        selection_reason: "direct".to_string(),
        full_points: pts.clone(),
        watch_points: pts,
        steps: vec![RouteStep {
            r#type: "arrive".to_string(),
            r#mod: String::new(),
            name: "Direct line".to_string(),
            dist: direct_dist.round() as i64,
            lat: to_lat,
            lng: to_lng,
        }],
        alternatives: Vec::new(),
    }
}

#[derive(Deserialize)]
struct OsrmResponse {
    code: String,
    routes: Option<Vec<OsrmRoute>>,
}

#[derive(Deserialize)]
struct OsrmRoute {
    distance: f64,
    duration: f64,
    geometry: OsrmGeometry,
    legs: Vec<OsrmLeg>,
}

#[derive(Deserialize)]
struct OsrmGeometry {
    coordinates: Vec<[f64; 2]>,
}

#[derive(Deserialize)]
struct OsrmLeg {
    steps: Vec<OsrmStep>,
}

#[derive(Deserialize)]
struct OsrmStep {
    name: Option<String>,
    distance: f64,
    maneuver: OsrmManeuver,
}

#[derive(Deserialize)]
struct OsrmManeuver {
    r#type: Option<String>,
    modifier: Option<String>,
    location: [f64; 2],
}

fn convert_osrm_route(route: OsrmRoute, profile: &str) -> ComputedRoute {
    let full_points: Vec<[f64; 2]> = route
        .geometry
        .coordinates
        .into_iter()
        .map(|c| [c[1], c[0]])
        .collect();

    let watch_points: Vec<[f64; 2]> = downsample_polyline(&full_points, 110)
        .into_iter()
        .map(|p| [(p[0] * 1e5).round() / 1e5, (p[1] * 1e5).round() / 1e5])
        .collect();

    let mut steps = Vec::new();
    for leg in route.legs {
        for st in leg.steps {
            steps.push(RouteStep {
                r#type: st.maneuver.r#type.unwrap_or_default(),
                r#mod: st.maneuver.modifier.unwrap_or_default(),
                name: st
                    .name
                    .unwrap_or_default()
                    .trim()
                    .chars()
                    .take(28)
                    .collect(),
                dist: st.distance.round() as i64,
                lat: (st.maneuver.location[1] * 1e5).round() / 1e5,
                lng: (st.maneuver.location[0] * 1e5).round() / 1e5,
            });
        }
    }

    ComputedRoute {
        provider: format!("osrm:{}", profile),
        is_direct: false,
        distance_m: route.distance,
        duration_s: route.duration,
        static_duration_s: None,
        selection_reason: String::new(),
        full_points,
        watch_points,
        steps,
        alternatives: Vec::new(),
    }
}

async fn query_osrm_candidates(
    client: &Client,
    base_url: &str,
    profile: &str,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
    bearing_deg_opt: Option<f64>,
) -> Result<Vec<ComputedRoute>, String> {
    let mut url = format!(
        "{}/route/v1/{}/{},{};{},{}?overview=full&geometries=geojson&steps=true&alternatives=3&continue_straight=true",
        base_url, profile, from_lng, from_lat, to_lng, to_lat
    );
    if let Some(hdg) = bearing_deg_opt {
        if hdg.is_finite() {
            let h = hdg.rem_euclid(360.0).round() as i32 % 360;
            url.push_str(&format!("&bearings={},65;", h));
        }
    }

    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(ROUTE_TIMEOUT_SECS))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("OSRM HTTP {}", resp.status()));
    }

    let data: OsrmResponse = resp.json().await.map_err(|e| e.to_string())?;
    if data.code != "Ok" {
        return Err(format!("OSRM code {}", data.code));
    }

    let routes = data.routes.unwrap_or_default();
    if routes.is_empty() {
        return Err("OSRM returned empty routes".to_string());
    }

    Ok(routes
        .into_iter()
        .map(|r| convert_osrm_route(r, profile))
        .collect())
}

async fn fetch_osrm_route(
    client: &Client,
    base_url: &str,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
    mode: &str,
    opts: &RouteOptions,
) -> Result<ComputedRoute, String> {
    let profile = if mode == "foot" { "foot" } else { "driving" };
    let use_bearing = opts.is_reroute && profile != "foot" && opts.heading_deg.is_some();

    if use_bearing {
        match query_osrm_candidates(
            client,
            base_url,
            profile,
            from_lat,
            from_lng,
            to_lat,
            to_lng,
            opts.heading_deg,
        )
        .await
        {
            Ok(mut forward_cands) => {
                // Dead-end safety net: if heading-constrained forward route is drastically longer than prior
                // remaining route (e.g. turned into a dead-end soi), also compare unconstrained recovery route.
                let looks_like_detour = opts
                    .prev_rem_dist_m
                    .map(|prev_m| {
                        let min_fwd = forward_cands
                            .iter()
                            .map(|r| r.distance_m)
                            .fold(f64::INFINITY, f64::min);
                        min_fwd > prev_m * 1.35 + 350.0
                    })
                    .unwrap_or(false)
                    || opts
                        .prev_rem_dur_s
                        .map(|prev_s| {
                            let min_dur = forward_cands
                                .iter()
                                .map(|r| r.duration_s)
                                .fold(f64::INFINITY, f64::min);
                            min_dur > prev_s * 1.40 + 120.0
                        })
                        .unwrap_or(false);

                if looks_like_detour {
                    if let Ok(unconstrained) = query_osrm_candidates(
                        client, base_url, profile, from_lat, from_lng, to_lat, to_lng, None,
                    )
                    .await
                    {
                        forward_cands.extend(unconstrained);
                    }
                }
                return Ok(select_optimal_route(forward_cands, opts));
            }
            Err(_) => {
                // Bearings can occasionally fail to snap on narrow/one-way links; cleanly retry unconstrained
            }
        }
    }

    let cands = query_osrm_candidates(
        client, base_url, profile, from_lat, from_lng, to_lat, to_lng, None,
    )
    .await?;
    Ok(select_optimal_route(cands, opts))
}

#[derive(Deserialize)]
struct GoogleRoutesResponse {
    routes: Option<Vec<GoogleRoute>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleRoute {
    distance_meters: Option<f64>,
    duration: Option<String>,
    static_duration: Option<String>,
    polyline: Option<GooglePolyline>,
    legs: Option<Vec<GoogleLeg>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GooglePolyline {
    encoded_polyline: Option<String>,
}

#[derive(Deserialize)]
struct GoogleLeg {
    steps: Option<Vec<GoogleStep>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleStep {
    distance_meters: Option<f64>,
    start_location: Option<GoogleLocationWrapper>,
    navigation_instruction: Option<GoogleNavInstruction>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleLocationWrapper {
    lat_lng: Option<GoogleLatLng>,
}

#[derive(Deserialize)]
struct GoogleLatLng {
    latitude: f64,
    longitude: f64,
}

#[derive(Deserialize)]
struct GoogleNavInstruction {
    maneuver: Option<String>,
    instructions: Option<String>,
}

/// Extracts a concise road/place name from verbose Google Routes navigation instructions
/// (strips secondary "\nPass by..." lines and redundant leading action verbs like "Turn left onto ").
fn clean_google_instruction_road(raw: &str) -> String {
    let first_line = raw.lines().next().unwrap_or("").trim();
    if first_line.is_empty() {
        return String::new();
    }
    let lower = first_line.to_lowercase();
    for marker in [
        " onto ",
        " to stay on ",
        " toward ",
        " on ",
        " into ",
    ] {
        if let Some(pos) = lower.find(marker) {
            let after = first_line[(pos + marker.len())..].trim();
            if !after.is_empty() {
                return after.chars().take(32).collect();
            }
        }
    }
    // Avoid duplicating generic maneuver-only phrases ("Turn left", "Make a U-turn") as road name
    if matches!(
        lower.as_str(),
        "turn left"
            | "turn right"
            | "slight left"
            | "slight right"
            | "sharp left"
            | "sharp right"
            | "keep left"
            | "keep right"
            | "make a u-turn"
            | "continue straight"
    ) {
        return String::new();
    }
    first_line.chars().take(32).collect()
}

fn parse_google_duration_s(raw: Option<&str>) -> Option<f64> {
    raw.and_then(|s| s.strip_suffix('s'))
        .and_then(|s| s.parse::<f64>().ok())
}

fn convert_google_route(
    route: GoogleRoute,
    travel_mode: &str,
    to_lat: f64,
    to_lng: f64,
) -> Option<ComputedRoute> {
    let encoded = route.polyline.and_then(|p| p.encoded_polyline)?;
    let full_points = decode_google_polyline(&encoded);
    if full_points.len() < 2 {
        return None;
    }

    let watch_points: Vec<[f64; 2]> = downsample_polyline(&full_points, 110)
        .into_iter()
        .map(|p| [(p[0] * 1e5).round() / 1e5, (p[1] * 1e5).round() / 1e5])
        .collect();

    let duration_s = parse_google_duration_s(route.duration.as_deref()).unwrap_or(0.0);
    let static_duration_s = parse_google_duration_s(route.static_duration.as_deref());

    let mut steps = Vec::new();
    if let Some(legs) = route.legs {
        for leg in legs {
            if let Some(leg_steps) = leg.steps {
                for st in leg_steps {
                    let (lat, lng) = st
                        .start_location
                        .and_then(|w| w.lat_lng)
                        .map(|ll| (ll.latitude, ll.longitude))
                        .unwrap_or((to_lat, to_lng));
                    let (m_type, m_mod) = map_google_maneuver(
                        st.navigation_instruction
                            .as_ref()
                            .and_then(|n| n.maneuver.as_deref())
                            .unwrap_or(""),
                    );
                    let raw_instr = st
                        .navigation_instruction
                        .and_then(|n| n.instructions)
                        .unwrap_or_default();
                    let road_name = clean_google_instruction_road(&raw_instr);
                    steps.push(RouteStep {
                        r#type: m_type.to_string(),
                        r#mod: m_mod.to_string(),
                        name: road_name,
                        dist: st.distance_meters.unwrap_or(0.0).round() as i64,
                        lat: (lat * 1e5).round() / 1e5,
                        lng: (lng * 1e5).round() / 1e5,
                    });
                }
            }
        }
    }

    if steps.last().map(|s| s.r#type.as_str()) != Some("arrive") {
        steps.push(RouteStep {
            r#type: "arrive".to_string(),
            r#mod: String::new(),
            name: String::new(),
            dist: 0,
            lat: (to_lat * 1e5).round() / 1e5,
            lng: (to_lng * 1e5).round() / 1e5,
        });
    }

    Some(ComputedRoute {
        provider: format!("google:{}", travel_mode.to_lowercase()),
        is_direct: false,
        distance_m: route.distance_meters.unwrap_or(0.0),
        duration_s,
        static_duration_s,
        selection_reason: String::new(),
        full_points,
        watch_points,
        steps,
        alternatives: Vec::new(),
    })
}

async fn fetch_google_route(
    client: &Client,
    api_key: &str,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
    mode: &str,
    opts: &RouteOptions,
) -> Result<ComputedRoute, String> {
    let travel_mode = match mode {
        "foot" | "walk" => "WALK",
        "moto" | "motorbike" | "two_wheeler" => "TWO_WHEELER",
        _ => "DRIVE",
    };

    let mut origin_loc = serde_json::json!({
        "latLng": { "latitude": from_lat, "longitude": from_lng }
    });
    if opts.is_reroute && travel_mode != "WALK" {
        if let Some(hdg) = opts.heading_deg {
            if hdg.is_finite() {
                let h = (hdg.rem_euclid(360.0).round() as i32) % 360;
                origin_loc["heading"] = serde_json::json!(h);
            }
        }
    }

    let body = serde_json::json!({
        "origin": { "location": origin_loc },
        "destination": { "location": { "latLng": { "latitude": to_lat, "longitude": to_lng } } },
        "travelMode": travel_mode,
        "routingPreference": if travel_mode == "WALK" { "ROUTING_PREFERENCE_UNSPECIFIED" } else { "TRAFFIC_AWARE_OPTIMAL" },
        "computeAlternativeRoutes": true,
        "languageCode": "en-US",
        "units": "METRIC"
    });

    let resp = client
        .post("https://routes.googleapis.com/directions/v2:computeRoutes")
        .timeout(Duration::from_secs(ROUTE_TIMEOUT_SECS))
        .header("X-Goog-Api-Key", api_key)
        .header(
            "X-Goog-FieldMask",
            "routes.duration,routes.staticDuration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.steps.distanceMeters,routes.legs.steps.startLocation,routes.legs.steps.navigationInstruction",
        )
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("Google Routes HTTP {}", resp.status()));
    }

    let data: GoogleRoutesResponse = resp.json().await.map_err(|e| e.to_string())?;
    let candidates: Vec<ComputedRoute> = data
        .routes
        .unwrap_or_default()
        .into_iter()
        .filter_map(|r| convert_google_route(r, travel_mode, to_lat, to_lng))
        .collect();

    if candidates.is_empty() {
        return Err("Google Routes returned no valid routes".to_string());
    }

    Ok(select_optimal_route(candidates, opts))
}

fn map_google_maneuver(m: &str) -> (&'static str, &'static str) {
    match m {
        "TURN_LEFT" => ("turn", "left"),
        "TURN_RIGHT" => ("turn", "right"),
        "TURN_SLIGHT_LEFT" | "FORK_LEFT" | "RAMP_LEFT" => ("turn", "slight left"),
        "TURN_SLIGHT_RIGHT" | "FORK_RIGHT" | "RAMP_RIGHT" => ("turn", "slight right"),
        "TURN_SHARP_LEFT" => ("turn", "sharp left"),
        "TURN_SHARP_RIGHT" => ("turn", "sharp right"),
        "UTURN_LEFT" | "UTURN_RIGHT" => ("turn", "uturn"),
        "ROUNDABOUT_LEFT" | "ROUNDABOUT_RIGHT" => ("roundabout", ""),
        "DEPART" => ("depart", ""),
        "DESTINATION" | "DESTINATION_LEFT" | "DESTINATION_RIGHT" => ("arrive", ""),
        _ => ("continue", "straight"),
    }
}

fn decode_google_polyline(encoded: &str) -> Vec<[f64; 2]> {
    let bytes = encoded.as_bytes();
    let mut index = 0usize;
    let mut lat = 0i64;
    let mut lng = 0i64;
    let mut coords = Vec::new();

    while index < bytes.len() {
        let mut shift = 0;
        let mut result = 0i64;
        loop {
            if index >= bytes.len() {
                return coords;
            }
            let b = (bytes[index] as i64) - 63;
            index += 1;
            result |= (b & 0x1f) << shift;
            shift += 5;
            if b < 0x20 {
                break;
            }
        }
        lat += if (result & 1) != 0 {
            !(result >> 1)
        } else {
            result >> 1
        };

        shift = 0;
        result = 0;
        loop {
            if index >= bytes.len() {
                return coords;
            }
            let b = (bytes[index] as i64) - 63;
            index += 1;
            result |= (b & 0x1f) << shift;
            shift += 5;
            if b < 0x20 {
                break;
            }
        }
        lng += if (result & 1) != 0 {
            !(result >> 1)
        } else {
            result >> 1
        };

        coords.push([lat as f64 / 1e5, lng as f64 / 1e5]);
    }
    coords
}

#[derive(Deserialize)]
struct OsrmTableResponse {
    code: String,
    distances: Option<Vec<Vec<Option<f64>>>>,
    durations: Option<Vec<Vec<Option<f64>>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleMatrixElement {
    destination_index: Option<usize>,
    distance_meters: Option<f64>,
    duration: Option<String>,
    condition: Option<String>,
}

/// Computes real road distances & durations from `(from_lat, from_lng)` to all destinations
/// in a single batch HTTP call (cached for 60s on a ~150m grid to save quota & latency).
pub async fn compute_road_matrix(
    client: &Client,
    cfg: &Config,
    from_lat: f64,
    from_lng: f64,
    destinations: &[[f64; 2]],
    mode: &str,
) -> Vec<Option<(f64, f64)>> {
    if destinations.is_empty() {
        return Vec::new();
    }

    let cache_key = (
        quant_coord(from_lat, 700.0),
        quant_coord(from_lng, 700.0),
        mode.to_string(),
        hash_destinations(destinations),
    );
    {
        let mut guard = matrix_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((ts, cached)) = guard.get(&cache_key) {
            if ts.elapsed() < Duration::from_secs(MATRIX_CACHE_TTL_SECS)
                && cached.len() == destinations.len()
            {
                return cached.clone();
            }
        }
    }

    let _upstream_permit = upstream_route_sem().acquire().await.ok();

    if let Some(api_key) = cfg.google_maps_api_key.as_deref() {
        match fetch_google_matrix(client, api_key, from_lat, from_lng, destinations, mode).await {
            Ok(res) => {
                matrix_cache()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .put(cache_key, (Instant::now(), res.clone()));
                return res;
            }
            Err(err) => warn!(error = %err, "Google Matrix API failed; falling back to OSRM Table"),
        }
    }

    match fetch_osrm_matrix(
        client,
        &cfg.osrm_base_url,
        from_lat,
        from_lng,
        destinations,
        mode,
    )
    .await
    {
        Ok(res) => {
            matrix_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .put(cache_key, (Instant::now(), res.clone()));
            return res;
        }
        Err(err) => warn!(error = %err, "OSRM Table API failed"),
    }

    vec![None; destinations.len()]
}

async fn fetch_google_matrix(
    client: &Client,
    api_key: &str,
    from_lat: f64,
    from_lng: f64,
    destinations: &[[f64; 2]],
    mode: &str,
) -> Result<Vec<Option<(f64, f64)>>, String> {
    let travel_mode = match mode {
        "foot" | "walk" => "WALK",
        "moto" | "motorbike" | "two_wheeler" => "TWO_WHEELER",
        _ => "DRIVE",
    };

    let dest_entries: Vec<serde_json::Value> = destinations
        .iter()
        .map(|d| {
            serde_json::json!({
                "waypoint": {
                    "location": {
                        "latLng": { "latitude": d[0], "longitude": d[1] }
                    }
                }
            })
        })
        .collect();

    let body = serde_json::json!({
        "origins": [{
            "waypoint": {
                "location": {
                    "latLng": { "latitude": from_lat, "longitude": from_lng }
                }
            }
        }],
        "destinations": dest_entries,
        "travelMode": travel_mode,
        "routingPreference": if travel_mode == "WALK" { "ROUTING_PREFERENCE_UNSPECIFIED" } else { "TRAFFIC_AWARE" }
    });

    let resp = client
        .post("https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix")
        .timeout(Duration::from_secs(MATRIX_TIMEOUT_SECS))
        .header("X-Goog-Api-Key", api_key)
        .header(
            "X-Goog-FieldMask",
            "originIndex,destinationIndex,distanceMeters,duration,condition",
        )
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("Google Matrix HTTP {}", resp.status()));
    }

    let items: Vec<GoogleMatrixElement> = resp.json().await.map_err(|e| e.to_string())?;
    let mut out = vec![None; destinations.len()];
    for el in items {
        if el.condition.as_deref() == Some("ROUTE_EXISTS") {
            if let (Some(idx), Some(dist_m)) = (el.destination_index, el.distance_meters) {
                if idx < out.len() {
                    let dur_s = el
                        .duration
                        .as_deref()
                        .and_then(|s| s.strip_suffix('s'))
                        .and_then(|s| s.parse::<f64>().ok())
                        .unwrap_or(0.0);
                    out[idx] = Some((dist_m, dur_s));
                }
            }
        }
    }
    Ok(out)
}

async fn fetch_osrm_matrix(
    client: &Client,
    base_url: &str,
    from_lat: f64,
    from_lng: f64,
    destinations: &[[f64; 2]],
    mode: &str,
) -> Result<Vec<Option<(f64, f64)>>, String> {
    let profile = if mode == "foot" { "foot" } else { "driving" };
    let mut coords = Vec::with_capacity(destinations.len() + 1);
    coords.push(format!("{:.6},{:.6}", from_lng, from_lat));
    for d in destinations {
        coords.push(format!("{:.6},{:.6}", d[1], d[0]));
    }
    let url = format!(
        "{}/table/v1/{}/{}?sources=0&annotations=distance,duration",
        base_url,
        profile,
        coords.join(";")
    );

    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(MATRIX_TIMEOUT_SECS))
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("OSRM Table HTTP {}", resp.status()));
    }

    let data: OsrmTableResponse = resp.json().await.map_err(|e| e.to_string())?;
    if data.code != "Ok" {
        return Err(format!("OSRM Table code {}", data.code));
    }

    let dist_row = data
        .distances
        .and_then(|mut rows| if rows.is_empty() { None } else { Some(rows.remove(0)) })
        .unwrap_or_default();
    let dur_row = data
        .durations
        .and_then(|mut rows| if rows.is_empty() { None } else { Some(rows.remove(0)) })
        .unwrap_or_default();

    let mut out = vec![None; destinations.len()];
    for (i, slot) in out.iter_mut().enumerate() {
        let col = i + 1;
        if let Some(Some(dist_m)) = dist_row.get(col) {
            let dur_s = dur_row.get(col).and_then(|v| *v).unwrap_or(0.0);
            *slot = Some((*dist_m, dur_s));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_google_instructions_to_concise_road_name() {
        assert_eq!(
            clean_google_instruction_road("Turn left onto Thepkrasattri Rd\nPass by 7-Eleven"),
            "Thepkrasattri Rd"
        );
        assert_eq!(
            clean_google_instruction_road("Head north on Soi Ta-iad toward Chao Fa"),
            "Chao Fa"
        );
        assert_eq!(clean_google_instruction_road("Turn left"), "");
    }

    #[test]
    fn decodes_google_polyline() {
        let pts = decode_google_polyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@");
        assert_eq!(pts.len(), 3);
        assert!((pts[0][0] - 38.5).abs() < 1e-4);
        assert!((pts[0][1] - (-120.2)).abs() < 1e-4);
    }

    fn mock_route(
        dist_m: f64,
        dur_s: f64,
        static_s: Option<f64>,
        pts: Vec<[f64; 2]>,
        uturn: bool,
    ) -> ComputedRoute {
        let steps = if uturn {
            vec![
                RouteStep {
                    r#type: "depart".into(),
                    r#mod: "".into(),
                    name: "".into(),
                    dist: 30,
                    lat: pts[0][0],
                    lng: pts[0][1],
                },
                RouteStep {
                    r#type: "turn".into(),
                    r#mod: "uturn".into(),
                    name: "Old Rd".into(),
                    dist: 200,
                    lat: pts[0][0],
                    lng: pts[0][1],
                },
            ]
        } else {
            vec![RouteStep {
                r#type: "depart".into(),
                r#mod: "straight".into(),
                name: "Main Rd".into(),
                dist: dist_m as i64,
                lat: pts[0][0],
                lng: pts[0][1],
            }]
        };
        ComputedRoute {
            provider: "test".into(),
            is_direct: false,
            distance_m: dist_m,
            duration_s: dur_s,
            static_duration_s: static_s,
            selection_reason: String::new(),
            watch_points: pts.clone(),
            full_points: pts,
            steps,
            alternatives: Vec::new(),
        }
    }

    #[test]
    fn initial_route_prefers_nearest_when_traffic_is_light() {
        let nearest = mock_route(3200.0, 360.0, Some(330.0), vec![[7.88, 98.38], [7.90, 98.38]], false);
        let bypass = mock_route(4100.0, 335.0, Some(325.0), vec![[7.88, 98.38], [7.90, 98.39]], false);
        let best = select_optimal_route(vec![bypass, nearest], &RouteOptions::default());
        assert_eq!(best.distance_m, 3200.0);
        assert_eq!(best.selection_reason, "nearest");
        assert_eq!(best.alternatives.len(), 1);
    }

    #[test]
    fn initial_route_avoids_heavy_traffic_for_faster_alternative() {
        // Nearest road has severe congestion (660s vs 360s free-flow = 1.83x)
        let congested_nearest =
            mock_route(3200.0, 660.0, Some(360.0), vec![[7.88, 98.38], [7.90, 98.38]], false);
        let clear_alt =
            mock_route(4000.0, 420.0, Some(390.0), vec![[7.88, 98.38], [7.90, 98.39]], false);
        let best = select_optimal_route(vec![congested_nearest, clear_alt], &RouteOptions::default());
        assert_eq!(best.distance_m, 4000.0);
        assert_eq!(best.selection_reason, "traffic_avoid");
    }

    #[test]
    fn reroute_prefers_continuing_forward_over_immediate_uturn() {
        // Rider heading North (0 deg) along chosen alternate road
        let forward_north =
            mock_route(2400.0, 270.0, None, vec![[7.880, 98.380], [7.885, 98.380]], false);
        let uturn_south =
            mock_route(2100.0, 235.0, None, vec![[7.880, 98.380], [7.875, 98.380]], true);
        let opts = RouteOptions {
            heading_deg: Some(5.0),
            is_reroute: true,
            prev_rem_dist_m: Some(2200.0),
            prev_rem_dur_s: Some(240.0),
        };
        let best = select_optimal_route(vec![uturn_south, forward_north], &opts);
        assert_eq!(best.distance_m, 2400.0);
        assert_eq!(best.selection_reason, "forward_reroute");
    }

    #[test]
    fn reroute_turns_back_when_forward_is_severe_dead_end_detour() {
        // Rider turned into a dead-end soi: continuing forward adds 3.2 km / 7+ min vs quick turn-back
        let severe_detour_north =
            mock_route(5200.0, 680.0, None, vec![[7.880, 98.380], [7.885, 98.380]], false);
        let turn_back_south =
            mock_route(2000.0, 230.0, None, vec![[7.880, 98.380], [7.875, 98.380]], true);
        let dup_turn_back =
            mock_route(2005.0, 231.0, None, vec![[7.880, 98.380], [7.875, 98.380]], true);
        let opts = RouteOptions {
            heading_deg: Some(0.0),
            is_reroute: true,
            prev_rem_dist_m: Some(1950.0),
            prev_rem_dur_s: Some(220.0),
        };
        let best = select_optimal_route(
            vec![severe_detour_north, turn_back_south, dup_turn_back],
            &opts,
        );
        assert_eq!(best.distance_m, 2000.0);
        assert_eq!(best.selection_reason, "reroute_optimal");
        // Duplicate turn-back candidate must be deduplicated out of alternatives
        assert_eq!(best.alternatives.len(), 1);
        assert_eq!(best.alternatives[0].distance_m, 5200.0);
    }
}
