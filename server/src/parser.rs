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

fn exact_pin_3d4d_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)").unwrap())
}

/// Google Maps `/maps/dir/` encodes destination waypoints as `!2m2!1d<LNG>!2d<LAT>` (longitude first!).
fn dir_waypoint_1d2d_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"!2m2!1d(-?\d+\.\d+)!2d(-?\d+\.\d+)").unwrap())
}

fn dir_path_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)/maps/dir/([^?#]+)").unwrap())
}

/// Extracts Google Maps Place FTID (`0x<hex>:0x<hex>`) from `!1s...` or `?ftid=...`.
fn google_ftid_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:!1s|[?&]ftid=)(0x[0-9a-f]+:0x[0-9a-f]+)").unwrap())
}

fn preview_json_coord_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[null,null,(-?\d+\.\d+),(-?\d+\.\d+)\]").unwrap())
}

fn thai_admin_prefix_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:Tambon|Amphoe|Chang\s+Wat|Subdistrict|District|Province)\s+").unwrap()
    })
}

fn dms_coord_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)(\d{1,2})°\s*(\d{1,2})'\s*(\d{1,2}(?:\.\d+)?)"\s*([NS])[\s,+]+(\d{1,3})°\s*(\d{1,2})'\s*(\d{1,2}(?:\.\d+)?)"\s*([EW])"#)
            .unwrap()
    })
}

fn coord_patterns() -> &'static [Regex] {
    static PATS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            // Exact pin coordinates first (never let @ viewport center override the actual pin)
            Regex::new(r"(?i)[?&](?:q|query|ll|center|destination|daddr|sll)=(-?\d+\.\d+)(?:%2C|,)\s*(-?\d+\.\d+)").unwrap(),
            Regex::new(r"(?i)/maps/search/(-?\d+\.\d+)(?:%2C|,)\+?(-?\d+\.\d+)").unwrap(),
            // Viewport center fallback only when no exact pin coordinate exists
            Regex::new(r"@(-?\d+\.\d+),(-?\d+\.\d+)").unwrap(),
        ]
    })
}

fn html_pin_coord_patterns() -> &'static [Regex] {
    static PATS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            Regex::new(r"!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)").unwrap(),
            Regex::new(r"\[null,null,(-?\d+\.\d+),(-?\d+\.\d+)\]").unwrap(),
            Regex::new(r"@(-?\d+\.\d+),(-?\d+\.\d+)").unwrap(),
        ]
    })
}

fn continue_param_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)[?&]continue=([^&]+)").unwrap())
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
    RE.get_or_init(|| Regex::new(r"(?i)[?&](?:q|query|destination|daddr)=([^&]+)").unwrap())
}

fn plain_coord_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(-?\d{1,2}\.\d{3,})\s*[,\s]\s*(-?\d{1,3}\.\d{3,})").unwrap())
}

fn parse_dms_coords(text: &str) -> Option<(f64, f64)> {
    let caps = dms_coord_regex().captures(text)?;
    let lat_d: f64 = caps.get(1)?.as_str().parse().ok()?;
    let lat_m: f64 = caps.get(2)?.as_str().parse().ok()?;
    let lat_s: f64 = caps.get(3)?.as_str().parse().ok()?;
    let lat_hemi = caps.get(4)?.as_str();
    let lng_d: f64 = caps.get(5)?.as_str().parse().ok()?;
    let lng_m: f64 = caps.get(6)?.as_str().parse().ok()?;
    let lng_s: f64 = caps.get(7)?.as_str().parse().ok()?;
    let lng_hemi = caps.get(8)?.as_str();

    let mut lat = lat_d + lat_m / 60.0 + lat_s / 3600.0;
    if lat_hemi.eq_ignore_ascii_case("S") {
        lat = -lat;
    }
    let mut lng = lng_d + lng_m / 60.0 + lng_s / 3600.0;
    if lng_hemi.eq_ignore_ascii_case("W") {
        lng = -lng;
    }
    if is_valid_coord(lat, lng) {
        Some((lat, lng))
    } else {
        None
    }
}

/// Extracts the last non-empty destination path segment from a `/maps/dir/<origin>/<dest>/@...` URL.
fn extract_dir_destination_segment(url_str: &str) -> Option<String> {
    let caps = dir_path_regex().captures(url_str)?;
    let tail = caps.get(1)?.as_str();
    let mut last_seg: Option<&str> = None;
    for seg in tail.split('/') {
        let s = seg.trim();
        if s.is_empty() {
            continue;
        }
        if s.starts_with('@') || s.starts_with("data=") || s.starts_with("am=") {
            break;
        }
        last_seg = Some(s);
    }
    let raw = last_seg?;
    let clean = percent_decode_basic(raw).replace('+', " ");
    let normalized = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn clean_dir_place_name(raw: &str) -> String {
    let no_zip = trailing_postal_regex().replace(raw.trim(), "").trim().to_string();
    // Keep concise readable title if comma-separated (e.g. "Roti Chaofa, 44 Chao Fa Rd, Phuket")
    let mut primary = no_zip
        .split(',')
        .next()
        .map(str::trim)
        .filter(|s| s.chars().count() >= 3)
        .unwrap_or(no_zip.as_str())
        .to_string();
    // Strip trailing Thai subdistrict/district boilerplate for crisp watch display
    for marker in [" ตำบล", " ต.", " แขวง", " อำเภอ", " อ."] {
        if let Some(pos) = primary.find(marker) {
            if primary[..pos].chars().count() >= 3 {
                primary.truncate(pos);
            }
        }
    }
    let trimmed = primary.trim();
    if trimmed.chars().count() <= 44 {
        return trimmed.to_string();
    }
    // Truncate cleanly on a word boundary when > 44 chars
    let cut: String = trimmed.chars().take(44).collect();
    if let Some(last_sp) = cut.rfind(' ') {
        if last_sp >= 8 {
            return cut[..last_sp].trim().to_string();
        }
    }
    cut
}

pub fn extract_place_name_from_url(url_str: &str) -> Option<String> {
    if let Some(caps) = place_name_regex().captures(url_str) {
        let raw = caps.get(1)?.as_str();
        let clean = percent_decode_basic(raw).replace('+', " ").trim().to_string();
        if !clean.is_empty()
            && !plain_coord_regex().is_match(&clean)
            && !dms_coord_regex().is_match(&clean)
        {
            return Some(clean);
        }
    }
    if let Some(dir_dest) = extract_dir_destination_segment(url_str) {
        if !plain_coord_regex().is_match(&dir_dest) && !dms_coord_regex().is_match(&dir_dest) {
            let concise = clean_dir_place_name(&dir_dest);
            if !concise.is_empty() {
                return Some(concise);
            }
        }
    }
    if let Some(caps) = query_name_regex().captures(url_str) {
        let raw = caps.get(1)?.as_str();
        let clean = percent_decode_basic(raw).replace('+', " ").trim().to_string();
        if !clean.is_empty()
            && !plain_coord_regex().is_match(&clean)
            && !dms_coord_regex().is_match(&clean)
        {
            return Some(clean);
        }
    }
    None
}

fn extract_last_1d2d_waypoint(url_str: &str, decoded: &str) -> Option<(f64, f64)> {
    for candidate in [url_str, decoded] {
        if let Some(caps) = dir_waypoint_1d2d_regex().captures_iter(candidate).last() {
            if let (Ok(lng), Ok(lat)) = (
                caps.get(1).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
                caps.get(2).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
            ) {
                if is_valid_coord(lat, lng) {
                    return Some((lat, lng));
                }
            }
        }
    }
    None
}

pub fn extract_coords_from_url(url_str: &str) -> Option<ParsedLocation> {
    let decoded = percent_decode_basic(url_str);
    let name = extract_place_name_from_url(url_str).unwrap_or_else(|| "Map Pin".to_string());

    // 0. Google Maps Directions links (`/maps/dir/<origin>/<dest>/@viewport/data=...!2m2!1d<LNG>!2d<LAT>`):
    //    Always resolve the FINAL destination, never the origin or the `@` camera midpoint!
    if url_str.to_ascii_lowercase().contains("/maps/dir/") {
        if let Some(dest_seg) = extract_dir_destination_segment(url_str) {
            // 0a. Destination segment itself is raw DMS or decimal coordinates (e.g. /maps/dir/Origin/7.89,98.36/)
            if let Some((lat, lng)) = parse_dms_coords(&dest_seg) {
                return Some(ParsedLocation {
                    name,
                    lat,
                    lng,
                    source: "MAP",
                });
            }
            if let Some(caps) = plain_coord_regex().captures(&dest_seg) {
                if let (Ok(lat), Ok(lng)) = (
                    caps.get(1).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
                    caps.get(2).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
                ) {
                    if is_valid_coord(lat, lng) {
                        return Some(ParsedLocation {
                            name,
                            lat,
                            lng,
                            source: "MAP",
                        });
                    }
                }
            }
        }
        // 0b. Destination waypoint protobuf (`!2m2!1d<LNG>!2d<LAT>`) — take the LAST waypoint (= destination)
        if let Some((lat, lng)) = extract_last_1d2d_waypoint(url_str, &decoded) {
            return Some(ParsedLocation {
                name,
                lat,
                lng,
                source: "MAP",
            });
        }
    }

    // 1. Prefer the last !3d<lat>!4d<lng> pin (exact destination pin, not @ camera center)
    for candidate in [url_str, decoded.as_str()] {
        if let Some(caps) = exact_pin_3d4d_regex().captures_iter(candidate).last() {
            if let (Ok(lat), Ok(lng)) = (
                caps.get(1).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
                caps.get(2).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
            ) {
                if is_valid_coord(lat, lng) {
                    return Some(ParsedLocation {
                        name,
                        lat,
                        lng,
                        source: "MAP",
                    });
                }
            }
        }
    }

    // 1b. Also check `!2m2!1d<lng>!2d<lat>` for non-dir protobuf URLs lacking !3d/!4d
    if let Some((lat, lng)) = extract_last_1d2d_waypoint(url_str, &decoded) {
        return Some(ParsedLocation {
            name,
            lat,
            lng,
            source: "MAP",
        });
    }

    // 2. Check DMS coordinates in /maps/place/7°52'51.0"N+98°22'23.2"E/ before falling back to @ viewport
    if let Some((lat, lng)) = parse_dms_coords(&decoded) {
        return Some(ParsedLocation {
            name,
            lat,
            lng,
            source: "MAP",
        });
    }

    // 3. Query params (?q=lat,lng) then @lat,lng viewport fallback
    for pat in coord_patterns() {
        if let Some(caps) = pat.captures(url_str).or_else(|| pat.captures(&decoded)) {
            let lat: f64 = caps.get(1)?.as_str().parse().ok()?;
            let lng: f64 = caps.get(2)?.as_str().parse().ok()?;
            if is_valid_coord(lat, lng) {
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

fn no_redirect_client() -> Option<&'static Client> {
    static CLIENT: OnceLock<Option<Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(std::time::Duration::from_secs(8))
                .connect_timeout(std::time::Duration::from_secs(4))
                .pool_idle_timeout(std::time::Duration::from_secs(30))
                .build()
                .ok()
        })
        .as_ref()
}

pub fn extract_coords_from_text(text: &str) -> Option<ParsedLocation> {
    if let Some((lat, lng)) = parse_dms_coords(text) {
        let leftover = dms_coord_regex()
            .replace(text, " ")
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
        return Some(ParsedLocation {
            name,
            lat,
            lng,
            source: "TG",
        });
    }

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
    // 1. Exact !3d<LAT>!4d<LNG> pin first
    if let Some(caps) = exact_pin_3d4d_regex().captures(body) {
        if let (Ok(lat), Ok(lng)) = (
            caps.get(1).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
            caps.get(2).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
        ) {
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
    // 2. Directions waypoint `!2m2!1d<LNG>!2d<LAT>` (last waypoint = destination)
    if let Some(caps) = dir_waypoint_1d2d_regex().captures_iter(body).last() {
        if let (Ok(lng), Ok(lat)) = (
            caps.get(1).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
            caps.get(2).map(|m| m.as_str()).unwrap_or("").parse::<f64>(),
        ) {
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
    // 3. Fallback HTML pin patterns ([null,null,lat,lng], @lat,lng)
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

pub fn extract_ftid_from_url(url_str: &str) -> Option<String> {
    let decoded = percent_decode_basic(url_str);
    for candidate in [url_str, decoded.as_str()] {
        if let Some(caps) = google_ftid_regex().captures_iter(candidate).last() {
            if let Some(m) = caps.get(1) {
                return Some(m.as_str().to_string());
            }
        }
    }
    None
}

/// Resolves a Google Maps FTID (`0x...:0x...`) directly via `/maps/preview/place` deterministic JSON.
async fn resolve_google_ftid(
    client: &Client,
    ftid: &str,
    name_hint: Option<String>,
) -> Option<ParsedLocation> {
    let url = format!(
        "https://www.google.com/maps/preview/place?hl=en&pb=!1m10!1s{}!3m8!1m3!1d10000!2d100.5!3d13.7!3m2!1i1024!2i768!4f13.1",
        ftid
    );
    let resp = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(6))
        .header("User-Agent", "Mozilla/5.0")
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("Accept-Encoding", "identity")
        .header("Cookie", "CONSENT=YES+cb.20210328-17-p0.en+FX+667")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    let caps = preview_json_coord_regex().captures(&body)?;
    let lat: f64 = caps.get(1)?.as_str().parse().ok()?;
    let lng: f64 = caps.get(2)?.as_str().parse().ok()?;
    if !is_valid_coord(lat, lng) {
        return None;
    }
    let name = name_hint
        .map(|h| clean_dir_place_name(&title_case_if_lower(&h)))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Map Pin".to_string());
    Some(ParsedLocation {
        name,
        lat,
        lng,
        source: "MAP",
    })
}

async fn geocode_with_fallback(client: &Client, query: &str) -> Option<ParsedLocation> {
    if let Some(loc) = geocode_nominatim(client, query).await {
        return Some(loc);
    }
    let stripped = trailing_postal_regex().replace(query, "").trim().to_string();
    let cleaned = thai_admin_prefix_regex()
        .replace_all(&stripped, "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if !cleaned.is_empty() && cleaned != query {
        if let Some(loc) = geocode_nominatim(client, &cleaned).await {
            return Some(loc);
        }
    }
    // Try Photon (handles transliterated Thai streets like "Soi Im Chit 3, Phuket" when Nominatim misses)
    if let Some(loc) = geocode_photon(client, if cleaned.is_empty() { query } else { &cleaned }).await {
        return Some(loc);
    }
    if let Some(first_part) = cleaned.split(',').next().map(str::trim) {
        let last_part = cleaned.split(',').last().map(str::trim).unwrap_or("");
        if first_part.len() >= 3 && !last_part.is_empty() && !first_part.eq_ignore_ascii_case(last_part) {
            let compact = format!("{}, {}", first_part, last_part);
            if let Some(loc) = geocode_nominatim(client, &compact).await {
                return Some(loc);
            }
            if let Some(loc) = geocode_photon(client, &compact).await {
                return Some(loc);
            }
        }
        if first_part.len() >= 3 && first_part != query {
            if let Some(loc) = geocode_nominatim(client, first_part).await {
                return Some(loc);
            }
            return geocode_photon(client, first_part).await;
        }
    }
    None
}

fn resolve_relative_url(base: &str, location: &str) -> String {
    if location.starts_with("http://") || location.starts_with("https://") {
        return location.to_string();
    }
    if location.starts_with("//") {
        return format!("https:{}", location);
    }
    if let Some(scheme_end) = base.find("://") {
        let after_scheme = &base[(scheme_end + 3)..];
        let host_end = after_scheme.find('/').unwrap_or(after_scheme.len());
        let origin = &base[..(scheme_end + 3 + host_end)];
        if location.starts_with('/') {
            return format!("{}{}", origin, location);
        }
        return format!("{}/{}", origin, location);
    }
    location.to_string()
}

fn unwrap_consent_continue_url(url_str: &str) -> Option<String> {
    if !url_str.contains("consent.google.") {
        return None;
    }
    let caps = continue_param_regex().captures(url_str)?;
    let raw = caps.get(1)?.as_str();
    let decoded = percent_decode_basic(raw);
    if decoded.starts_with("http://") || decoded.starts_with("https://") {
        Some(decoded)
    } else {
        None
    }
}

async fn resolve_map_url(client: &Client, link: &str) -> Option<ParsedLocation> {
    let mut place_hint = extract_place_name_from_url(link);
    let mut last_ftid = extract_ftid_from_url(link);
    let mut resolved_http_200 = false;

    // Reuse a shared no-redirect Client (avoids rebuilding TLS cert store per message)
    // and walk redirects hop-by-hop so maps.app.goo.gl 302 Location headers are parsed
    // immediately before Google redirects cloud IPs to a consent wall or heavy JS page.
    if let Some(step_client) = no_redirect_client() {
        let mut current = link.to_string();
        for _ in 0..6 {
            if let Some(unwrapped) = unwrap_consent_continue_url(&current) {
                current = unwrapped;
            }
            if place_hint.is_none() {
                place_hint = extract_place_name_from_url(&current);
            }
            if let Some(ftid) = extract_ftid_from_url(&current) {
                last_ftid = Some(ftid);
            }

            if let Some(mut loc) = extract_coords_from_url(&current) {
                if loc.name == "Map Pin" {
                    if let Some(hint) = place_hint.or_else(|| extract_place_name_from_url(&current)) {
                        loc.name = clean_dir_place_name(&title_case_if_lower(&hint));
                    }
                }
                return Some(loc);
            }

            // Modern mobile share links (`?g_st=ac`, `?g_st=ic`) redirect to `/maps/place/<name>/data=!4m2!3m1!1s<FTID>`
            // with no coords in the URL: resolve the FTID directly via Google's preview/place JSON!
            if let Some(ref ftid) = last_ftid {
                if let Some(loc) = resolve_google_ftid(client, ftid, place_hint.clone()).await {
                    return Some(loc);
                }
            }

            let resp = match step_client
                .get(&current)
                .header("User-Agent", "Mozilla/5.0")
                .header("Accept-Language", "en-US,en;q=0.9")
                .header("Cookie", "CONSENT=YES+cb.20210328-17-p0.en+FX+667")
                .send()
                .await
            {
                Ok(r) => r,
                Err(_) => break,
            };

            if resp.status().is_redirection() {
                if let Some(loc_hdr) = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                {
                    let next_url = resolve_relative_url(&current, loc_hdr.trim());
                    current = unwrap_consent_continue_url(&next_url).unwrap_or(next_url);
                    continue;
                }
                break;
            }

            resolved_http_200 = true;
            if let Ok(body) = resp.text().await {
                if let Some(loc) = extract_pin_coords_from_html(&body, place_hint.clone()) {
                    return Some(loc);
                }
                if let Some(ftid) = extract_ftid_from_url(&body) {
                    if let Some(loc) = resolve_google_ftid(client, &ftid, place_hint.clone()).await {
                        return Some(loc);
                    }
                }
            }
            break;
        }
    }

    // Final fallback: only re-fetch if step_client didn't already receive an HTTP 200 response
    if !resolved_http_200 {
        if let Ok(r) = client
            .get(link)
            .header("User-Agent", "Mozilla/5.0")
            .header("Accept-Language", "en-US,en;q=0.9")
            .header("Cookie", "CONSENT=YES+cb.20210328-17-p0.en+FX+667")
            .send()
            .await
        {
            let final_url = r.url().to_string();
            let effective_url = unwrap_consent_continue_url(&final_url).unwrap_or(final_url);
            if place_hint.is_none() {
                place_hint = extract_place_name_from_url(&effective_url);
            }
            if let Some(mut loc) = extract_coords_from_url(&effective_url) {
                if loc.name == "Map Pin" {
                    if let Some(hint) = place_hint.clone() {
                        loc.name = clean_dir_place_name(&title_case_if_lower(&hint));
                    }
                }
                return Some(loc);
            }
            if let Some(ftid) = extract_ftid_from_url(&effective_url) {
                if let Some(loc) = resolve_google_ftid(client, &ftid, place_hint.clone()).await {
                    return Some(loc);
                }
            }
            if let Ok(body) = r.text().await {
                if let Some(loc) = extract_pin_coords_from_html(&body, place_hint.clone()) {
                    return Some(loc);
                }
            }
        }
    }

    if let Some(hint) = place_hint {
        if let Some(mut loc) = geocode_with_fallback(client, &hint).await {
            loc.name = clean_dir_place_name(&title_case_if_lower(&hint));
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

#[derive(Deserialize)]
struct PhotonResponse {
    features: Vec<PhotonFeature>,
}

#[derive(Deserialize)]
struct PhotonFeature {
    geometry: PhotonGeometry,
    properties: Option<PhotonProperties>,
}

#[derive(Deserialize)]
struct PhotonGeometry {
    coordinates: Vec<f64>,
}

#[derive(Deserialize)]
struct PhotonProperties {
    name: Option<String>,
    street: Option<String>,
}

async fn geocode_photon(client: &Client, query: &str) -> Option<ParsedLocation> {
    let resp = client
        .get("https://photon.komoot.io/api/")
        .query(&[("q", query), ("limit", "1")])
        .timeout(std::time::Duration::from_secs(4))
        .header("User-Agent", "AmazfitTGNavRust/1.0 (personal-watch-nav)")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let parsed: PhotonResponse = resp.json().await.ok()?;
    let feat = parsed.features.into_iter().next()?;
    if feat.geometry.coordinates.len() < 2 {
        return None;
    }
    let lng = feat.geometry.coordinates[0];
    let lat = feat.geometry.coordinates[1];
    if !is_valid_coord(lat, lng) {
        return None;
    }
    let name = feat
        .properties
        .and_then(|p| p.name.or(p.street))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| query.to_string());
    Some(ParsedLocation {
        name,
        lat,
        lng,
        source: "SEARCH",
    })
}

async fn geocode_nominatim(client: &Client, query: &str) -> Option<ParsedLocation> {
    let resp = client
        .get("https://nominatim.openstreetmap.org/search")
        .query(&[("format", "json"), ("limit", "1"), ("q", query)])
        .timeout(std::time::Duration::from_secs(5))
        .header("User-Agent", "AmazfitTGNavRust/1.0 (personal-watch-nav)")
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
        let raw_link = m.as_str();
        let link = raw_link.trim_end_matches(&[',', '.', ')', ']', ';', '"', '\''][..]);
        let mut parsed = extract_coords_from_url(link);
        if parsed.is_none()
            && (link.contains("google.com/maps")
                || (link.contains(".google.") && link.contains("/maps"))
                || link.contains("maps.google.")
                || link.contains("maps.app.goo.gl")
                || link.contains("goo.gl/maps")
                || link.contains("g.co/kgs")
                || link.contains("maps.apple.com"))
        {
            parsed = resolve_map_url(client, link).await;
        }
        if let Some(mut loc) = parsed {
            let label = trimmed.replace(raw_link, "").trim().to_string();
            if !label.is_empty() {
                loc.name = label;
            } else if loc.name == "Map Pin"
                || plain_coord_regex().is_match(&loc.name)
                || dms_coord_regex().is_match(&loc.name)
            {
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
        return geocode_with_fallback(client, query).await;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_3d4d_pin_over_viewport_center() {
        let url = "https://www.google.co.th/maps/place/Central+Phuket/@7.8900,98.3600,15z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d7.89081!4d98.36624";
        let loc = extract_coords_from_url(url).unwrap();
        assert!((loc.lat - 7.89081).abs() < 1e-5);
        assert!((loc.lng - 98.36624).abs() < 1e-5);
        assert_eq!(loc.name, "Central Phuket");
    }

    #[test]
    fn extracts_dms_from_text() {
        let loc = extract_coords_from_text(r#"7°52'51.0"N 98°22'23.2"E Home"#).unwrap();
        assert!((loc.lat - 7.880833).abs() < 1e-4);
        assert!((loc.lng - 98.373111).abs() < 1e-4);
        assert_eq!(loc.name, "Home");
    }

    #[test]
    fn extracts_dir_destination_1d2d_over_viewport_midpoint() {
        // Exact redirected URL from https://maps.app.goo.gl/fhSP3QYzETPyG4JE8
        let url = "https://www.google.com/maps/dir/7.8765833,98.38391/%E0%B9%82%E0%B8%A3%E0%B8%95%E0%B8%B5%E0%B9%80%E0%B8%88%E0%B9%89%E0%B8%B2%E0%B8%9F%E0%B9%89%E0%B8%B2+44+%E0%B8%96.+%E0%B9%80%E0%B8%88%E0%B9%89%E0%B8%B2%E0%B8%9F%E0%B9%89%E0%B8%B2%E0%B8%95%E0%B8%B0%E0%B8%A7%E0%B8%B1%E0%B8%99%E0%B8%AD%E0%B8%AD%E0%B8%81+%E0%B8%95%E0%B8%B3%E0%B8%9A%E0%B8%A5%E0%B8%95%E0%B8%A5%E0%B8%B2%E0%B8%94%E0%B9%80%E0%B8%AB%E0%B8%99%E0%B8%B7%E0%B8%AD+%E0%B8%AD%E0%B8%B3%E0%B9%80%E0%B8%A0%E0%B8%AD%E0%B9%80%E0%B8%A1%E0%B8%B7%E0%B8%AD%E0%B8%87%E0%B8%A0%E0%B8%B9%E0%B9%80%E0%B8%81%E0%B9%87%E0%B8%95+%E0%B8%A0%E0%B8%B9%E0%B9%80%E0%B8%81%E0%B9%87%E0%B8%95+83000/@7.8772919,98.3808989,448m/data=!3m2!1e3!4b1!4m9!4m8!1m1!4e1!1m5!1m1!1s0x305031e3d3af910b:0x36c3bb13102ad211!2m2!1d98.3805347!2d7.8782199?entry=tts";
        let loc = extract_coords_from_url(url).unwrap();
        assert!((loc.lat - 7.8782199).abs() < 1e-6);
        assert!((loc.lng - 98.3805347).abs() < 1e-6);
        assert!(loc.name.starts_with("โรตีเจ้าฟ้า"));
    }

    #[test]
    fn extracts_dir_raw_coord_destination_over_origin_waypoint() {
        let url = "https://www.google.com/maps/dir/Origin+Shop/7.89081,98.36624/@7.8800,98.3700,15z/data=!4m8!4m7!1m5!1m1!1s0x0:0x1!2m2!1d98.3800!2d7.8700!1m0";
        let loc = extract_coords_from_url(url).unwrap();
        assert!((loc.lat - 7.89081).abs() < 1e-5);
        assert!((loc.lng - 98.36624).abs() < 1e-5);
    }

    #[test]
    fn extracts_dir_last_waypoint_in_multi_stop_route() {
        let url = "https://www.google.com/maps/dir/Start+A/Central+Phuket/@7.88,98.37,14z/data=!4m14!4m13!1m5!1m1!1s0x0:0x1!2m2!1d98.38391!2d7.87658!1m5!1m1!1s0x0:0x2!2m2!1d98.36624!2d7.89081!3e0";
        let loc = extract_coords_from_url(url).unwrap();
        assert!((loc.lat - 7.89081).abs() < 1e-5);
        assert!((loc.lng - 98.36624).abs() < 1e-5);
        assert_eq!(loc.name, "Central Phuket");
    }

    #[test]
    fn extracts_ftid_and_clean_name_from_mobile_g_st_link() {
        // Exact redirected URL from https://maps.app.goo.gl/bKQVhJBYsZwZAHG79?g_st=ac
        let url = "https://www.google.com/maps/place/Soi+Im+Chit+3,+Tambon+Talat+Nuea,+Amphoe+Mueang+Phuket,+Chang+Wat+Phuket+83000/data=!4m2!3m1!1s0x305031e25b168063:0x1872b19ed85a17b9!18m1!1e1?utm_source=mstt_1&g_st=ac";
        assert_eq!(
            extract_ftid_from_url(url).as_deref(),
            Some("0x305031e25b168063:0x1872b19ed85a17b9")
        );
        let hint = extract_place_name_from_url(url).unwrap();
        assert_eq!(clean_dir_place_name(&hint), "Soi Im Chit 3");
    }
}
