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
            Regex::new(r"(?i)[?&](?:q|query|ll|center|destination|daddr|sll)=(-?\d+\.\d+)(?:%2C|,)\s*(-?\d+\.\d+)").unwrap(),
            Regex::new(r"!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)").unwrap(),
            Regex::new(r"(?i)/maps/search/(-?\d+\.\d+)(?:%2C|,)\+?(-?\d+\.\d+)").unwrap(),
        ]
    })
}

fn html_pin_coord_patterns() -> &'static [Regex] {
    static PATS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            Regex::new(r"!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)").unwrap(),
            Regex::new(r"\[null,null,(-?\d+\.\d+),(-?\d+\.\d+)\]").unwrap(),
        ]
    })
}

fn trailing_postal_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+\d{5}\s*$").unwrap())
}

fn place_name_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)/maps/place/([^/@?]+)").unwrap())
}

fn query_name_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)[?&](?:q|query)=([^&]+)").unwrap())
}

fn plain_coord_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(-?\d{1,2}\.\d{3,})\s*[,\s]\s*(-?\d{1,3}\.\d{3,})").unwrap())
}

pub fn extract_place_name_from_url(url_str: &str) -> Option<String> {
    if let Some(caps) = place_name_regex().captures(url_str) {
        let raw = caps.get(1)?.as_str();
        let clean = percent_decode_basic(raw).replace('+', " ").trim().to_string();
        if !clean.is_empty() && !plain_coord_regex().is_match(&clean) {
            return Some(clean);
        }
    }
    if let Some(caps) = query_name_regex().captures(url_str) {
        let raw = caps.get(1)?.as_str();
        let clean = percent_decode_basic(raw).replace('+', " ").trim().to_string();
        if !clean.is_empty() && !plain_coord_regex().is_match(&clean) {
            return Some(clean);
        }
    }
    None
}

pub fn extract_coords_from_url(url_str: &str) -> Option<ParsedLocation> {
    for pat in coord_patterns() {
        if let Some(caps) = pat.captures(url_str) {
            let lat: f64 = caps.get(1)?.as_str().parse().ok()?;
            let lng: f64 = caps.get(2)?.as_str().parse().ok()?;
            if is_valid_coord(lat, lng) {
                let name = extract_place_name_from_url(url_str)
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

fn extract_pin_coords_from_html(body: &str, name_hint: Option<String>) -> Option<ParsedLocation> {
    for pat in html_pin_coord_patterns() {
        if let Some(caps) = pat.captures(body) {
            let lat: f64 = caps.get(1)?.as_str().parse().ok()?;
            let lng: f64 = caps.get(2)?.as_str().parse().ok()?;
            if is_valid_coord(lat, lng) {
                return Some(ParsedLocation {
                    name: name_hint
                        .map(|h| title_case_if_lower(&h))
                        .unwrap_or_else(|| "Map Pin".to_string()),
                    lat,
                    lng,
                    source: "MAP",
                });
            }
        }
    }
    None
}

async fn geocode_with_fallback(client: &Client, query: &str) -> Option<ParsedLocation> {
    if let Some(loc) = geocode_nominatim(client, query).await {
        return Some(loc);
    }
    let stripped = trailing_postal_regex().replace(query, "").trim().to_string();
    if !stripped.is_empty() && stripped != query {
        if let Some(loc) = geocode_nominatim(client, &stripped).await {
            return Some(loc);
        }
    }
    if let Some(first_part) = query.split(',').next().map(str::trim) {
        if first_part.len() >= 3 && first_part != query {
            return geocode_nominatim(client, first_part).await;
        }
    }
    None
}

async fn resolve_map_url(client: &Client, link: &str) -> Option<ParsedLocation> {
    let place_hint = extract_place_name_from_url(link);

    // Use minimal Mozilla/5.0 UA so shortlinks return an immediate 302 redirect
    let resp = client
        .get(link)
        .header("User-Agent", "Mozilla/5.0")
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("Cookie", "CONSENT=YES+cb.20210328-17-p0.en+FX+667")
        .send()
        .await
        .ok();

    if let Some(r) = resp {
        let final_url = r.url().to_string();
        if let Some(mut loc) = extract_coords_from_url(&final_url) {
            if loc.name == "Map Pin" {
                if let Some(hint) = place_hint.or_else(|| extract_place_name_from_url(&final_url)) {
                    loc.name = title_case_if_lower(&hint);
                }
            }
            return Some(loc);
        }

        let final_hint = place_hint
            .clone()
            .or_else(|| extract_place_name_from_url(&final_url));

        if let Ok(body) = r.text().await {
            if let Some(loc) = extract_pin_coords_from_html(&body, final_hint.clone()) {
                return Some(loc);
            }
        }

        if let Some(hint) = final_hint {
            if let Some(mut loc) = geocode_with_fallback(client, &hint).await {
                loc.name = title_case_if_lower(&hint);
                loc.source = "MAP";
                return Some(loc);
            }
        }
    } else if let Some(hint) = place_hint {
        if let Some(mut loc) = geocode_with_fallback(client, &hint).await {
            loc.name = title_case_if_lower(&hint);
            loc.source = "MAP";
            return Some(loc);
        }
    }

    None
}

#[derive(Deserialize)]
struct NominatimResult {
    lat: String,
    lon: String,
    display_name: Option<String>,
}

#[derive(Deserialize)]
struct NominatimReverseResult {
    name: Option<String>,
    display_name: Option<String>,
    address: Option<NominatimAddress>,
}

#[derive(Deserialize)]
struct NominatimAddress {
    amenity: Option<String>,
    shop: Option<String>,
    tourism: Option<String>,
    building: Option<String>,
    road: Option<String>,
    suburb: Option<String>,
    neighbourhood: Option<String>,
    village: Option<String>,
    town: Option<String>,
    city_district: Option<String>,
    city: Option<String>,
}

/// Reverse-geocodes (lat, lng) to a concise human-readable place/road name via Nominatim.
pub async fn reverse_geocode_name(client: &Client, lat: f64, lng: f64) -> Option<String> {
    let lat_s = format!("{:.6}", lat);
    let lon_s = format!("{:.6}", lng);
    let resp = client
        .get("https://nominatim.openstreetmap.org/reverse")
        .query(&[
            ("format", "jsonv2"),
            ("lat", lat_s.as_str()),
            ("lon", lon_s.as_str()),
            ("zoom", "18"),
            ("addressdetails", "1"),
        ])
        .timeout(std::time::Duration::from_secs(3))
        .header("User-Agent", "AmazfitTGNavRust/1.0 (personal-watch-nav)")
        .header("Accept-Language", "en,th;q=0.8")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let parsed: NominatimReverseResult = resp.json().await.ok()?;

    let primary = parsed
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(addr) = parsed.address.as_ref() {
        let poi = primary
            .or_else(|| addr.amenity.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .or_else(|| addr.shop.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .or_else(|| addr.tourism.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .or_else(|| addr.building.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .or_else(|| addr.road.as_deref().map(str::trim).filter(|s| !s.is_empty()));

        let area = addr
            .suburb
            .as_deref()
            .or(addr.neighbourhood.as_deref())
            .or(addr.village.as_deref())
            .or(addr.town.as_deref())
            .or(addr.city_district.as_deref())
            .or(addr.city.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        match (poi, area) {
            (Some(p), Some(a)) if !p.eq_ignore_ascii_case(a) => {
                let combined = format!("{}, {}", p, a);
                return Some(combined.chars().take(48).collect());
            }
            (Some(p), _) => return Some(p.chars().take(48).collect()),
            (None, Some(a)) => return Some(a.chars().take(48).collect()),
            (None, None) => {}
        }
    } else if let Some(p) = primary {
        return Some(p.chars().take(48).collect());
    }

    parsed.display_name.as_deref().and_then(|dn| {
        let parts: Vec<&str> = dn
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .take(2)
            .collect();
        if parts.is_empty() {
            None
        } else {
            Some(parts.join(", ").chars().take(48).collect())
        }
    })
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

    if let Some(m) = url_regex().find(trimmed) {
        let link = m.as_str();
        let mut parsed = extract_coords_from_url(link);
        if parsed.is_none()
            && (link.contains("google.com/maps")
                || link.contains("maps.google.")
                || link.contains("maps.app.goo.gl")
                || link.contains("goo.gl/maps")
                || link.contains("maps.apple.com"))
        {
            parsed = resolve_map_url(client, link).await;
        }
        if let Some(mut loc) = parsed {
            let label = trimmed.replace(link, "").trim().to_string();
            if !label.is_empty() {
                loc.name = label;
            } else if loc.name == "Map Pin" || plain_coord_regex().is_match(&loc.name) {
                if let Some(resolved) = reverse_geocode_name(client, loc.lat, loc.lng).await {
                    loc.name = resolved;
                }
            }
            return Some(loc);
        }
    }

    if let Some(mut loc) = extract_coords_from_text(trimmed) {
        if plain_coord_regex().is_match(&loc.name) {
            if let Some(resolved) = reverse_geocode_name(client, loc.lat, loc.lng).await {
                loc.name = resolved;
            }
        }
        return Some(loc);
    }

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

fn title_case_if_lower(s: &str) -> String {
    if s.chars().any(|c| c.is_uppercase()) {
        return s.to_string();
    }
    s.split_whitespace()
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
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
