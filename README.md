<div align="center">

# 📖 FlipRust

**Fast, Responsive 3D Flipbook Viewer for PDF & PPTX Documents**

[![Rust](https://img.shields.io/badge/Built_with-Rust-orange?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![Dependencies](https://img.shields.io/badge/Direct_Crates-4-22c55e)](#architecture)
[![Single Binary](https://img.shields.io/badge/Deployment-Single_Binary-6366f1)](#quick-start)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

*Turn any PDF brochure, catalog, e-book, or PowerPoint (PPTX) deck into a smooth, tactile 3D flipbook across desktop, tablet, and mobile devices.*

</div>

---

## ✨ Features

- **Clean Reading Canvas** — Full-bleed whitewashed wood backdrop (plus *Warm Wood*, *Studio*, and *Dark* themes), minimal floating title, thin side chevrons, and compact bottom toolbar with split `[page][total]` counter.
- **Responsive Across All Screens** — Automatically adapts between **double-page spreads** on desktop/landscape tablets and **single-page view** on phones/portrait tablets. Includes a built-in `Auto / Desktop / Tablet / Mobile` preview switcher.
- **Curved 3D Page Turning** — 12-strip bending sheet animation with dynamic curl highlight, cast shadow on the resting page, paper volume edge stack, and subtle Web Audio page-turn sound.
- **Centered Cover Framing** — Closed front and back covers sit centered on the table and expand smoothly into open spreads for interior pages.
- **Native PDF & PPTX Support** — Drag & drop any `.pdf` or `.pptx` file up to 80 MB. PPTX slides render directly to crisp vector SVG with embedded images, tables, bullets, and speaker notes. PDF files support range streaming, outlines/bookmarks, and full-text search.
- **Complete Reader Toolkit** — Draggable **Table of Contents** (Bookmarks, Thumbnails, Search), 7-level Zoom (`0.95×–2.5×`) with Smart Pan clamping, pinch-zoom & swipe gestures, Scroll Wheel mode (Zoom / Flip), Lighting control, RTL direction, AutoPlay slideshow, 5 nav arrow styles, Share deep links (`?page=N`), Fullscreen, Print, Download, and Reading Stats.

---

## 🏗️ Architecture

```mermaid
flowchart LR
    B["Desktop / Tablet / Mobile Browser"] -->|Upload PDF or PPTX| S["HTTP/1.1 Server\n(src/server.rs)"]
    S -->|.pptx| P["PPTX Vector Renderer\n(src/zip_reader.rs + src/pptx.rs)"]
    S -->|.pdf| D["PDF Analyzer & Search\n(src/pdf.rs)"]
    P -->|SVG Slides + Media + Notes| ST["Library Store\n(src/store.rs)"]
    D -->|Metadata + Bookmarks + Fallback SVG| ST
    ST -->|JSON / SVG / Byte-Range Stream| V["Embedded 3D Flipbook UI\n(static/)"]
```

### Project Layout

```text
fliprust/
├── Cargo.toml           # 4 lightweight direct crates (serde, serde_json, miniz_oxide, quick-xml)
├── src/
│   ├── main.rs          # CLI options (--port, --host, --data, optional file path)
│   ├── server.rs        # Multi-threaded HTTP/1.1 server, range streaming, multipart upload
│   ├── store.rs         # Book library, disk persistence, search index & analytics
│   ├── zip_reader.rs    # Lightweight ZIP reader (STORED + DEFLATE via miniz_oxide)
│   ├── pptx.rs          # OOXML PPTX parser & vector SVG slide renderer
│   ├── pdf.rs           # PDF metadata, outline bookmarks & text extractor
│   └── demo.rs          # Built-in 10-page sample flipbook brochure
└── static/
    ├── index.html       # Responsive flipbook shell & modals
    ├── styles.css       # White-wood canvas, toolbar, container queries & themes
    ├── app.js           # Curved 3D page-turn engine, gestures & PDF.js integration
    ├── book3d.js        # WebGL 3D curved-sheet flipbook engine & spring physics
    └── wood-bg.png      # Matte whitewashed wood plank backdrop
```

---

## 🚀 Quick Start

```bash
# 1. Clone the repository
git clone https://github.com/bhedanikhilkumar-code/fliprust.git
cd fliprust

# 2. Build & run
cargo run --release

# 3. Or preload a PDF / PPTX file on startup
cargo run --release -- --port 8080 path/to/brochure.pdf
```

Open **`http://127.0.0.1:8080`** in your browser.

### CLI Options

| Flag | Default | Description |
| --- | --- | --- |
| `-p, --port <PORT>` | `8080` | Port to listen on |
| `--host <HOST>` | `0.0.0.0` | Network interface to bind |
| `--data <DIR>` | `data` | Directory for persisted uploads & `library.json` |
| `[FILE...]` | — | Preload one or more `.pdf` / `.pptx` files on startup |
| `-h, --help` | — | Show help message |

---

## 🔌 REST API

| Method & Endpoint | Description |
| --- | --- |
| `GET /api/health` | Health check, version & book count |
| `GET /api/books` | List all publications in the library |
| `POST /api/upload` | Upload `.pdf` or `.pptx` (`multipart/form-data` or raw binary) |
| `GET /api/books/:id` | Book metadata, aspect ratio, page info & bookmarks |
| `DELETE /api/books/:id` | Delete an uploaded publication |
| `GET /api/books/:id/file` | Stream original file (`Range: bytes=...` / `206 Partial Content`) |
| `GET /api/books/:id/page/:n.svg` | Vector SVG page for slides, sample book, or offline preview |
| `GET /api/books/:id/media/:name` | Serve extracted embedded slide images |
| `GET /api/books/:id/search?q=...` | Full-text search returning matching pages & snippets |
| `GET /api/books/:id/analytics` | Fetch total views & time spent per page |
| `POST /api/books/:id/analytics` | Record view or reading time beacon |

---

## ⌨️ Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `←` / `→` | Previous / Next page (respects RTL) |
| `Home` / `End` | Jump to First / Last page |
| `+` / `-` / `0` | Zoom In / Zoom Out / Reset Fit |
| `S` | Toggle Single / Double page mode |
| `F` | Toggle Fullscreen |
| `/` | Open Full-Text Search |
| `Esc` | Close Drawer / Modal / Menu |

---

## 🧪 Tests

```bash
cargo test
```

---

## 📜 License

MIT License.
