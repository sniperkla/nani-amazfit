use crate::config::Config;
use crate::db::{Database, Destination};
use crate::geo::{
    bearing_deg, build_cum_rem_dist, haversine_m, is_valid_coord, snap_to_polyline_forward,
    snap_to_polyline_hint,
};
use crate::map_renderer::MapRenderer;
use crate::router_engine::{
    compute_road_matrix, compute_route, ComputedRoute, RouteOptions, RouteStep,
};
use crate::voice::{
    build_auto_voice_cue, build_current_voice_phrase, normalize_lang, VoiceCue, VoiceEngine,
};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::Utc;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Instant;
use tracing::{info, warn};
use uuid::Uuid;

const MAX_ACTIVE_SESSIONS: usize = 512;
const MAX_SESSIONS_PER_USER: usize = 4;
const SESSION_TTL_MS: i64 = 7_200_000;
const REROUTE_COOLDOWN_MS: i64 = 5_000;
const SEVERE_REROUTE_COOLDOWN_MS: i64 = 3_500;

pub struct CachedAltRoute {
    pub route: Arc<ComputedRoute>,
    pub full_points: Arc<Vec<[f64; 2]>>,
    pub full_rem_m: Arc<Vec<f64>>,
    pub watch_rem_m: Arc<Vec<f64>>,
    pub step_rem_m: Arc<Vec<Option<f64>>>,
}

pub struct NavSession {
    #[allow(dead_code)]
    pub id: String,
    pub user_id: i64,
    pub dest_id: String,
    pub dest_name: String,
    pub dest_lat: f64,
    pub dest_lng: f64,
    pub mode: String,
    pub route: Arc<ComputedRoute>,
    pub full_points: Arc<Vec<[f64; 2]>>,
    pub full_rem_m: Arc<Vec<f64>>,
    pub watch_rem_m: Arc<Vec<f64>>,
    pub step_rem_m: Arc<Vec<Option<f64>>>,
    pub alt_routes: Vec<Arc<CachedAltRoute>>,
    pub last_traveled_idx: usize,
    pub last_watch_idx: usize,
    pub last_lat: f64,
    pub last_lng: f64,
    pub last_raw_lat: f64,
    pub last_raw_lng: f64,
    pub last_rem_dist_m: i64,
    pub last_rem_dur_s: i64,
    pub last_off_route_m: f64,
    pub arrived: bool,
    pub last_next_step_label: Option<String>,
    pub off_route_streak: u8,
    pub last_reroute_ms: i64,
    pub last_updated_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ActiveSessionSnapshot {
    pub session_id: String,
    pub dest_name: String,
    pub dest_lat: f64,
    pub dest_lng: f64,
    pub mode: String,
    pub provider: String,
    pub lat: f64,
    pub lng: f64,
    pub remaining_distance_m: i64,
    pub remaining_duration_s: i64,
    pub off_route_m: f64,
    pub arrived: bool,
    pub next_step: Option<String>,
    pub last_updated_ms: i64,
}

/// Returns true if `user_id` is a server admin (either listed in `TELEGRAM_ADMIN_CHAT_IDS`
/// or matching the persisted `primary_owner_uid` locked at initial setup).
pub fn is_admin(cfg: &Config, db: &Database, user_id: i64) -> bool {
    if user_id == 0 {
        return false;
    }
    if cfg.telegram_admin_chat_ids.contains(&user_id) {
        return true;
    }
    let owner = db.primary_owner_uid();
    owner != 0 && user_id == owner
}

/// Returns the freshest active session per `user_id` within `max_age_ms` (for admin `/users`).
pub fn active_sessions_by_user(
    sessions: &RwLock<HashMap<String, NavSession>>,
    max_age_ms: i64,
) -> HashMap<i64, ActiveSessionSnapshot> {
    let now_ms = Utc::now().timestamp_millis();
    let map = sessions.read().unwrap_or_else(|e| e.into_inner());
    let mut best: HashMap<i64, ActiveSessionSnapshot> = HashMap::new();
    for s in map.values() {
        if now_ms - s.last_updated_ms > max_age_ms {
            continue;
        }
        let replace = best
            .get(&s.user_id)
            .map(|prev| s.last_updated_ms > prev.last_updated_ms)
            .unwrap_or(true);
        if replace {
            best.insert(
                s.user_id,
                ActiveSessionSnapshot {
                    session_id: s.id.clone(),
                    dest_name: s.dest_name.clone(),
                    dest_lat: s.dest_lat,
                    dest_lng: s.dest_lng,
                    mode: s.mode.clone(),
                    provider: s.route.provider.clone(),
                    lat: s.last_lat,
                    lng: s.last_lng,
                    remaining_distance_m: s.last_rem_dist_m,
                    remaining_duration_s: s.last_rem_dur_s,
                    off_route_m: s.last_off_route_m,
                    arrived: s.arrived,
                    next_step: s.last_next_step_label.clone(),
                    last_updated_ms: s.last_updated_ms,
                },
            );
        }
    }
    best
}

/// Returns a lightweight snapshot of the most recently active navigation session for `user_id`
/// within `max_age_ms`. Strictly scoped per user to prevent cross-user location leakage.
pub fn latest_active_session(
    sessions: &RwLock<HashMap<String, NavSession>>,
    user_id: i64,
    max_age_ms: i64,
) -> Option<ActiveSessionSnapshot> {
    let now_ms = Utc::now().timestamp_millis();
    let map = sessions.read().unwrap_or_else(|e| e.into_inner());
    map.values()
        .filter(|s| s.user_id == user_id && now_ms - s.last_updated_ms <= max_age_ms)
        .max_by_key(|s| s.last_updated_ms)
        .map(|s| ActiveSessionSnapshot {
            session_id: s.id.clone(),
            dest_name: s.dest_name.clone(),
            dest_lat: s.dest_lat,
            dest_lng: s.dest_lng,
            mode: s.mode.clone(),
            provider: s.route.provider.clone(),
            lat: s.last_lat,
            lng: s.last_lng,
            remaining_distance_m: s.last_rem_dist_m,
            remaining_duration_s: s.last_rem_dur_s,
            off_route_m: s.last_off_route_m,
            arrived: s.arrived,
            next_step: s.last_next_step_label.clone(),
            last_updated_ms: s.last_updated_ms,
        })
}

pub struct AppState {
    pub cfg: Arc<Config>,
    pub db: Arc<Database>,
    pub client: Client,
    pub renderer: Arc<MapRenderer>,
    pub voice: Arc<VoiceEngine>,
    pub sessions: Arc<RwLock<HashMap<String, NavSession>>>,
    pub user_keys: Arc<RwLock<HashMap<String, i64>>>,
    pub started_at: Instant,
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/me", get(whoami))
        .route(
            "/v1/destinations",
            get(list_destinations).post(create_destination),
        )
        .route("/v1/destinations/{id}", delete(delete_destination))
        .route("/v1/destinations/{id}/favorite", post(toggle_favorite))
        .route("/v1/mode", post(set_mode))
        .route("/v1/nav/update", post(nav_update))
        .route("/v1/nav/status", get(nav_status))
        .route("/v1/nav/map.png", get(render_nav_map))
        .route("/v1/nav/voice.mp3", get(render_nav_voice))
        .with_state(state)
}

/// Constant-time byte comparison to prevent API key timing side-channels.
#[inline]
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_token<'a>(headers: &'a HeaderMap, query_key: Option<&'a str>) -> Option<&'a str> {
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(token) = auth.strip_prefix("Bearer ") {
            let t = token.trim();
            if !t.is_empty() {
                return Some(t);
            }
        }
    }
    query_key.map(str::trim).filter(|s| !s.is_empty())
}

/// Authenticates either:
/// 1. Master `.env` `API_KEY` -> maps seamlessly to `primary_owner_uid` (100% backwards-compatible)
/// 2. Personal per-user `tgn_...` API key (issued via Telegram `/key`) -> maps to that user's `user_id`
fn authenticate(
    state: &AppState,
    headers: &HeaderMap,
    query_key: Option<&str>,
) -> Result<i64, StatusCode> {
    let Some(token) = extract_token(headers, query_key) else {
        warn!("Unauthorized API request (missing token)");
        return Err(StatusCode::UNAUTHORIZED);
    };

    if ct_eq(token.as_bytes(), state.cfg.api_key.as_bytes()) {
        return Ok(state.db.primary_owner_uid());
    }

    if let Some(&uid) = state
        .user_keys
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(token)
    {
        return Ok(uid);
    }

    warn!("Unauthorized API request");
    Err(StatusCode::UNAUTHORIZED)
}

async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let now_ms = Utc::now().timestamp_millis();
    let active_sessions = state
        .sessions
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter(|s| now_ms - s.last_updated_ms < SESSION_TTL_MS)
        .count();
    let registered_users = state
        .user_keys
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .len();
    Json(serde_json::json!({
        "ok": true,
        "service": "tg-nav-server",
        "multi_user": true,
        "routing": if state.cfg.google_maps_api_key.is_some() { "google_routes_v2+osrm" } else { "osrm" },
        "telegram": state.cfg.telegram_bot_token.is_some(),
        "voice": true,
        "uptime_s": state.started_at.elapsed().as_secs(),
        "users": registered_users,
        "active_sessions": active_sessions,
        "cached_tiles": state.renderer.tile_cache_len(),
        "disk_tile_cache": state.renderer.disk_cache_enabled(),
        "max_concurrent_renders": state.renderer.max_concurrent_renders()
    }))
}

async fn whoami(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user_id = authenticate(&state, &headers, None)?;
    let travel_mode = state.db.get_user_mode(user_id);
    let places = state
        .db
        .list_destinations(user_id, 25)
        .map(|v| v.len())
        .unwrap_or(0);
    Ok(Json(serde_json::json!({
        "ok": true,
        "user_id": user_id,
        "is_admin": is_admin(&state.cfg, &state.db, user_id),
        "travel_mode": travel_mode,
        "saved_places": places
    })))
}

async fn nav_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user_id = authenticate(&state, &headers, None)?;
    let snap = latest_active_session(&state.sessions, user_id, 1_800_000);
    Ok(Json(serde_json::json!({
        "ok": true,
        "user_id": user_id,
        "active": snap.is_some(),
        "session": snap
    })))
}

#[derive(Deserialize)]
struct ListDestQuery {
    lat: Option<f64>,
    lng: Option<f64>,
    mode: Option<String>,
}

#[derive(Serialize)]
struct DestinationWithRoad {
    #[serde(flatten)]
    dest: Destination,
    road_distance_m: Option<i64>,
    road_duration_s: Option<i64>,
}

#[derive(Serialize)]
struct DestinationsResponse {
    ok: bool,
    travel_mode: String,
    destinations: Vec<DestinationWithRoad>,
}

async fn list_destinations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<ListDestQuery>,
) -> Result<Json<DestinationsResponse>, StatusCode> {
    let user_id = authenticate(&state, &headers, None)?;
    let raw_destinations = state
        .db
        .list_destinations(user_id, 25)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let travel_mode = state.db.get_user_mode(user_id);

    let effective_mode = q.mode.as_deref().unwrap_or(&travel_mode);
    let matrix = match (q.lat, q.lng) {
        (Some(lat), Some(lng)) if is_valid_coord(lat, lng) && !raw_destinations.is_empty() => {
            let coords: Vec<[f64; 2]> = raw_destinations.iter().map(|d| [d.lat, d.lng]).collect();
            compute_road_matrix(&state.client, &state.cfg, lat, lng, &coords, effective_mode).await
        }
        _ => vec![None; raw_destinations.len()],
    };

    let destinations = raw_destinations
        .into_iter()
        .zip(matrix)
        .map(|(dest, road)| DestinationWithRoad {
            dest,
            road_distance_m: road.map(|(d, _)| d.round() as i64),
            road_duration_s: road.map(|(_, t)| t.round() as i64),
        })
        .collect();

    Ok(Json(DestinationsResponse {
        ok: true,
        travel_mode,
        destinations,
    }))
}

#[derive(Deserialize)]
struct CreateDestRequest {
    name: String,
    lat: f64,
    lng: f64,
    source: Option<String>,
}

async fn create_destination(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<CreateDestRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user_id = authenticate(&state, &headers, None)?;
    if !is_valid_coord(payload.lat, payload.lng) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let name = if payload.name.trim().is_empty() {
        format!("{:.4}, {:.4}", payload.lat, payload.lng)
    } else {
        payload.name.trim().to_string()
    };
    let dest = state
        .db
        .add_destination(
            user_id,
            &name,
            payload.lat,
            payload.lng,
            payload.source.as_deref().unwrap_or("APP"),
        )
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::json!({ "ok": true, "destination": dest })))
}

async fn delete_destination(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user_id = authenticate(&state, &headers, None)?;
    let deleted = state
        .db
        .delete_destination(user_id, &id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    info!(user_id, id = %id, deleted, "Destination deleted");
    Ok(Json(serde_json::json!({ "ok": true, "deleted": deleted })))
}

async fn toggle_favorite(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user_id = authenticate(&state, &headers, None)?;
    let fav = state
        .db
        .toggle_favorite(user_id, &id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::json!({ "ok": true, "favorite": fav })))
}

#[derive(Deserialize)]
struct SetModeRequest {
    mode: String,
}

async fn set_mode(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<SetModeRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let user_id = authenticate(&state, &headers, None)?;
    let mode = state
        .db
        .set_user_mode(user_id, &payload.mode)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::json!({ "ok": true, "travel_mode": mode })))
}

#[derive(Deserialize)]
struct NavUpdateRequest {
    session_id: Option<String>,
    dest_id: Option<String>,
    to_lat: Option<f64>,
    to_lng: Option<f64>,
    to_name: Option<String>,
    lat: f64,
    lng: f64,
    heading: Option<f64>,
    speed_kmh: Option<f64>,
    mode: Option<String>,
    lang: Option<String>,
    force_reroute: Option<bool>,
}

#[derive(Serialize)]
struct NavUpdateResponse {
    ok: bool,
    session_id: String,
    provider: String,
    rerouted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    route_reason: Option<String>,
    arrived: bool,
    is_direct: bool,
    snapped_lat: f64,
    snapped_lng: f64,
    off_route_m: f64,
    remaining_distance_m: i64,
    remaining_duration_s: i64,
    bearing_deg: i64,
    traveled_idx: usize,
    next_step: Option<NextTurnInfo>,
    voice_cue: Option<VoiceCue>,
    voice_prompt: String,
    /// Sent on initial route or after a reroute to save BLE bandwidth
    points: Option<Vec<[f64; 2]>>,
    /// Compact maneuver table sent on initial route/reroute for offline tunnel/dead-zone turn guidance
    steps: Option<Vec<CompactStep>>,
}

#[derive(Debug, Clone, Serialize)]
struct CompactStep {
    step_idx: usize,
    r#type: String,
    r#mod: String,
    name: String,
    rem_m: i64,
}

#[derive(Serialize)]
struct NextTurnInfo {
    step_idx: usize,
    r#type: String,
    r#mod: String,
    name: String,
    distance_m: i64,
}

struct ExistingSessionSnap {
    route: Arc<ComputedRoute>,
    full_points: Arc<Vec<[f64; 2]>>,
    full_rem_m: Arc<Vec<f64>>,
    watch_rem_m: Arc<Vec<f64>>,
    step_rem_m: Arc<Vec<Option<f64>>>,
    alt_routes: Vec<Arc<CachedAltRoute>>,
    full_snap: Option<crate::geo::SnapResult>,
    watch_snap: Option<crate::geo::SnapResult>,
    last_raw_lat: f64,
    last_raw_lng: f64,
    last_updated_ms: i64,
    last_off_route_m: f64,
    last_rem_dist_m: i64,
    last_rem_dur_s: i64,
    off_route_streak: u8,
    last_reroute_ms: i64,
}

fn build_cached_alt(route: ComputedRoute) -> Arc<CachedAltRoute> {
    let f_pts = Arc::new(route.full_points.clone());
    let f_rem = Arc::new(build_cum_rem_dist(&route.full_points));
    let w_rem = Arc::new(build_cum_rem_dist(&route.watch_points));
    let s_rem = Arc::new(precompute_step_rem_m(&route.full_points, &f_rem, &route.steps));
    Arc::new(CachedAltRoute {
        route: Arc::new(route),
        full_points: f_pts,
        full_rem_m: f_rem,
        watch_rem_m: w_rem,
        step_rem_m: s_rem,
    })
}

fn angle_diff_deg_api(a: f64, b: f64) -> f64 {
    ((((a - b) % 360.0) + 540.0) % 360.0 - 180.0).abs()
}

fn route_lookahead_bearing(points: &[[f64; 2]], seg_idx: usize, lat: f64, lng: f64) -> Option<f64> {
    if points.len() < 2 {
        return None;
    }
    let start = (seg_idx + 1).min(points.len() - 1);
    for p in points.iter().skip(start) {
        if haversine_m(lat, lng, p[0], p[1]) >= 25.0 {
            return Some(bearing_deg(lat, lng, p[0], p[1]));
        }
    }
    let last = *points.last()?;
    if haversine_m(lat, lng, last[0], last[1]) >= 3.0 {
        Some(bearing_deg(lat, lng, last[0], last[1]))
    } else {
        None
    }
}

async fn nav_update(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<NavUpdateRequest>,
) -> Result<Json<NavUpdateResponse>, StatusCode> {
    let user_id = authenticate(&state, &headers, None)?;
    if !is_valid_coord(req.lat, req.lng) {
        return Err(StatusCode::BAD_REQUEST);
    }

    // Resolve destination from user's isolated DB entries or inline coords
    let (dest_id, dest_name, dest_lat, dest_lng) = if let Some(ref did) = req.dest_id {
        if let Ok(Some(d)) = state.db.get_destination(user_id, did) {
            (d.id, d.name, d.lat, d.lng)
        } else if let (Some(tl), Some(tg)) = (req.to_lat, req.to_lng) {
            (
                did.clone(),
                req.to_name
                    .clone()
                    .unwrap_or_else(|| "Destination".to_string()),
                tl,
                tg,
            )
        } else {
            return Err(StatusCode::NOT_FOUND);
        }
    } else if let (Some(tl), Some(tg)) = (req.to_lat, req.to_lng) {
        (
            "inline".to_string(),
            req.to_name
                .clone()
                .unwrap_or_else(|| "Destination".to_string()),
            tl,
            tg,
        )
    } else {
        return Err(StatusCode::BAD_REQUEST);
    };

    if !is_valid_coord(dest_lat, dest_lng) {
        return Err(StatusCode::BAD_REQUEST);
    }

    let mode = req
        .mode
        .clone()
        .unwrap_or_else(|| state.db.get_user_mode(user_id));

    let session_id = req
        .session_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let force = req.force_reroute.unwrap_or(false);
    let now_ms = Utc::now().timestamp_millis();

    // Zero-copy read & single O(1)-windowed snap on existing session (strictly owned by `user_id`)
    let existing: Option<ExistingSessionSnap> = {
        let map = state.sessions.read().unwrap_or_else(|e| e.into_inner());
        map.get(&session_id).and_then(|s| {
            if s.user_id == user_id && s.dest_id == dest_id && s.mode == mode {
                let full_snap = snap_to_polyline_hint(
                    req.lat,
                    req.lng,
                    &s.route.full_points,
                    Some(&s.full_rem_m),
                    Some(s.last_traveled_idx),
                );
                let watch_snap = snap_to_polyline_hint(
                    req.lat,
                    req.lng,
                    &s.route.watch_points,
                    Some(&s.watch_rem_m),
                    Some(s.last_watch_idx),
                );
                Some(ExistingSessionSnap {
                    route: Arc::clone(&s.route),
                    full_points: Arc::clone(&s.full_points),
                    full_rem_m: Arc::clone(&s.full_rem_m),
                    watch_rem_m: Arc::clone(&s.watch_rem_m),
                    step_rem_m: Arc::clone(&s.step_rem_m),
                    alt_routes: s.alt_routes.clone(),
                    full_snap,
                    watch_snap,
                    last_raw_lat: s.last_raw_lat,
                    last_raw_lng: s.last_raw_lng,
                    last_updated_ms: s.last_updated_ms,
                    last_off_route_m: s.last_off_route_m,
                    last_rem_dist_m: s.last_rem_dist_m,
                    last_rem_dur_s: s.last_rem_dur_s,
                    off_route_streak: s.off_route_streak,
                    last_reroute_ms: s.last_reroute_ms,
                })
            } else {
                None
            }
        })
    };

    // Derive live movement heading: prefer watch GPS course-over-ground (when moving >= 4 km/h),
    // falling back to server-side delta from previous raw fix so older watch builds also benefit.
    let live_heading: Option<f64> = req
        .heading
        .filter(|h| h.is_finite() && req.speed_kmh.unwrap_or(10.0) >= 4.0)
        .map(|h| h.rem_euclid(360.0))
        .or_else(|| {
            existing.as_ref().and_then(|ex| {
                let dt_ms = now_ms - ex.last_updated_ms;
                if dt_ms > 0 && dt_ms <= 15_000 {
                    let moved_m = haversine_m(ex.last_raw_lat, ex.last_raw_lng, req.lat, req.lng);
                    if moved_m >= 8.0 {
                        return Some(bearing_deg(ex.last_raw_lat, ex.last_raw_lng, req.lat, req.lng));
                    }
                }
                None
            })
        });

    let is_initial_route = existing.is_none();
    let mut next_streak = 0u8;

    let need_route = if force || existing.is_none() {
        true
    } else if let Some(ref ex) = existing {
        if ex.route.is_direct && now_ms - ex.last_reroute_ms >= REROUTE_COOLDOWN_MS {
            // Upgrade from emergency direct-line route as soon as upstream routing recovers
            true
        } else if let Some(snap) = ex.full_snap {
            let off_m = snap.distance_to_route_m;
            if off_m > state.cfg.off_route_threshold_m {
                // If rider is actively converging back onto the default route (e.g. frontage lane / merge),
                // hold the default route instead of firing an unnecessary reroute.
                let converging_back =
                    off_m < ex.last_off_route_m - 6.0 && off_m < state.cfg.off_route_threshold_m * 1.8;
                if converging_back {
                    next_streak = ex.off_route_streak.saturating_sub(1);
                    false
                } else {
                    next_streak = ex.off_route_streak.saturating_add(1);
                    let severe = off_m > state.cfg.off_route_threshold_m * 2.2;
                    let since_reroute = now_ms - ex.last_reroute_ms;
                    if severe {
                        since_reroute >= SEVERE_REROUTE_COOLDOWN_MS
                    } else {
                        next_streak >= 2 && since_reroute >= REROUTE_COOLDOWN_MS
                    }
                }
            } else {
                false
            }
        } else {
            false
        }
    } else {
        false
    };

    // 0ms Instant Alternative Route Switch:
    // - When off-route triggers a reroute (`need_route`), snap immediately to any cached alternative
    //   (including the prior default route) within 28m and heading within 75°.
    // - Even on tick 1 before full reroute cooldown (`!need_route`), if rider clearly took a known
    //   alternate fork (>32m off current route, <=22m on alt, >=15m closer to alt, aligned <=55°),
    //   switch immediately after 3s hysteresis with zero HTTP latency!
    let alt_switch_hit: Option<(usize, crate::geo::SnapResult)> = if !force {
        existing.as_ref().and_then(|ex| {
            if ex.alt_routes.is_empty() {
                return None;
            }
            let cur_off_m = ex
                .full_snap
                .map(|s| s.distance_to_route_m)
                .unwrap_or(f64::INFINITY);
            let early_fork_eligible =
                !need_route && cur_off_m > 32.0 && (now_ms - ex.last_reroute_ms >= 3_000);
            if !need_route && !early_fork_eligible {
                return None;
            }
            let max_alt_dist = if need_route { 28.0 } else { 22.0 };
            let max_hdg_err = if need_route { 75.0 } else { 55.0 };

            let mut best: Option<(usize, crate::geo::SnapResult)> = None;
            for (idx, alt) in ex.alt_routes.iter().enumerate() {
                if let Some(alt_snap) = snap_to_polyline_hint(
                    req.lat,
                    req.lng,
                    &alt.route.full_points,
                    Some(&alt.full_rem_m),
                    None,
                ) {
                    if alt_snap.distance_to_route_m <= max_alt_dist
                        && (need_route || alt_snap.distance_to_route_m + 15.0 < cur_off_m)
                    {
                        let heading_ok = match (
                            live_heading,
                            route_lookahead_bearing(
                                &alt.route.full_points,
                                alt_snap.segment_index,
                                alt_snap.snapped_lat,
                                alt_snap.snapped_lng,
                            ),
                        ) {
                            (Some(h), Some(b)) => angle_diff_deg_api(h, b) <= max_hdg_err,
                            _ => need_route,
                        };
                        if heading_ok
                            && best
                                .map(|(_, bs)| alt_snap.distance_to_route_m < bs.distance_to_route_m)
                                .unwrap_or(true)
                        {
                            best = Some((idx, alt_snap));
                        }
                    }
                }
            }
            best
        })
    } else {
        None
    };

    let (
        route,
        full_points,
        full_rem_m,
        watch_rem_m,
        step_rem_m,
        alt_routes,
        full_snap,
        watch_snap,
        rerouted,
        route_reason,
        last_reroute_ms,
    ) = if let Some((alt_idx, alt_f_snap)) = alt_switch_hit {
        let mut ex = existing.unwrap();
        let chosen_alt = ex.alt_routes.remove(alt_idx);
        // Preserve previous default route as an alternative so cutting back onto it is also instant
        let mut new_alts = ex.alt_routes;
        if !ex.route.is_direct {
            new_alts.insert(
                0,
                Arc::new(CachedAltRoute {
                    route: ex.route,
                    full_points: ex.full_points,
                    full_rem_m: ex.full_rem_m,
                    watch_rem_m: ex.watch_rem_m,
                    step_rem_m: ex.step_rem_m,
                }),
            );
            new_alts.truncate(2);
        }
        let w_snap = snap_to_polyline_hint(
            req.lat,
            req.lng,
            &chosen_alt.route.watch_points,
            Some(&chosen_alt.watch_rem_m),
            None,
        );
        next_streak = 0;
        (
            Arc::clone(&chosen_alt.route),
            Arc::clone(&chosen_alt.full_points),
            Arc::clone(&chosen_alt.full_rem_m),
            Arc::clone(&chosen_alt.watch_rem_m),
            Arc::clone(&chosen_alt.step_rem_m),
            new_alts,
            Some(alt_f_snap),
            w_snap,
            true,
            Some("alt_switch".to_string()),
            now_ms,
        )
    } else if need_route {
        let opts = RouteOptions {
            heading_deg: live_heading,
            is_reroute: !is_initial_route && !force,
            prev_rem_dist_m: existing
                .as_ref()
                .map(|ex| ex.last_rem_dist_m as f64)
                .filter(|&d| d > 50.0),
            prev_rem_dur_s: existing
                .as_ref()
                .map(|ex| ex.last_rem_dur_s as f64)
                .filter(|&d| d > 10.0),
        };
        let mut computed = compute_route(
            &state.client,
            &state.cfg,
            req.lat,
            req.lng,
            dest_lat,
            dest_lng,
            &mode,
            &opts,
        )
        .await;

        // Never downgrade a valid road route to a direct-line fallback on transient API failure
        // unless force-requested or user drifted > 150m off the old route.
        let keep_existing = computed.is_direct
            && !force
            && existing
                .as_ref()
                .map(|ex| {
                    !ex.route.is_direct
                        && ex
                            .full_snap
                            .map(|s| s.distance_to_route_m < 150.0)
                            .unwrap_or(false)
                })
                .unwrap_or(false);

        if keep_existing {
            let ex = existing.unwrap();
            (
                ex.route,
                ex.full_points,
                ex.full_rem_m,
                ex.watch_rem_m,
                ex.step_rem_m,
                ex.alt_routes,
                ex.full_snap,
                ex.watch_snap,
                false,
                None,
                ex.last_reroute_ms,
            )
        } else {
            let raw_alts = std::mem::take(&mut computed.alternatives);
            let mut new_alts: Vec<Arc<CachedAltRoute>> =
                raw_alts.into_iter().map(build_cached_alt).collect();
            // On mid-ride reroute, also retain the prior default road route as an alternative
            // so rejoining it later switches instantaneously without another HTTP round-trip.
            if let Some(ex) = existing {
                if !ex.route.is_direct && new_alts.len() < 2 {
                    new_alts.push(Arc::new(CachedAltRoute {
                        route: ex.route,
                        full_points: ex.full_points,
                        full_rem_m: ex.full_rem_m,
                        watch_rem_m: ex.watch_rem_m,
                        step_rem_m: ex.step_rem_m,
                    }));
                }
            }
            new_alts.truncate(2);

            let reason = if computed.selection_reason.is_empty() {
                None
            } else {
                Some(computed.selection_reason.clone())
            };
            let f_pts = Arc::new(computed.full_points.clone());
            let f_rem = Arc::new(build_cum_rem_dist(&computed.full_points));
            let w_rem = Arc::new(build_cum_rem_dist(&computed.watch_points));
            let s_rem = Arc::new(precompute_step_rem_m(
                &computed.full_points,
                &f_rem,
                &computed.steps,
            ));
            let f_snap = snap_to_polyline_hint(
                req.lat,
                req.lng,
                &computed.full_points,
                Some(&f_rem),
                Some(0),
            );
            let w_snap = snap_to_polyline_hint(
                req.lat,
                req.lng,
                &computed.watch_points,
                Some(&w_rem),
                Some(0),
            );
            next_streak = 0;
            (
                Arc::new(computed),
                f_pts,
                f_rem,
                w_rem,
                s_rem,
                new_alts,
                f_snap,
                w_snap,
                true,
                reason,
                now_ms,
            )
        }
    } else {
        let ex = existing.unwrap();
        (
            ex.route,
            ex.full_points,
            ex.full_rem_m,
            ex.watch_rem_m,
            ex.step_rem_m,
            ex.alt_routes,
            ex.full_snap,
            ex.watch_snap,
            false,
            None,
            ex.last_reroute_ms,
        )
    };

    let (snapped_lat, snapped_lng, off_route_m, rem_dist_m) = match full_snap {
        Some(s) => (
            s.snapped_lat,
            s.snapped_lng,
            s.distance_to_route_m,
            s.remaining_distance_m,
        ),
        None => (
            req.lat,
            req.lng,
            0.0,
            haversine_m(req.lat, req.lng, dest_lat, dest_lng),
        ),
    };

    let full_seg_idx = full_snap.map(|s| s.segment_index).unwrap_or(0);
    let traveled_idx = watch_snap.map(|s| s.segment_index).unwrap_or(0);
    let dist_to_dest = haversine_m(req.lat, req.lng, dest_lat, dest_lng);
    let arrived = dist_to_dest <= state.cfg.arrival_threshold_m;

    let rem_dur_s = if route.distance_m > 1.0 && route.duration_s > 0.0 {
        (rem_dist_m / route.distance_m) * route.duration_s
    } else {
        let speed = if mode == "foot" { 1.35 } else { 10.5 };
        rem_dist_m / speed
    };

    let next_step = pick_next_step(
        snapped_lat,
        snapped_lng,
        rem_dist_m,
        &step_rem_m,
        &route.steps,
    );
    let bearing = bearing_deg(snapped_lat, snapped_lng, dest_lat, dest_lng).round() as i64;

    let voice_lang = normalize_lang(req.lang.as_deref().unwrap_or("th"));
    let step_type = next_step.as_ref().map(|s| s.r#type.as_str());
    let step_mod = next_step.as_ref().map(|s| s.r#mod.as_str());
    let step_name = next_step.as_ref().map(|s| s.name.as_str());
    let step_dist = next_step
        .as_ref()
        .map(|s| s.distance_m)
        .unwrap_or(rem_dist_m.round() as i64);

    let voice_cue = build_auto_voice_cue(
        voice_lang,
        arrived,
        rerouted,
        is_initial_route,
        &dest_name,
        step_type,
        step_mod,
        step_name,
        step_dist,
    );
    let voice_prompt = build_current_voice_phrase(
        voice_lang,
        arrived,
        &dest_name,
        step_type,
        step_mod,
        step_name,
        step_dist,
    );

    let rem_dist_i64 = rem_dist_m.round() as i64;
    let rem_dur_i64 = rem_dur_s.round() as i64;
    let snapped_lat_r5 = (snapped_lat * 1e5).round() / 1e5;
    let snapped_lng_r5 = (snapped_lng * 1e5).round() / 1e5;
    let next_step_label = next_step.as_ref().map(|ns| {
        let action = if ns.r#type.eq_ignore_ascii_case("arrive") {
            "Arrive".to_string()
        } else if ns.r#type.eq_ignore_ascii_case("roundabout")
            || ns.r#type.eq_ignore_ascii_case("rotary")
        {
            "Roundabout".to_string()
        } else if !ns.r#mod.is_empty() {
            format!("Turn {}", ns.r#mod)
        } else {
            "Continue".to_string()
        };
        if ns.name.is_empty() {
            format!("{} ({} m)", action, ns.distance_m)
        } else {
            format!("{} · {} ({} m)", action, ns.name, ns.distance_m)
        }
    });

    let compact_steps = if rerouted {
        Some(build_compact_steps(&route.steps, &step_rem_m))
    } else {
        None
    };

    // Update session in-place (zero Vec/Route cloning on hot path) & bound session map size
    {
        let mut map = state.sessions.write().unwrap_or_else(|e| e.into_inner());
        if !rerouted {
            if let Some(sess) = map.get_mut(&session_id) {
                sess.last_traveled_idx = full_seg_idx;
                sess.last_watch_idx = traveled_idx;
                sess.last_lat = snapped_lat_r5;
                sess.last_lng = snapped_lng_r5;
                sess.last_raw_lat = req.lat;
                sess.last_raw_lng = req.lng;
                sess.last_rem_dist_m = rem_dist_i64;
                sess.last_rem_dur_s = rem_dur_i64;
                sess.last_off_route_m = off_route_m.round();
                sess.arrived = arrived;
                sess.last_next_step_label = next_step_label;
                sess.off_route_streak = next_streak;
                sess.last_updated_ms = now_ms;
            }
        } else {
            map.retain(|_, v| now_ms - v.last_updated_ms < SESSION_TTL_MS);
            // Per-user quota: evict only this user's oldest session before affecting anyone else
            let user_session_count = map
                .iter()
                .filter(|(k, v)| v.user_id == user_id && *k != &session_id)
                .count();
            if user_session_count >= MAX_SESSIONS_PER_USER {
                if let Some(oldest_user_key) = map
                    .iter()
                    .filter(|(k, v)| v.user_id == user_id && *k != &session_id)
                    .min_by_key(|(_, v)| v.last_updated_ms)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_user_key);
                }
            }
            if map.len() >= MAX_ACTIVE_SESSIONS && !map.contains_key(&session_id) {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, v)| v.last_updated_ms)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
            map.insert(
                session_id.clone(),
                NavSession {
                    id: session_id.clone(),
                    user_id,
                    dest_id,
                    dest_name,
                    dest_lat,
                    dest_lng,
                    mode,
                    route: Arc::clone(&route),
                    full_points,
                    full_rem_m,
                    watch_rem_m,
                    step_rem_m,
                    alt_routes,
                    last_traveled_idx: full_seg_idx,
                    last_watch_idx: traveled_idx,
                    last_lat: snapped_lat_r5,
                    last_lng: snapped_lng_r5,
                    last_raw_lat: req.lat,
                    last_raw_lng: req.lng,
                    last_rem_dist_m: rem_dist_i64,
                    last_rem_dur_s: rem_dur_i64,
                    last_off_route_m: off_route_m.round(),
                    arrived,
                    last_next_step_label: next_step_label,
                    off_route_streak: next_streak,
                    last_reroute_ms,
                    last_updated_ms: now_ms,
                },
            );
        }
    }

    if rerouted || arrived {
        info!(
            user_id,
            session_id = %session_id,
            provider = %route.provider,
            rerouted,
            reason = route_reason.as_deref().unwrap_or("none"),
            arrived,
            off_route_m = off_route_m.round(),
            rem_m = rem_dist_i64,
            "Nav route update"
        );
    }

    Ok(Json(NavUpdateResponse {
        ok: true,
        session_id,
        provider: route.provider.clone(),
        rerouted,
        route_reason,
        arrived,
        is_direct: route.is_direct,
        snapped_lat: snapped_lat_r5,
        snapped_lng: snapped_lng_r5,
        off_route_m: off_route_m.round(),
        remaining_distance_m: rem_dist_i64,
        remaining_duration_s: rem_dur_i64,
        bearing_deg: bearing,
        traveled_idx,
        next_step,
        voice_cue,
        voice_prompt,
        points: if rerouted {
            Some(route.watch_points.clone())
        } else {
            None
        },
        steps: compact_steps,
    }))
}

fn build_compact_steps(steps: &[RouteStep], step_rem_m: &[Option<f64>]) -> Vec<CompactStep> {
    let mut out = Vec::with_capacity(steps.len().min(40));
    for (i, st) in steps.iter().enumerate() {
        if i == 0 && st.r#type.eq_ignore_ascii_case("depart") {
            continue;
        }
        let Some(rem) = step_rem_m.get(i).copied().flatten() else {
            continue;
        };
        out.push(CompactStep {
            step_idx: i,
            r#type: st.r#type.clone(),
            r#mod: st.r#mod.clone(),
            name: st.name.chars().take(28).collect(),
            rem_m: rem.max(0.0).round() as i64,
        });
        if out.len() >= 40 {
            break;
        }
    }
    out
}

/// Monotonically snaps each ordered step along the full route polyline so loops/U-turns
/// never mis-associate a step with the opposite leg.
fn precompute_step_rem_m(
    full_points: &[[f64; 2]],
    full_rem_m: &[f64],
    steps: &[RouteStep],
) -> Vec<Option<f64>> {
    if full_points.len() < 2 {
        return vec![None; steps.len()];
    }
    let mut out = Vec::with_capacity(steps.len());
    let mut min_seg = 0usize;
    for st in steps {
        if let Some(s) =
            snap_to_polyline_forward(st.lat, st.lng, full_points, Some(full_rem_m), min_seg)
        {
            min_seg = s.segment_index;
            out.push(Some(s.remaining_distance_m));
        } else {
            out.push(None);
        }
    }
    out
}

fn pick_next_step(
    lat: f64,
    lng: f64,
    user_rem_m: f64,
    step_rem_m: &[Option<f64>],
    steps: &[RouteStep],
) -> Option<NextTurnInfo> {
    if steps.is_empty() {
        return None;
    }
    if steps.len() == 1 {
        let s = &steps[0];
        return Some(NextTurnInfo {
            step_idx: 0,
            r#type: s.r#type.clone(),
            r#mod: s.r#mod.clone(),
            name: s.name.clone(),
            distance_m: user_rem_m.max(0.0).round() as i64,
        });
    }

    // Select the first upcoming non-depart step >= 3.0m ahead along the monotonic route polyline
    // (keeps turns visible all the way to the intersection instead of vanishing 14m early).
    let mut best_ahead: Option<(usize, f64)> = None;
    for (i, st) in steps.iter().enumerate().skip(1) {
        if st.r#type.eq_ignore_ascii_case("depart") {
            continue;
        }
        if let Some(st_rem) = step_rem_m.get(i).copied().flatten() {
            let road_dist = user_rem_m - st_rem;
            if road_dist >= 3.0 && best_ahead.map(|(_, d)| road_dist < d).unwrap_or(true) {
                best_ahead = Some((i, road_dist));
            }
        }
    }
    if let Some((idx, road_dist)) = best_ahead {
        let st = &steps[idx];
        return Some(NextTurnInfo {
            step_idx: idx,
            r#type: st.r#type.clone(),
            r#mod: st.r#mod.clone(),
            name: st.name.clone(),
            distance_m: road_dist.round() as i64,
        });
    }

    let last_idx = steps.len() - 1;
    let last = &steps[last_idx];
    Some(NextTurnInfo {
        step_idx: last_idx,
        r#type: last.r#type.clone(),
        r#mod: last.r#mod.clone(),
        name: last.name.clone(),
        distance_m: user_rem_m
            .min(haversine_m(lat, lng, last.lat, last.lng))
            .max(0.0)
            .round() as i64,
    })
}

#[derive(Deserialize)]
struct MapQuery {
    session_id: Option<String>,
    lat: f64,
    lng: f64,
    zoom: Option<u8>,
    style: Option<String>,
    heading: Option<f64>,
    size: Option<u32>,
    user_lat: Option<f64>,
    user_lng: Option<f64>,
    user_heading: Option<f64>,
    dest_lat: Option<f64>,
    dest_lng: Option<f64>,
    tilt: Option<u8>,
    key: Option<String>,
}

async fn render_nav_map(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<MapQuery>,
) -> Result<Response, StatusCode> {
    let user_id = authenticate(&state, &headers, q.key.as_deref())?;
    if !is_valid_coord(q.lat, q.lng) {
        return Err(StatusCode::BAD_REQUEST);
    }

    let (route_pts_opt, traveled_idx, mut dest) = if let Some(ref sid) = q.session_id {
        let map = state.sessions.read().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = map.get(sid).filter(|s| s.user_id == user_id) {
            (
                Some(Arc::clone(&s.full_points)),
                s.last_traveled_idx,
                Some([s.dest_lat, s.dest_lng]),
            )
        } else {
            (None, 0, None)
        }
    } else {
        (None, 0, None)
    };

    let user_pos = match (q.user_lat, q.user_lng) {
        (Some(ul), Some(ug)) if is_valid_coord(ul, ug) => Some([ul, ug]),
        _ => None,
    };

    if dest.is_none() {
        if let (Some(dl), Some(dg)) = (q.dest_lat, q.dest_lng) {
            if is_valid_coord(dl, dg) {
                dest = Some([dl, dg]);
            }
        }
    }

    let points: Arc<Vec<[f64; 2]>> = match route_pts_opt {
        Some(p) if !p.is_empty() => p,
        _ => {
            if let (Some(u), Some(d)) = (user_pos, dest) {
                Arc::new(vec![u, d])
            } else {
                Arc::new(Vec::new())
            }
        }
    };

    let map_style = crate::map_renderer::MapStyle::from_str(q.style.as_deref().unwrap_or("dark"));

    let png = state
        .renderer
        .render_map_png(
            &state.client,
            q.lat,
            q.lng,
            q.zoom.unwrap_or(16),
            map_style,
            q.heading.unwrap_or(0.0),
            q.size.unwrap_or(480),
            points,
            traveled_idx,
            dest,
            user_pos,
            q.user_heading,
            q.tilt.unwrap_or(0) != 0,
        )
        .await
        .map_err(|err| {
            warn!(error = %err, lat = q.lat, lng = q.lng, zoom = q.zoom.unwrap_or(16), "Map render failed");
            StatusCode::INTERNAL_SERVER_ERROR
        })?;

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        png,
    )
        .into_response())
}

#[derive(Deserialize)]
struct VoiceQuery {
    text: String,
    lang: Option<String>,
    key: Option<String>,
}

async fn render_nav_voice(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<VoiceQuery>,
) -> Result<Response, StatusCode> {
    let _user_id = authenticate(&state, &headers, q.key.as_deref())?;
    let lang = normalize_lang(q.lang.as_deref().unwrap_or("th"));
    let mp3 = state
        .voice
        .synthesize_mp3(&state.client, &q.text, lang)
        .await
        .map_err(|err| {
            warn!(error = %err, lang, "Voice synthesis failed");
            StatusCode::BAD_GATEWAY
        })?;

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "audio/mpeg"),
            (header::CACHE_CONTROL, "public, max-age=86400"),
        ],
        mp3,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ct_eq_checks_exact_equality() {
        assert!(ct_eq(b"secret123", b"secret123"));
        assert!(!ct_eq(b"secret123", b"secret124"));
        assert!(!ct_eq(b"secret123", b"secret12"));
    }

    #[test]
    fn pick_next_step_keeps_turn_visible_down_to_3m() {
        let steps = vec![
            RouteStep {
                r#type: "depart".into(),
                r#mod: "".into(),
                name: "Start Rd".into(),
                dist: 300,
                lat: 7.880,
                lng: 98.390,
            },
            RouteStep {
                r#type: "turn".into(),
                r#mod: "left".into(),
                name: "Main Rd".into(),
                dist: 500,
                lat: 7.883,
                lng: 98.390,
            },
            RouteStep {
                r#type: "arrive".into(),
                r#mod: "".into(),
                name: "".into(),
                dist: 0,
                lat: 7.883,
                lng: 98.395,
            },
        ];
        let step_rem = vec![Some(800.0), Some(500.0), Some(0.0)];

        // 8m before the left turn: must still show Main Rd left turn (old 15m threshold skipped it!)
        let ns = pick_next_step(7.8829, 98.390, 508.0, &step_rem, &steps).unwrap();
        assert_eq!(ns.step_idx, 1);
        assert_eq!(ns.r#mod, "left");
        assert_eq!(ns.distance_m, 8);

        // 2m past the left turn: smoothly advances to arrive (498m)
        let ns2 = pick_next_step(7.883, 98.3901, 498.0, &step_rem, &steps).unwrap();
        assert_eq!(ns2.step_idx, 2);
        assert_eq!(ns2.r#type, "arrive");
        assert_eq!(ns2.distance_m, 498);

        // Compact offline steps omit depart at index 0 and preserve rem_m
        let compact = build_compact_steps(&steps, &step_rem);
        assert_eq!(compact.len(), 2);
        assert_eq!(compact[0].step_idx, 1);
        assert_eq!(compact[0].r#mod, "left");
        assert_eq!(compact[0].rem_m, 500);
        assert_eq!(compact[1].step_idx, 2);
        assert_eq!(compact[1].rem_m, 0);
    }

    #[test]
    fn latest_active_session_picks_freshest_within_ttl() {
        let now_ms = Utc::now().timestamp_millis();
        let route = Arc::new(ComputedRoute {
            provider: "osrm:driving".into(),
            distance_m: 1200.0,
            duration_s: 180.0,
            static_duration_s: None,
            selection_reason: "nearest".into(),
            full_points: vec![[7.88, 98.39], [7.89, 98.39]],
            watch_points: vec![[7.88, 98.39], [7.89, 98.39]],
            steps: vec![],
            is_direct: false,
            alternatives: Vec::new(),
        });
        let make_sess = |id: &str, uid: i64, name: &str, updated_ms: i64| NavSession {
            id: id.into(),
            user_id: uid,
            dest_id: "d1".into(),
            dest_name: name.into(),
            dest_lat: 7.89,
            dest_lng: 98.39,
            mode: "moto".into(),
            route: Arc::clone(&route),
            full_points: Arc::new(vec![[7.88, 98.39], [7.89, 98.39]]),
            full_rem_m: Arc::new(vec![1200.0, 0.0]),
            watch_rem_m: Arc::new(vec![1200.0, 0.0]),
            step_rem_m: Arc::new(vec![]),
            alt_routes: Vec::new(),
            last_traveled_idx: 0,
            last_watch_idx: 0,
            last_lat: 7.885,
            last_lng: 98.39,
            last_raw_lat: 7.885,
            last_raw_lng: 98.39,
            last_rem_dist_m: 600,
            last_rem_dur_s: 90,
            last_off_route_m: 2.0,
            arrived: false,
            last_next_step_label: Some("Turn left (150 m)".into()),
            off_route_streak: 0,
            last_reroute_ms: updated_ms,
            last_updated_ms: updated_ms,
        };

        let map = RwLock::new(HashMap::from([
            ("stale".into(), make_sess("stale", 101, "Old Place", now_ms - 3_600_000)),
            ("fresh".into(), make_sess("fresh", 101, "Active Place", now_ms - 5_000)),
            ("other_user".into(), make_sess("other_user", 202, "User 2 Secret Place", now_ms - 1_000)),
        ]));
        let snap1 = latest_active_session(&map, 101, 1_800_000).unwrap();
        assert_eq!(snap1.session_id, "fresh");
        assert_eq!(snap1.dest_name, "Active Place");
        assert_eq!(snap1.remaining_distance_m, 600);
        assert_eq!(snap1.remaining_duration_s, 90);

        let snap2 = latest_active_session(&map, 202, 1_800_000).unwrap();
        assert_eq!(snap2.session_id, "other_user");
        assert_eq!(snap2.dest_name, "User 2 Secret Place");

        assert!(latest_active_session(&map, 999, 1_800_000).is_none());
    }
}
