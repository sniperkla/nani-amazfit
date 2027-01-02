use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use uuid::Uuid;

pub const LEGACY_USER_ID: i64 = 0;
const MAX_DESTINATIONS_PER_USER: usize = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Destination {
    pub id: String,
    pub name: String,
    pub lat: f64,
    pub lng: f64,
    pub source: String,
    pub favorite: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct UserAccount {
    pub user_id: i64,
    pub api_key: String,
    pub travel_mode: String,
}

pub struct Database {
    conn: Mutex<Connection>,
}

fn generate_user_api_key() -> String {
    format!(
        "tgn_{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    )
}

fn normalize_mode(raw: &str) -> &'static str {
    match raw.trim().to_lowercase().as_str() {
        "foot" | "walk" => "foot",
        "moto" | "motorbike" | "bike" => "moto",
        _ => "driving",
    }
}

impl Database {
    pub fn open(path: &str, default_owner_uid: Option<i64>) -> Result<Self, rusqlite::Error> {
        if let Some(parent) = Path::new(path).parent() {
            if !parent.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "busy_timeout", 5000)?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        conn.pragma_update(None, "cache_size", -8000)?;
        conn.pragma_update(None, "foreign_keys", "ON")?;

        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS destinations (
                id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL DEFAULT 0,
                name TEXT NOT NULL,
                lat REAL NOT NULL,
                lng REAL NOT NULL,
                source TEXT NOT NULL DEFAULT 'TG',
                favorite INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS kv_store (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS users (
                user_id INTEGER PRIMARY KEY,
                api_key TEXT NOT NULL UNIQUE,
                travel_mode TEXT NOT NULL DEFAULT 'moto',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_users_api_key ON users (api_key);
            ",
        )?;

        // Idempotent schema migration for pre-multi-user databases missing `user_id`
        let has_user_id = {
            let mut stmt = conn.prepare("PRAGMA table_info(destinations)")?;
            let cols: Vec<String> = stmt
                .query_map([], |row| row.get::<_, String>(1))?
                .filter_map(Result::ok)
                .collect();
            cols.iter().any(|c| c == "user_id")
        };
        if !has_user_id {
            conn.execute(
                "ALTER TABLE destinations ADD COLUMN user_id INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_dest_user_sort ON destinations (user_id, favorite DESC, created_at DESC)",
            [],
        )?;

        let db = Self {
            conn: Mutex::new(conn),
        };

        // Preserve seamless backwards compatibility for the original owner's existing watch:
        // resolve or bind `primary_owner_uid` and migrate legacy `user_id = 0` places onto it.
        let persisted_owner = db
            .get_kv("primary_owner_uid")
            .ok()
            .flatten()
            .and_then(|v| v.parse::<i64>().ok())
            .filter(|&id| id != 0);

        let effective_owner = persisted_owner.or(default_owner_uid.filter(|&id| id != 0));
        if let Some(owner_uid) = effective_owner {
            if persisted_owner.is_none() {
                let _ = db.set_kv("primary_owner_uid", &owner_uid.to_string());
            }
            let legacy_mode = db
                .get_kv("travel_mode")
                .ok()
                .flatten()
                .unwrap_or_else(|| "moto".to_string());
            let _ = db.ensure_user_with_default_mode(owner_uid, &legacy_mode);
            let conn = db.lock_conn();
            let _ = conn.execute(
                "UPDATE destinations SET user_id = ?1 WHERE user_id = 0",
                params![owner_uid],
            );
        }

        Ok(db)
    }

    #[inline]
    fn lock_conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn checkpoint(&self) {
        let conn = self.lock_conn();
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }

    pub fn primary_owner_uid(&self) -> i64 {
        self.get_kv("primary_owner_uid")
            .ok()
            .flatten()
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(LEGACY_USER_ID)
    }

    /// Ensures a user row exists for `user_id` and returns their account (including personal API key).
    pub fn ensure_user(&self, user_id: i64) -> Result<UserAccount, rusqlite::Error> {
        self.ensure_user_with_default_mode(user_id, "moto")
    }

    fn ensure_user_with_default_mode(
        &self,
        user_id: i64,
        default_mode: &str,
    ) -> Result<UserAccount, rusqlite::Error> {
        let conn = self.lock_conn();
        if let Ok(acc) = conn.query_row(
            "SELECT user_id, api_key, travel_mode FROM users WHERE user_id = ?1",
            params![user_id],
            |row| {
                Ok(UserAccount {
                    user_id: row.get(0)?,
                    api_key: row.get(1)?,
                    travel_mode: row.get(2)?,
                })
            },
        ) {
            return Ok(acc);
        }

        let now = Utc::now().timestamp_millis();
        let api_key = generate_user_api_key();
        let mode = normalize_mode(default_mode).to_string();
        conn.execute(
            "INSERT INTO users (user_id, api_key, travel_mode, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![user_id, api_key, mode, now, now],
        )?;
        Ok(UserAccount {
            user_id,
            api_key,
            travel_mode: mode,
        })
    }

    pub fn rotate_user_api_key(&self, user_id: i64) -> Result<UserAccount, rusqlite::Error> {
        let mut acc = self.ensure_user(user_id)?;
        let now = Utc::now().timestamp_millis();
        let new_key = generate_user_api_key();
        let conn = self.lock_conn();
        conn.execute(
            "UPDATE users SET api_key = ?1, updated_at = ?2 WHERE user_id = ?3",
            params![new_key, now, user_id],
        )?;
        acc.api_key = new_key;
        Ok(acc)
    }

    pub fn load_all_api_keys(&self) -> Result<HashMap<String, i64>, rusqlite::Error> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare("SELECT api_key, user_id FROM users")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        let mut map = HashMap::new();
        for r in rows {
            let (k, uid) = r?;
            map.insert(k, uid);
        }
        Ok(map)
    }

    pub fn count_users(&self) -> usize {
        let conn = self.lock_conn();
        conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0)
            .max(0) as usize
    }

    pub fn get_user_mode(&self, user_id: i64) -> String {
        let conn = self.lock_conn();
        if let Ok(mode) = conn.query_row(
            "SELECT travel_mode FROM users WHERE user_id = ?1",
            params![user_id],
            |r| r.get::<_, String>(0),
        ) {
            return mode;
        }
        drop(conn);
        if user_id == LEGACY_USER_ID {
            self.get_kv("travel_mode")
                .ok()
                .flatten()
                .unwrap_or_else(|| "moto".to_string())
        } else {
            "moto".to_string()
        }
    }

    pub fn set_user_mode(&self, user_id: i64, raw_mode: &str) -> Result<String, rusqlite::Error> {
        let mode = normalize_mode(raw_mode).to_string();
        if user_id == LEGACY_USER_ID {
            self.set_kv("travel_mode", &mode)?;
            return Ok(mode);
        }
        let _ = self.ensure_user_with_default_mode(user_id, &mode)?;
        let now = Utc::now().timestamp_millis();
        let conn = self.lock_conn();
        conn.execute(
            "UPDATE users SET travel_mode = ?1, updated_at = ?2 WHERE user_id = ?3",
            params![mode, now, user_id],
        )?;
        Ok(mode)
    }

    pub fn add_destination(
        &self,
        user_id: i64,
        name: &str,
        lat: f64,
        lng: f64,
        source: &str,
    ) -> Result<Destination, rusqlite::Error> {
        let dest = Destination {
            id: Uuid::new_v4().to_string(),
            name: name.chars().take(48).collect(),
            lat,
            lng,
            source: source.to_string(),
            favorite: false,
            created_at: Utc::now().timestamp_millis(),
        };
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO destinations (id, user_id, name, lat, lng, source, favorite, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                dest.id,
                user_id,
                dest.name,
                dest.lat,
                dest.lng,
                dest.source,
                0i32,
                dest.created_at
            ],
        )?;
        // Per-user storage quota: keep at most MAX_DESTINATIONS_PER_USER non-favorite history entries
        let _ = conn.execute(
            "DELETE FROM destinations
             WHERE user_id = ?1 AND favorite = 0 AND id NOT IN (
                 SELECT id FROM destinations
                 WHERE user_id = ?1
                 ORDER BY favorite DESC, created_at DESC
                 LIMIT ?2
             )",
            params![user_id, MAX_DESTINATIONS_PER_USER as i64],
        );
        Ok(dest)
    }

    pub fn list_destinations(
        &self,
        user_id: i64,
        limit: usize,
    ) -> Result<Vec<Destination>, rusqlite::Error> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, lat, lng, source, favorite, created_at
             FROM destinations
             WHERE user_id = ?1
             ORDER BY favorite DESC, created_at DESC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![user_id, limit as i64], |row| {
            Ok(Destination {
                id: row.get(0)?,
                name: row.get(1)?,
                lat: row.get(2)?,
                lng: row.get(3)?,
                source: row.get(4)?,
                favorite: row.get::<_, i32>(5)? != 0,
                created_at: row.get(6)?,
            })
        })?;

        let mut list = Vec::new();
        for r in rows {
            list.push(r?);
        }
        Ok(list)
    }

    pub fn get_destination(
        &self,
        user_id: i64,
        id: &str,
    ) -> Result<Option<Destination>, rusqlite::Error> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, lat, lng, source, favorite, created_at
             FROM destinations WHERE id = ?1 AND user_id = ?2",
        )?;
        let mut rows = stmt.query_map(params![id, user_id], |row| {
            Ok(Destination {
                id: row.get(0)?,
                name: row.get(1)?,
                lat: row.get(2)?,
                lng: row.get(3)?,
                source: row.get(4)?,
                favorite: row.get::<_, i32>(5)? != 0,
                created_at: row.get(6)?,
            })
        })?;
        match rows.next() {
            Some(r) => Ok(Some(r?)),
            None => Ok(None),
        }
    }

    pub fn delete_destination(&self, user_id: i64, id: &str) -> Result<bool, rusqlite::Error> {
        let conn = self.lock_conn();
        let changed = conn.execute(
            "DELETE FROM destinations WHERE id = ?1 AND user_id = ?2",
            params![id, user_id],
        )?;
        Ok(changed > 0)
    }

    pub fn rename_destination(
        &self,
        user_id: i64,
        id: &str,
        new_name: &str,
    ) -> Result<bool, rusqlite::Error> {
        let clean: String = new_name.trim().chars().take(48).collect();
        if clean.is_empty() {
            return Ok(false);
        }
        let conn = self.lock_conn();
        let changed = conn.execute(
            "UPDATE destinations SET name = ?1 WHERE id = ?2 AND user_id = ?3",
            params![clean, id, user_id],
        )?;
        Ok(changed > 0)
    }

    pub fn toggle_favorite(
        &self,
        user_id: i64,
        id: &str,
    ) -> Result<Option<bool>, rusqlite::Error> {
        let conn = self.lock_conn();
        let current: Option<i32> = conn
            .query_row(
                "SELECT favorite FROM destinations WHERE id = ?1 AND user_id = ?2",
                params![id, user_id],
                |r| r.get(0),
            )
            .ok();
        let Some(cur) = current else {
            return Ok(None);
        };
        let next = if cur == 0 { 1 } else { 0 };
        conn.execute(
            "UPDATE destinations SET favorite = ?1 WHERE id = ?2 AND user_id = ?3",
            params![next, id, user_id],
        )?;
        Ok(Some(next != 0))
    }

    pub fn clear_non_favorites(&self, user_id: i64) -> Result<usize, rusqlite::Error> {
        let conn = self.lock_conn();
        conn.execute(
            "DELETE FROM destinations WHERE user_id = ?1 AND favorite = 0",
            params![user_id],
        )
    }

    pub fn clear_all(&self, user_id: i64) -> Result<usize, rusqlite::Error> {
        let conn = self.lock_conn();
        conn.execute(
            "DELETE FROM destinations WHERE user_id = ?1",
            params![user_id],
        )
    }

    pub fn get_kv(&self, key: &str) -> Result<Option<String>, rusqlite::Error> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached("SELECT value FROM kv_store WHERE key = ?1")?;
        let res = stmt.query_row(params![key], |row| row.get(0));
        match res {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub fn set_kv(&self, key: &str, value: &str) -> Result<(), rusqlite::Error> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO kv_store (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolates_destinations_modes_and_keys_per_user() {
        let path = format!("/tmp/tg_nav_multiuser_test_{}.db", Uuid::new_v4());
        let db = Database::open(&path, Some(1001)).unwrap();

        let u1 = db.ensure_user(1001).unwrap();
        let u2 = db.ensure_user(2002).unwrap();
        assert_ne!(u1.api_key, u2.api_key);
        assert!(u1.api_key.starts_with("tgn_"));

        let d1 = db
            .add_destination(1001, "User1 Cafe", 7.88, 98.39, "TG")
            .unwrap();
        let d2 = db
            .add_destination(2002, "User2 Beach", 7.89, 98.30, "TG")
            .unwrap();

        assert_eq!(db.list_destinations(1001, 25).unwrap().len(), 1);
        assert_eq!(db.list_destinations(2002, 25).unwrap().len(), 1);
        // Cross-user IDOR delete/get must fail cleanly
        assert!(db.get_destination(1001, &d2.id).unwrap().is_none());
        assert!(!db.delete_destination(1001, &d2.id).unwrap());
        assert!(db.get_destination(2002, &d2.id).unwrap().is_some());

        // Per-user travel mode isolation
        db.set_user_mode(1001, "moto").unwrap();
        db.set_user_mode(2002, "car").unwrap();
        assert_eq!(db.get_user_mode(1001), "moto");
        assert_eq!(db.get_user_mode(2002), "driving");

        // API key rotation invalidates old key
        let old_k = u2.api_key.clone();
        let rotated = db.rotate_user_api_key(2002).unwrap();
        assert_ne!(old_k, rotated.api_key);
        let keys = db.load_all_api_keys().unwrap();
        assert!(!keys.contains_key(&old_k));
        assert_eq!(keys.get(&rotated.api_key), Some(&2002));
        assert!(db.delete_destination(1001, &d1.id).unwrap());

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path));
        let _ = std::fs::remove_file(format!("{}-shm", path));
    }
}
