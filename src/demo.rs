//! Built-in 10-page interactive brochure showcasing the responsive 3D flipbook experience.

use crate::store::{BookAnalytics, BookEntry, BookFormat, BookMeta, BookStore, Bookmark, PageInfo};
use std::collections::HashMap;

pub fn build_demo_book() -> BookEntry {
    let w = 630.0;
    let h = 891.0; // Standard A4 proportion (0.21 x 0.297)

    let specs: Vec<(&str, &str, &str, &str, Vec<&str>, &str)> = vec![
        (
            "WELCOME GUIDE",
            "Interactive 3D Flipbook",
            "Smooth, responsive reading on Desktop, Tablet & Mobile",
            "#1e293b",
            vec![
                "Open any PDF or PPTX brochure as a realistic flipbook.",
                "Centered cover view with smooth curved page-turn motion.",
                "Pinch-zoom, swipe, search, bookmark, and download.",
                "Built for speed across phones, tablets, and desktops.",
            ],
            "Sample Publication · 10 Pages",
        ),
        (
            "01 · OVERVIEW",
            "Reading That Feels Real",
            "Tactile book layout on a clean full-bleed desk canvas",
            "#0f172a",
            vec![
                "• Distraction-free reading canvas with soft overhead light.",
                "• Realistic page stack depth that updates as you read.",
                "• Soft center gutter shadow for natural open-book depth.",
                "• Preloads nearby pages so flipping stays instant.",
                "• Supports right-to-left (RTL) books and auto slideshow.",
            ],
            "Clean editorial reading experience",
        ),
        (
            "02 · DESKTOP",
            "Double-Page Spread View",
            "Wide screens show facing pages side by side",
            "#0284c7",
            vec![
                "• Closed front and back covers sit centered on screen.",
                "• Interior pages open smoothly into a balanced spread.",
                "• Full floating toolbar with Zoom, Fit, TOC & Download.",
                "• Side chevrons support 5 arrow styles in Settings.",
                "• Shortcuts: ← → Home End + - F S /.",
            ],
            "Optimized for wide monitors",
        ),
        (
            "03 · TABLET",
            "Adaptive Orientation Layout",
            "Seamless switch between landscape & portrait",
            "#0d9488",
            vec![
                "• Landscape tablets display full double-page spreads.",
                "• Portrait tablets focus cleanly on one page at a time.",
                "• Two-finger pinch-to-zoom overrides swipe when zoomed.",
                "• Smart pan keeps book edges neatly inside the screen.",
                "• Resizing updates layout smoothly with zero reload.",
            ],
            "Comfortable touch navigation",
        ),
        (
            "04 · MOBILE",
            "Focused Single-Page View",
            "Clean readability on compact phone screens",
            "#4f46e5",
            vec![
                "• Full-height single page view maximizes text clarity.",
                "• Compact toolbar keeps essential controls within reach.",
                "• Long titles clamp gracefully to two lines with ellipsis.",
                "• Secondary badges hide on narrow screens automatically.",
                "• Swipe left or right to flip pages with natural motion.",
            ],
            "Zero horizontal overflow",
        ),
        (
            "05 · PRESENTATIONS",
            "Sharp PPTX Slide Decks",
            "Browse PowerPoint decks like glossy lookbooks",
            "#be123c",
            vec![
                "• Crisp vector rendering stays sharp at every zoom level.",
                "• Preserves slide themes, shapes, gradients & tables.",
                "• Displays embedded images, bullets & styled headings.",
                "• Slide titles automatically populate the Bookmarks list.",
                "• Optional speaker notes panel available in the menu.",
            ],
            "Perfect for pitch decks & catalogs",
        ),
        (
            "06 · DOCUMENTS",
            "Instant PDF Viewing",
            "Fast loading with bookmarks & full-text search",
            "#c2410c",
            vec![
                "• Supports byte-range streaming for quick first paint.",
                "• Reads embedded document titles and outline bookmarks.",
                "• Search across every page with live text snippets.",
                "• Automatic offline preview fallback when disconnected.",
                "• Print or download the original document anytime.",
            ],
            "Great for brochures & e-books",
        ),
        (
            "07 · MOTION",
            "Curved 3D Page Physics",
            "Natural paper bend, light & subtle sound",
            "#334155",
            vec![
                "• Multi-strip curved sheet simulates flexible paper.",
                "• Moving specular highlight follows the arch mid-turn.",
                "• Cast shadow glides smoothly across the page below.",
                "• Adjustable brightness/lighting (7 smooth steps).",
                "• Toggleable soft paper-flip audio feedback.",
            ],
            "Smooth 60 FPS animation",
        ),
        (
            "08 · TOOLKIT",
            "Everything Readers Expect",
            "Simple by default, powerful when you need it",
            "#047857",
            vec![
                "• Floating TOC drawer: Bookmarks, Thumbnails & Search.",
                "• Direct page jump with split current/total counter.",
                "• AutoPlay slideshow, Wheel Zoom/Flip & Share links.",
                "• Choice of backdrops: White Wood, Warm, Studio, Dark.",
                "• Reading stats track views and time per page.",
            ],
            "Built for effortless sharing",
        ),
        (
            "BACK COVER",
            "Open Your Own File",
            "Drag & drop any PDF or PPTX to begin",
            "#0f172a",
            vec![
                "Use the Open PDF / PPTX button in the top-right corner",
                "to upload catalogs, brochures, pitch decks, or reports.",
                "",
                "Preview Desktop, Tablet, and Mobile layouts anytime",
                "using the quick switcher chips along the top edge.",
            ],
            "Happy reading!",
        ),
    ];

    let total = specs.len();
    let mut pages = Vec::with_capacity(total);
    let mut svg_pages = Vec::with_capacity(total);
    let mut page_texts = Vec::with_capacity(total);
    let mut bookmarks = Vec::new();

    for (idx, (kicker, title, subtitle, accent, bullets, footer)) in specs.into_iter().enumerate() {
        let num = idx + 1;
        let is_cover = idx == 0 || idx == total - 1;
        let svg = if is_cover {
            render_cover_svg(w, h, kicker, title, subtitle, accent, &bullets, footer, num, total)
        } else {
            render_content_svg(w, h, kicker, title, subtitle, accent, &bullets, footer, num, total)
        };
        let mut text = format!("{kicker} {title} {subtitle} ");
        text.push_str(&bullets.join(" "));
        pages.push(PageInfo {
            number: num,
            width: w,
            height: h,
            label: format!("Page {num}"),
            notes: None,
        });
        bookmarks.push(Bookmark {
            title: title.to_string(),
            page: num,
            level: 0,
        });
        svg_pages.push(svg);
        page_texts.push(text);
    }

    let meta = BookMeta {
        id: "demo-showcase".into(),
        title: "Sample Flipbook Brochure".into(),
        filename: "Sample-Brochure.demo".into(),
        format: BookFormat::Demo,
        page_count: total,
        aspect_ratio: w / h,
        file_size: svg_pages.iter().map(|s| s.len()).sum(),
        created_at: BookStore::now_secs(),
        pages,
        bookmarks,
        has_server_svg: true,
        author: "FlipBook".into(),
    };

    BookEntry {
        meta,
        file_path: None,
        page_texts,
        svg_pages,
        media: HashMap::new(),
        analytics: BookAnalytics::default(),
    }
}

#[allow(clippy::too_many_arguments)]
fn render_cover_svg(
    w: f64,
    h: f64,
    kicker: &str,
    title: &str,
    subtitle: &str,
    accent: &str,
    bullets: &[&str],
    footer: &str,
    page: usize,
    total: usize,
) -> String {
    let mut b_svg = String::new();
    let mut y = 520.0;
    for line in bullets {
        b_svg.push_str(&format!(
            r#"<text x="58" y="{y:.0}" font-family="system-ui, -apple-system, sans-serif" font-size="16" fill="rgba(255,255,255,0.88)">{}</text>"#,
            esc(line)
        ));
        y += 32.0;
    }

    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:.0} {h:.0}" width="{w:.0}" height="{h:.0}">
  <defs>
    <linearGradient id="cov{page}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="{accent}"/>
      <stop offset="100%" stop-color="#0b1120"/>
    </linearGradient>
    <radialGradient id="glow{page}" cx="85%" cy="18%" r="55%">
      <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="{accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="{w:.0}" height="{h:.0}" fill="url(#cov{page})"/>
  <rect width="{w:.0}" height="{h:.0}" fill="url(#glow{page})"/>
  <circle cx="520" cy="180" r="140" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="2"/>
  <circle cx="520" cy="180" r="92" fill="none" stroke="rgba(255,255,255,0.18)" stroke-width="1.5"/>
  <rect x="58" y="88" width="196" height="34" rx="17" fill="rgba(255,255,255,0.15)"/>
  <text x="156" y="110" text-anchor="middle" font-family="system-ui, sans-serif" font-size="13" font-weight="700" letter-spacing="1.6" fill="#e2e8f0">{}</text>
  <text x="58" y="255" font-family="system-ui, -apple-system, sans-serif" font-size="46" font-weight="800" fill="#ffffff">{}</text>
  <text x="58" y="308" font-family="system-ui, -apple-system, sans-serif" font-size="21" font-weight="500" fill="#cbd5e1">{}</text>
  <line x1="58" y1="350" x2="180" y2="350" stroke="#38bdf8" stroke-width="5" stroke-linecap="round"/>
  <g transform="translate(58, 392)">
    <rect width="142" height="78" rx="14" fill="rgba(255,255,255,0.11)" stroke="rgba(255,255,255,0.2)"/>
    <text x="20" y="34" font-family="system-ui, sans-serif" font-size="21" font-weight="800" fill="#ffffff">PDF</text>
    <text x="20" y="57" font-family="system-ui, sans-serif" font-size="11.5" fill="#cbd5e1">DOCUMENTS</text>
  </g>
  <g transform="translate(218, 392)">
    <rect width="142" height="78" rx="14" fill="rgba(255,255,255,0.11)" stroke="rgba(255,255,255,0.2)"/>
    <text x="20" y="34" font-family="system-ui, sans-serif" font-size="21" font-weight="800" fill="#38bdf8">PPTX</text>
    <text x="20" y="57" font-family="system-ui, sans-serif" font-size="11.5" fill="#cbd5e1">SLIDE DECKS</text>
  </g>
  <g transform="translate(378, 392)">
    <rect width="142" height="78" rx="14" fill="rgba(255,255,255,0.11)" stroke="rgba(255,255,255,0.2)"/>
    <text x="20" y="34" font-family="system-ui, sans-serif" font-size="21" font-weight="800" fill="#34d399">3D FLIP</text>
    <text x="20" y="57" font-family="system-ui, sans-serif" font-size="11.5" fill="#cbd5e1">RESPONSIVE</text>
  </g>
  {b_svg}
  <line x1="58" y1="795" x2="572" y2="795" stroke="rgba(255,255,255,0.18)" stroke-width="1"/>
  <text x="58" y="832" font-family="system-ui, sans-serif" font-size="13" fill="rgba(255,255,255,0.72)">{}</text>
  <text x="572" y="832" text-anchor="end" font-family="system-ui, sans-serif" font-size="13" fill="rgba(255,255,255,0.72)">{page} / {total}</text>
</svg>"##,
        esc(kicker),
        esc(title),
        esc(subtitle),
        esc(footer)
    )
}

#[allow(clippy::too_many_arguments)]
fn render_content_svg(
    w: f64,
    h: f64,
    kicker: &str,
    title: &str,
    subtitle: &str,
    accent: &str,
    bullets: &[&str],
    footer: &str,
    page: usize,
    total: usize,
) -> String {
    let mut cards = String::new();
    let mut y = 315.0;
    for (i, line) in bullets.iter().enumerate() {
        let clean = line.trim_start_matches("• ").trim();
        cards.push_str(&format!(
            r##"<rect x="52" y="{y:.0}" width="526" height="72" rx="14" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1.2"/>
            <circle cx="88" cy="{:.0}" r="16" fill="{accent}" fill-opacity="0.12"/>
            <text x="88" y="{:.0}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="13" font-weight="800" fill="{accent}">{}</text>
            <text x="120" y="{:.0}" font-family="system-ui, -apple-system, sans-serif" font-size="15.5" font-weight="500" fill="#1e293b">{}</text>"##,
            y + 36.0,
            y + 41.0,
            i + 1,
            y + 41.0,
            esc(clean)
        ));
        y += 88.0;
    }

    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:.0} {h:.0}" width="{w:.0}" height="{h:.0}">
  <rect width="{w:.0}" height="{h:.0}" fill="#ffffff"/>
  <rect x="0" y="0" width="{w:.0}" height="10" fill="{accent}"/>
  <rect x="52" y="64" width="180" height="28" rx="14" fill="{accent}" fill-opacity="0.1"/>
  <text x="142" y="83" text-anchor="middle" font-family="system-ui, sans-serif" font-size="12" font-weight="700" letter-spacing="1.4" fill="{accent}">{}</text>
  <text x="52" y="152" font-family="system-ui, -apple-system, sans-serif" font-size="36" font-weight="800" fill="#0f172a">{}</text>
  <text x="52" y="192" font-family="system-ui, -apple-system, sans-serif" font-size="17" fill="#64748b">{}</text>
  <rect x="52" y="218" width="526" height="68" rx="14" fill="{accent}"/>
  <text x="76" y="248" font-family="system-ui, sans-serif" font-size="11.5" font-weight="700" letter-spacing="1.2" fill="rgba(255,255,255,0.75)">HIGHLIGHT</text>
  <text x="76" y="270" font-family="system-ui, sans-serif" font-size="15.5" font-weight="600" fill="#ffffff">{}</text>
  {cards}
  <line x1="52" y1="812" x2="578" y2="812" stroke="#e2e8f0" stroke-width="1"/>
  <text x="52" y="846" font-family="system-ui, sans-serif" font-size="12.5" fill="#94a3b8">Sample Flipbook Brochure</text>
  <text x="578" y="846" text-anchor="end" font-family="system-ui, sans-serif" font-size="13" font-weight="700" fill="{accent}">{page} / {total}</text>
</svg>"##,
        esc(kicker),
        esc(title),
        esc(subtitle),
        esc(footer)
    )
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_book_has_10_valid_svg_pages() {
        let book = build_demo_book();
        assert_eq!(book.meta.page_count, 10);
        assert_eq!(book.svg_pages.len(), 10);
        assert_eq!(book.meta.bookmarks.len(), 10);
        assert!(book.svg_pages.iter().all(|s| s.starts_with("<svg") && s.ends_with("</svg>")));
    }
}
