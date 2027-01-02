use std::collections::HashSet;
use std::env;
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct Config {
    pub bind_addr: String,
    pub api_key: String,
    pub database_path: String,
    pub tile_cache_dir: PathBuf,
    pub tile_cache_memory_max: usize,
    pub max_concurrent_renders: usize,
    pub telegram_bot_token: Option<String>,
    pub telegram_allowed_chat_ids: HashSet<i64>,
    pub telegram_admin_chat_ids: HashSet<i64>,
    pub google_maps_api_key: Option<String>,
    pub osrm_base_url: String,
    pub tile_url_template: String,
    pub off_route_threshold_m: f64,
    pub arrival_threshold_m: f64,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let bind_addr = env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:8080".to_string());
        let api_key = env::var("API_KEY").unwrap_or_default().trim().to_string();
        if api_key.is_empty() {
            return Err("API_KEY must be set in environment or .env".to_string());
        }

        let database_path =
            env::var("DATABASE_PATH").unwrap_or_else(|_| "./data/tg_nav.db".to_string());

        let tile_cache_dir = env::var("TILE_CACHE_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let db_parent = PathBuf::from(&database_path)
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("./data"));
                db_parent.join("tile_cache")
            });

        let tile_cache_memory_max = env::var("TILE_CACHE_MEMORY_MAX")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(1536)
            .clamp(128, 4096);

        let max_concurrent_renders = env::var("MAX_CONCURRENT_RENDERS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(4)
            .clamp(1, 16);

        let telegram_bot_token = env::var("TELEGRAM_BOT_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let mut telegram_allowed_chat_ids = HashSet::new();
        if let Ok(raw) = env::var("TELEGRAM_ALLOWED_CHAT_IDS") {
            for part in raw.split(',') {
                let p = part.trim();
                if let Ok(id) = p.parse::<i64>() {
                    telegram_allowed_chat_ids.insert(id);
                }
            }
        }

        let mut telegram_admin_chat_ids = HashSet::new();
        if let Ok(raw) = env::var("TELEGRAM_ADMIN_CHAT_IDS") {
            for part in raw.split(',') {
                let p = part.trim();
                if let Ok(id) = p.parse::<i64>() {
                    telegram_admin_chat_ids.insert(id);
                }
            }
        }

        let google_maps_api_key = env::var("GOOGLE_MAPS_API_KEY")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let osrm_base_url = env::var("OSRM_BASE_URL")
            .unwrap_or_else(|_| "https://router.project-osrm.org".to_string())
            .trim_end_matches('/')
            .to_string();

        let tile_url_template = env::var("TILE_URL_TEMPLATE").unwrap_or_default();

        let off_route_threshold_m = env::var("OFF_ROUTE_THRESHOLD_METERS")
            .ok()
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(45.0)
            .clamp(15.0, 250.0);

        let arrival_threshold_m = env::var("ARRIVAL_THRESHOLD_METERS")
            .ok()
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(35.0)
            .clamp(10.0, 150.0);

        Ok(Self {
            bind_addr,
            api_key,
            database_path,
            tile_cache_dir,
            tile_cache_memory_max,
            max_concurrent_renders,
            telegram_bot_token,
            telegram_allowed_chat_ids,
            telegram_admin_chat_ids,
            google_maps_api_key,
            osrm_base_url,
            tile_url_template,
            off_route_threshold_m,
            arrival_threshold_m,
        })
    }
}
