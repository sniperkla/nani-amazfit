use crate::config::Config;
use crate::geo::{downsample_polyline, haversine_m};
use lru::LruCache;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::num::NonZeroUsize;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComputedRoute {
    pub provider: String,
    pub is_direct: bool,
    pub distance_m: f64,
    pub duration_s: f64,
    /// Full high-res polyline for server-side snapping & map tile rendering
    pub full_points: Vec<[f64; 2]>,
    /// Compact polyline (<= 110 points) for fast watch BLE transfer
    pub watch_points: Vec<[f64; 2]>,
    pub steps: Vec<RouteStep>,
}

type RouteCacheKey = (i32, i32, i32, i32, String);
type MatrixCacheKey = (i32, i32, String, u64);
type MatrixEntry = (Instant, Vec<Option<(f64, f64)>>);
type MatrixCache = Mutex<LruCache<MatrixCacheKey, MatrixEntry>>;

fn route_cache() -> &'static Mutex<LruCache<RouteCacheKey, (Instant, ComputedRoute)>> {
    static CACHE: OnceLock<Mutex<LruCache<RouteCacheKey, (Instant, ComputedRoute)>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(LruCache::new(NonZeroUsize::new(32).unwrap())))
}

fn matrix_cache() -> &'static MatrixCache {
    static CACHE: OnceLock<MatrixCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(LruCache::new(NonZeroUsize::new(32).unwrap())))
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

pub async fn compute_route(
    client: &Client,
    cfg: &Config,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
    mode: &str,
) -> ComputedRoute {
    // Check short-TTL route cache (~25m origin/dest grid) to prevent duplicate API calls on watch retries
    let cache_key = (
        quant_coord(from_lat, 4000.0),
        quant_coord(from_lng, 4000.0),
        quant_coord(to_lat, 4000.0),
        quant_coord(to_lng, 4000.0),
        mode.to_string(),
    );
    {
        let mut guard = route_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((ts, cached)) = guard.get(&cache_key) {
            if ts.elapsed() < Duration::from_secs(ROUTE_CACHE_TTL_SECS) {
                return cached.clone();
            }
        }
    }

    // 1. Prefer Google Routes API v2 if API key is configured (supports TWO_WHEELER motorbike in Thailand)
    if let Some(api_key) = cfg.google_maps_api_key.as_deref() {
        match fetch_google_route(client, api_key, from_lat, from_lng, to_lat, to_lng, mode).await {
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

    // 2. Free OSRM routing fallback
    match fetch_osrm_route(
        client,
        &cfg.osrm_base_url,
        from_lat,
        from_lng,
        to_lat,
        to_lng,
        mode,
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

async fn fetch_osrm_route(
    client: &Client,
    base_url: &str,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
    mode: &str,
) -> Result<ComputedRoute, String> {
    let profile = if mode == "foot" { "foot" } else { "driving" };
    let url = format!(
        "{}/route/v1/{}/{},{};{},{}?overview=full&geometries=geojson&steps=true",
        base_url, profile, from_lng, from_lat, to_lng, to_lat
    );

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

    let route = data
        .routes
        .and_then(|mut r| if r.is_empty() { None } else { Some(r.remove(0)) })
        .ok_or_else(|| "OSRM returned empty routes".to_string())?;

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

    Ok(ComputedRoute {
        provider: format!("osrm:{}", profile),
        is_direct: false,
        distance_m: route.distance,
        duration_s: route.duration,
        full_points,
        watch_points,
        steps,
    })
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

async fn fetch_google_route(
    client: &Client,
    api_key: &str,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
    mode: &str,
) -> Result<ComputedRoute, String> {
    let travel_mode = match mode {
        "foot" | "walk" => "WALK",
        "moto" | "motorbike" | "two_wheeler" => "TWO_WHEELER",
        _ => "DRIVE",
    };

    let body = serde_json::json!({
        "origin": { "location": { "latLng": { "latitude": from_lat, "longitude": from_lng } } },
        "destination": { "location": { "latLng": { "latitude": to_lat, "longitude": to_lng } } },
        "travelMode": travel_mode,
        "routingPreference": if travel_mode == "WALK" { "ROUTING_PREFERENCE_UNSPECIFIED" } else { "TRAFFIC_AWARE" },
        "computeAlternativeRoutes": false,
        "languageCode": "en-US",
        "units": "METRIC"
    });

    let resp = client
        .post("https://routes.googleapis.com/directions/v2:computeRoutes")
        .timeout(Duration::from_secs(ROUTE_TIMEOUT_SECS))
        .header("X-Goog-Api-Key", api_key)
        .header(
            "X-Goog-FieldMask",
            "routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.steps.distanceMeters,routes.legs.steps.startLocation,routes.legs.steps.navigationInstruction",
        )
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("Google Routes HTTP {}", resp.status()));
    }

    let data: GoogleRoutesResponse = resp.json().await.map_err(|e| e.to_string())?;
    let route = data
        .routes
        .and_then(|mut r| if r.is_empty() { None } else { Some(r.remove(0)) })
        .ok_or_else(|| "Google Routes returned empty routes".to_string())?;

    let encoded = route
        .polyline
        .and_then(|p| p.encoded_polyline)
        .ok_or_else(|| "Missing encoded polyline".to_string())?;
    let full_points = decode_google_polyline(&encoded);
    if full_points.len() < 2 {
        return Err("Decoded polyline too short".to_string());
    }

    let watch_points: Vec<[f64; 2]> = downsample_polyline(&full_points, 110)
        .into_iter()
        .map(|p| [(p[0] * 1e5).round() / 1e5, (p[1] * 1e5).round() / 1e5])
        .collect();

    let duration_s = route
        .duration
        .as_deref()
        .and_then(|s| s.strip_suffix('s'))
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);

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

    // Google Routes API v2 ends on the final road segment (without a trailing "arrive" step).
    // Append a synthetic arrive step at the destination so final approach counts cleanly down to 0m.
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

    Ok(ComputedRoute {
        provider: format!("google:{}", travel_mode.to_lowercase()),
        is_direct: false,
        distance_m: route.distance_meters.unwrap_or(0.0),
        duration_s,
        full_points,
        watch_points,
        steps,
    })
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
}
