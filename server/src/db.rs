use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use uuid::Uuid;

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

pub struct Database {
    conn: Mutex<Connection>,
}

impl Database {
    pub fn open(path: &str) -> Result<Self, rusqlite::Error> {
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
                name TEXT NOT NULL,
                lat REAL NOT NULL,
                lng REAL NOT NULL,
                source TEXT NOT NULL DEFAULT 'TG',
                favorite INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_dest_sort ON destinations (favorite DESC, created_at DESC);

            CREATE TABLE IF NOT EXISTS kv_store (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            ",
        )?;

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    #[inline]
    fn lock_conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn checkpoint(&self) {
        let conn = self.lock_conn();
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }

    pub fn add_destination(
        &self,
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
            "INSERT INTO destinations (id, name, lat, lng, source, favorite, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                dest.id,
                dest.name,
                dest.lat,
                dest.lng,
                dest.source,
                0i32,
                dest.created_at
            ],
        )?;
        Ok(dest)
    }

    pub fn list_destinations(&self, limit: usize) -> Result<Vec<Destination>, rusqlite::Error> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, lat, lng, source, favorite, created_at
             FROM destinations
             ORDER BY favorite DESC, created_at DESC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |row| {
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

    pub fn get_destination(&self, id: &str) -> Result<Option<Destination>, rusqlite::Error> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, lat, lng, source, favorite, created_at
             FROM destinations WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], |row| {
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

    pub fn delete_destination(&self, id: &str) -> Result<bool, rusqlite::Error> {
        let conn = self.lock_conn();
        let changed = conn.execute("DELETE FROM destinations WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    pub fn rename_destination(&self, id: &str, new_name: &str) -> Result<bool, rusqlite::Error> {
        let clean: String = new_name.trim().chars().take(48).collect();
        if clean.is_empty() {
            return Ok(false);
        }
        let conn = self.lock_conn();
        let changed = conn.execute(
            "UPDATE destinations SET name = ?1 WHERE id = ?2",
            params![clean, id],
        )?;
        Ok(changed > 0)
    }

    pub fn toggle_favorite(&self, id: &str) -> Result<Option<bool>, rusqlite::Error> {
        let conn = self.lock_conn();
        let current: Option<i32> = conn
            .query_row(
                "SELECT favorite FROM destinations WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .ok();
        let Some(cur) = current else {
            return Ok(None);
        };
        let next = if cur == 0 { 1 } else { 0 };
        conn.execute(
            "UPDATE destinations SET favorite = ?1 WHERE id = ?2",
            params![next, id],
        )?;
        Ok(Some(next != 0))
    }

    pub fn clear_non_favorites(&self) -> Result<usize, rusqlite::Error> {
        let conn = self.lock_conn();
        conn.execute("DELETE FROM destinations WHERE favorite = 0", [])
    }

    pub fn clear_all(&self) -> Result<usize, rusqlite::Error> {
        let conn = self.lock_conn();
        conn.execute("DELETE FROM destinations", [])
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
