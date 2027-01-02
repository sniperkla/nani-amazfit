use crate::api::{
    active_sessions_by_user, is_admin, latest_active_session, ActiveSessionSnapshot, NavSession,
};
use crate::config::Config;
use crate::db::Database;
use crate::geo::is_valid_coord;
use crate::parser::{parse_user_text, reverse_geocode_name};
use chrono::{Duration as ChronoDuration, FixedOffset, Utc};
use reqwest::Client;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::{watch, Semaphore};
use tokio::task::JoinSet;
use tracing::{error, info, warn};

#[derive(Deserialize)]
struct TgUpdatesResponse {
    ok: bool,
    result: Option<Vec<TgUpdate>>,
    description: Option<String>,
}

#[derive(Deserialize)]
struct TgUpdate {
    update_id: i64,
    message: Option<TgMessage>,
    edited_message: Option<TgMessage>,
}

#[derive(Deserialize)]
struct TgMessage {
    chat: TgChat,
    text: Option<String>,
    caption: Option<String>,
    location: Option<TgLocation>,
    venue: Option<TgVenue>,
}

#[derive(Deserialize)]
struct TgChat {
    id: i64,
}

#[derive(Deserialize)]
struct TgLocation {
    latitude: f64,
    longitude: f64,
}

#[derive(Deserialize)]
struct TgVenue {
    title: Option<String>,
}

async fn register_bot_commands(cfg: &Config, db: &Database, client: &Client, token: &str) {
    let user_cmds = vec![
        serde_json::json!({ "command": "status", "description": "Live ETA & remaining distance from watch" }),
        serde_json::json!({ "command": "share", "description": "Live ETA + GPS location pin to forward" }),
        serde_json::json!({ "command": "list", "description": "Show your saved destinations" }),
        serde_json::json!({ "command": "key", "description": "Get your personal watch API key" }),
        serde_json::json!({ "command": "rotatekey", "description": "Revoke old key & issue a new watch key" }),
        serde_json::json!({ "command": "name", "description": "Rename a saved place (/name # label)" }),
        serde_json::json!({ "command": "fav", "description": "Pin or unpin a favorite place (/fav #)" }),
        serde_json::json!({ "command": "del", "description": "Delete a saved place (/del #)" }),
        serde_json::json!({ "command": "mode", "description": "Set travel mode (moto / car / walk)" }),
        serde_json::json!({ "command": "clear", "description": "Clear non-favorite destinations" }),
        serde_json::json!({ "command": "help", "description": "Show usage guide & commands" }),
    ];

    let url = format!("https://api.telegram.org/bot{}/setMyCommands", token);
    match client
        .post(&url)
        .timeout(Duration::from_secs(10))
        .json(&serde_json::json!({
            "commands": user_cmds,
            "scope": { "type": "default" }
        }))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {
            info!(count = user_cmds.len(), "Registered Telegram default slash commands");
        }
        Ok(r) => warn!(status = %r.status(), "Telegram setMyCommands (default) failed"),
        Err(err) => warn!(error = %err.without_url(), "Telegram setMyCommands (default) network error"),
    }

    // Register extended menu (including admin commands) strictly for admin chat(s)
    let mut admin_ids: Vec<i64> = cfg.telegram_admin_chat_ids.iter().copied().collect();
    let owner = db.primary_owner_uid();
    if owner != 0 && !admin_ids.contains(&owner) {
        admin_ids.push(owner);
    }

    if !admin_ids.is_empty() {
        let mut admin_cmds = user_cmds;
        admin_cmds.push(serde_json::json!({ "command": "users", "description": "[Admin] List users & active watch rides" }));
        admin_cmds.push(serde_json::json!({ "command": "allow", "description": "[Admin] Approve user ID (/allow id name)" }));
        admin_cmds.push(serde_json::json!({ "command": "kick", "description": "[Admin] Revoke user access & API key" }));

        for aid in admin_ids {
            match client
                .post(&url)
                .timeout(Duration::from_secs(10))
                .json(&serde_json::json!({
                    "commands": admin_cmds,
                    "scope": { "type": "chat", "chat_id": aid }
                }))
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => {
                    info!(chat_id = aid, count = admin_cmds.len(), "Registered Telegram admin slash commands");
                }
                Ok(r) => warn!(chat_id = aid, status = %r.status(), "Telegram setMyCommands (admin) failed"),
                Err(err) => warn!(chat_id = aid, error = %err.without_url(), "Telegram setMyCommands (admin) network error"),
            }
        }
    }
}

pub async fn run_telegram_worker(
    cfg: Arc<Config>,
    db: Arc<Database>,
    client: Client,
    sessions: Arc<RwLock<HashMap<String, NavSession>>>,
    user_keys: Arc<RwLock<HashMap<String, i64>>>,
    mut shutdown: watch::Receiver<bool>,
) {
    let Some(token) = cfg.telegram_bot_token.clone() else {
        info!("TELEGRAM_BOT_TOKEN not set; Telegram worker disabled");
        return;
    };

    register_bot_commands(&cfg, &db, &client, &token).await;

    let mut offset: i64 = db
        .get_kv("tg_last_offset")
        .ok()
        .flatten()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let msg_sem = Arc::new(Semaphore::new(8));
    let mut backoff_secs = 2u64;
    info!(offset, "Telegram 24/7 multi-user long-polling worker started");

    loop {
        if *shutdown.borrow() {
            info!("Telegram worker shutting down");
            break;
        }

        let url = format!(
            "https://api.telegram.org/bot{}/getUpdates?offset={}&timeout=25&limit=50",
            token, offset
        );

        let req_fut = client.get(&url).timeout(Duration::from_secs(35)).send();
        let resp = tokio::select! {
            _ = shutdown.changed() => {
                info!("Telegram worker received shutdown signal");
                break;
            }
            r = req_fut => r,
        };

        match resp {
            Ok(http_resp) => match http_resp.json::<TgUpdatesResponse>().await {
                Ok(parsed) if parsed.ok => {
                    backoff_secs = 2;
                    let updates = parsed.result.unwrap_or_default();
                    let mut max_id = offset - 1;
                    let mut batch = JoinSet::new();

                    for upd in updates {
                        if upd.update_id > max_id {
                            max_id = upd.update_id;
                        }
                        if let Some(msg) = upd.message.or(upd.edited_message) {
                            let cfg_c = cfg.clone();
                            let db_c = db.clone();
                            let cli_c = client.clone();
                            let sess_c = sessions.clone();
                            let keys_c = user_keys.clone();
                            let tok_c = token.clone();
                            let sem_c = msg_sem.clone();
                            batch.spawn(async move {
                                let _permit = sem_c.acquire().await;
                                handle_message(
                                    &cfg_c, &db_c, &cli_c, &sess_c, &keys_c, &tok_c, msg,
                                )
                                .await;
                            });
                        }
                    }

                    while batch.join_next().await.is_some() {}

                    if max_id >= offset {
                        offset = max_id + 1;
                        let _ = db.set_kv("tg_last_offset", &offset.to_string());
                    }
                }
                Ok(parsed) => {
                    warn!(
                        desc = ?parsed.description,
                        "Telegram getUpdates returned ok=false"
                    );
                    sleep_or_shutdown(&mut shutdown, backoff_secs).await;
                    backoff_secs = (backoff_secs * 2).min(60);
                }
                Err(err) => {
                    warn!(error = %err.without_url(), "Failed to decode Telegram updates");
                    sleep_or_shutdown(&mut shutdown, backoff_secs).await;
                    backoff_secs = (backoff_secs * 2).min(60);
                }
            },
            Err(err) => {
                error!(error = %err.without_url(), "Telegram polling network error");
                sleep_or_shutdown(&mut shutdown, backoff_secs).await;
                backoff_secs = (backoff_secs * 2).min(60);
            }
        }
    }
}

async fn sleep_or_shutdown(shutdown: &mut watch::Receiver<bool>, secs: u64) {
    tokio::select! {
        _ = shutdown.changed() => {}
        _ = tokio::time::sleep(Duration::from_secs(secs)) => {}
    }
}

async fn send_reply(client: &Client, token: &str, chat_id: i64, text: &str) {
    let url = format!("https://api.telegram.org/bot{}/sendMessage", token);
    match client
        .post(&url)
        .timeout(Duration::from_secs(10))
        .json(&serde_json::json!({
            "chat_id": chat_id,
            "text": text
        }))
        .send()
        .await
    {
        Ok(r) if !r.status().is_success() => {
            warn!(chat_id, status = %r.status(), "Telegram sendMessage failed");
        }
        Err(err) => warn!(chat_id, error = %err.without_url(), "Telegram sendMessage network error"),
        _ => {}
    }
}

async fn send_location_pin(client: &Client, token: &str, chat_id: i64, lat: f64, lng: f64) {
    let url = format!("https://api.telegram.org/bot{}/sendLocation", token);
    match client
        .post(&url)
        .timeout(Duration::from_secs(10))
        .json(&serde_json::json!({
            "chat_id": chat_id,
            "latitude": lat,
            "longitude": lng
        }))
        .send()
        .await
    {
        Ok(r) if !r.status().is_success() => {
            warn!(chat_id, status = %r.status(), "Telegram sendLocation failed");
        }
        Err(err) => warn!(chat_id, error = %err.without_url(), "Telegram sendLocation network error"),
        _ => {}
    }
}

/// Parses `/cmd[@botname] [rest]` into `(lowercase_cmd, trimmed_args)`.
fn parse_bot_command(trimmed: &str) -> Option<(String, &str)> {
    if !trimmed.starts_with('/') {
        return None;
    }
    let (head, rest) = match trimmed.find(char::is_whitespace) {
        Some(pos) => (&trimmed[..pos], trimmed[pos..].trim()),
        None => (trimmed, ""),
    };
    let cmd = head.split('@').next().unwrap_or(head).to_lowercase();
    Some((cmd, rest))
}

#[allow(clippy::too_many_arguments)]
async fn send_destination_summary(
    db: &Database,
    client: &Client,
    token: &str,
    chat_id: i64,
    dest_id: &str,
    name: &str,
    lat: f64,
    lng: f64,
    source: &str,
    send_map_preview: bool,
) {
    let mode = db.get_user_mode(chat_id);
    let (mode_icon, mode_label) = match mode.as_str() {
        "foot" => ("🚶", "Walk (foot)"),
        "driving" => ("🚗", "Car (driving)"),
        _ => ("🏍", "Motorbike (moto)"),
    };

    let list = db.list_destinations(chat_id, 25).unwrap_or_default();
    let total = list.len();
    let slot = list
        .iter()
        .position(|d| d.id == dest_id)
        .map(|i| i + 1)
        .unwrap_or(1);

    let summary = format!(
        "✅ Destination Set — TG Nav\n\n📍 Place: {}\n🧭 Coords: {:.5}, {:.5}\n{} Mode: {}\n🏷 Source: {}\n📋 Saved: #{} of {} places\n\nQuick: /name {} <label> · /fav {} · /del {} · /mode moto|car|walk\nReady on your Amazfit Balance (tap Refresh List).",
        name, lat, lng, mode_icon, mode_label, source, slot, total, slot, slot, slot
    );

    send_reply(client, token, chat_id, &summary).await;
    if send_map_preview {
        send_location_pin(client, token, chat_id, lat, lng).await;
    }
}

fn format_dist_human(meters: i64) -> String {
    if meters < 1000 {
        format!("{} m", meters.max(0))
    } else if meters < 10_000 {
        format!("{:.1} km", meters as f64 / 1000.0)
    } else {
        format!("{} km", (meters as f64 / 1000.0).round() as i64)
    }
}

fn format_eta_human(seconds: i64) -> String {
    let mins = (seconds.max(0) as f64 / 60.0).round().max(1.0) as i64;
    if mins < 60 {
        format!("{} min", mins)
    } else {
        let h = mins / 60;
        let m = mins % 60;
        if m > 0 {
            format!("{}h {}m", h, m)
        } else {
            format!("{}h", h)
        }
    }
}

fn format_live_status_message(snap: &ActiveSessionSnapshot, now_ms: i64, include_link: bool) -> String {
    let tz_hours: i32 = std::env::var("TZ_OFFSET_HOURS")
        .ok()
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(7)
        .clamp(-12, 14);
    let offset = FixedOffset::east_opt(tz_hours * 3600).unwrap_or_else(|| FixedOffset::east_opt(0).unwrap());
    let eta_utc = Utc::now() + ChronoDuration::seconds(snap.remaining_duration_s.max(0));
    let eta_clock = eta_utc.with_timezone(&offset).format("%H:%M");
    let tz_sign = if tz_hours >= 0 { "+" } else { "-" };
    let tz_abs = tz_hours.abs();

    let age_s = ((now_ms - snap.last_updated_ms).max(0)) / 1000;
    let age_str = if age_s < 60 {
        format!("{}s ago", age_s)
    } else {
        format!("{}m ago", age_s / 60)
    };

    let (mode_icon, mode_label) = match snap.mode.as_str() {
        "foot" => ("🚶", "Walk"),
        "driving" => ("🚗", "Car"),
        _ => ("🏍", "Motorbike"),
    };

    let gps_state = if snap.arrived {
        "★ Arrived".to_string()
    } else if snap.off_route_m >= 45.0 {
        format!("Off route ({:.0} m)", snap.off_route_m)
    } else {
        "On route".to_string()
    };

    let mut lines = vec![
        "🧭 Live Navigation — TG Nav".to_string(),
        String::new(),
        format!("📍 Destination: {}", snap.dest_name),
    ];

    if snap.arrived {
        lines.push("🏁 Status: Arrived at destination!".to_string());
    } else {
        lines.push(format!(
            "📏 Remaining: {}",
            format_dist_human(snap.remaining_distance_m)
        ));
        lines.push(format!(
            "⏱ ETA: {} (~{} UTC{}{:02})",
            format_eta_human(snap.remaining_duration_s),
            eta_clock,
            tz_sign,
            tz_abs
        ));
        if let Some(ref ns) = snap.next_step {
            lines.push(format!("➡️ Next: {}", ns));
        }
    }

    lines.push(format!("{} Mode: {} ({})", mode_icon, mode_label, snap.provider));
    lines.push(format!("📡 GPS: {} · updated {}", gps_state, age_str));

    if include_link && is_valid_coord(snap.lat, snap.lng) {
        lines.push(format!(
            "🗺 Live position: https://maps.google.com/?q={:.5},{:.5}",
            snap.lat, snap.lng
        ));
    } else {
        lines.push(String::new());
        lines.push("Tip: send /share to drop a live GPS pin you can forward.".to_string());
    }

    lines.join("\n")
}

fn is_chat_allowed(cfg: &Config, db: &Database, chat_id: i64) -> bool {
    if is_admin(cfg, db, chat_id) {
        return true;
    }
    if db.is_user_blocked(chat_id) {
        return false;
    }
    if cfg.telegram_allowed_chat_ids.is_empty() {
        return true;
    }
    cfg.telegram_allowed_chat_ids.contains(&chat_id) || db.is_user_allowed(chat_id)
}

fn ensure_user_cached(
    db: &Database,
    user_keys: &RwLock<HashMap<String, i64>>,
    chat_id: i64,
) -> Option<String> {
    let acc = db.ensure_user(chat_id).ok()?;
    let mut guard = user_keys.write().unwrap_or_else(|e| e.into_inner());
    guard.entry(acc.api_key.clone()).or_insert(chat_id);
    Some(acc.api_key)
}

async fn handle_message(
    cfg: &Config,
    db: &Database,
    client: &Client,
    sessions: &RwLock<HashMap<String, NavSession>>,
    user_keys: &RwLock<HashMap<String, i64>>,
    token: &str,
    msg: TgMessage,
) {
    let chat_id = msg.chat.id;
    let admin = is_admin(cfg, db, chat_id);
    let raw_text = msg.text.as_deref().or(msg.caption.as_deref()).unwrap_or("");
    let raw_trimmed = raw_text.trim();

    if !is_chat_allowed(cfg, db, chat_id) {
        warn!(chat_id, "Ignoring Telegram message from unauthorized chat");
        // On /start, share numeric User ID so a friend can ask the admin to run `/allow <id>`
        if let Some((cmd, _)) = parse_bot_command(raw_trimmed) {
            if cmd == "/start" {
                let msg_txt = format!(
                    "Access restricted on this TG Nav server.\n\nShare your User ID with the server admin to request access:\nUser ID: {}",
                    chat_id
                );
                send_reply(client, token, chat_id, &msg_txt).await;
            }
        }
        return;
    }

    // Auto-provision an isolated account + personal API key for this Telegram user
    let user_api_key = ensure_user_cached(db, user_keys, chat_id);

    // 1. Telegram Location / Venue pin
    if let Some(loc) = msg.location {
        if is_valid_coord(loc.latitude, loc.longitude) {
            let venue_title = msg
                .venue
                .and_then(|v| v.title)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let name = match venue_title {
                Some(t) => t,
                None => reverse_geocode_name(client, loc.latitude, loc.longitude)
                    .await
                    .unwrap_or_else(|| format!("Pin ({:.4}, {:.4})", loc.latitude, loc.longitude)),
            };
            match db.add_destination(chat_id, &name, loc.latitude, loc.longitude, "PIN") {
                Ok(dest) => {
                    send_destination_summary(
                        db,
                        client,
                        token,
                        chat_id,
                        &dest.id,
                        &dest.name,
                        dest.lat,
                        dest.lng,
                        "PIN",
                        false,
                    )
                    .await;
                }
                Err(err) => {
                    error!(error = %err, "DB insert failed");
                }
            }
        }
        return;
    }

    let text = msg.text.or(msg.caption).unwrap_or_default();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }

    // 2. Commands (supports optional @botname mentions)
    if let Some((cmd, arg)) = parse_bot_command(trimmed) {
        match cmd.as_str() {
            "/start" | "/help" => {
                let role_tag = if admin { "ADMIN" } else { "USER" };
                let admin_block = if admin {
                    "\n\nAdmin Commands:\n/users - list registered users & active watch rides\n/allow <user_id> [name] - approve a user (no restart needed)\n/kick <user_id> - revoke access, API key & active sessions"
                } else {
                    ""
                };
                let reply = format!(
                    "TG Nav Rust Engine (User ID: {} · Role: {})\n\nSend any of:\n• Location pin (paperclip -> Location)\n• Lat, Lng (e.g. 7.9519, 98.3381 Home)\n• Google Maps / Apple Maps link\n• Place name (e.g. Central Phuket)\n\nCommands:\n/key - get your personal watch API key (multi-user isolated)\n/rotatekey - revoke old key & issue a fresh watch API key\n/status - live ETA & remaining distance from your watch\n/share - live ETA + GPS location pin to forward\n/list - your saved places\n/name <#> <new name> - rename place (or /name <label> for #1)\n/fav <#> - pin/unpin favorite\n/del <#> - delete place\n/clear - clear non-favorites\n/mode <moto|car|walk> - your default mode{}",
                    chat_id, role_tag, admin_block
                );
                send_reply(client, token, chat_id, &reply).await;
                return;
            }
            "/users" => {
                if !admin {
                    send_reply(client, token, chat_id, "Admin only command.").await;
                    return;
                }
                let users = db.list_users_summary().unwrap_or_default();
                let active_map = active_sessions_by_user(sessions, 1_800_000);
                let now_ms = Utc::now().timestamp_millis();
                let blocked_n = db.count_blocked_users();
                let access_mode = if cfg.telegram_allowed_chat_ids.is_empty() {
                    "Open (except blocked)"
                } else {
                    "Whitelist"
                };

                let mut lines = vec![
                    format!(
                        "TG Nav Users ({} registered · {} riding · {} blocked)",
                        users.len(),
                        active_map.len(),
                        blocked_n
                    ),
                    format!("Access mode: {}", access_mode),
                    String::new(),
                ];

                if users.is_empty() {
                    lines.push("No users registered yet.".to_string());
                } else {
                    for u in &users {
                        let role = if is_admin(cfg, db, u.user_id) {
                            " [ADMIN]"
                        } else {
                            ""
                        };
                        let name_part = if u.label.is_empty() {
                            String::new()
                        } else {
                            format!(" ({})", u.label)
                        };
                        let key_tag = if u.has_api_key { "key:ok" } else { "key:none" };
                        let mut line = format!(
                            "• {}{}{} · {} places · {} · {}",
                            u.user_id, name_part, role, u.places_count, u.travel_mode, key_tag
                        );
                        if let Some(snap) = active_map.get(&u.user_id) {
                            let age_s = ((now_ms - snap.last_updated_ms).max(0)) / 1000;
                            line.push_str(&format!(
                                " · ACTIVE: {} ({}s ago)",
                                snap.dest_name, age_s
                            ));
                        }
                        lines.push(line);
                    }
                }
                lines.push(String::new());
                lines.push("Manage: /allow <user_id> [name] · /kick <user_id>".to_string());
                send_reply(client, token, chat_id, &lines.join("\n")).await;
                return;
            }
            "/allow" => {
                if !admin {
                    send_reply(client, token, chat_id, "Admin only command.").await;
                    return;
                }
                let mut parts = arg.trim().splitn(2, char::is_whitespace);
                let id_str = parts.next().unwrap_or("").trim();
                let label = parts.next().map(str::trim).unwrap_or("");
                let Ok(target_id) = id_str.parse::<i64>() else {
                    send_reply(
                        client,
                        token,
                        chat_id,
                        "Usage: /allow <user_id> [optional name]\nExample: /allow 123456789 John",
                    )
                    .await;
                    return;
                };
                if target_id == 0 {
                    send_reply(client, token, chat_id, "Invalid User ID.").await;
                    return;
                }
                match db.allow_user(target_id, label) {
                    Ok(acc) => {
                        {
                            let mut guard = user_keys.write().unwrap_or_else(|e| e.into_inner());
                            guard.retain(|_, &mut uid| uid != target_id);
                            guard.insert(acc.api_key.clone(), target_id);
                        }
                        let label_txt = if label.is_empty() {
                            String::new()
                        } else {
                            format!(" ({})", label)
                        };
                        send_reply(
                            client,
                            token,
                            chat_id,
                            &format!(
                                "Approved user {}{}.\nThey can now send /key to this bot to get their personal watch API key.",
                                target_id, label_txt
                            ),
                        )
                        .await;
                        if target_id != chat_id {
                            send_reply(
                                client,
                                token,
                                target_id,
                                "Your TG Nav access has been approved by the admin!\n\nSend /key to receive your personal watch API key, or send any Google Maps link to start navigating.",
                            )
                            .await;
                        }
                    }
                    Err(err) => {
                        error!(error = %err, target_id, "Failed to allow user");
                        send_reply(client, token, chat_id, "Failed to approve user.").await;
                    }
                }
                return;
            }
            "/kick" | "/ban" | "/revoke" => {
                if !admin {
                    send_reply(client, token, chat_id, "Admin only command.").await;
                    return;
                }
                let Ok(target_id) = arg.trim().parse::<i64>() else {
                    send_reply(client, token, chat_id, "Usage: /kick <user_id>").await;
                    return;
                };
                if is_admin(cfg, db, target_id) {
                    send_reply(client, token, chat_id, "Cannot kick an admin account.").await;
                    return;
                }
                match db.revoke_user(target_id) {
                    Ok(()) => {
                        {
                            let mut guard = user_keys.write().unwrap_or_else(|e| e.into_inner());
                            guard.retain(|_, &mut uid| uid != target_id);
                        }
                        let evicted_sessions = {
                            let mut smap = sessions.write().unwrap_or_else(|e| e.into_inner());
                            let before = smap.len();
                            smap.retain(|_, s| s.user_id != target_id);
                            before.saturating_sub(smap.len())
                        };
                        send_reply(
                            client,
                            token,
                            chat_id,
                            &format!(
                                "Revoked access for user {}.\nAPI key invalidated immediately and {} active watch session(s) terminated.",
                                target_id, evicted_sessions
                            ),
                        )
                        .await;
                    }
                    Err(err) => {
                        error!(error = %err, target_id, "Failed to revoke user");
                        send_reply(client, token, chat_id, "Failed to revoke user.").await;
                    }
                }
                return;
            }
            "/key" => {
                match user_api_key {
                    Some(k) => {
                        let reply = format!(
                            "Your personal TG Nav Watch API Key (User ID: {}):\n\n{}\n\nPaste this into Zepp App -> TG Nav Settings -> API Key.\nYour saved places, travel mode, and /status live ETA are 100% isolated from other users.\n\nSend /rotatekey anytime to revoke and replace this key.",
                            chat_id, k
                        );
                        send_reply(client, token, chat_id, &reply).await;
                    }
                    None => {
                        send_reply(client, token, chat_id, "Failed to provision API key.").await;
                    }
                }
                return;
            }
            "/rotatekey" => {
                match db.rotate_user_api_key(chat_id) {
                    Ok(acc) => {
                        {
                            let mut guard = user_keys.write().unwrap_or_else(|e| e.into_inner());
                            guard.retain(|_, &mut uid| uid != chat_id);
                            guard.insert(acc.api_key.clone(), chat_id);
                        }
                        let reply = format!(
                            "Rotated your TG Nav Watch API Key (old key revoked immediately):\n\n{}\n\nUpdate this in Zepp App -> TG Nav Settings -> API Key.",
                            acc.api_key
                        );
                        send_reply(client, token, chat_id, &reply).await;
                    }
                    Err(err) => {
                        error!(error = %err, chat_id, "Failed to rotate user API key");
                        send_reply(client, token, chat_id, "Failed to rotate API key.").await;
                    }
                }
                return;
            }
            "/status" | "/eta" | "/share" => {
                let drop_pin = cmd == "/share" || arg.to_lowercase().contains("pin");
                match latest_active_session(sessions, chat_id, 1_800_000) {
                    Some(snap) => {
                        let now_ms = Utc::now().timestamp_millis();
                        let reply = format_live_status_message(&snap, now_ms, drop_pin);
                        send_reply(client, token, chat_id, &reply).await;
                        if drop_pin && is_valid_coord(snap.lat, snap.lng) {
                            send_location_pin(client, token, chat_id, snap.lat, snap.lng).await;
                        }
                    }
                    None => {
                        send_reply(
                            client,
                            token,
                            chat_id,
                            "No active navigation session on your Amazfit Balance in the last 30 minutes.",
                        )
                        .await;
                    }
                }
                return;
            }
            "/list" => {
                let list = db.list_destinations(chat_id, 25).unwrap_or_default();
                if list.is_empty() {
                    send_reply(client, token, chat_id, "No saved destinations yet.").await;
                } else {
                    let lines: Vec<String> = list
                        .iter()
                        .enumerate()
                        .map(|(i, d)| {
                            let star = if d.favorite { "★ " } else { "" };
                            format!("{}. {}{} ({:.4}, {:.4})", i + 1, star, d.name, d.lat, d.lng)
                        })
                        .collect();
                    send_reply(client, token, chat_id, &lines.join("\n")).await;
                }
                return;
            }
            "/rename" | "/name" => {
                let rest = arg.trim();
                let list = db.list_destinations(chat_id, 30).unwrap_or_default();
                if !rest.is_empty() && !list.is_empty() {
                    let mut parts = rest.splitn(2, char::is_whitespace);
                    let first = parts.next().unwrap_or("");
                    let second = parts.next().map(str::trim).unwrap_or("");
                    let (idx, new_name) =
                        if let (Ok(n), false) = (first.parse::<usize>(), second.is_empty()) {
                            (n, second)
                        } else {
                            (1usize, rest)
                        };
                    if idx >= 1 && idx <= list.len() {
                        let d = &list[idx - 1];
                        if db.rename_destination(chat_id, &d.id, new_name).unwrap_or(false) {
                            send_reply(
                                client,
                                token,
                                chat_id,
                                &format!("✏️ Renamed #{} to: {}", idx, new_name.trim()),
                            )
                            .await;
                            return;
                        }
                    }
                }
                send_reply(
                    client,
                    token,
                    chat_id,
                    "Usage: /name <#> <new name> (or /name <new name> to rename #1)",
                )
                .await;
                return;
            }
            "/fav" => {
                if let Ok(idx) = arg.trim().parse::<usize>() {
                    let list = db.list_destinations(chat_id, 30).unwrap_or_default();
                    if idx >= 1 && idx <= list.len() {
                        let d = &list[idx - 1];
                        if let Ok(Some(fav)) = db.toggle_favorite(chat_id, &d.id) {
                            let msg = if fav {
                                format!("Pinned favorite: ★ {}", d.name)
                            } else {
                                format!("Unpinned: {}", d.name)
                            };
                            send_reply(client, token, chat_id, &msg).await;
                            return;
                        }
                    }
                }
                send_reply(client, token, chat_id, "Usage: /fav <number from /list>").await;
                return;
            }
            "/del" => {
                if let Ok(idx) = arg.trim().parse::<usize>() {
                    let list = db.list_destinations(chat_id, 30).unwrap_or_default();
                    if idx >= 1 && idx <= list.len() {
                        let d = &list[idx - 1];
                        let _ = db.delete_destination(chat_id, &d.id);
                        send_reply(client, token, chat_id, &format!("Deleted: {}", d.name)).await;
                        return;
                    }
                }
                send_reply(client, token, chat_id, "Usage: /del <number from /list>").await;
                return;
            }
            "/clear" => {
                let count = if arg.to_lowercase().contains("all") {
                    db.clear_all(chat_id).unwrap_or(0)
                } else {
                    db.clear_non_favorites(chat_id).unwrap_or(0)
                };
                send_reply(
                    client,
                    token,
                    chat_id,
                    &format!("Cleared {} destination(s).", count),
                )
                .await;
                return;
            }
            "/mode" => {
                let mode = match arg.trim().to_lowercase().as_str() {
                    "walk" | "foot" => "foot",
                    "moto" | "motorbike" | "bike" => "moto",
                    "car" | "drive" | "driving" => "driving",
                    _ => {
                        send_reply(client, token, chat_id, "Usage: /mode moto | car | walk").await;
                        return;
                    }
                };
                let _ = db.set_user_mode(chat_id, mode);
                send_reply(
                    client,
                    token,
                    chat_id,
                    &format!("Your default travel mode set to: {}", mode),
                )
                .await;
                return;
            }
            "/go" => {} // fall through to location parser below
            _ => return,
        }
    }

    // 3. Parse URL / coords / place name
    match parse_user_text(client, trimmed).await {
        Some(loc) => match db.add_destination(chat_id, &loc.name, loc.lat, loc.lng, loc.source) {
            Ok(dest) => {
                send_destination_summary(
                    db,
                    client,
                    token,
                    chat_id,
                    &dest.id,
                    &dest.name,
                    dest.lat,
                    dest.lng,
                    &dest.source,
                    true,
                )
                .await;
            }
            Err(err) => error!(error = %err, "Failed to save destination"),
        },
        None if !trimmed.starts_with('/') => {
            send_reply(
                client,
                token,
                chat_id,
                "Could not find coordinates. Send a Location pin, Google Maps link, or \"lat, lng\".",
            )
            .await;
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_live_eta_status_card() {
        let now_ms = Utc::now().timestamp_millis();
        let snap = ActiveSessionSnapshot {
            session_id: "s1".into(),
            dest_name: "Central Phuket".into(),
            dest_lat: 7.8908,
            dest_lng: 98.3662,
            mode: "moto".into(),
            provider: "osrm:driving".into(),
            lat: 7.8768,
            lng: 98.3839,
            remaining_distance_m: 3420,
            remaining_duration_s: 420,
            off_route_m: 6.0,
            arrived: false,
            next_step: Some("Turn left · Chao Fa Rd (180 m)".into()),
            last_updated_ms: now_ms - 4_000,
        };
        let msg = format_live_status_message(&snap, now_ms, true);
        assert!(msg.contains("Central Phuket"));
        assert!(msg.contains("3.4 km"));
        assert!(msg.contains("7 min"));
        assert!(msg.contains("Turn left · Chao Fa Rd (180 m)"));
        assert!(msg.contains("https://maps.google.com/?q=7.87680,98.38390"));
    }

    #[test]
    fn admin_and_dynamic_whitelist_access_control() {
        use std::collections::HashSet;
        use std::path::PathBuf;
        let path = format!("/tmp/tg_nav_tg_acl_{}.db", uuid::Uuid::new_v4());
        let db = Database::open(&path, Some(1001)).unwrap();
        let cfg = Config {
            bind_addr: "127.0.0.1:3200".into(),
            api_key: "master".into(),
            database_path: path.clone(),
            tile_cache_dir: PathBuf::from("/tmp/tc"),
            tile_cache_memory_max: 512,
            max_concurrent_renders: 4,
            telegram_bot_token: None,
            telegram_allowed_chat_ids: HashSet::from([1001]),
            telegram_admin_chat_ids: HashSet::new(),
            google_maps_api_key: None,
            osrm_base_url: "https://router.project-osrm.org".into(),
            tile_url_template: String::new(),
            off_route_threshold_m: 45.0,
            arrival_threshold_m: 35.0,
        };

        // Primary owner is automatically Admin and always allowed
        assert!(is_admin(&cfg, &db, 1001));
        assert!(!is_admin(&cfg, &db, 2002));
        assert!(is_chat_allowed(&cfg, &db, 1001));
        assert!(!is_chat_allowed(&cfg, &db, 2002));

        // Admin /allow grants access dynamically without editing .env
        db.allow_user(2002, "Alice").unwrap();
        assert!(is_chat_allowed(&cfg, &db, 2002));

        // Admin /kick revokes access immediately
        db.revoke_user(2002).unwrap();
        assert!(!is_chat_allowed(&cfg, &db, 2002));

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path));
        let _ = std::fs::remove_file(format!("{}-shm", path));
    }
}
