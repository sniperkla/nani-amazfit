use crate::config::Config;
use crate::db::Database;
use crate::geo::is_valid_coord;
use crate::parser::{parse_user_text, reverse_geocode_name};
use reqwest::Client;
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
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

pub async fn run_telegram_worker(
    cfg: Arc<Config>,
    db: Arc<Database>,
    client: Client,
    mut shutdown: watch::Receiver<bool>,
) {
    let Some(token) = cfg.telegram_bot_token.clone() else {
        info!("TELEGRAM_BOT_TOKEN not set; Telegram worker disabled");
        return;
    };

    let mut offset: i64 = db
        .get_kv("tg_last_offset")
        .ok()
        .flatten()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let mut backoff_secs = 2u64;
    info!(offset, "Telegram 24/7 long-polling worker started");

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

                    for upd in updates {
                        if upd.update_id > max_id {
                            max_id = upd.update_id;
                        }
                        if let Some(msg) = upd.message.or(upd.edited_message) {
                            handle_message(&cfg, &db, &client, &token, msg).await;
                        }
                    }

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
                    warn!(error = %err, "Failed to decode Telegram updates");
                    sleep_or_shutdown(&mut shutdown, backoff_secs).await;
                    backoff_secs = (backoff_secs * 2).min(60);
                }
            },
            Err(err) => {
                error!(error = %err, "Telegram polling network error");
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
        Err(err) => warn!(chat_id, error = %err, "Telegram sendMessage network error"),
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
        Err(err) => warn!(chat_id, error = %err, "Telegram sendLocation network error"),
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
    let mode = db
        .get_kv("travel_mode")
        .ok()
        .flatten()
        .unwrap_or_else(|| "moto".to_string());
    let (mode_icon, mode_label) = match mode.as_str() {
        "foot" => ("🚶", "Walk (foot)"),
        "driving" => ("🚗", "Car (driving)"),
        _ => ("🏍", "Motorbike (moto)"),
    };

    let list = db.list_destinations(25).unwrap_or_default();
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

async fn handle_message(
    cfg: &Config,
    db: &Database,
    client: &Client,
    token: &str,
    msg: TgMessage,
) {
    let chat_id = msg.chat.id;
    if !cfg.telegram_allowed_chat_ids.is_empty() && !cfg.telegram_allowed_chat_ids.contains(&chat_id)
    {
        warn!(chat_id, "Ignoring Telegram message from unauthorized chat");
        return;
    }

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
            match db.add_destination(&name, loc.latitude, loc.longitude, "PIN") {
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
                let reply = format!(
                    "TG Nav Rust Engine (Chat ID: {})\n\nSend any of:\n• Location pin (paperclip -> Location)\n• Lat, Lng (e.g. 7.9519, 98.3381 Home)\n• Google Maps / Apple Maps link\n• Place name (e.g. Central Phuket)\n\nCommands:\n/list - saved places\n/name <#> <new name> - rename place (or /name <label> for #1)\n/fav <#> - pin/unpin favorite\n/del <#> - delete place\n/clear - clear non-favorites\n/mode <moto|car|walk> - default mode",
                    chat_id
                );
                send_reply(client, token, chat_id, &reply).await;
                return;
            }
            "/list" => {
                let list = db.list_destinations(25).unwrap_or_default();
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
                let list = db.list_destinations(30).unwrap_or_default();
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
                        if db.rename_destination(&d.id, new_name).unwrap_or(false) {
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
                    let list = db.list_destinations(30).unwrap_or_default();
                    if idx >= 1 && idx <= list.len() {
                        let d = &list[idx - 1];
                        if let Ok(Some(fav)) = db.toggle_favorite(&d.id) {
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
                    let list = db.list_destinations(30).unwrap_or_default();
                    if idx >= 1 && idx <= list.len() {
                        let d = &list[idx - 1];
                        let _ = db.delete_destination(&d.id);
                        send_reply(client, token, chat_id, &format!("Deleted: {}", d.name)).await;
                        return;
                    }
                }
                send_reply(client, token, chat_id, "Usage: /del <number from /list>").await;
                return;
            }
            "/clear" => {
                let count = if arg.to_lowercase().contains("all") {
                    db.clear_all().unwrap_or(0)
                } else {
                    db.clear_non_favorites().unwrap_or(0)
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
                let _ = db.set_kv("travel_mode", mode);
                send_reply(
                    client,
                    token,
                    chat_id,
                    &format!("Default travel mode set to: {}", mode),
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
        Some(loc) => match db.add_destination(&loc.name, loc.lat, loc.lng, loc.source) {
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
