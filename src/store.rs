//! Thread-safe book store, metadata schema, search index, and reading analytics.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;
use std::time::{SystemTime, UNIX_EPOCH};

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BookFormat {
    Pdf,
    Pptx,
    Demo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bookmark {
    pub title: String,
    pub page: usize, // 1-indexed
    pub level: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageInfo {
    pub number: usize, // 1-indexed
    pub width: f64,
    pub height: f64,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookMeta {
    pub id: String,
    pub title: String,
    pub filename: String,
    pub format: BookFormat,
    pub page_count: usize,
    pub aspect_ratio: f64, // width / height
    pub file_size: usize,
    pub created_at: u64,
    pub pages: Vec<PageInfo>,
    pub bookmarks: Vec<Bookmark>,
    pub has_server_svg: bool,
    pub author: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub page: usize,
    pub snippet: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BookAnalytics {
    pub total_views: u64,
    pub page_time_seconds: HashMap<usize, u64>,
    pub last_viewed_at: u64,
}

#[derive(Debug, Clone)]
pub struct MediaAsset {
    pub content_type: String,
    pub data: Vec<u8>,
}

pub struct BookEntry {
    pub meta: BookMeta,
    pub file_path: Option<PathBuf>,
    pub page_texts: Vec<String>,
    pub svg_pages: Vec<String>,
    pub media: HashMap<String, MediaAsset>,
    pub analytics: BookAnalytics,
}

pub struct BookStore {
    pub data_dir: PathBuf,
    entries: RwLock<HashMap<String, BookEntry>>,
    order: RwLock<Vec<String>>,
}

impl BookStore {
    pub fn new(data_dir: PathBuf) -> Self {
        let uploads = data_dir.join("uploads");
        let _ = fs::create_dir_all(&uploads);
        Self {
            data_dir,
            entries: RwLock::new(HashMap::new()),
            order: RwLock::new(Vec::new()),
        }
    }

    pub fn generate_id() -> String {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
        format!("{:x}-{:x}", ts, seq)
    }

    pub fn now_secs() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
    }

    pub fn insert(&self, entry: BookEntry) {
        let id = entry.meta.id.clone();
        if let Ok(mut map) = self.entries.write() {
            map.insert(id.clone(), entry);
        }
        if let Ok(mut ord) = self.order.write() {
            ord.retain(|x| x != &id);
            ord.insert(0, id);
        }
        self.save_index();
    }

    pub fn list_meta(&self) -> Vec<BookMeta> {
        let map = match self.entries.read() {
            Ok(m) => m,
            Err(_) => return vec![],
        };
        let ord = match self.order.read() {
            Ok(o) => o,
            Err(_) => return vec![],
        };
        ord.iter().filter_map(|id| map.get(id).map(|e| e.meta.clone())).collect()
    }

    pub fn get_meta(&self, id: &str) -> Option<BookMeta> {
        self.entries.read().ok()?.get(id).map(|e| e.meta.clone())
    }

    pub fn get_file_path(&self, id: &str) -> Option<(PathBuf, String, BookFormat)> {
        let map = self.entries.read().ok()?;
        let e = map.get(id)?;
        let path = e.file_path.clone()?;
        Some((path, e.meta.filename.clone(), e.meta.format.clone()))
    }

    pub fn get_svg_page(&self, id: &str, page_1idx: usize) -> Option<String> {
        let map = self.entries.read().ok()?;
        let e = map.get(id)?;
        e.svg_pages.get(page_1idx.checked_sub(1)?).cloned()
    }

    pub fn get_media(&self, id: &str, name: &str) -> Option<MediaAsset> {
        let map = self.entries.read().ok()?;
        let e = map.get(id)?;
        e.media.get(name).cloned()
    }

    pub fn search(&self, id: &str, query: &str) -> Vec<SearchHit> {
        let q = query
            .trim()
            .chars()
            .take(200)
            .collect::<String>()
            .to_lowercase();
        if q.is_empty() {
            return vec![];
        }
        let map = match self.entries.read() {
            Ok(m) => m,
            Err(_) => return vec![],
        };
        let entry = match map.get(id) {
            Some(e) => e,
            None => return vec![],
        };
        let mut hits = Vec::new();
        for (i, text) in entry.page_texts.iter().enumerate() {
            let lower = text.to_lowercase();
            let count = lower.matches(&q).count();
            if count > 0 {
                let snippet = build_snippet(text, &q);
                hits.push(SearchHit {
                    page: i + 1,
                    snippet,
                    count,
                });
                if hits.len() >= 100 {
                    break;
                }
            }
        }
        hits
    }

    pub fn record_view(&self, id: &str) -> Option<BookAnalytics> {
        let mut map = self.entries.write().ok()?;
        let entry = map.get_mut(id)?;
        entry.analytics.total_views = entry.analytics.total_views.saturating_add(1);
        entry.analytics.last_viewed_at = Self::now_secs();
        Some(entry.analytics.clone())
    }

    pub fn record_page_time(&self, id: &str, pages: &[usize], seconds: u64) -> Option<BookAnalytics> {
        let clamped = seconds.min(3600);
        let mut map = self.entries.write().ok()?;
        let entry = map.get_mut(id)?;
        for &p in pages {
            if p >= 1 && p <= entry.meta.page_count {
                let slot = entry.analytics.page_time_seconds.entry(p).or_insert(0);
                *slot = slot.saturating_add(clamped);
            }
        }
        entry.analytics.last_viewed_at = Self::now_secs();
        Some(entry.analytics.clone())
    }

    pub fn get_analytics(&self, id: &str) -> Option<BookAnalytics> {
        self.entries.read().ok()?.get(id).map(|e| e.analytics.clone())
    }

    pub fn delete(&self, id: &str) -> bool {
        let removed = {
            let mut map = match self.entries.write() {
                Ok(m) => m,
                Err(_) => return false,
            };
            map.remove(id)
        };
        if let Some(entry) = removed {
            if entry.meta.format == BookFormat::Demo {
                // Re-insert demo book so library always has an example? Allow delete only non-demo.
                if let Ok(mut map) = self.entries.write() {
                    map.insert(id.to_string(), entry);
                }
                return false;
            }
            if let Some(path) = entry.file_path {
                let _ = fs::remove_file(path);
            }
            if let Ok(mut ord) = self.order.write() {
                ord.retain(|x| x != id);
            }
            self.save_index();
            true
        } else {
            false
        }
    }

    pub fn upload_path_for(&self, id: &str, ext: &str) -> PathBuf {
        self.data_dir.join("uploads").join(format!("{id}.{ext}"))
    }

    pub fn load_persisted(&self) {
        let index_path = self.data_dir.join("library.json");
        let raw = match fs::read_to_string(&index_path) {
            Ok(s) => s,
            Err(_) => return,
        };
        let records: Vec<PersistedRecord> = match serde_json::from_str(&raw) {
            Ok(r) => r,
            Err(_) => return,
        };
        let uploads_root = fs::canonicalize(self.data_dir.join("uploads")).ok();
        for rec in records.into_iter().rev() {
            let path = Path::new(&rec.file_path);
            let Ok(canon) = fs::canonicalize(path) else {
                continue;
            };
            if let Some(ref root) = uploads_root {
                if !canon.starts_with(root) {
                    continue;
                }
            } else {
                continue;
            }
            let bytes = match fs::read(&canon) {
                Ok(b) => b,
                Err(_) => continue,
            };
            let built = match rec.format {
                BookFormat::Pdf => crate::pdf::parse_pdf(
                    &bytes,
                    rec.id.clone(),
                    rec.filename.clone(),
                    canon,
                ),
                BookFormat::Pptx => crate::pptx::parse_pptx(
                    &bytes,
                    rec.id.clone(),
                    rec.filename.clone(),
                    canon,
                ),
                BookFormat::Demo => continue,
            };
            if let Ok(mut entry) = built {
                entry.meta.created_at = rec.created_at;
                self.insert_no_save(entry);
            }
        }
    }

    fn insert_no_save(&self, entry: BookEntry) {
        let id = entry.meta.id.clone();
        if let Ok(mut map) = self.entries.write() {
            map.insert(id.clone(), entry);
        }
        if let Ok(mut ord) = self.order.write() {
            ord.retain(|x| x != &id);
            ord.insert(0, id);
        }
    }

    fn save_index(&self) {
        let records: Vec<PersistedRecord> = {
            let map = match self.entries.read() {
                Ok(m) => m,
                Err(_) => return,
            };
            let ord = match self.order.read() {
                Ok(o) => o,
                Err(_) => return,
            };
            ord.iter()
                .filter_map(|id| map.get(id))
                .filter_map(|e| {
                    let fp = e.file_path.as_ref()?;
                    if e.meta.format == BookFormat::Demo {
                        return None;
                    }
                    Some(PersistedRecord {
                        id: e.meta.id.clone(),
                        filename: e.meta.filename.clone(),
                        format: e.meta.format.clone(),
                        file_path: fp.to_string_lossy().into_owned(),
                        created_at: e.meta.created_at,
                    })
                })
                .collect()
        };
        if let Ok(json) = serde_json::to_string_pretty(&records) {
            let idx_path = self.data_dir.join("library.json");
            let tmp_path = self.data_dir.join("library.json.tmp");
            if fs::write(&tmp_path, json).is_ok() {
                let _ = fs::rename(&tmp_path, &idx_path);
            }
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedRecord {
    id: String,
    filename: String,
    format: BookFormat,
    file_path: String,
    created_at: u64,
}

fn build_snippet(text: &str, query_lower: &str) -> String {
    let lower = text.to_lowercase();
    let idx = lower.find(query_lower).unwrap_or(0).min(text.len());
    // Find safe char boundaries around match (safe under Unicode case expansion)
    let mut start = idx.saturating_sub(42);
    while start > 0 && !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = idx.saturating_add(query_lower.len()).saturating_add(68).min(text.len());
    while end < text.len() && !text.is_char_boundary(end) {
        end += 1;
    }
    let mut s = text[start..end].replace(['\n', '\r', '\t'], " ");
    while s.contains("  ") {
        s = s.replace("  ", " ");
    }
    if start > 0 {
        s = format!("…{}", s.trim_start());
    }
    if end < text.len() {
        s = format!("{}…", s.trim_end());
    }
    s
}

pub fn sanitize_title(filename: &str) -> String {
    let base = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled Flipbook");
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if c == '_' || c == '-' { ' ' } else { c })
        .take(120)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Untitled Flipbook".to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_title_strips_control_and_caps_len() {
        let raw = format!("my_file-name\r\n{}.pdf", "a".repeat(200));
        let clean = sanitize_title(&raw);
        assert!(!clean.contains('\r') && !clean.contains('\n'));
        assert!(clean.chars().count() <= 120);
        assert!(clean.starts_with("my file name"));
    }

    #[test]
    fn build_snippet_handles_unicode_case_expansion() {
        let text = format!("{} target word", "İ".repeat(60));
        let snip = build_snippet(&text, "target");
        assert!(!snip.is_empty());
    }
}
