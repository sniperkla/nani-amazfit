use lru::LruCache;
use reqwest::Client;
use serde::Serialize;
use std::num::NonZeroUsize;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize)]
pub struct VoiceCue {
    /// Stable dedupe key so the watch plays each milestone once
    pub key: String,
    /// Spoken text in Thai or English depending on user setting
    pub text: String,
    /// Language code ("th" or "en")
    pub lang: String,
    /// Bundled watch asset filename (e.g. "th_100_left.mp3") for 0ms offline playback
    pub clip: Option<String>,
    /// True when dynamic road-name streaming is preferred over the short bundled clip
    pub prefer_stream: bool,
}

pub struct VoiceEngine {
    cache: Mutex<LruCache<String, Vec<u8>>>,
}

impl VoiceEngine {
    pub fn new(capacity: usize) -> Self {
        let cap = NonZeroUsize::new(capacity.max(32)).unwrap();
        Self {
            cache: Mutex::new(LruCache::new(cap)),
        }
    }

    pub async fn synthesize_mp3(
        &self,
        client: &Client,
        text: &str,
        lang: &str,
    ) -> Result<Vec<u8>, String> {
        let clean: String = text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(180)
            .collect();
        if clean.is_empty() {
            return Err("Empty text".to_string());
        }
        let lang_code = normalize_lang(lang);
        let cache_key = format!("{}:{}", lang_code, clean);

        if let Ok(mut guard) = self.cache.lock() {
            if let Some(hit) = guard.get(&cache_key) {
                return Ok(hit.clone());
            }
        }

        let resp = client
            .get("https://translate.google.com/translate_tts")
            .timeout(std::time::Duration::from_secs(5))
            .header(
                "User-Agent",
                "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36",
            )
            .query(&[
                ("ie", "UTF-8"),
                ("tl", lang_code),
                ("client", "tw-ob"),
                ("q", clean.as_str()),
            ])
            .send()
            .await
            .map_err(|e| format!("TTS request failed: {}", e))?;

        if !resp.status().is_success() {
            return Err(format!("TTS HTTP {}", resp.status()));
        }

        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("TTS body error: {}", e))?
            .to_vec();

        if bytes.len() < 128 {
            return Err("TTS returned empty audio".to_string());
        }

        if let Ok(mut guard) = self.cache.lock() {
            guard.put(cache_key, bytes.clone());
        }

        Ok(bytes)
    }
}

pub fn normalize_lang(lang: &str) -> &'static str {
    let l = lang.trim().to_lowercase();
    if l.starts_with("en") {
        "en"
    } else {
        "th"
    }
}

fn bundled_turn_clip(lang: &str, m_type: &str, m_mod: &str, is_100m: bool) -> Option<String> {
    let t = m_type.to_lowercase();
    let m = m_mod.to_lowercase();

    if t == "arrive" {
        return Some(format!("{}_arrived.mp3", lang));
    }
    if t == "roundabout" || t == "rotary" {
        return Some(format!("{}_roundabout.mp3", lang));
    }
    if m.contains("uturn") {
        return Some(if is_100m {
            format!("{}_100_uturn.mp3", lang)
        } else {
            format!("{}_uturn.mp3", lang)
        });
    }
    if m.contains("left") {
        return Some(if is_100m {
            format!("{}_100_left.mp3", lang)
        } else {
            format!("{}_left.mp3", lang)
        });
    }
    if m.contains("right") {
        return Some(if is_100m {
            format!("{}_100_right.mp3", lang)
        } else {
            format!("{}_right.mp3", lang)
        });
    }
    Some(format!("{}_straight.mp3", lang))
}

fn format_thai_road(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("Direct line") {
        return String::new();
    }
    let lower = s.to_lowercase();
    if s.starts_with("ถนน")
        || s.starts_with("ซอย")
        || s.starts_with("ทาง")
        || s.starts_with("สะพาน")
        || s.starts_with("แยก")
        || s.starts_with("วงเวียน")
        || lower.starts_with("soi ")
        || lower.starts_with("thanon ")
        || lower.starts_with("route ")
        || lower.starts_with("highway ")
        || lower.ends_with(" rd")
        || lower.ends_with(" road")
        || lower.ends_with(" st")
        || lower.ends_with(" hwy")
    {
        s.to_string()
    } else {
        format!("ถนน {}", s)
    }
}

fn format_en_road(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("Direct line") {
        return String::new();
    }
    s.to_string()
}

fn thai_maneuver_action(m_type: &str, m_mod: &str) -> &'static str {
    let t = m_type.to_lowercase();
    let m = m_mod.to_lowercase();

    if t == "arrive" {
        return "ถึงจุดหมาย";
    }
    if t == "depart" {
        return "ออกเดินทาง";
    }
    if t == "roundabout" || t == "rotary" {
        return "เข้าวงเวียน";
    }
    if t == "merge" {
        return "เบี่ยงเข้าเลน";
    }
    if t == "off ramp" {
        return "ใช้ทางออก";
    }
    if t == "on ramp" {
        return "ขึ้นทางลาด";
    }

    if m.contains("uturn") {
        "กลับรถ"
    } else if m.contains("sharp left") {
        "เลี้ยวซ้ายหักศอก"
    } else if m.contains("slight left") {
        "เบี่ยงซ้าย"
    } else if m.contains("left") {
        "เลี้ยวซ้าย"
    } else if m.contains("sharp right") {
        "เลี้ยวขวาหักศอก"
    } else if m.contains("slight right") {
        "เบี่ยงขวา"
    } else if m.contains("right") {
        "เลี้ยวขวา"
    } else {
        "ตรงไป"
    }
}

fn en_maneuver_action(m_type: &str, m_mod: &str) -> &'static str {
    let t = m_type.to_lowercase();
    let m = m_mod.to_lowercase();

    if t == "arrive" {
        return "arrive at your destination";
    }
    if t == "depart" {
        return "head out";
    }
    if t == "roundabout" || t == "rotary" {
        return "enter the roundabout";
    }
    if t == "merge" {
        return "merge";
    }
    if t == "off ramp" {
        return "take the exit";
    }
    if t == "on ramp" {
        return "take the ramp";
    }

    if m.contains("uturn") {
        "make a U-turn"
    } else if m.contains("sharp left") {
        "make a sharp left"
    } else if m.contains("slight left") {
        "keep left"
    } else if m.contains("left") {
        "turn left"
    } else if m.contains("sharp right") {
        "make a sharp right"
    } else if m.contains("slight right") {
        "keep right"
    } else if m.contains("right") {
        "turn right"
    } else {
        "continue straight"
    }
}

pub fn build_current_voice_phrase(
    lang: &str,
    arrived: bool,
    dest_name: &str,
    step_type: Option<&str>,
    step_mod: Option<&str>,
    step_name: Option<&str>,
    distance_m: i64,
) -> String {
    let lang = normalize_lang(lang);
    let t = step_type.unwrap_or("");
    let m = step_mod.unwrap_or("");
    let raw_name = step_name.unwrap_or("");

    if lang == "en" {
        if arrived {
            return "You have arrived at your destination".to_string();
        }
        let road = format_en_road(raw_name);
        if t == "depart" || (t.is_empty() && m.is_empty()) {
            return if !road.is_empty() {
                format!("Head toward {}", road)
            } else if !dest_name.trim().is_empty() {
                format!("Head toward {}", dest_name.trim())
            } else {
                "Continue along the route".to_string()
            };
        }
        let action = en_maneuver_action(t, m);
        if distance_m <= 35 {
            return format!("{} now", capitalize_first(action));
        }
        let dist_phrase = if distance_m < 950 {
            let rounded = (((distance_m + 25) / 50) * 50).max(50);
            format!("In {} meters, ", rounded)
        } else {
            let km = (distance_m as f64 / 100.0).round() / 10.0;
            if (km - km.round()).abs() < 0.05 {
                let k = km.round() as i64;
                if k == 1 {
                    "In 1 kilometer, ".to_string()
                } else {
                    format!("In {} kilometers, ", k)
                }
            } else {
                format!("In {:.1} kilometers, ", km)
            }
        };
        if action == "continue straight" && !road.is_empty() {
            format!("{}head toward {}", dist_phrase, road)
        } else if !road.is_empty() && distance_m > 120 {
            format!("{}{} onto {}", dist_phrase, action, road)
        } else {
            format!("{}{}", dist_phrase, action)
        }
    } else {
        if arrived {
            return "ถึงจุดหมายแล้ว".to_string();
        }
        let road = format_thai_road(raw_name);
        if t == "depart" || (t.is_empty() && m.is_empty()) {
            return if !road.is_empty() {
                format!("มุ่งหน้าไปยัง {}", road)
            } else if !dest_name.trim().is_empty() {
                format!("มุ่งหน้าไปยัง {}", dest_name.trim())
            } else {
                "ตรงไปตามเส้นทาง".to_string()
            };
        }
        let action = thai_maneuver_action(t, m);
        if distance_m <= 35 {
            return format!("{}ตอนนี้", action);
        }
        let dist_phrase = if distance_m < 950 {
            let rounded = (((distance_m + 25) / 50) * 50).max(50);
            format!("อีก {} เมตร ", rounded)
        } else {
            let km = (distance_m as f64 / 100.0).round() / 10.0;
            if (km - km.round()).abs() < 0.05 {
                format!("อีก {} กิโลเมตร ", km.round() as i64)
            } else {
                format!("อีก {:.1} กิโลเมตร ", km)
            }
        };
        if action == "ตรงไป" && !road.is_empty() {
            format!("{}มุ่งหน้าไปยัง {}", dist_phrase, road)
        } else if !road.is_empty() && distance_m > 120 {
            format!("{}{} เข้าสู่ {}", dist_phrase, action, road)
        } else {
            format!("{}{}", dist_phrase, action)
        }
    }
}

fn capitalize_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        None => String::new(),
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

/// Hybrid voice cue:
/// - Urgent alerts (arrived, reroute, now, 100m): prefer_stream = false -> 0ms bundled watch MP3!
/// - Advance road-name alerts (300m, 500m, 1km, start): prefer_stream = true -> full road-name MP3 with bundled fallback!
#[allow(clippy::too_many_arguments)]
pub fn build_auto_voice_cue(
    lang: &str,
    arrived: bool,
    rerouted: bool,
    is_initial_route: bool,
    dest_name: &str,
    step_type: Option<&str>,
    step_mod: Option<&str>,
    step_name: Option<&str>,
    distance_m: i64,
) -> Option<VoiceCue> {
    let lang = normalize_lang(lang);
    let t = step_type.unwrap_or("");
    let m = step_mod.unwrap_or("");
    let raw_name = step_name.unwrap_or("");

    if arrived {
        let text = if lang == "en" {
            "You have arrived at your destination"
        } else {
            "ถึงจุดหมายแล้ว"
        };
        return Some(VoiceCue {
            key: format!("{}_arrived", lang),
            text: text.to_string(),
            lang: lang.to_string(),
            clip: Some(format!("{}_arrived.mp3", lang)),
            prefer_stream: false,
        });
    }

    if rerouted {
        if is_initial_route {
            let text = if lang == "en" {
                let road = format_en_road(raw_name);
                if !road.is_empty() {
                    format!("Head toward {}", road)
                } else if !dest_name.trim().is_empty() {
                    format!("Starting navigation to {}", dest_name.trim())
                } else {
                    "Starting navigation".to_string()
                }
            } else {
                let road = format_thai_road(raw_name);
                if !road.is_empty() {
                    format!("มุ่งหน้าไปยัง {}", road)
                } else if !dest_name.trim().is_empty() {
                    format!("เริ่มนำทางไปยัง {}", dest_name.trim())
                } else {
                    "เริ่มนำทาง".to_string()
                }
            };
            return Some(VoiceCue {
                key: format!("{}_start_{}_{}", lang, dest_name, raw_name),
                text,
                lang: lang.to_string(),
                clip: Some(format!("{}_straight.mp3", lang)),
                prefer_stream: true,
            });
        } else {
            let text = if lang == "en" {
                "Recalculating route"
            } else {
                "กำลังคำนวณเส้นทางใหม่"
            };
            return Some(VoiceCue {
                key: format!("{}_reroute_{}_{}", lang, t, raw_name),
                text: text.to_string(),
                lang: lang.to_string(),
                clip: Some(format!("{}_reroute.mp3", lang)),
                prefer_stream: false,
            });
        }
    }

    let step_id = format!("{}_{}_{}_{}", lang, t, m, raw_name);

    // Urgent NOW (<= 40m): 0ms bundled clip
    if distance_m <= 40 {
        let text = if lang == "en" {
            let action = en_maneuver_action(t, m);
            if action == "arrive at your destination" {
                "You have arrived at your destination".to_string()
            } else {
                format!("{} now", capitalize_first(action))
            }
        } else {
            let action = thai_maneuver_action(t, m);
            if action == "ถึงจุดหมาย" {
                "ถึงจุดหมายแล้ว".to_string()
            } else {
                format!("{}ตอนนี้", action)
            }
        };
        return Some(VoiceCue {
            key: format!("{}_now", step_id),
            text,
            lang: lang.to_string(),
            clip: bundled_turn_clip(lang, t, m, false),
            prefer_stream: false,
        });
    }

    // Urgent 100m (55..135m): 0ms bundled clip so BLE map transfer never delays it!
    if (55..=135).contains(&distance_m) {
        let text = if lang == "en" {
            format!("In 100 meters, {}", en_maneuver_action(t, m))
        } else {
            format!("อีก 100 เมตร {}", thai_maneuver_action(t, m))
        };
        return Some(VoiceCue {
            key: format!("{}_100", step_id),
            text,
            lang: lang.to_string(),
            clip: bundled_turn_clip(lang, t, m, true),
            prefer_stream: false,
        });
    }

    // Advance 300m / 500m / 1km: stream full road name, fall back to bundled clip if offline
    if (230..=360).contains(&distance_m) {
        let text = if lang == "en" {
            let action = en_maneuver_action(t, m);
            let road = format_en_road(raw_name);
            if action == "continue straight" && !road.is_empty() {
                format!("In 300 meters, head toward {}", road)
            } else if !road.is_empty() {
                format!("In 300 meters, {} onto {}", action, road)
            } else {
                format!("In 300 meters, {}", action)
            }
        } else {
            let action = thai_maneuver_action(t, m);
            let road = format_thai_road(raw_name);
            if action == "ตรงไป" && !road.is_empty() {
                format!("อีก 300 เมตร มุ่งหน้าไปยัง {}", road)
            } else if !road.is_empty() {
                format!("อีก 300 เมตร {} เข้าสู่ {}", action, road)
            } else {
                format!("อีก 300 เมตร {}", action)
            }
        };
        return Some(VoiceCue {
            key: format!("{}_300", step_id),
            text,
            lang: lang.to_string(),
            clip: bundled_turn_clip(lang, t, m, true),
            prefer_stream: true,
        });
    }

    if (430..=570).contains(&distance_m) {
        let text = if lang == "en" {
            let action = en_maneuver_action(t, m);
            let road = format_en_road(raw_name);
            if action == "continue straight" && !road.is_empty() {
                format!("In 500 meters, head toward {}", road)
            } else if !road.is_empty() {
                format!("In 500 meters, {} onto {}", action, road)
            } else {
                format!("In 500 meters, {}", action)
            }
        } else {
            let action = thai_maneuver_action(t, m);
            let road = format_thai_road(raw_name);
            if action == "ตรงไป" && !road.is_empty() {
                format!("อีก 500 เมตร มุ่งหน้าไปยัง {}", road)
            } else if !road.is_empty() {
                format!("อีก 500 เมตร {} เข้าสู่ {}", action, road)
            } else {
                format!("อีก 500 เมตร {}", action)
            }
        };
        return Some(VoiceCue {
            key: format!("{}_500", step_id),
            text,
            lang: lang.to_string(),
            clip: bundled_turn_clip(lang, t, m, true),
            prefer_stream: true,
        });
    }

    if (880..=1120).contains(&distance_m) {
        let text = if lang == "en" {
            let action = en_maneuver_action(t, m);
            let road = format_en_road(raw_name);
            if !road.is_empty() {
                format!("In 1 kilometer, {} onto {}", action, road)
            } else {
                format!("In 1 kilometer, {}", action)
            }
        } else {
            let action = thai_maneuver_action(t, m);
            let road = format_thai_road(raw_name);
            if !road.is_empty() {
                format!("อีก 1 กิโลเมตร {} เข้าสู่ {}", action, road)
            } else {
                format!("อีก 1 กิโลเมตร {}", action)
            }
        };
        return Some(VoiceCue {
            key: format!("{}_1000", step_id),
            text,
            lang: lang.to_string(),
            clip: bundled_turn_clip(lang, t, m, true),
            prefer_stream: true,
        });
    }

    None
}
