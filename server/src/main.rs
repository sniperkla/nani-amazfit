mod api;
mod config;
mod db;
mod geo;
mod map_renderer;
mod parser;
mod router_engine;
mod telegram;
mod voice;

use api::{build_router, AppState};
use axum::http::{Request, StatusCode};
use config::Config;
use db::Database;
use map_renderer::MapRenderer;
use reqwest::Client;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tower_http::{
    compression::CompressionLayer,
    cors::CorsLayer,
    timeout::TimeoutLayer,
    trace::{DefaultOnFailure, DefaultOnRequest, DefaultOnResponse, TraceLayer},
    LatencyUnit,
};
use tracing::{error, info, info_span, Level};
use tracing_subscriber::EnvFilter;
use voice::VoiceEngine;

/// Redacts `?key=...` / `&key=...` from logged URIs so API keys never leak into Docker logs.
fn redact_uri_key(uri: &str) -> String {
    if !uri.contains("key=") {
        return uri.to_string();
    }
    let Some((path, query)) = uri.split_once('?') else {
        return uri.to_string();
    };
    let clean_q: Vec<String> = query
        .split('&')
        .map(|part| {
            if part.starts_with("key=") {
                "key=[REDACTED]".to_string()
            } else {
                part.to_string()
            }
        })
        .collect();
    format!("{}?{}", path, clean_q.join("&"))
}

/// Lightweight built-in Docker HEALTHCHECK probe (avoids installing curl in minimal runtime image).
fn run_healthcheck() -> ! {
    let addr = std::env::var("BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:3200".to_string());
    let port = addr.rsplit(':').next().unwrap_or("3200");
    let target = format!("127.0.0.1:{}", port);
    let ok = TcpStream::connect_timeout(
        &target.parse().unwrap_or_else(|_| "127.0.0.1:3200".parse().unwrap()),
        Duration::from_secs(2),
    )
    .and_then(|mut s| {
        s.set_read_timeout(Some(Duration::from_secs(2)))?;
        s.set_write_timeout(Some(Duration::from_secs(2)))?;
        s.write_all(b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
        let mut buf = [0u8; 64];
        let n = s.read(&mut buf)?;
        Ok(std::str::from_utf8(&buf[..n])
            .map(|head| head.contains("200 OK"))
            .unwrap_or(false))
    })
    .unwrap_or(false);
    std::process::exit(if ok { 0 } else { 1 });
}

async fn wait_for_shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[tokio::main]
async fn main() {
    if std::env::args().any(|a| a == "--healthcheck") {
        run_healthcheck();
    }

    let _ = dotenvy::dotenv();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("tg_nav_server=info,tower_http=info")),
        )
        .init();

    let cfg = match Config::from_env() {
        Ok(c) => Arc::new(c),
        Err(e) => {
            error!(error = %e, "Invalid configuration");
            std::process::exit(1);
        }
    };

    let default_owner_uid = if cfg.telegram_allowed_chat_ids.len() == 1 {
        cfg.telegram_allowed_chat_ids.iter().next().copied()
    } else {
        None
    };

    let db = match Database::open(&cfg.database_path, default_owner_uid) {
        Ok(d) => Arc::new(d),
        Err(e) => {
            error!(error = %e, path = %cfg.database_path, "Failed to open SQLite database");
            std::process::exit(1);
        }
    };

    let initial_keys = db.load_all_api_keys().unwrap_or_default();
    let user_keys = Arc::new(RwLock::new(initial_keys));

    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(5))
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(32)
        .tcp_keepalive(Duration::from_secs(30))
        .gzip(true)
        .user_agent("AmazfitTGNavRust/1.0")
        .build()
        .expect("Failed to build HTTP client");

    let renderer = Arc::new(MapRenderer::new(
        cfg.tile_url_template.clone(),
        cfg.tile_cache_memory_max,
        Some(cfg.tile_cache_dir.clone()),
        cfg.max_concurrent_renders,
    ));
    let voice = Arc::new(VoiceEngine::new(256));
    let sessions = Arc::new(RwLock::new(HashMap::new()));

    let state = Arc::new(AppState {
        cfg: cfg.clone(),
        db: db.clone(),
        client: client.clone(),
        renderer,
        voice,
        sessions: sessions.clone(),
        user_keys: user_keys.clone(),
        started_at: Instant::now(),
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    // Spawn 24/7 Telegram long-polling worker (shares live sessions & per-user API key map)
    let tg_handle = tokio::spawn(telegram::run_telegram_worker(
        cfg.clone(),
        db.clone(),
        client.clone(),
        sessions,
        user_keys,
        shutdown_rx,
    ));

    let trace_layer = TraceLayer::new_for_http()
        .make_span_with(|req: &Request<_>| {
            let safe_uri = redact_uri_key(&req.uri().to_string());
            info_span!("request", method = %req.method(), uri = %safe_uri)
        })
        .on_request(DefaultOnRequest::new().level(Level::DEBUG))
        .on_response(
            DefaultOnResponse::new()
                .level(Level::INFO)
                .latency_unit(LatencyUnit::Millis),
        )
        .on_failure(DefaultOnFailure::new().level(Level::ERROR));

    let app = build_router(state)
        .layer(CompressionLayer::new())
        .layer(trace_layer)
        .layer(CorsLayer::permissive())
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            Duration::from_secs(20),
        ));

    let listener = TcpListener::bind(&cfg.bind_addr)
        .await
        .expect("Failed to bind TCP listener");

    info!(
        addr = %cfg.bind_addr,
        routing = if cfg.google_maps_api_key.is_some() { "google_routes_v2+osrm" } else { "osrm" },
        tile_cache_mem = cfg.tile_cache_memory_max,
        tile_cache_dir = %cfg.tile_cache_dir.display(),
        max_renders = cfg.max_concurrent_renders,
        users = db.count_users(),
        "TG Nav Rust server listening"
    );

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            wait_for_shutdown_signal().await;
            info!("Shutdown signal received");
            let _ = shutdown_tx.send(true);
        })
        .await
        .expect("Server error");

    let _ = tg_handle.await;
    db.checkpoint();
    info!("TG Nav Rust server stopped cleanly");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_api_key_in_uri_logs() {
        assert_eq!(
            redact_uri_key("/v1/nav/map.png?lat=7.88&key=super-secret&zoom=16"),
            "/v1/nav/map.png?lat=7.88&key=[REDACTED]&zoom=16"
        );
        assert_eq!(redact_uri_key("/health"), "/health");
    }
}
