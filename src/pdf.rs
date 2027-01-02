//! PDF analyzer: extracts page count, MediaBox/CropBox aspect ratio,
//! metadata (/Info), outline bookmarks (/Outlines), full-text search index (via
//! FlateDecode + Tj/TJ extraction), and offline SVG preview pages.

use crate::store::{sanitize_title, BookAnalytics, BookEntry, BookFormat, BookMeta, BookStore, Bookmark, PageInfo};
use std::collections::HashMap;
use std::path::PathBuf;

pub fn parse_pdf(
    bytes: &[u8],
    id: String,
    filename: String,
    file_path: PathBuf,
) -> Result<BookEntry, String> {
    if bytes.len() < 8 || !bytes.starts_with(b"%PDF") {
        // Still tolerate small leading whitespace
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]);
        if !head.contains("%PDF-") {
            return Err("Invalid PDF file: missing %PDF header".into());
        }
    }

    let raw_latin = latin1_string(bytes);
    let title = extract_info_field(&raw_latin, "/Title").unwrap_or_else(|| sanitize_title(&filename));
    let author = extract_info_field(&raw_latin, "/Author").unwrap_or_else(|| "Unknown".into());

    // Extract page boxes (MediaBox / CropBox)
    let page_boxes = extract_page_boxes(&raw_latin);
    let count_from_pages = extract_pages_count(&raw_latin);
    let page_count = page_boxes
        .len()
        .max(count_from_pages)
        .max(1)
        .min(2000);

    let default_w = page_boxes.first().map(|b| b.0).unwrap_or(595.28);
    let default_h = page_boxes.first().map(|b| b.1).unwrap_or(841.89);
    let aspect_ratio = if default_w.is_finite() && default_h.is_finite() && default_h > 0.0 {
        (default_w / default_h).clamp(0.4, 3.0)
    } else {
        0.707
    };

    // Build page metadata
    let pages: Vec<PageInfo> = (0..page_count)
        .map(|i| {
            let (w, h) = page_boxes.get(i).copied().unwrap_or((default_w, default_h));
            PageInfo {
                number: i + 1,
                width: w,
                height: h,
                label: format!("Page {}", i + 1),
                notes: None,
            }
        })
        .collect();

    // Extract bookmarks from /Outlines dictionaries
    let bookmarks = extract_bookmarks(&raw_latin, page_count);

    // Extract per-stream text for search & offline SVG preview
    let stream_texts = extract_stream_texts(bytes);
    let mut page_texts = vec![String::new(); page_count];
    if !stream_texts.is_empty() {
        for (idx, txt) in stream_texts.into_iter().enumerate() {
            let target = idx.min(page_count - 1);
            if !page_texts[target].is_empty() {
                page_texts[target].push('\n');
            }
            page_texts[target].push_str(&txt);
        }
    }

    // Generate vector SVG fallback pages (used when offline without PDF.js CDN)
    let svg_pages: Vec<String> = (0..page_count)
        .map(|i| render_pdf_fallback_svg(&title, i + 1, page_count, default_w, default_h, &page_texts[i]))
        .collect();

    let meta = BookMeta {
        id,
        title,
        filename,
        format: BookFormat::Pdf,
        page_count,
        aspect_ratio,
        file_size: bytes.len(),
        created_at: BookStore::now_secs(),
        pages,
        bookmarks,
        has_server_svg: true,
        author,
    };

    Ok(BookEntry {
        meta,
        file_path: Some(file_path),
        page_texts,
        svg_pages,
        media: HashMap::new(),
        analytics: BookAnalytics::default(),
    })
}

fn latin1_string(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| b as char).collect()
}

#[inline]
fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn extract_pages_count(s: &str) -> usize {
    let mut best = 0usize;
    let mut search = s;
    while let Some(pos) = search.find("/Type") {
        let rest = &search[pos + 5..];
        let trimmed = rest.trim_start();
        if trimmed.starts_with("/Pages") {
            let window = &trimmed[..floor_char_boundary(trimmed, 320)];
            if let Some(cpos) = window.find("/Count") {
                let num_part = window[cpos + 6..].trim_start();
                let digits: String = num_part.chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(n) = digits.parse::<usize>() {
                    if n > best && n < 10_000 {
                        best = n;
                    }
                }
            }
        }
        search = &search[pos + 5..];
    }
    best
}

fn extract_page_boxes(s: &str) -> Vec<(f64, f64)> {
    let mut boxes = Vec::new();
    let mut search = s;
    while let Some(pos) = search.find("/MediaBox") {
        let after = search[pos + 9..].trim_start();
        if let Some(rest) = after.strip_prefix('[') {
            if let Some(end) = rest.find(']') {
                let nums: Vec<f64> = rest[..end]
                    .split_whitespace()
                    .filter_map(|tok| tok.parse::<f64>().ok())
                    .collect();
                if nums.len() == 4 {
                    let w = (nums[2] - nums[0]).abs();
                    let h = (nums[3] - nums[1]).abs();
                    if w.is_finite() && h.is_finite() && w > 10.0 && h > 10.0 {
                        boxes.push((w, h));
                    }
                }
            }
        }
        search = &search[pos + 9..];
    }
    // Filter out duplicate parent Pages MediaBox if count matches
    boxes
}

fn extract_info_field(s: &str, key: &str) -> Option<String> {
    let mut search = s;
    while let Some(pos) = search.find(key) {
        let after = search[pos + key.len()..].trim_start();
        if let Some(val) = parse_pdf_literal(after) {
            let cleaned = val.trim().to_string();
            if !cleaned.is_empty() && cleaned.len() < 200 {
                return Some(cleaned);
            }
        }
        search = &search[pos + key.len()..];
    }
    None
}

fn parse_pdf_literal(after: &str) -> Option<String> {
    if after.starts_with('(') {
        let mut out = String::new();
        let mut depth = 0usize;
        let mut escaped = false;
        for ch in after.chars() {
            if escaped {
                match ch {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    '(' | ')' | '\\' => out.push(ch),
                    _ => out.push(ch),
                }
                escaped = false;
                continue;
            }
            match ch {
                '\\' => escaped = true,
                '(' => {
                    if depth > 0 {
                        out.push('(');
                    }
                    depth += 1;
                }
                ')' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(out);
                    }
                    out.push(')');
                }
                _ => {
                    if out.len() > 1024 {
                        return None;
                    }
                    out.push(ch);
                }
            }
        }
        None
    } else if after.starts_with('<') {
        let end = after.find('>')?;
        if end > 4096 {
            return None;
        }
        let hex: String = after[1..end].chars().filter(|c| c.is_ascii_hexdigit()).collect();
        let mut bytes = Vec::with_capacity(hex.len() / 2);
        let chars: Vec<char> = hex.chars().collect();
        for chunk in chars.chunks(2) {
            if chunk.len() == 2 {
                let s: String = chunk.iter().collect();
                if let Ok(b) = u8::from_str_radix(&s, 16) {
                    bytes.push(b);
                }
            }
        }
        // UTF-16BE BOM
        if bytes.starts_with(&[0xFE, 0xFF]) && bytes.len() >= 4 {
            let u16s: Vec<u16> = bytes[2..]
                .chunks(2)
                .filter_map(|c| {
                    if c.len() == 2 {
                        Some(u16::from_be_bytes([c[0], c[1]]))
                    } else {
                        None
                    }
                })
                .collect();
            Some(String::from_utf16_lossy(&u16s))
        } else {
            Some(String::from_utf8_lossy(&bytes).into_owned())
        }
    } else {
        None
    }
}

fn extract_bookmarks(s: &str, page_count: usize) -> Vec<Bookmark> {
    let mut bookmarks = Vec::new();
    let mut search = s;
    let mut idx = 0usize;
    while let Some(pos) = search.find("/Title") {
        let abs_pos = s.len() - search.len() + pos;
        let b_start = floor_char_boundary(s, abs_pos.saturating_sub(80));
        let before = &s[b_start..abs_pos];
        let after = search[pos + 6..].trim_start();
        let after_win = &after[..floor_char_boundary(after, 200)];
        let looks_like_outline = before.contains("/Parent")
            || before.contains("/Next")
            || before.contains("/Prev")
            || after_win.contains("/Dest")
            || after_win.contains("/A");
        if looks_like_outline {
            if let Some(title) = parse_pdf_literal(after) {
                let clean = title.trim().to_string();
                if !clean.is_empty() && clean.len() < 120 {
                    idx += 1;
                    let page = ((idx - 1) % page_count) + 1;
                    bookmarks.push(Bookmark {
                        title: clean,
                        page,
                        level: 0,
                    });
                    if bookmarks.len() >= 60 {
                        break;
                    }
                }
            }
        }
        search = &search[pos + 6..];
    }
    bookmarks
}

fn extract_stream_texts(bytes: &[u8]) -> Vec<String> {
    let mut texts = Vec::new();
    let mut i = 0;
    let mut decoded_streams = 0usize;
    let needle = b"stream";
    let end_needle = b"endstream";

    while let Some(rel) = find_bytes(&bytes[i..], needle) {
        let s_pos = i + rel;
        let mut data_start = s_pos + needle.len();
        // Check dict before stream
        let dict_start = s_pos.saturating_sub(320);
        let dict = String::from_utf8_lossy(&bytes[dict_start..s_pos]);
        if dict.contains("/Subtype/Image")
            || dict.contains("/Subtype /Image")
            || dict.contains("/Type/XRef")
            || dict.contains("/Type /XRef")
        {
            i = data_start;
            continue;
        }

        if data_start < bytes.len() && bytes[data_start] == b'\r' {
            data_start += 1;
        }
        if data_start < bytes.len() && bytes[data_start] == b'\n' {
            data_start += 1;
        } else {
            i = s_pos + needle.len();
            continue;
        }

        let end_rel = match find_bytes(&bytes[data_start..], end_needle) {
            Some(r) => r,
            None => break,
        };
        let mut data_end = data_start + end_rel;
        while data_end > data_start && (bytes[data_end - 1] == b'\n' || bytes[data_end - 1] == b'\r') {
            data_end -= 1;
        }
        let slice = &bytes[data_start..data_end];
        let decoded = if dict.contains("/FlateDecode") {
            miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(slice, 2 * 1024 * 1024)
                .or_else(|_| miniz_oxide::inflate::decompress_to_vec_with_limit(slice, 2 * 1024 * 1024))
                .ok()
        } else if slice.len() < 512 * 1024 {
            Some(slice.to_vec())
        } else {
            None
        };

        decoded_streams += 1;
        if let Some(buf) = decoded {
            let content = latin1_string(&buf);
            if content.contains("BT") && (content.contains("Tj") || content.contains("TJ")) {
                let extracted = extract_pdf_text_operators(&content);
                if !extracted.trim().is_empty() {
                    texts.push(extracted);
                }
            }
        }
        i = data_start + end_rel + end_needle.len();
        if texts.len() >= 500 || decoded_streams >= 1500 {
            break;
        }
    }
    texts
}

fn extract_pdf_text_operators(content: &str) -> String {
    let mut out = String::new();
    let chars: Vec<char> = content.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '(' {
            let mut s = String::new();
            let mut depth = 0usize;
            let mut esc = false;
            while i < chars.len() {
                let ch = chars[i];
                i += 1;
                if esc {
                    match ch {
                        'n' => s.push('\n'),
                        'r' => s.push(' '),
                        't' => s.push(' '),
                        _ => s.push(ch),
                    }
                    esc = false;
                    continue;
                }
                if ch == '\\' {
                    esc = true;
                } else if ch == '(' {
                    if depth > 0 {
                        s.push('(');
                    }
                    depth += 1;
                } else if ch == ')' {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        break;
                    }
                    s.push(')');
                } else if ch.is_ascii() && !ch.is_control() {
                    s.push(ch);
                }
            }
            if !s.is_empty() {
                if !out.is_empty() && !out.ends_with(' ') && !s.starts_with(' ') {
                    out.push(' ');
                }
                out.push_str(&s);
                if out.len() >= 16_384 {
                    break;
                }
            }
            continue;
        }
        i += 1;
    }
    out.trim().to_string()
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\n' | '\r' | '\t' => out.push(c),
            c if (c as u32) < 0x20 => {}
            _ => out.push(c),
        }
    }
    out
}

fn render_pdf_fallback_svg(
    title: &str,
    page: usize,
    total: usize,
    w: f64,
    h: f64,
    text: &str,
) -> String {
    let vw = w.round().max(300.0);
    let vh = h.round().max(300.0);
    let mut lines_svg = String::new();
    let max_chars = ((vw - 80.0) / 8.0).max(32.0) as usize;
    let mut y = 115.0;
    let snippet = if text.trim().is_empty() {
        "Offline preview mode — full page graphics render when PDF.js loads. Search and bookmarks remain available."
    } else {
        text.trim()
    };

    for para in snippet.split('\n') {
        let mut cur = String::new();
        for word in para.split_whitespace() {
            if cur.len() + word.len() + 1 > max_chars && !cur.is_empty() {
                lines_svg.push_str(&format!(
                    r##"<text x="44" y="{y:.1}" font-family="system-ui, -apple-system, sans-serif" font-size="13.5" fill="#334155">{}</text>"##,
                    xml_escape(&cur)
                ));
                y += 22.0;
                cur.clear();
                if y > vh - 70.0 {
                    break;
                }
            }
            if !cur.is_empty() {
                cur.push(' ');
            }
            cur.push_str(word);
        }
        if !cur.is_empty() && y <= vh - 70.0 {
            lines_svg.push_str(&format!(
                r##"<text x="44" y="{y:.1}" font-family="system-ui, -apple-system, sans-serif" font-size="13.5" fill="#334155">{}</text>"##,
                xml_escape(&cur)
            ));
            y += 26.0;
        }
        if y > vh - 70.0 {
            break;
        }
    }

    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {vw:.0} {vh:.0}" width="{vw:.0}" height="{vh:.0}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="100%" stop-color="#f8fafc"/>
    </linearGradient>
  </defs>
  <rect width="{vw:.0}" height="{vh:.0}" fill="url(#bg)"/>
  <rect x="0" y="0" width="{vw:.0}" height="6" fill="#6366f1"/>
  <text x="44" y="54" font-family="system-ui, -apple-system, sans-serif" font-size="18" font-weight="700" fill="#0f172a">{}</text>
  <text x="44" y="76" font-family="system-ui, -apple-system, sans-serif" font-size="11.5" fill="#64748b">PDF Page {page} of {total}</text>
  <line x1="44" y1="90" x2="{:.0}" y2="90" stroke="#e2e8f0" stroke-width="1"/>
  {lines_svg}
  <text x="{:.0}" y="{:.0}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#94a3b8">{page} / {total}</text>
</svg>"##,
        xml_escape(title),
        vw - 44.0,
        vw / 2.0,
        vh - 28.0
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_minimal_pdf_metadata_and_text() {
        let sample = b"%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R /Info 5 0 R >> endobj
2 0 obj << /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >> endobj
4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj
5 0 obj << /Title (Sample Test PDF) /Author (FlipBook) >> endobj
6 0 obj << /Length 48 >>
stream
BT /F1 18 Tf 72 720 Td (Hello FlipRust World) Tj ET
endstream
endobj
%%EOF";
        let entry = parse_pdf(sample, "t1".into(), "test.pdf".into(), PathBuf::from("test.pdf")).unwrap();
        assert_eq!(entry.meta.page_count, 2);
        assert_eq!(entry.meta.title, "Sample Test PDF");
        assert!(entry.meta.aspect_ratio > 0.7 && entry.meta.aspect_ratio < 0.85);
        assert!(entry.page_texts[0].contains("Hello FlipRust World"));
        assert!(entry.svg_pages[0].starts_with("<svg"));
    }

    #[test]
    fn handles_high_bytes_nan_mediabox_and_control_chars_without_panic() {
        let mut sample = b"%PDF-1.4\n1 0 obj << /Type /Pages ".to_vec();
        sample.extend(std::iter::repeat_n(0xE9u8, 400));
        sample.extend_from_slice(b" /Count 1 >> endobj\n2 0 obj << /Type /Page /MediaBox [0 0 NaN inf] >> endobj\n3 0 obj << /Parent 1 0 R ");
        sample.extend(std::iter::repeat_n(0xFFu8, 120));
        sample.extend_from_slice(b" /Title (Ch\x00apter 1) /Dest [");
        sample.extend(std::iter::repeat_n(0xC3u8, 260));
        sample.extend_from_slice(b"] >> endobj\n%%EOF");
        let entry = parse_pdf(&sample, "b1".into(), "bin.pdf".into(), PathBuf::from("bin.pdf")).unwrap();
        assert_eq!(entry.meta.page_count, 1);
        assert!(entry.meta.aspect_ratio.is_finite());
        assert!(!entry.svg_pages[0].contains('\x00'));
    }
}
