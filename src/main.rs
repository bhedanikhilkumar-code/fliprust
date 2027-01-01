mod demo;
mod pdf;
mod pptx;
mod server;
mod store;
mod zip_reader;

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use store::BookStore;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut host = "0.0.0.0".to_string();
    let mut port: u16 = 8080;
    let mut data_dir = PathBuf::from("data");
    let mut initial_files: Vec<PathBuf> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                print_help();
                return;
            }
            "--host" if i + 1 < args.len() => {
                host = args[i + 1].clone();
                i += 1;
            }
            "-p" | "--port" if i + 1 < args.len() => {
                port = args[i + 1].parse::<u16>().unwrap_or(8080);
                i += 1;
            }
            "--data" if i + 1 < args.len() => {
                data_dir = PathBuf::from(&args[i + 1]);
                i += 1;
            }
            other if !other.starts_with('-') => {
                initial_files.push(PathBuf::from(other));
            }
            _ => {}
        }
        i += 1;
    }

    let store = Arc::new(BookStore::new(data_dir));

    // Load persisted books + built-in showcase demo
    store.load_persisted();
    store.insert(demo::build_demo_book());

    // Optionally pre-load CLI PDF/PPTX files
    for path in initial_files {
        if let Err(e) = preload_file(&store, &path) {
            eprintln!("[fliprust] skipped {}: {e}", path.display());
        }
    }

    let addr = format!("{host}:{port}");
    println!("╔════════════════════════════════════════════════════════╗");
    println!("║  FlipRust v{} — Responsive 3D Flipbook Viewer       ║", env!("CARGO_PKG_VERSION"));
    println!("╠════════════════════════════════════════════════════════╣");
    println!("║  Local URL : http://127.0.0.1:{port:<24}║");
    println!("║  Bind Addr : http://{addr:<34}║");
    println!("║  Formats   : PDF & PPTX                               ║");
    println!("║  Library   : {} book(s) ready                         ║", store.list_meta().len());
    println!("╚════════════════════════════════════════════════════════╝");

    if let Err(e) = server::serve(&addr, store) {
        eprintln!("[fliprust] server failed on {addr}: {e}");
        std::process::exit(1);
    }
}

fn preload_file(store: &BookStore, path: &Path) -> Result<(), String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let filename = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("document")
        .to_string();
    let lower = filename.to_lowercase();
    let id = BookStore::generate_id();
    let is_pdf = lower.ends_with(".pdf") || bytes.starts_with(b"%PDF");
    let ext = if is_pdf { "pdf" } else { "pptx" };
    let dst = store.upload_path_for(&id, ext);
    fs::write(&dst, &bytes).map_err(|e| e.to_string())?;

    let entry = if is_pdf {
        pdf::parse_pdf(&bytes, id, filename, dst)?
    } else {
        pptx::parse_pptx(&bytes, id, filename, dst)?
    };
    println!("[fliprust] loaded '{}' ({} pages)", entry.meta.title, entry.meta.page_count);
    store.insert(entry);
    Ok(())
}

fn print_help() {
    println!(
        "FlipRust — Fast Responsive 3D Flipbook Viewer\n\n\
         USAGE:\n\
         \tfliprust [OPTIONS] [FILE.pdf|FILE.pptx ...]\n\n\
         OPTIONS:\n\
         \t-p, --port <PORT>   Port to listen on (default: 8080)\n\
         \t    --host <HOST>   Host interface to bind (default: 0.0.0.0)\n\
         \t    --data <DIR>    Storage directory for uploads (default: data)\n\
         \t-h, --help          Show this help message"
    );
}
