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
use config::Config;
use db::Database;
use map_renderer::MapRenderer;
use voice::VoiceEngine;
use reqwest::Client;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tower_http::{
    cors::CorsLayer,
    timeout::TimeoutLayer,
    trace::{DefaultMakeSpan, DefaultOnFailure, DefaultOnRequest, DefaultOnResponse, TraceLayer},
    LatencyUnit,
};
use tracing::{error, info, Level};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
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

    let db = match Database::open(&cfg.database_path) {
        Ok(d) => Arc::new(d),
        Err(e) => {
            error!(error = %e, path = %cfg.database_path, "Failed to open SQLite database");
            std::process::exit(1);
        }
    };

    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(16)
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_nodelay(true)
        .user_agent("AmazfitTGNavRust/1.0")
        .build()
        .expect("Failed to build HTTP client");

    let renderer = Arc::new(MapRenderer::new(cfg.tile_url_template.clone(), 512));
    let voice = Arc::new(VoiceEngine::new(128));

    let state = Arc::new(AppState {
        cfg: cfg.clone(),
        db: db.clone(),
        client: client.clone(),
        renderer,
        voice,
        sessions: RwLock::new(HashMap::new()),
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    // Spawn 24/7 Telegram long-polling worker
    let tg_handle = tokio::spawn(telegram::run_telegram_worker(
        cfg.clone(),
        db.clone(),
        client.clone(),
        shutdown_rx,
    ));

    let trace_layer = TraceLayer::new_for_http()
        .make_span_with(DefaultMakeSpan::new().level(Level::INFO))
        .on_request(DefaultOnRequest::new().level(Level::INFO))
        .on_response(
            DefaultOnResponse::new()
                .level(Level::INFO)
                .latency_unit(LatencyUnit::Millis),
        )
        .on_failure(DefaultOnFailure::new().level(Level::ERROR));

    let app = build_router(state)
        .layer(trace_layer)
        .layer(CorsLayer::permissive())
        .layer(TimeoutLayer::new(Duration::from_secs(20)));

    let listener = TcpListener::bind(&cfg.bind_addr)
        .await
        .expect("Failed to bind TCP listener");

    info!(
        addr = %cfg.bind_addr,
        routing = if cfg.google_maps_api_key.is_some() { "google_routes_v2+osrm" } else { "osrm" },
        "TG Nav Rust server listening"
    );

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            info!("Shutdown signal received");
            let _ = shutdown_tx.send(true);
        })
        .await
        .expect("Server error");

    let _ = tg_handle.await;
    info!("TG Nav Rust server stopped cleanly");
}
