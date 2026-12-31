use crate::config::Config;
use crate::db::{Database, Destination};
use crate::geo::{bearing_deg, haversine_m, is_valid_coord, snap_to_polyline};
use crate::map_renderer::MapRenderer;
use crate::router_engine::{compute_road_matrix, compute_route, ComputedRoute, RouteStep};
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
use tracing::{info, warn};
use uuid::Uuid;

pub struct NavSession {
    pub id: String,
    pub dest_id: String,
    pub dest_name: String,
    pub dest_lat: f64,
    pub dest_lng: f64,
    pub mode: String,
    pub route: ComputedRoute,
    pub step_rem_m: Vec<Option<f64>>,
    pub last_traveled_idx: usize,
    pub last_updated_ms: i64,
}

pub struct AppState {
    pub cfg: Arc<Config>,
    pub db: Arc<Database>,
    pub client: Client,
    pub renderer: Arc<MapRenderer>,
    pub voice: Arc<VoiceEngine>,
    pub sessions: RwLock<HashMap<String, NavSession>>,
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/destinations", get(list_destinations).post(create_destination))
        .route("/v1/destinations/{id}", delete(delete_destination))
        .route("/v1/destinations/{id}/favorite", post(toggle_favorite))
        .route("/v1/mode", post(set_mode))
        .route("/v1/nav/update", post(nav_update))
        .route("/v1/nav/map.png", get(render_nav_map))
        .route("/v1/nav/voice.mp3", get(render_nav_voice))
        .with_state(state)
}

fn check_auth(cfg: &Config, headers: &HeaderMap, query_key: Option<&str>) -> Result<(), StatusCode> {
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(token) = auth.strip_prefix("Bearer ") {
            if token.trim() == cfg.api_key {
                return Ok(());
            }
        }
    }
    if let Some(k) = query_key {
        if k.trim() == cfg.api_key {
            return Ok(());
        }
    }
    warn!("Unauthorized API request");
    Err(StatusCode::UNAUTHORIZED)
}

async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(serde_json::json!({
        "ok": true,
        "service": "tg-nav-server",
        "routing": if state.cfg.google_maps_api_key.is_some() { "google_routes_v2+osrm" } else { "osrm" },
        "telegram": state.cfg.telegram_bot_token.is_some(),
        "voice": true
    }))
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
    check_auth(&state.cfg, &headers, None)?;
    let raw_destinations = state
        .db
        .list_destinations(25)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let travel_mode = state
        .db
        .get_kv("travel_mode")
        .ok()
        .flatten()
        .unwrap_or_else(|| "moto".to_string());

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
    check_auth(&state.cfg, &headers, None)?;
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
    check_auth(&state.cfg, &headers, None)?;
    let deleted = state
        .db
        .delete_destination(&id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    info!(id = %id, deleted, "Destination deleted");
    Ok(Json(serde_json::json!({ "ok": true, "deleted": deleted })))
}

async fn toggle_favorite(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    check_auth(&state.cfg, &headers, None)?;
    let fav = state
        .db
        .toggle_favorite(&id)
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
    check_auth(&state.cfg, &headers, None)?;
    let mode = match payload.mode.as_str() {
        "foot" | "walk" => "foot",
        "moto" | "motorbike" => "moto",
        _ => "driving",
    };
    state
        .db
        .set_kv("travel_mode", mode)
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
}

#[derive(Serialize)]
struct NextTurnInfo {
    r#type: String,
    r#mod: String,
    name: String,
    distance_m: i64,
}

async fn nav_update(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<NavUpdateRequest>,
) -> Result<Json<NavUpdateResponse>, StatusCode> {
    check_auth(&state.cfg, &headers, None)?;
    if !is_valid_coord(req.lat, req.lng) {
        return Err(StatusCode::BAD_REQUEST);
    }

    // Resolve destination from DB or inline coords
    let (dest_id, dest_name, dest_lat, dest_lng) = if let Some(ref did) = req.dest_id {
        if let Ok(Some(d)) = state.db.get_destination(did) {
            (d.id, d.name, d.lat, d.lng)
        } else if let (Some(tl), Some(tg)) = (req.to_lat, req.to_lng) {
            (
                did.clone(),
                req.to_name.clone().unwrap_or_else(|| "Destination".to_string()),
                tl,
                tg,
            )
        } else {
            return Err(StatusCode::NOT_FOUND);
        }
    } else if let (Some(tl), Some(tg)) = (req.to_lat, req.to_lng) {
        (
            "inline".to_string(),
            req.to_name.clone().unwrap_or_else(|| "Destination".to_string()),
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
        .or_else(|| state.db.get_kv("travel_mode").ok().flatten())
        .unwrap_or_else(|| "driving".to_string());

    let session_id = req
        .session_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let force = req.force_reroute.unwrap_or(false);

    // Check existing session and whether we drifted off-route
    let mut need_route = force;
    let existing_session = {
        let map = state.sessions.read().unwrap_or_else(|e| e.into_inner());
        map.get(&session_id).and_then(|s| {
            if s.dest_id == dest_id && s.mode == mode {
                Some((s.route.clone(), s.step_rem_m.clone()))
            } else {
                None
            }
        })
    };

    let is_initial_route = existing_session.is_none();

    if existing_session.is_none() {
        need_route = true;
    } else if let Some((ref r, _)) = existing_session {
        if let Some(snap) = snap_to_polyline(req.lat, req.lng, &r.full_points) {
            if snap.distance_to_route_m > state.cfg.off_route_threshold_m {
                need_route = true;
            }
        }
    }

    let (route, step_rem_m, rerouted) = if need_route {
        let computed = compute_route(
            &state.client,
            &state.cfg,
            req.lat,
            req.lng,
            dest_lat,
            dest_lng,
            &mode,
        )
        .await;
        let step_rem = precompute_step_rem_m(&computed.full_points, &computed.steps);
        (computed, step_rem, true)
    } else {
        let (r, sr) = existing_session.unwrap();
        (r, sr, false)
    };

    // Road-snap onto watch polyline & full polyline
    let full_snap = snap_to_polyline(req.lat, req.lng, &route.full_points);
    let watch_snap = snap_to_polyline(req.lat, req.lng, &route.watch_points);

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

    let traveled_idx = watch_snap.map(|s| s.segment_index).unwrap_or(0);
    let dist_to_dest = haversine_m(req.lat, req.lng, dest_lat, dest_lng);
    let arrived = dist_to_dest <= state.cfg.arrival_threshold_m;

    let rem_dur_s = if route.distance_m > 1.0 && route.duration_s > 0.0 {
        (rem_dist_m / route.distance_m) * route.duration_s
    } else {
        let speed = if mode == "foot" { 1.35 } else { 10.5 };
        rem_dist_m / speed
    };

    let next_step = pick_next_step(snapped_lat, snapped_lng, rem_dist_m, &step_rem_m, &route.steps);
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

    // Save/refresh session (evict stale sessions older than 2 hours)
    {
        let now_ms = Utc::now().timestamp_millis();
        let mut map = state.sessions.write().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| now_ms - v.last_updated_ms < 7_200_000);
        map.insert(
            session_id.clone(),
            NavSession {
                id: session_id.clone(),
                dest_id,
                dest_name,
                dest_lat,
                dest_lng,
                mode,
                route: route.clone(),
                step_rem_m,
                last_traveled_idx: full_snap.map(|s| s.segment_index).unwrap_or(0),
                last_updated_ms: now_ms,
            },
        );
    }

    if rerouted || arrived {
        info!(
            session_id = %session_id,
            provider = %route.provider,
            rerouted,
            arrived,
            off_route_m = off_route_m.round(),
            rem_m = rem_dist_m.round() as i64,
            "Nav route update"
        );
    }

    Ok(Json(NavUpdateResponse {
        ok: true,
        session_id,
        provider: route.provider,
        rerouted,
        arrived,
        is_direct: route.is_direct,
        snapped_lat: (snapped_lat * 1e5).round() / 1e5,
        snapped_lng: (snapped_lng * 1e5).round() / 1e5,
        off_route_m: off_route_m.round(),
        remaining_distance_m: rem_dist_m.round() as i64,
        remaining_duration_s: rem_dur_s.round() as i64,
        bearing_deg: bearing,
        traveled_idx,
        next_step,
        voice_cue,
        voice_prompt,
        points: if rerouted {
            Some(route.watch_points)
        } else {
            None
        },
    }))
}

fn precompute_step_rem_m(full_points: &[[f64; 2]], steps: &[RouteStep]) -> Vec<Option<f64>> {
    if full_points.len() < 2 {
        return vec![None; steps.len()];
    }
    steps
        .iter()
        .map(|st| snap_to_polyline(st.lat, st.lng, full_points).map(|s| s.remaining_distance_m))
        .collect()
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
            r#type: s.r#type.clone(),
            r#mod: s.r#mod.clone(),
            name: s.name.clone(),
            distance_m: user_rem_m.max(0.0).round() as i64,
        });
    }

    // Select the first upcoming step strictly ahead of the user along the route polyline
    // using precomputed step remaining distances (O(S) per update instead of snapping each step).
    let mut best_ahead: Option<(usize, f64)> = None;
    for (i, _) in steps.iter().enumerate().skip(1) {
        if let Some(st_rem) = step_rem_m.get(i).copied().flatten() {
            let road_dist = user_rem_m - st_rem;
            if road_dist >= 15.0 {
                if best_ahead.map(|(_, d)| road_dist < d).unwrap_or(true) {
                    best_ahead = Some((i, road_dist));
                }
            }
        }
    }
    if let Some((idx, road_dist)) = best_ahead {
        let st = &steps[idx];
        return Some(NextTurnInfo {
            r#type: st.r#type.clone(),
            r#mod: st.r#mod.clone(),
            name: st.name.clone(),
            distance_m: road_dist.round() as i64,
        });
    }

    let last = &steps[steps.len() - 1];
    Some(NextTurnInfo {
        r#type: last.r#type.clone(),
        r#mod: last.r#mod.clone(),
        name: last.name.clone(),
        distance_m: haversine_m(lat, lng, last.lat, last.lng).round() as i64,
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
    check_auth(&state.cfg, &headers, q.key.as_deref())?;
    if !is_valid_coord(q.lat, q.lng) {
        return Err(StatusCode::BAD_REQUEST);
    }

    let (mut points, traveled_idx, mut dest) = if let Some(ref sid) = q.session_id {
        let map = state.sessions.read().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = map.get(sid) {
            (
                Arc::clone(&s.route.full_points),
                s.last_traveled_idx,
                Some([s.dest_lat, s.dest_lng]),
            )
        } else {
            (Arc::new(Vec::new()), 0, None)
        }
    } else {
        (Arc::new(Vec::new()), 0, None)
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
    if points.is_empty() {
        if let (Some(u), Some(d)) = (user_pos, dest) {
            points = Arc::new(vec![u, d]);
        }
    }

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
    check_auth(&state.cfg, &headers, q.key.as_deref())?;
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
