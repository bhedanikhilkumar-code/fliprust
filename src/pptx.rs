//! PPTX parser and vector SVG slide renderer.
//! Reads Office Open XML slides directly via `zip_reader` + `quick-xml`.

use crate::store::{
    sanitize_title, BookAnalytics, BookEntry, BookFormat, BookMeta, BookStore, Bookmark,
    MediaAsset, PageInfo,
};
use crate::zip_reader::ZipArchive;
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use std::collections::HashMap;
use std::path::PathBuf;

const EMU_PER_PX: f64 = 9525.0; // 914400 EMU/in ÷ 96 px/in

#[derive(Debug, Clone)]
struct ThemeColors {
    map: HashMap<String, String>,
}

impl ThemeColors {
    fn default_office() -> Self {
        let mut map = HashMap::new();
        map.insert("dk1".into(), "1E293B".into());
        map.insert("tx1".into(), "1E293B".into());
        map.insert("lt1".into(), "FFFFFF".into());
        map.insert("bg1".into(), "FFFFFF".into());
        map.insert("dk2".into(), "334155".into());
        map.insert("tx2".into(), "334155".into());
        map.insert("lt2".into(), "F1F5F9".into());
        map.insert("bg2".into(), "F1F5F9".into());
        map.insert("accent1".into(), "4F46E5".into());
        map.insert("accent2".into(), "0EA5E9".into());
        map.insert("accent3".into(), "10B981".into());
        map.insert("accent4".into(), "F59E0B".into());
        map.insert("accent5".into(), "EF4444".into());
        map.insert("accent6".into(), "8B5CF6".into());
        map.insert("hlink".into(), "2563EB".into());
        Self { map }
    }

    fn resolve(&self, key: &str) -> String {
        self.map
            .get(key)
            .cloned()
            .unwrap_or_else(|| "1E293B".into())
    }
}

pub fn parse_pptx(
    bytes: &[u8],
    id: String,
    filename: String,
    file_path: PathBuf,
) -> Result<BookEntry, String> {
    let zip = ZipArchive::from_bytes(bytes.to_vec())
        .map_err(|e| format!("Invalid PPTX archive: {e}"))?;

    if !zip.contains("ppt/presentation.xml") {
        return Err("Invalid PPTX file: missing ppt/presentation.xml".into());
    }

    // 1. Parse theme colors
    let theme = parse_theme(&zip);

    // 2. Parse presentation metadata (slide size + slide order)
    let pres_xml = zip
        .read_entry_string("ppt/presentation.xml")
        .map_err(|e| format!("Failed reading presentation.xml: {e}"))?;
    let pres_rels = parse_rels(&zip, "ppt/_rels/presentation.xml.rels");
    let (slide_w_px, slide_h_px, slide_rids) = parse_presentation(&pres_xml);

    // Resolve slide paths in presentation order
    let mut slide_paths: Vec<String> = Vec::new();
    for rid in slide_rids {
        if let Some(target) = pres_rels.get(&rid) {
            let norm = resolve_rel_path("ppt", target);
            if zip.contains(&norm) {
                slide_paths.push(norm);
            }
        }
    }

    // Fallback: scan ppt/slides/slide*.xml sorted numerically
    if slide_paths.is_empty() {
        let mut found: Vec<(usize, String)> = zip
            .entry_names()
            .iter()
            .filter_map(|name| {
                let lower = name.to_lowercase();
                if lower.starts_with("ppt/slides/slide") && lower.ends_with(".xml") {
                    let digits: String = name
                        .chars()
                        .skip("ppt/slides/slide".len())
                        .take_while(|c| c.is_ascii_digit())
                        .collect();
                    let num = digits.parse::<usize>().unwrap_or(9999);
                    Some((num, name.clone()))
                } else {
                    None
                }
            })
            .collect();
        found.sort_by_key(|x| x.0);
        slide_paths = found.into_iter().map(|x| x.1).collect();
    }

    if slide_paths.is_empty() {
        return Err("PPTX contains no slides".into());
    }
    slide_paths.truncate(500);

    // 3. Extract core title/author from docProps/core.xml
    let (core_title, core_author) = parse_core_props(&zip);
    let title = core_title.unwrap_or_else(|| sanitize_title(&filename));
    let author = core_author.unwrap_or_else(|| "Unknown".into());

    // 4. Extract media assets from ppt/media/* (capped total RAM budget)
    let mut media: HashMap<String, MediaAsset> = HashMap::new();
    let mut total_media_bytes = 0usize;
    const MAX_MEDIA_BYTES: usize = 48 * 1024 * 1024;
    for name in zip.entry_names() {
        if name.starts_with("ppt/media/") {
            if let Ok(data) = zip.read_entry(name) {
                if total_media_bytes.saturating_add(data.len()) > MAX_MEDIA_BYTES {
                    break;
                }
                total_media_bytes += data.len();
                let short = name.trim_start_matches("ppt/media/").to_string();
                let ct = guess_image_mime(&short).to_string();
                media.insert(
                    short,
                    MediaAsset {
                        content_type: ct,
                        data,
                    },
                );
            }
        }
    }

    // 5. Render each slide to crisp vector SVG + extract text, notes & bookmarks
    let aspect_ratio = if slide_w_px.is_finite() && slide_h_px.is_finite() && slide_h_px > 0.0 {
        (slide_w_px / slide_h_px).clamp(0.4, 3.0)
    } else {
        16.0 / 9.0
    };

    let mut pages = Vec::with_capacity(slide_paths.len());
    let mut svg_pages = Vec::with_capacity(slide_paths.len());
    let mut page_texts = Vec::with_capacity(slide_paths.len());
    let mut bookmarks = Vec::new();

    for (idx, spath) in slide_paths.iter().enumerate() {
        let slide_num = idx + 1;
        let slide_xml = zip.read_entry_string(spath).unwrap_or_default();
        let file_name = spath.rsplit('/').next().unwrap_or("slide.xml");
        let rels_path = format!("ppt/slides/_rels/{file_name}.rels");
        let rels = parse_rels(&zip, &rels_path);

        // Speaker notes
        let notes = rels
            .values()
            .find(|t| t.to_lowercase().contains("notesslide"))
            .and_then(|t| {
                let np = resolve_rel_path("ppt/slides", t);
                zip.read_entry_string(&np).ok()
            })
            .map(|xml| extract_plain_text(&xml))
            .filter(|s| !s.trim().is_empty());

        let rendered = render_slide_svg(
            &slide_xml,
            &rels,
            &theme,
            &id,
            slide_w_px,
            slide_h_px,
            slide_num,
            slide_paths.len(),
        );

        let bookmark_title = rendered
            .first_heading
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("Slide {slide_num}"));

        bookmarks.push(Bookmark {
            title: truncate_chars(&bookmark_title, 48),
            page: slide_num,
            level: 0,
        });

        let mut full_text = rendered.plain_text;
        if let Some(ref n) = notes {
            full_text.push('\n');
            full_text.push_str(n);
        }

        pages.push(PageInfo {
            number: slide_num,
            width: slide_w_px,
            height: slide_h_px,
            label: format!("Slide {slide_num}"),
            notes,
        });
        svg_pages.push(rendered.svg);
        page_texts.push(full_text);
    }

    let meta = BookMeta {
        id,
        title,
        filename,
        format: BookFormat::Pptx,
        page_count: pages.len(),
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
        media,
        analytics: BookAnalytics::default(),
    })
}

fn parse_core_props(zip: &ZipArchive) -> (Option<String>, Option<String>) {
    let xml = match zip.read_entry_string("docProps/core.xml") {
        Ok(s) => s,
        Err(_) => return (None, None),
    };
    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(true);
    let mut title = None;
    let mut author = None;
    let mut cur_tag = String::new();
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                cur_tag = local_name(e.name().as_ref());
            }
            Ok(Event::Text(t)) => {
                let txt = t.unescape().unwrap_or_default().trim().to_string();
                if !txt.is_empty() {
                    if cur_tag == "title" && title.is_none() {
                        title = Some(txt);
                    } else if cur_tag == "creator" && author.is_none() {
                        author = Some(txt);
                    }
                }
            }
            Ok(Event::End(_)) => cur_tag.clear(),
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    (title, author)
}

fn parse_theme(zip: &ZipArchive) -> ThemeColors {
    let mut theme = ThemeColors::default_office();
    let xml = match zip.read_entry_string("ppt/theme/theme1.xml") {
        Ok(s) => s,
        Err(_) => return theme,
    };
    let mut reader = Reader::from_str(&xml);
    let mut in_clr_scheme = false;
    let mut cur_slot = String::new();
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                if name == "clrScheme" {
                    in_clr_scheme = true;
                } else if in_clr_scheme && cur_slot.is_empty() {
                    cur_slot = name;
                }
            }
            Ok(Event::Empty(e)) if in_clr_scheme && !cur_slot.is_empty() => {
                let name = local_name(e.name().as_ref());
                if name == "srgbClr" {
                    if let Some(val) = attr_val(&e, "val") {
                        theme.map.insert(cur_slot.clone(), val);
                    }
                } else if name == "sysClr" {
                    if let Some(val) = attr_val(&e, "lastClr").or_else(|| attr_val(&e, "val")) {
                        if val.len() == 6 && val.chars().all(|c| c.is_ascii_hexdigit()) {
                            theme.map.insert(cur_slot.clone(), val);
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = local_name(e.name().as_ref());
                if name == "clrScheme" {
                    in_clr_scheme = false;
                } else if name == cur_slot {
                    cur_slot.clear();
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    theme
}

fn parse_rels(zip: &ZipArchive, path: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let xml = match zip.read_entry_string(path) {
        Ok(s) => s,
        Err(_) => return map,
    };
    let mut reader = Reader::from_str(&xml);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e)) => {
                if local_name(e.name().as_ref()) == "Relationship" {
                    if let (Some(id), Some(target)) = (attr_val(&e, "Id"), attr_val(&e, "Target")) {
                        map.insert(id, target);
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    map
}

fn parse_presentation(xml: &str) -> (f64, f64, Vec<String>) {
    let mut w = 1280.0;
    let mut h = 720.0;
    let mut rids = Vec::new();
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                if name == "sldSz" {
                    if let (Some(cx), Some(cy)) = (attr_val(&e, "cx"), attr_val(&e, "cy")) {
                        if let (Ok(cxv), Ok(cyv)) = (cx.parse::<f64>(), cy.parse::<f64>()) {
                            w = (cxv / EMU_PER_PX).clamp(320.0, 2560.0);
                            h = (cyv / EMU_PER_PX).clamp(240.0, 1920.0);
                        }
                    }
                } else if name == "sldId" {
                    if let Some(rid) = attr_val(&e, "id").or_else(|| attr_val(&e, "r:id")) {
                        // Prefer r:id attribute (namespace prefixed)
                        let real_rid = e
                            .attributes()
                            .flatten()
                            .find(|a| a.key.as_ref() == b"r:id")
                            .map(|a| String::from_utf8_lossy(&a.value).into_owned())
                            .unwrap_or(rid);
                        if real_rid.starts_with("rId") {
                            rids.push(real_rid);
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    (w, h, rids)
}

#[derive(Default, Clone)]
struct TextRun {
    text: String,
    size_px: f64,
    bold: bool,
    italic: bool,
    color: Option<String>,
}

#[derive(Default, Clone)]
struct Paragraph {
    runs: Vec<TextRun>,
    align: String, // left, center, right
    bullet: bool,
}

#[derive(Default, Clone)]
struct SlideShape {
    kind: ShapeKind,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    rot_deg: f64,
    prst_geom: String,
    fill: Option<String>,
    stroke: Option<String>,
    stroke_w: f64,
    image_file: Option<String>,
    paragraphs: Vec<Paragraph>,
    table_rows: Vec<Vec<String>>,
    is_title: bool,
}

#[derive(Default, Clone, PartialEq)]
enum ShapeKind {
    #[default]
    Shape,
    Picture,
    Table,
}

struct RenderedSlide {
    svg: String,
    plain_text: String,
    first_heading: Option<String>,
}

#[allow(clippy::too_many_arguments)]
fn render_slide_svg(
    xml: &str,
    rels: &HashMap<String, String>,
    theme: &ThemeColors,
    book_id: &str,
    sw: f64,
    sh: f64,
    slide_num: usize,
    total_slides: usize,
) -> RenderedSlide {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();

    let mut bg_color = "FFFFFF".to_string();
    let mut bg_grad: Option<(String, String)> = None;
    let mut bg_image: Option<String> = None;

    let mut shapes: Vec<SlideShape> = Vec::new();
    let mut cur_shape: Option<SlideShape> = None;
    let mut cur_para: Option<Paragraph> = None;
    let mut cur_run: Option<TextRun> = None;

    let mut in_bg = false;
    let mut in_tx_body = false;
    let mut in_sp_pr = false;
    let mut in_solid_fill = false;
    let mut in_ln = false;
    let mut in_grad = false;
    let mut in_run_pr = false;
    let mut in_text = false;
    let mut in_tbl = false;
    let mut cur_row: Vec<String> = Vec::new();
    let mut cur_cell_text = String::new();
    let mut in_tc = false;
    let mut grad_colors: Vec<String> = Vec::new();

    // Color state target
    let mut fill_target = FillTarget::None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                match name.as_str() {
                    "bg" => in_bg = true,
                    "sp" => cur_shape = Some(SlideShape { kind: ShapeKind::Shape, ..Default::default() }),
                    "pic" => cur_shape = Some(SlideShape { kind: ShapeKind::Picture, ..Default::default() }),
                    "graphicFrame" => cur_shape = Some(SlideShape { kind: ShapeKind::Table, ..Default::default() }),
                    "tbl" => in_tbl = true,
                    "tr" if in_tbl => cur_row.clear(),
                    "tc" if in_tbl => {
                        in_tc = true;
                        cur_cell_text.clear();
                    }
                    "spPr" => in_sp_pr = true,
                    "txBody" => in_tx_body = true,
                    "p" if in_tx_body && cur_shape.is_some() => {
                        cur_para = Some(Paragraph {
                            align: "left".into(),
                            ..Default::default()
                        });
                    }
                    "pPr" => {
                        if let Some(p) = cur_para.as_mut() {
                            apply_ppr(&e, p);
                        }
                    }
                    "r" if cur_para.is_some() => {
                        cur_run = Some(TextRun {
                            size_px: 18.0,
                            ..Default::default()
                        });
                    }
                    "rPr" => {
                        if let Some(r) = cur_run.as_mut() {
                            in_run_pr = true;
                            apply_rpr(&e, r);
                        }
                    }
                    "t" => in_text = true,
                    "solidFill" => {
                        in_solid_fill = true;
                        fill_target = if in_run_pr {
                            FillTarget::RunText
                        } else if in_ln {
                            FillTarget::Stroke
                        } else if in_bg {
                            FillTarget::Background
                        } else if in_sp_pr {
                            FillTarget::ShapeFill
                        } else {
                            FillTarget::None
                        };
                    }
                    "gradFill" => {
                        in_grad = true;
                        grad_colors.clear();
                    }
                    "ln" if in_sp_pr => {
                        in_ln = true;
                        if let (Some(sh_mut), Some(wv)) = (cur_shape.as_mut(), attr_val(&e, "w")) {
                            if let Ok(emu) = wv.parse::<f64>() {
                                if emu.is_finite() {
                                    sh_mut.stroke_w = (emu / EMU_PER_PX).clamp(0.5, 16.0);
                                }
                            }
                        }
                    }
                    "xfrm" => {
                        if let (Some(s), Some(rot)) = (cur_shape.as_mut(), attr_val(&e, "rot")) {
                            if let Ok(r) = rot.parse::<f64>() {
                                if r.is_finite() {
                                    s.rot_deg = r / 60000.0;
                                }
                            }
                        }
                    }
                    "prstGeom" => {
                        if let (Some(s), Some(p)) = (cur_shape.as_mut(), attr_val(&e, "prst")) {
                            s.prst_geom = p;
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let name = local_name(e.name().as_ref());
                match name.as_str() {
                    "ph" => {
                        if let (Some(s), Some(t)) = (cur_shape.as_mut(), attr_val(&e, "type")) {
                            if t == "title" || t == "ctrTitle" {
                                s.is_title = true;
                            }
                        }
                    }
                    "prstGeom" => {
                        if let (Some(s), Some(p)) = (cur_shape.as_mut(), attr_val(&e, "prst")) {
                            s.prst_geom = p;
                        }
                    }
                    "off" => {
                        if let Some(s) = cur_shape.as_mut() {
                            if let Some(x) = attr_val(&e, "x").and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite()) {
                                s.x = x / EMU_PER_PX;
                            }
                            if let Some(y) = attr_val(&e, "y").and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite()) {
                                s.y = y / EMU_PER_PX;
                            }
                        }
                    }
                    "ext" if !in_bg => {
                        if let Some(s) = cur_shape.as_mut() {
                            if s.w == 0.0 && s.h == 0.0 {
                                if let Some(cx) = attr_val(&e, "cx").and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite()) {
                                    s.w = cx / EMU_PER_PX;
                                }
                                if let Some(cy) = attr_val(&e, "cy").and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite()) {
                                    s.h = cy / EMU_PER_PX;
                                }
                            }
                        }
                    }
                    "pPr" => {
                        if let Some(p) = cur_para.as_mut() {
                            apply_ppr(&e, p);
                        }
                    }
                    "buChar" | "buAutoNum" => {
                        if let Some(p) = cur_para.as_mut() {
                            p.bullet = true;
                        }
                    }
                    "buNone" => {
                        if let Some(p) = cur_para.as_mut() {
                            p.bullet = false;
                        }
                    }
                    "rPr" => {
                        if let Some(r) = cur_run.as_mut() {
                            apply_rpr(&e, r);
                        }
                    }
                    "srgbClr" | "schemeClr" => {
                        let hex = if name == "srgbClr" {
                            attr_val(&e, "val").filter(|h| is_valid_hex(h))
                        } else {
                            attr_val(&e, "val").map(|k| theme.resolve(&k))
                        };
                        if let Some(h) = hex {
                            if in_grad {
                                grad_colors.push(h);
                            } else if in_solid_fill {
                                match fill_target {
                                    FillTarget::Background => bg_color = h,
                                    FillTarget::ShapeFill => {
                                        if let Some(s) = cur_shape.as_mut() {
                                            s.fill = Some(h);
                                        }
                                    }
                                    FillTarget::Stroke => {
                                        if let Some(s) = cur_shape.as_mut() {
                                            s.stroke = Some(h);
                                        }
                                    }
                                    FillTarget::RunText => {
                                        if let Some(r) = cur_run.as_mut() {
                                            r.color = Some(h);
                                        }
                                    }
                                    FillTarget::None => {}
                                }
                            }
                        }
                    }
                    "blip" => {
                        let rid = e
                            .attributes()
                            .flatten()
                            .find(|a| a.key.as_ref() == b"r:embed" || a.key.as_ref() == b"r:link")
                            .map(|a| String::from_utf8_lossy(&a.value).into_owned());
                        if let Some(r) = rid {
                            if let Some(target) = rels.get(&r) {
                                let short = target.rsplit(['/', '\\']).next().unwrap_or(target).to_string();
                                if in_bg {
                                    bg_image = Some(short);
                                } else if let Some(s) = cur_shape.as_mut() {
                                    s.image_file = Some(short);
                                }
                            }
                        }
                    }
                    "br" => {
                        if let Some(p) = cur_para.as_mut() {
                            p.runs.push(TextRun {
                                text: "\n".into(),
                                size_px: 16.0,
                                ..Default::default()
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(t)) if in_text => {
                let txt = t.unescape().unwrap_or_default().into_owned();
                if in_tc {
                    if !cur_cell_text.is_empty() {
                        cur_cell_text.push(' ');
                    }
                    cur_cell_text.push_str(&txt);
                } else if let Some(r) = cur_run.as_mut() {
                    r.text.push_str(&txt);
                }
            }
            Ok(Event::End(e)) => {
                let name = local_name(e.name().as_ref());
                match name.as_str() {
                    "t" => in_text = false,
                    "rPr" => in_run_pr = false,
                    "r" => {
                        if let (Some(p), Some(r)) = (cur_para.as_mut(), cur_run.take()) {
                            if !r.text.is_empty() {
                                p.runs.push(r);
                            }
                        }
                    }
                    "p" => {
                        if let (Some(s), Some(p)) = (cur_shape.as_mut(), cur_para.take()) {
                            s.paragraphs.push(p);
                        }
                    }
                    "solidFill" => {
                        in_solid_fill = false;
                        fill_target = FillTarget::None;
                    }
                    "gradFill" => {
                        if in_bg && grad_colors.len() >= 2 {
                            if let (Some(first), Some(last)) = (grad_colors.first(), grad_colors.last()) {
                                bg_grad = Some((first.clone(), last.clone()));
                            }
                        } else if let (Some(s), Some(first)) = (cur_shape.as_mut(), grad_colors.first()) {
                            s.fill = Some(first.clone());
                        }
                        in_grad = false;
                    }
                    "ln" => in_ln = false,
                    "spPr" => in_sp_pr = false,
                    "txBody" => in_tx_body = false,
                    "tc" => {
                        if in_tbl {
                            cur_row.push(cur_cell_text.trim().to_string());
                            in_tc = false;
                        }
                    }
                    "tr" => {
                        if in_tbl && !cur_row.is_empty() {
                            if let Some(s) = cur_shape.as_mut() {
                                s.table_rows.push(cur_row.clone());
                            }
                            cur_row.clear();
                        }
                    }
                    "tbl" => in_tbl = false,
                    "sp" | "pic" | "graphicFrame" => {
                        if let Some(s) = cur_shape.take() {
                            shapes.push(s);
                        }
                    }
                    "bg" => in_bg = false,
                    _ => {}
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    // Build SVG document
    let mut defs = String::new();
    let mut body = String::new();
    let mut plain_text = String::new();
    let mut first_heading: Option<String> = None;

    if let Some((c1, c2)) = bg_grad {
        defs.push_str(&format!(
            r##"<linearGradient id="sbg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#{c1}"/><stop offset="100%" stop-color="#{c2}"/></linearGradient>"##
        ));
        body.push_str(&format!(r#"<rect width="{sw:.1}" height="{sh:.1}" fill="url(#sbg)"/>"#));
    } else {
        body.push_str(&format!(r##"<rect width="{sw:.1}" height="{sh:.1}" fill="#{bg_color}"/>"##));
    }

    if let Some(img) = bg_image {
        body.push_str(&format!(
            r#"<image href="/api/books/{book_id}/media/{}" x="0" y="0" width="{sw:.1}" height="{sh:.1}" preserveAspectRatio="xMidYMid slice"/>"#,
            xml_esc(&img)
        ));
    }

    let is_dark_bg = is_dark_hex(&bg_color);
    let default_text_hex = if is_dark_bg { "F8FAFC" } else { "0F172A" };

    for shape in &shapes {
        let mut group = String::new();
        let has_rot = shape.rot_deg.abs() > 0.1;
        if has_rot {
            let cx = shape.x + shape.w / 2.0;
            let cy = shape.y + shape.h / 2.0;
            group.push_str(&format!(r#"<g transform="rotate({:.2} {cx:.1} {cy:.1})">"#, shape.rot_deg));
        }

        // Background geometry for shapes
        if shape.kind == ShapeKind::Shape && shape.w > 1.0 && shape.h > 1.0 {
            let fill_attr = shape
                .fill
                .as_deref()
                .map(|c| format!("#{c}"))
                .unwrap_or_else(|| "none".into());
            let stroke_attr = shape
                .stroke
                .as_deref()
                .map(|c| format!("#{c}"))
                .unwrap_or_else(|| "none".into());
            let sw_attr = if shape.stroke.is_some() {
                shape.stroke_w.max(1.0)
            } else {
                0.0
            };

            if fill_attr != "none" || stroke_attr != "none" {
                match shape.prst_geom.as_str() {
                    "ellipse" | "oval" => {
                        let cx = shape.x + shape.w / 2.0;
                        let cy = shape.y + shape.h / 2.0;
                        group.push_str(&format!(
                            r#"<ellipse cx="{cx:.1}" cy="{cy:.1}" rx="{:.1}" ry="{:.1}" fill="{fill_attr}" stroke="{stroke_attr}" stroke-width="{sw_attr:.1}"/>"#,
                            shape.w / 2.0,
                            shape.h / 2.0
                        ));
                    }
                    "roundRect" => {
                        let rx = (shape.w.min(shape.h) * 0.12).clamp(4.0, 24.0);
                        group.push_str(&format!(
                            r#"<rect x="{:.1}" y="{:.1}" width="{:.1}" height="{:.1}" rx="{rx:.1}" fill="{fill_attr}" stroke="{stroke_attr}" stroke-width="{sw_attr:.1}"/>"#,
                            shape.x, shape.y, shape.w, shape.h
                        ));
                    }
                    "triangle" | "rtTriangle" => {
                        let p1 = format!("{:.1},{:.1}", shape.x + shape.w / 2.0, shape.y);
                        let p2 = format!("{:.1},{:.1}", shape.x + shape.w, shape.y + shape.h);
                        let p3 = format!("{:.1},{:.1}", shape.x, shape.y + shape.h);
                        group.push_str(&format!(
                            r#"<polygon points="{p1} {p2} {p3}" fill="{fill_attr}" stroke="{stroke_attr}" stroke-width="{sw_attr:.1}"/>"#
                        ));
                    }
                    "diamond" => {
                        let p1 = format!("{:.1},{:.1}", shape.x + shape.w / 2.0, shape.y);
                        let p2 = format!("{:.1},{:.1}", shape.x + shape.w, shape.y + shape.h / 2.0);
                        let p3 = format!("{:.1},{:.1}", shape.x + shape.w / 2.0, shape.y + shape.h);
                        let p4 = format!("{:.1},{:.1}", shape.x, shape.y + shape.h / 2.0);
                        group.push_str(&format!(
                            r#"<polygon points="{p1} {p2} {p3} {p4}" fill="{fill_attr}" stroke="{stroke_attr}" stroke-width="{sw_attr:.1}"/>"#
                        ));
                    }
                    "line" | "straightConnector1" => {
                        group.push_str(&format!(
                            r#"<line x1="{:.1}" y1="{:.1}" x2="{:.1}" y2="{:.1}" stroke="{stroke_attr}" stroke-width="{:.1}"/>"#,
                            shape.x,
                            shape.y,
                            shape.x + shape.w,
                            shape.y + shape.h,
                            sw_attr.max(1.5)
                        ));
                    }
                    _ => {
                        group.push_str(&format!(
                            r#"<rect x="{:.1}" y="{:.1}" width="{:.1}" height="{:.1}" fill="{fill_attr}" stroke="{stroke_attr}" stroke-width="{sw_attr:.1}"/>"#,
                            shape.x, shape.y, shape.w, shape.h
                        ));
                    }
                }
            }
        }

        // Embedded picture
        if shape.kind == ShapeKind::Picture {
            if let Some(ref img) = shape.image_file {
                let w = if shape.w > 1.0 { shape.w } else { sw * 0.6 };
                let h = if shape.h > 1.0 { shape.h } else { sh * 0.6 };
                group.push_str(&format!(
                    r#"<image href="/api/books/{book_id}/media/{}" x="{:.1}" y="{:.1}" width="{w:.1}" height="{h:.1}" preserveAspectRatio="xMidYMid meet"/>"#,
                    xml_esc(img),
                    shape.x,
                    shape.y
                ));
            }
        }

        // Table rendering
        if shape.kind == ShapeKind::Table && !shape.table_rows.is_empty() {
            let tx = if shape.x > 0.0 { shape.x } else { 60.0 };
            let ty = if shape.y > 0.0 { shape.y } else { 140.0 };
            let tw = if shape.w > 10.0 { shape.w } else { sw - 120.0 };
            let th = if shape.h > 10.0 { shape.h } else { (shape.table_rows.len() as f64) * 44.0 };
            let rows = shape.table_rows.len() as f64;
            let cols = shape.table_rows.iter().map(|r| r.len()).max().unwrap_or(1).max(1) as f64;
            let cw = tw / cols;
            let rh = (th / rows).max(30.0);

            for (ri, row) in shape.table_rows.iter().enumerate() {
                for (ci, cell) in row.iter().enumerate() {
                    let cx = tx + (ci as f64) * cw;
                    let cy = ty + (ri as f64) * rh;
                    let fill = if ri == 0 {
                        format!("#{}", theme.resolve("accent1"))
                    } else if ri % 2 == 0 {
                        "#F1F5F9".into()
                    } else {
                        "#FFFFFF".into()
                    };
                    let tcol = if ri == 0 { "#FFFFFF" } else { "#1E293B" };
                    let fw = if ri == 0 { "700" } else { "400" };
                    group.push_str(&format!(
                        r##"<rect x="{cx:.1}" y="{cy:.1}" width="{cw:.1}" height="{rh:.1}" fill="{fill}" stroke="#CBD5E1" stroke-width="1"/>"##
                    ));
                    group.push_str(&format!(
                        r#"<text x="{:.1}" y="{:.1}" font-family="system-ui, sans-serif" font-size="14" font-weight="{fw}" fill="{tcol}">{}</text>"#,
                        cx + 10.0,
                        cy + rh / 2.0 + 5.0,
                        xml_esc(&truncate_chars(cell, 40))
                    ));
                    if !cell.is_empty() {
                        plain_text.push_str(cell);
                        plain_text.push(' ');
                    }
                }
            }
        }

        // Text paragraphs inside shape
        if !shape.paragraphs.is_empty() && shape.w > 2.0 && shape.h > 2.0 {
            let mut cur_y = shape.y + 16.0;
            let pad_x = 12.0;
            let max_w = (shape.w - pad_x * 2.0).max(40.0);
            let shape_is_dark = shape.fill.as_deref().map(is_dark_hex).unwrap_or(is_dark_bg);
            let fallback_color = if shape_is_dark { "FFFFFF" } else { default_text_hex };

            for para in &shape.paragraphs {
                let para_text: String = para.runs.iter().map(|r| r.text.as_str()).collect();
                let trimmed = para_text.trim();
                if trimmed.is_empty() {
                    cur_y += 14.0;
                    continue;
                }
                if first_heading.is_none() && (shape.is_title || trimmed.len() >= 2) {
                    first_heading = Some(trimmed.to_string());
                }
                if !plain_text.is_empty() {
                    plain_text.push('\n');
                }
                plain_text.push_str(trimmed);

                let base_size = para
                    .runs
                    .iter()
                    .map(|r| r.size_px)
                    .fold(0.0f64, f64::max)
                    .clamp(11.0, 72.0);
                let bold = para.runs.iter().any(|r| r.bold) || shape.is_title;
                let italic = para.runs.iter().any(|r| r.italic);
                let col = para
                    .runs
                    .iter()
                    .find_map(|r| r.color.as_deref())
                    .unwrap_or(fallback_color);

                let prefix = if para.bullet { "• " } else { "" };
                let full = format!("{prefix}{trimmed}");
                let avg_char_w = base_size * 0.54;
                let chars_per_line = (max_w / avg_char_w).max(10.0) as usize;

                let (anchor, tx) = match para.align.as_str() {
                    "ctr" | "center" => ("middle", shape.x + shape.w / 2.0),
                    "r" | "right" => ("end", shape.x + shape.w - pad_x),
                    _ => ("start", shape.x + pad_x),
                };
                let fw = if bold { "700" } else { "400" };
                let fs = if italic { "italic" } else { "normal" };
                let line_h = base_size * 1.28;

                if cur_y < shape.y + base_size {
                    cur_y = shape.y + base_size + 6.0;
                }

                for line in wrap_text(&full, chars_per_line) {
                    if cur_y > shape.y + shape.h + base_size {
                        break;
                    }
                    group.push_str(&format!(
                        r##"<text x="{tx:.1}" y="{cur_y:.1}" text-anchor="{anchor}" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="{base_size:.1}" font-weight="{fw}" font-style="{fs}" fill="#{col}">{}</text>"##,
                        xml_esc(&line)
                    ));
                    cur_y += line_h;
                }
                cur_y += 6.0;
            }
        }

        if has_rot {
            group.push_str("</g>");
        }
        body.push_str(&group);
    }

    // Subtle slide number badge in bottom-right
    body.push_str(&format!(
        r#"<text x="{:.1}" y="{:.1}" text-anchor="end" font-family="system-ui, sans-serif" font-size="13" fill="rgba(100,116,139,0.65)">{slide_num} / {total_slides}</text>"#,
        sw - 24.0,
        sh - 18.0
    ));

    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {sw:.0} {sh:.0}" width="{sw:.0}" height="{sh:.0}"><defs>{defs}</defs>{body}</svg>"#
    );

    RenderedSlide {
        svg,
        plain_text,
        first_heading,
    }
}

#[derive(PartialEq)]
enum FillTarget {
    None,
    Background,
    ShapeFill,
    Stroke,
    RunText,
}

fn apply_ppr(e: &BytesStart<'_>, para: &mut Paragraph) {
    if let Some(a) = attr_val(e, "algn") {
        para.align = a;
    }
}

fn apply_rpr(e: &BytesStart<'_>, run: &mut TextRun) {
    if let Some(sz) = attr_val(e, "sz").and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite()) {
        // OOXML sz is hundredths of a point; 1pt = 1.333px
        run.size_px = ((sz / 100.0) * 1.333).clamp(10.0, 72.0);
    }
    if let Some(b) = attr_val(e, "b") {
        run.bold = b == "1" || b.eq_ignore_ascii_case("true");
    }
    if let Some(i) = attr_val(e, "i") {
        run.italic = i == "1" || i.eq_ignore_ascii_case("true");
    }
}

fn extract_plain_text(xml: &str) -> String {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut in_t = false;
    let mut out = String::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) if local_name(e.name().as_ref()) == "t" => in_t = true,
            Ok(Event::Text(t)) if in_t => {
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push_str(&t.unescape().unwrap_or_default());
            }
            Ok(Event::End(e)) if local_name(e.name().as_ref()) == "t" => in_t = false,
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    out.trim().to_string()
}

fn local_name(raw: &[u8]) -> String {
    let s = String::from_utf8_lossy(raw);
    s.rsplit(':').next().unwrap_or(&s).to_string()
}

fn attr_val(e: &BytesStart<'_>, key: &str) -> Option<String> {
    e.attributes()
        .flatten()
        .find(|a| a.key.as_ref() == key.as_bytes())
        .map(|a| String::from_utf8_lossy(&a.value).into_owned())
}

fn resolve_rel_path(base_dir: &str, target: &str) -> String {
    let t = target.replace('\\', "/");
    if let Some(stripped) = t.strip_prefix('/') {
        return stripped.to_string();
    }
    let mut parts: Vec<&str> = base_dir.split('/').collect();
    for seg in t.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn wrap_text(s: &str, max_chars: usize) -> Vec<String> {
    let mut lines = Vec::new();
    for raw_line in s.split('\n') {
        let mut cur = String::new();
        for word in raw_line.split_whitespace() {
            if cur.chars().count() + word.chars().count() + 1 > max_chars && !cur.is_empty() {
                lines.push(std::mem::take(&mut cur));
            }
            if !cur.is_empty() {
                cur.push(' ');
            }
            cur.push_str(word);
        }
        if !cur.is_empty() {
            lines.push(cur);
        }
    }
    if lines.is_empty() && !s.is_empty() {
        lines.push(s.to_string());
    }
    lines
}

fn is_valid_hex(hex: &str) -> bool {
    let h = hex.trim_start_matches('#');
    (h.len() == 6 || h.len() == 3) && h.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_dark_hex(hex: &str) -> bool {
    let h = hex.trim_start_matches('#');
    if h.len() != 6 || !h.is_ascii() {
        return false;
    }
    let r = u8::from_str_radix(&h[0..2], 16).unwrap_or(255) as f64;
    let g = u8::from_str_radix(&h[2..4], 16).unwrap_or(255) as f64;
    let b = u8::from_str_radix(&h[4..6], 16).unwrap_or(255) as f64;
    (0.299 * r + 0.587 * g + 0.114 * b) < 128.0
}

fn guess_image_mime(name: &str) -> &'static str {
    let lower = name.to_lowercase();
    if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else {
        "application/octet-stream"
    }
}

fn truncate_chars(s: &str, max_len: usize) -> String {
    let mut chars = s.chars();
    let collected: String = chars.by_ref().take(max_len).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

fn xml_esc(s: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn build_zip(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut cd = Vec::new();
        for (name, content) in files {
            let off = out.len() as u32;
            let nb = name.as_bytes();
            out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&(content.len() as u32).to_le_bytes());
            out.extend_from_slice(&(content.len() as u32).to_le_bytes());
            out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(nb);
            out.extend_from_slice(content);

            cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&(content.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(content.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&off.to_le_bytes());
            cd.extend_from_slice(nb);
        }
        let cd_off = out.len() as u32;
        out.extend_from_slice(&cd);
        let cd_sz = cd.len() as u32;
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(files.len() as u16).to_le_bytes());
        out.extend_from_slice(&(files.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_sz.to_le_bytes());
        out.extend_from_slice(&cd_off.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn parses_minimal_pptx_and_renders_svg() {
        let pres = br#"<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>"#;
        let rels = br#"<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>"#;
        let slide = br#"<p:sld><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill></p:bgPr></p:bg><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="600000" y="600000"/><a:ext cx="9000000" cy="1800000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="4000" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>Hello PPTX Deck</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#;
        let raw = build_zip(&[
            ("ppt/presentation.xml", pres),
            ("ppt/_rels/presentation.xml.rels", rels),
            ("ppt/slides/slide1.xml", slide),
        ]);
        let entry = parse_pptx(&raw, "p1".into(), "deck.pptx".into(), PathBuf::from("deck.pptx")).unwrap();
        assert_eq!(entry.meta.page_count, 1);
        assert!(entry.meta.aspect_ratio > 1.7 && entry.meta.aspect_ratio < 1.85);
        assert_eq!(entry.meta.bookmarks[0].title, "Hello PPTX Deck");
        assert!(entry.svg_pages[0].contains("Hello PPTX Deck"));
        assert!(entry.page_texts[0].contains("Hello PPTX Deck"));
    }

    #[test]
    fn guards_non_ascii_hex_and_orphan_xml_tags() {
        assert!(!is_dark_hex("ééé"));
        assert!(!is_valid_hex("\" onload=\"alert(1)"));
        assert!(is_valid_hex("0F172A"));
        assert!(!xml_esc("ok\x00\x07bad").contains('\x00'));

        let pres = br#"<p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>"#;
        let rels = br#"<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>"#;
        let slide = r#"<p:sld><p:cSld><p:spTree><a:pPr algn="ctr"/><a:rPr sz="NaN"/><a:off x="NaN" y="0"/><p:sp><p:spPr><a:xfrm rot="inf"/><a:solidFill><a:srgbClr val="ééé"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr sz="2400"><a:solidFill><a:srgbClr val="&quot;x&quot;"/></a:solidFill></a:rPr><a:t>Safe&#x7;Text</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#.as_bytes();
        let raw = build_zip(&[
            ("ppt/presentation.xml", pres),
            ("ppt/_rels/presentation.xml.rels", rels),
            ("ppt/slides/slide1.xml", slide),
        ]);
        let entry = parse_pptx(&raw, "p2".into(), "weird.pptx".into(), PathBuf::from("weird.pptx")).unwrap();
        assert_eq!(entry.meta.page_count, 1);
        assert!(!entry.svg_pages[0].contains("onload="));
        assert!(!entry.svg_pages[0].contains('\x07'));
    }
}
