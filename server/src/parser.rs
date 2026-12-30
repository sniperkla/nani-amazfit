use crate::geo::is_valid_coord;
use regex::Regex;
use reqwest::Client;
use serde::Deserialize;
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct ParsedLocation {
    pub name: String,
    pub lat: f64,
    pub lng: f64,
    pub source: &'static str,
}

fn url_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"https?://\S+").unwrap())
}

fn coord_patterns() -> &'static [Regex] {
    static PATS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            Regex::new(r"@(-?\d+\.\d+),(-?\d+\.\d+)").unwrap(),
            Regex::new(r"(?i)[?&](?:q|query|ll|destination|daddr|sll)=(-?\d+\.\d+)(?:%2C|,)\s*(-?\d+\.\d+)").unwrap(),
            Regex::new(r"!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)").unwrap(),
            Regex::new(r"(?i)/maps/search/(-?\d+\.\d+)(?:%2C|,)\+?(-?\d+\.\d+)").unwrap(),
        ]
    })
}

fn place_name_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)/maps/place/([^/@?]+)").unwrap())
}

fn plain_coord_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(-?\d{1,2}\.\d{3,})\s*[,\s]\s*(-?\d{1,3}\.\d{3,})").unwrap())
}

pub fn extract_coords_from_url(url_str: &str) -> Option<ParsedLocation> {
    for pat in coord_patterns() {
        if let Some(caps) = pat.captures(url_str) {
            let lat: f64 = caps.get(1)?.as_str().parse().ok()?;
            let lng: f64 = caps.get(2)?.as_str().parse().ok()?;
            if is_valid_coord(lat, lng) {
                let name = place_name_regex()
                    .captures(url_str)
                    .and_then(|c| c.get(1))
                    .map(|m| percent_decode_basic(m.as_str()).replace('+', " "))
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Map Pin".to_string());
                return Some(ParsedLocation {
                    name,
                    lat,
                    lng,
                    source: "MAP",
                });
            }
        }
    }
    None
}

pub fn extract_coords_from_text(text: &str) -> Option<ParsedLocation> {
    let caps = plain_coord_regex().captures(text)?;
    let full = caps.get(0)?.as_str();
    let lat: f64 = caps.get(1)?.as_str().parse().ok()?;
    let lng: f64 = caps.get(2)?.as_str().parse().ok()?;
    if !is_valid_coord(lat, lng) {
        return None;
    }

    let leftover = text
        .replace(full, " ")
        .trim_start_matches("/go")
        .replace([':', '|'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

    let name = if leftover.is_empty() {
        format!("{:.4}, {:.4}", lat, lng)
    } else {
        leftover
    };

    Some(ParsedLocation {
        name,
        lat,
        lng,
        source: "TG",
    })
}

async fn resolve_short_map_url(client: &Client, link: &str) -> Option<ParsedLocation> {
    let resp = client.get(link).send().await.ok()?;
    let final_url = resp.url().to_string();
    if let Some(loc) = extract_coords_from_url(&final_url) {
        return Some(loc);
    }
    let body = resp.text().await.ok()?;
    extract_coords_from_url(&body)
}

#[derive(Deserialize)]
struct NominatimResult {
    lat: String,
    lon: String,
    display_name: Option<String>,
}

async fn geocode_nominatim(client: &Client, query: &str) -> Option<ParsedLocation> {
    let resp = client
        .get("https://nominatim.openstreetmap.org/search")
        .query(&[("format", "json"), ("limit", "1"), ("q", query)])
        .header("User-Agent", "AmazfitTGNavRust/1.0")
        .send()
        .await
        .ok()?;
    let items: Vec<NominatimResult> = resp.json().await.ok()?;
    let first = items.into_iter().next()?;
    let lat: f64 = first.lat.parse().ok()?;
    let lng: f64 = first.lon.parse().ok()?;
    if !is_valid_coord(lat, lng) {
        return None;
    }
    let name = first
        .display_name
        .as_deref()
        .and_then(|s| s.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(query)
        .to_string();
    Some(ParsedLocation {
        name,
        lat,
        lng,
        source: "SEARCH",
    })
}

pub async fn parse_user_text(client: &Client, text: &str) -> Option<ParsedLocation> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 1. Check URLs inside message
    if let Some(m) = url_regex().find(trimmed) {
        let link = m.as_str();
        let mut parsed = extract_coords_from_url(link);
        if parsed.is_none()
            && (link.contains("maps.app.goo.gl")
                || link.contains("goo.gl/maps")
                || link.contains("maps.apple.com"))
        {
            parsed = resolve_short_map_url(client, link).await;
        }
        if let Some(mut loc) = parsed {
            let label = trimmed.replace(link, "").trim().to_string();
            if !label.is_empty() {
                loc.name = label;
            }
            return Some(loc);
        }
    }

    // 2. Direct lat, lng in text
    if let Some(loc) = extract_coords_from_text(trimmed) {
        return Some(loc);
    }

    // 3. Place name geocoding
    let query = trimmed
        .strip_prefix("/go ")
        .or_else(|| trimmed.strip_prefix("/GO "))
        .unwrap_or(trimmed)
        .trim();
    if query.len() >= 2 && !query.starts_with('/') {
        return geocode_nominatim(client, query).await;
    }

    None
}

fn percent_decode_basic(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
