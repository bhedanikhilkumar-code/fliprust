//! Zero-dependency multi-threaded HTTP/1.1 server built purely on `std::net::TcpListener`.
//! Supports multipart & raw uploads, byte-range streaming for large PDFs, SVG vector slides,
//! full-text search, analytics beacons, and embedded static assets (single Rust binary).

use crate::store::{BookFormat, BookStore};
use serde::Deserialize;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const INDEX_HTML: &str = include_str!("../static/index.html");
const STYLES_CSS: &str = include_str!("../static/styles.css");
const APP_JS: &str = include_str!("../static/app.js");
const BOOK3D_JS: &str = include_str!("../static/book3d.js");
const WOOD_BG_JPG: &[u8] = include_bytes!("../static/wood-bg.jpg");

const MAX_UPLOAD_BYTES: usize = 80 * 1024 * 1024; // 80 MB
const MAX_BODY_BYTES: usize = MAX_UPLOAD_BYTES + 2 * 1024 * 1024;
const MAX_HEADER_LINE: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;

pub fn serve(addr: &str, store: Arc<BookStore>) -> std::io::Result<()> {
    let listener = TcpListener::bind(addr)?;
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let st = Arc::clone(&store);
                thread::spawn(move || {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(60)));
                    let _ = handle_connection(stream, &st);
                });
            }
            Err(e) => eprintln!("[fliprust] accept error: {e}"),
        }
    }
    Ok(())
}

struct Request {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn handle_connection(mut stream: TcpStream, store: &BookStore) -> std::io::Result<()> {
    let req = match read_request(&mut stream) {
        Ok(Some(r)) => r,
        Ok(None) => return Ok(()),
        Err(ReadReqError::Http(code, msg)) => return send_json_error(&mut stream, code, msg),
        Err(ReadReqError::Io) => return Ok(()),
    };

    if req.method == "OPTIONS" {
        return send_response(
            &mut stream,
            204,
            "No Content",
            "text/plain",
            b"",
            &[],
        );
    }

    let path = req.path.as_str();
    let method = req.method.as_str();

    // Static assets (embedded in binary)
    match (method, path) {
        ("GET", "/") | ("GET", "/index.html") => {
            return send_response(
                &mut stream,
                200,
                "OK",
                "text/html; charset=utf-8",
                INDEX_HTML.as_bytes(),
                &[("Cache-Control", "no-store, no-cache, must-revalidate")],
            );
        }
        ("GET", "/styles.css") => {
            return send_response(
                &mut stream,
                200,
                "OK",
                "text/css; charset=utf-8",
                STYLES_CSS.as_bytes(),
                &[("Cache-Control", "no-store, no-cache, must-revalidate")],
            );
        }
        ("GET", "/app.js") => {
            return send_response(
                &mut stream,
                200,
                "OK",
                "application/javascript; charset=utf-8",
                APP_JS.as_bytes(),
                &[("Cache-Control", "no-store, no-cache, must-revalidate")],
            );
        }
        ("GET", "/book3d.js") => {
            return send_response(
                &mut stream,
                200,
                "OK",
                "application/javascript; charset=utf-8",
                BOOK3D_JS.as_bytes(),
                &[("Cache-Control", "no-store, no-cache, must-revalidate")],
            );
        }
        ("GET", "/wood-bg.jpg") => {
            return send_response(
                &mut stream,
                200,
                "OK",
                "image/jpeg",
                WOOD_BG_JPG,
                &[("Cache-Control", "no-cache, must-revalidate")],
            );
        }
        ("GET", "/favicon.svg") | ("GET", "/favicon.ico") => {
            let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#4f46e5"/><path d="M16 18h14a4 4 0 014 4v26a3 3 0 00-3-3H16V18zm32 0H34a4 4 0 00-4 4v26a3 3 0 013-3h15V18z" fill="#fff"/></svg>"##;
            return send_response(&mut stream, 200, "OK", "image/svg+xml", svg.as_bytes(), &[]);
        }
        ("GET", "/api/health") => {
            let body = serde_json::json!({
                "status": "ok",
                "engine": "fliprust",
                "version": env!("CARGO_PKG_VERSION"),
                "books": store.list_meta().len()
            });
            return send_json(&mut stream, 200, "OK", &body);
        }
        ("GET", "/api/books") => {
            return send_json(&mut stream, 200, "OK", &store.list_meta());
        }
        ("POST", "/api/upload") => {
            return handle_upload(&mut stream, &req, store);
        }
        _ => {}
    }

    // Dynamic /api/books/:id/... routes
    if let Some(rest) = path.strip_prefix("/api/books/") {
        let segs: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
        if segs.is_empty() {
            return send_json_error(&mut stream, 404, "Not found");
        }
        let book_id = url_decode(segs[0]);

        match (method, segs.len()) {
            ("GET", 1) => match store.get_meta(&book_id) {
                Some(meta) => return send_json(&mut stream, 200, "OK", &meta),
                None => return send_json_error(&mut stream, 404, "Book not found"),
            },
            ("DELETE", 1) => {
                if store.delete(&book_id) {
                    return send_json(&mut stream, 200, "OK", &serde_json::json!({"deleted": true}));
                }
                return send_json_error(&mut stream, 400, "Cannot delete built-in demo or missing book");
            }
            ("GET", 2) if segs[1] == "file" => {
                return handle_file_download(&mut stream, &req, store, &book_id);
            }
            ("GET", 2) if segs[1] == "search" => {
                let q = req.query.get("q").map(|s| s.as_str()).unwrap_or("");
                let hits = store.search(&book_id, q);
                return send_json(&mut stream, 200, "OK", &hits);
            }
            ("GET", 2) if segs[1] == "analytics" => match store.get_analytics(&book_id) {
                Some(a) => return send_json(&mut stream, 200, "OK", &a),
                None => return send_json_error(&mut stream, 404, "Book not found"),
            },
            ("POST", 2) if segs[1] == "analytics" => {
                return handle_analytics_post(&mut stream, &req, store, &book_id);
            }
            ("GET", 3) if segs[1] == "page" => {
                let raw_num = segs[2].trim_end_matches(".svg");
                let page_num = match raw_num.parse::<usize>() {
                    Ok(n) if n >= 1 => n,
                    _ => return send_json_error(&mut stream, 400, "Invalid page number"),
                };
                match store.get_svg_page(&book_id, page_num) {
                    Some(svg) => {
                        return send_response(
                            &mut stream,
                            200,
                            "OK",
                            "image/svg+xml; charset=utf-8",
                            svg.as_bytes(),
                            &[
                                ("Cache-Control", "no-cache, must-revalidate"),
                                ("X-Content-Type-Options", "nosniff"),
                                ("Content-Security-Policy", "sandbox"),
                            ],
                        );
                    }
                    None => return send_json_error(&mut stream, 404, "Page not found"),
                }
            }
            ("GET", 3) if segs[1] == "media" => {
                let name = url_decode(segs[2]);
                match store.get_media(&book_id, &name) {
                    Some(asset) => {
                        return send_response(
                            &mut stream,
                            200,
                            "OK",
                            &asset.content_type,
                            &asset.data,
                            &[
                                ("Cache-Control", "public, max-age=86400"),
                                ("X-Content-Type-Options", "nosniff"),
                                ("Content-Security-Policy", "sandbox"),
                            ],
                        );
                    }
                    None => return send_json_error(&mut stream, 404, "Media not found"),
                }
            }
            _ => {}
        }
    }

    // SPA fallback for /view/:id
    if method == "GET" && path.starts_with("/view/") {
        return send_response(
            &mut stream,
            200,
            "OK",
            "text/html; charset=utf-8",
            INDEX_HTML.as_bytes(),
            &[("Cache-Control", "no-store, no-cache, must-revalidate")],
        );
    }

    send_json_error(&mut stream, 404, "Route not found")
}

fn handle_upload(stream: &mut TcpStream, req: &Request, store: &BookStore) -> std::io::Result<()> {
    let ct = req
        .headers
        .get("content-type")
        .map(|s| s.as_str())
        .unwrap_or("");

    let (raw_filename, bytes) = if ct.to_lowercase().contains("multipart/form-data") {
        let boundary = match extract_boundary(ct) {
            Some(b) => b,
            None => return send_json_error(stream, 400, "Missing multipart boundary"),
        };
        match parse_multipart(&req.body, &boundary) {
            Some(pair) => pair,
            None => return send_json_error(stream, 400, "No file found in upload payload"),
        }
    } else {
        let fname = req
            .query
            .get("filename")
            .cloned()
            .or_else(|| req.headers.get("x-filename").map(|s| url_decode(s)))
            .unwrap_or_else(|| "upload.pdf".into());
        (fname, req.body.clone())
    };
    let filename = sanitize_filename(&raw_filename);

    if bytes.is_empty() {
        return send_json_error(stream, 400, "Uploaded file is empty");
    }
    if bytes.len() > MAX_UPLOAD_BYTES {
        return send_json_error(stream, 413, "File exceeds 80 MB limit");
    }

    let lower = filename.to_lowercase();
    let is_pdf = lower.ends_with(".pdf") || bytes.starts_with(b"%PDF");
    let is_pptx = lower.ends_with(".pptx") || (bytes.starts_with(b"PK\x03\x04") && !is_pdf);

    if !is_pdf && !is_pptx {
        return send_json_error(
            stream,
            415,
            "Unsupported file type. Please upload a .pdf or .pptx file.",
        );
    }

    let id = BookStore::generate_id();
    let ext = if is_pdf { "pdf" } else { "pptx" };
    let path = store.upload_path_for(&id, ext);
    if let Err(e) = fs::write(&path, &bytes) {
        return send_json_error(stream, 500, &format!("Disk write error: {e}"));
    }

    let parsed = if is_pdf {
        crate::pdf::parse_pdf(&bytes, id, filename, path.clone())
    } else {
        crate::pptx::parse_pptx(&bytes, id, filename, path.clone())
    };

    match parsed {
        Ok(entry) => {
            let meta = entry.meta.clone();
            store.insert(entry);
            send_json(stream, 201, "Created", &meta)
        }
        Err(e) => {
            let _ = fs::remove_file(&path);
            send_json_error(stream, 422, &e)
        }
    }
}

fn handle_file_download(
    stream: &mut TcpStream,
    req: &Request,
    store: &BookStore,
    book_id: &str,
) -> std::io::Result<()> {
    let (path, filename, format) = match store.get_file_path(book_id) {
        Some(v) => v,
        None => return send_json_error(stream, 404, "Raw file unavailable for this book"),
    };
    let mut file = match File::open(&path) {
        Ok(f) => f,
        Err(_) => return send_json_error(stream, 404, "Stored file missing"),
    };
    let total = match file.metadata() {
        Ok(m) => m.len(),
        Err(_) => return send_json_error(stream, 404, "Stored file missing"),
    };
    let ct = match format {
        BookFormat::Pdf => "application/pdf",
        BookFormat::Pptx => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        BookFormat::Demo => "application/octet-stream",
    };
    let safe_name = sanitize_filename(&filename);
    let disp = format!(r#"inline; filename="{safe_name}""#);

    // Handle HTTP Range header for instant PDF streaming without buffering full file in RAM
    if let Some(range_hdr) = req.headers.get("range") {
        if let Some((start, end)) = parse_byte_range(range_hdr, total) {
            let len = end - start + 1;
            let cr = format!("bytes {start}-{end}/{total}");
            if file.seek(SeekFrom::Start(start)).is_ok() {
                write_response_headers(
                    stream,
                    206,
                    "Partial Content",
                    ct,
                    len,
                    &[
                        ("Accept-Ranges", "bytes"),
                        ("Content-Range", &cr),
                        ("Content-Disposition", &disp),
                        ("X-Content-Type-Options", "nosniff"),
                    ],
                )?;
                if len > 0 {
                    io::copy(&mut file.take(len), stream)?;
                }
                return stream.flush();
            }
        }
    }

    write_response_headers(
        stream,
        200,
        "OK",
        ct,
        total,
        &[
            ("Accept-Ranges", "bytes"),
            ("Content-Disposition", &disp),
            ("X-Content-Type-Options", "nosniff"),
        ],
    )?;
    if total > 0 {
        io::copy(&mut file.take(total), stream)?;
    }
    stream.flush()
}

#[derive(Deserialize)]
struct AnalyticsPayload {
    #[serde(default)]
    event: String,
    #[serde(default)]
    pages: Vec<usize>,
    #[serde(default)]
    seconds: u64,
}

fn handle_analytics_post(
    stream: &mut TcpStream,
    req: &Request,
    store: &BookStore,
    book_id: &str,
) -> std::io::Result<()> {
    let payload: AnalyticsPayload = match serde_json::from_slice(&req.body) {
        Ok(p) => p,
        Err(_) => return send_json_error(stream, 400, "Invalid analytics JSON"),
    };
    let updated = if payload.event == "view" {
        store.record_view(book_id)
    } else {
        store.record_page_time(book_id, &payload.pages, payload.seconds)
    };
    match updated {
        Some(a) => send_json(stream, 200, "OK", &a),
        None => send_json_error(stream, 404, "Book not found"),
    }
}

enum ReadReqError {
    Http(u16, &'static str),
    Io,
}

impl From<io::Error> for ReadReqError {
    fn from(_: io::Error) -> Self {
        Self::Io
    }
}

fn read_line_limited<R: BufRead>(reader: &mut R, limit: usize) -> Result<Option<String>, ReadReqError> {
    let mut buf = Vec::new();
    loop {
        let avail = reader.fill_buf()?;
        if avail.is_empty() {
            break;
        }
        if let Some(nl) = avail.iter().position(|&b| b == b'\n') {
            if buf.len() + nl + 1 > limit {
                return Err(ReadReqError::Http(431, "Header line too large"));
            }
            buf.extend_from_slice(&avail[..=nl]);
            reader.consume(nl + 1);
            break;
        }
        if buf.len() + avail.len() > limit {
            return Err(ReadReqError::Http(431, "Header line too large"));
        }
        let n = avail.len();
        buf.extend_from_slice(avail);
        reader.consume(n);
    }
    if buf.is_empty() {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

fn read_request(stream: &mut TcpStream) -> Result<Option<Request>, ReadReqError> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let Some(req_line) = read_line_limited(&mut reader, MAX_HEADER_LINE)? else {
        return Ok(None);
    };
    let parts: Vec<&str> = req_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        return Err(ReadReqError::Http(400, "Malformed HTTP request line"));
    }
    let method = parts[0].to_uppercase();
    let full_target = parts[1];

    let (raw_path, raw_query) = match full_target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (full_target, None),
    };
    let path = raw_path.to_string();
    let query = raw_query.map(parse_query).unwrap_or_default();

    let mut headers = HashMap::new();
    let mut content_length = 0usize;
    let mut header_count = 0usize;
    loop {
        let Some(line) = read_line_limited(&mut reader, MAX_HEADER_LINE)? else {
            break;
        };
        if line == "\r\n" || line == "\n" {
            break;
        }
        header_count += 1;
        if header_count > MAX_HEADERS {
            return Err(ReadReqError::Http(431, "Too many request headers"));
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val
                    .parse::<usize>()
                    .map_err(|_| ReadReqError::Http(400, "Invalid Content-Length header"))?;
            }
            headers.insert(key, val);
        }
    }

    if content_length > MAX_BODY_BYTES {
        return Err(ReadReqError::Http(413, "Payload exceeds 80 MB limit"));
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader
            .read_exact(&mut body)
            .map_err(|_| ReadReqError::Http(400, "Incomplete request body"))?;
    }

    Ok(Some(Request {
        method,
        path,
        query,
        headers,
        body,
    }))
}

fn send_json<T: serde::Serialize>(
    stream: &mut TcpStream,
    code: u16,
    status: &str,
    val: &T,
) -> std::io::Result<()> {
    let body = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    send_response(
        stream,
        code,
        status,
        "application/json; charset=utf-8",
        &body,
        &[("Cache-Control", "no-store")],
    )
}

fn send_json_error(stream: &mut TcpStream, code: u16, msg: &str) -> std::io::Result<()> {
    let status = match code {
        400 => "Bad Request",
        404 => "Not Found",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Entity",
        431 => "Request Header Fields Too Large",
        _ => "Internal Server Error",
    };
    send_json(stream, code, status, &serde_json::json!({ "error": msg }))
}

fn write_response_headers(
    stream: &mut TcpStream,
    code: u16,
    status: &str,
    content_type: &str,
    content_len: u64,
    extra: &[(&str, &str)],
) -> std::io::Result<()> {
    let mut hdr = format!(
        "HTTP/1.1 {code} {status}\r\nContent-Type: {content_type}\r\nContent-Length: {content_len}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, X-Filename\r\nConnection: close\r\n",
    );
    for (k, v) in extra {
        hdr.push_str(&format!("{k}: {v}\r\n"));
    }
    hdr.push_str("\r\n");
    stream.write_all(hdr.as_bytes())
}

fn send_response(
    stream: &mut TcpStream,
    code: u16,
    status: &str,
    content_type: &str,
    body: &[u8],
    extra: &[(&str, &str)],
) -> std::io::Result<()> {
    write_response_headers(stream, code, status, content_type, body.len() as u64, extra)?;
    if !body.is_empty() {
        stream.write_all(body)?;
    }
    stream.flush()
}

fn sanitize_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = base
        .chars()
        .filter(|&c| !c.is_control() && c != '"' && c != '\\')
        .take(160)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "document".to_string()
    } else {
        trimmed.to_string()
    }
}

fn extract_boundary(ct: &str) -> Option<String> {
    for part in ct.split(';') {
        let p = part.trim();
        if p.len() >= 9 && p[..9].eq_ignore_ascii_case("boundary=") {
            let b = p[9..].trim().trim_matches('"');
            if !b.is_empty() && b.len() <= 200 {
                return Some(b.to_string());
            }
        }
    }
    None
}

fn parse_multipart(body: &[u8], boundary: &str) -> Option<(String, Vec<u8>)> {
    let delim = format!("--{boundary}");
    let delim_bytes = delim.as_bytes();
    let mut pos = 0;

    while let Some(rel) = find_bytes(&body[pos..], delim_bytes) {
        let start = pos + rel + delim_bytes.len();
        if body[start..].starts_with(b"--") {
            break;
        }
        let part_start = if body[start..].starts_with(b"\r\n") {
            start + 2
        } else if body[start..].starts_with(b"\n") {
            start + 1
        } else {
            start
        };
        let next_rel = find_bytes(&body[part_start..], delim_bytes)?;
        let mut part_end = part_start + next_rel;
        if body[..part_end].ends_with(b"\r\n") {
            part_end -= 2;
        } else if body[..part_end].ends_with(b"\n") {
            part_end -= 1;
        }

        let part = &body[part_start..part_end];
        let hdr_sep = find_bytes(part, b"\r\n\r\n")
            .map(|i| (i, 4))
            .or_else(|| find_bytes(part, b"\n\n").map(|i| (i, 2)));
        if let Some((hi, slen)) = hdr_sep {
            let hdr_str = String::from_utf8_lossy(&part[..hi]);
            if hdr_str.to_lowercase().contains("filename=") {
                let fname = extract_filename_header(&hdr_str).unwrap_or_else(|| "upload.pdf".into());
                return Some((fname, part[hi + slen..].to_vec()));
            }
        }
        pos = part_end;
    }
    None
}

fn extract_filename_header(hdr: &str) -> Option<String> {
    let lower = hdr.to_ascii_lowercase();
    let idx = lower.find("filename=")?;
    let rest = &hdr[idx + 9..];
    if let Some(q) = rest.strip_prefix('"') {
        let end = q.find('"')?;
        Some(q[..end].to_string())
    } else {
        Some(
            rest.split([';', '\r', '\n'])
                .next()
                .unwrap_or("")
                .trim()
                .to_string(),
        )
    }
}

fn parse_byte_range(hdr: &str, total: u64) -> Option<(u64, u64)> {
    let r = hdr.trim().strip_prefix("bytes=")?;
    let (s, e) = r.split_once('-')?;
    if total == 0 {
        return None;
    }
    let start = if s.is_empty() {
        let suffix = e.parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        total.saturating_sub(suffix)
    } else {
        s.parse::<u64>().ok()?
    };
    let end = if e.is_empty() || s.is_empty() {
        total - 1
    } else {
        e.parse::<u64>().ok()?.min(total - 1)
    };
    if start <= end && start < total {
        Some((start, end))
    } else {
        None
    }
}

fn parse_query(q: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        map.insert(url_decode(k), url_decode(v));
    }
    map
}

fn url_decode(s: &str) -> String {
    let mut out = Vec::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Ok(hex), true) = (
                    std::str::from_utf8(&bytes[i + 1..i + 3]),
                    bytes[i + 1].is_ascii_hexdigit() && bytes[i + 2].is_ascii_hexdigit(),
                ) {
                    if let Ok(b) = u8::from_str_radix(hex, 16) {
                        out.push(b);
                        i += 3;
                        continue;
                    }
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_crlf_and_paths_in_filenames() {
        assert_eq!(sanitize_filename("../../evil\r\nX-Inject: 1\".pdf"), "evilX-Inject: 1.pdf");
        assert_eq!(sanitize_filename("C:\\tmp\\deck.pptx"), "deck.pptx");
        assert_eq!(sanitize_filename("\r\n\"\\"), "document");
    }

    #[test]
    fn parses_boundaries_filenames_and_ranges_safely() {
        assert_eq!(extract_boundary("multipart/form-data; BOUNDARY=\"abc123\"").as_deref(), Some("abc123"));
        assert!(extract_boundary("multipart/form-data; boundary=\"\"").is_none());
        assert_eq!(extract_boundary(&format!("multipart/form-data; boundary={}", "x".repeat(201))), None);
        assert_eq!(
            extract_filename_header("Content-Disposition: form-data; name=\"file\"; FILENAME=\"a.pdf\"").as_deref(),
            Some("a.pdf")
        );
        assert_eq!(parse_byte_range("bytes=0-7", 100), Some((0, 7)));
        assert_eq!(parse_byte_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_byte_range("bytes=-0", 100), None);
        assert_eq!(parse_byte_range("bytes=50-10", 100), None);
        assert_eq!(parse_byte_range("bytes=100-120", 100), None);
    }
}
