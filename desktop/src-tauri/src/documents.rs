use calamine::{open_workbook_auto, Data, Reader};
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::time::UNIX_EPOCH;
use zip::ZipArchive;

const MAX_DOCUMENT_BYTES: u64 = 35 * 1024 * 1024;
const MAX_DOCX_XML_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PPTX_SLIDE_XML_BYTES: u64 = 4 * 1024 * 1024;
const DEFAULT_DOC_MAX_CHARS: usize = 10_000;
const HARD_DOC_MAX_CHARS: usize = 28_000;
const DEFAULT_TABLE_MAX_ROWS: usize = 80;
const HARD_TABLE_MAX_ROWS: usize = 200;
const MAX_INSPECT_ENTRIES: usize = 1_500;
const MAX_INSPECT_TREE_LINES: usize = 120;

#[derive(Serialize)]
pub struct ExtCount {
    pub ext: String,
    pub count: usize,
}

#[derive(Serialize)]
pub struct RecentFileInfo {
    pub path: String,
    pub size: u64,
    pub modified_unix: u64,
}

#[derive(Serialize)]
pub struct InspectFolderResult {
    pub path: String,
    pub is_git_repo: bool,
    pub total_files: usize,
    pub total_dirs: usize,
    pub total_bytes: u64,
    pub by_extension: Vec<ExtCount>,
    pub recent_files: Vec<RecentFileInfo>,
    pub tree: Vec<String>,
    pub truncated: bool,
}

#[derive(Serialize)]
pub struct ReadDocumentResult {
    pub path: String,
    pub format: String,
    pub content: String,
    pub total_chars: usize,
    pub offset_chars: usize,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheets: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_sheet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_rows: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

pub fn detect_is_git_repo(root: &Path) -> bool {
    let mut cur = Some(root);
    let mut hops = 0usize;
    while let Some(dir) = cur {
        if dir.join(".git").exists() {
            return true;
        }
        hops += 1;
        if hops > 12 {
            break;
        }
        cur = dir.parent();
    }
    false
}

fn format_size_short(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn rel_slash(root: &Path, p: &Path) -> String {
    p.strip_prefix(root)
        .unwrap_or(p)
        .to_string_lossy()
        .replace('\\', "/")
}

pub fn inspect_folder_impl(
    canonical_root: &Path,
    target_dir: &Path,
    max_depth: usize,
    skip_dirs: &[&str],
) -> Result<InspectFolderResult, String> {
    if !target_dir.is_dir() {
        return Err("Указанный путь не является папкой".to_string());
    }

    let is_git_repo = detect_is_git_repo(canonical_root);
    let mut total_files = 0usize;
    let mut total_dirs = 0usize;
    let mut total_bytes = 0u64;
    let mut ext_counts: HashMap<String, usize> = HashMap::new();
    let mut recent: Vec<RecentFileInfo> = Vec::new();
    let mut tree: Vec<String> = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;

    #[allow(clippy::too_many_arguments)]
    fn walk(
        root: &Path,
        dir: &Path,
        depth: usize,
        max_depth: usize,
        skip_dirs: &[&str],
        total_files: &mut usize,
        total_dirs: &mut usize,
        total_bytes: &mut u64,
        ext_counts: &mut HashMap<String, usize>,
        recent: &mut Vec<RecentFileInfo>,
        tree: &mut Vec<String>,
        visited: &mut usize,
        truncated: &mut bool,
    ) {
        if *visited >= MAX_INSPECT_ENTRIES {
            *truncated = true;
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by(|a, b| {
            let a_dir = a.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let b_dir = b.file_type().map(|t| t.is_dir()).unwrap_or(false);
            b_dir
                .cmp(&a_dir)
                .then_with(|| a.file_name().to_string_lossy().to_lowercase().cmp(&b.file_name().to_string_lossy().to_lowercase()))
        });

        let indent = "  ".repeat(depth);
        for entry in entries {
            if *visited >= MAX_INSPECT_ENTRIES {
                *truncated = true;
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if skip_dirs.iter().any(|s| *s == name) {
                    continue;
                }
                *visited += 1;
                *total_dirs += 1;
                if tree.len() < MAX_INSPECT_TREE_LINES {
                    tree.push(format!("{indent}{name}/"));
                } else {
                    *truncated = true;
                }
                if depth + 1 < max_depth {
                    walk(
                        root,
                        &path,
                        depth + 1,
                        max_depth,
                        skip_dirs,
                        total_files,
                        total_dirs,
                        total_bytes,
                        ext_counts,
                        recent,
                        tree,
                        visited,
                        truncated,
                    );
                }
            } else if ft.is_file() {
                *visited += 1;
                *total_files += 1;
                let meta = entry.metadata().ok();
                let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                *total_bytes = total_bytes.saturating_add(size);

                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| format!(".{}", e.to_lowercase()))
                    .unwrap_or_else(|| "(без расширения)".to_string());
                *ext_counts.entry(ext).or_insert(0) += 1;

                let modified_unix = meta
                    .as_ref()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                recent.push(RecentFileInfo {
                    path: rel_slash(root, &path),
                    size,
                    modified_unix,
                });

                if tree.len() < MAX_INSPECT_TREE_LINES {
                    tree.push(format!("{indent}{name} ({})", format_size_short(size)));
                } else {
                    *truncated = true;
                }
            }
        }
    }

    walk(
        canonical_root,
        target_dir,
        0,
        max_depth.clamp(1, 4),
        skip_dirs,
        &mut total_files,
        &mut total_dirs,
        &mut total_bytes,
        &mut ext_counts,
        &mut recent,
        &mut tree,
        &mut visited,
        &mut truncated,
    );

    let mut by_extension: Vec<ExtCount> = ext_counts
        .into_iter()
        .map(|(ext, count)| ExtCount { ext, count })
        .collect();
    by_extension.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.ext.cmp(&b.ext)));
    by_extension.truncate(12);

    recent.sort_by(|a, b| b.modified_unix.cmp(&a.modified_unix));
    recent.truncate(8);

    Ok(InspectFolderResult {
        path: rel_slash(canonical_root, target_dir),
        is_git_repo,
        total_files,
        total_dirs,
        total_bytes,
        by_extension,
        recent_files: recent,
        tree,
        truncated,
    })
}

fn slice_chars(text: &str, offset_chars: usize, max_chars: usize) -> (String, usize, bool) {
    let total_chars = text.chars().count();
    if offset_chars >= total_chars {
        return (String::new(), total_chars, false);
    }
    let taken: String = text.chars().skip(offset_chars).take(max_chars).collect();
    let truncated = offset_chars + max_chars < total_chars;
    (taken, total_chars, truncated)
}

fn collapse_blank_lines(input: &str) -> String {
    let mut out = String::with_capacity(input.len().min(64 * 1024));
    let mut blank_streak = 0usize;
    for line in input.lines() {
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            blank_streak += 1;
            if blank_streak <= 1 && !out.is_empty() {
                out.push('\n');
            }
        } else {
            blank_streak = 0;
            out.push_str(trimmed);
            out.push('\n');
        }
    }
    out.trim().to_string()
}

fn extract_docx_text(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|e| format!("Не удалось открыть DOCX: {e}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("Файл не является корректным DOCX-архивом: {e}"))?;
    let mut xml = String::new();
    {
        let doc = archive
            .by_name("word/document.xml")
            .map_err(|_| "В DOCX не найден word/document.xml".to_string())?;
        let mut limited = doc.take(MAX_DOCX_XML_BYTES + 1);
        limited
            .read_to_string(&mut xml)
            .map_err(|e| format!("Ошибка чтения word/document.xml: {e}"))?;
        if xml.len() as u64 > MAX_DOCX_XML_BYTES {
            return Err("Содержимое DOCX превышает безопасный лимит (16 МБ XML).".to_string());
        }
    }

    let mut reader = XmlReader::from_str(&xml);
    let mut buf = Vec::new();
    let mut out = String::new();
    let mut in_text = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                if local.as_ref() == b"t" {
                    in_text = true;
                }
            }
            Ok(Event::Empty(e)) => {
                let local = e.local_name();
                if local.as_ref() == b"tab" {
                    out.push('\t');
                } else if local.as_ref() == b"br" || local.as_ref() == b"cr" {
                    out.push('\n');
                }
            }
            Ok(Event::Text(e)) => {
                if in_text {
                    if let Ok(t) = e.unescape() {
                        out.push_str(&t);
                    }
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                if local.as_ref() == b"t" {
                    in_text = false;
                } else if local.as_ref() == b"tc" {
                    out.push('\t');
                } else if local.as_ref() == b"p" || local.as_ref() == b"tr" {
                    out.push('\n');
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Ошибка разбора DOCX XML: {e}")),
            _ => {}
        }
        buf.clear();
    }

    Ok(collapse_blank_lines(&out))
}

fn extract_pptx_text(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|e| format!("Не удалось открыть PPTX: {e}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("Файл не является корректным PPTX-архивом: {e}"))?;

    let mut slide_entries: Vec<(usize, String)> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            let name = entry.name().to_string();
            if let Some(rest) = name.strip_prefix("ppt/slides/slide") {
                if let Some(num_str) = rest.strip_suffix(".xml") {
                    if let Ok(num) = num_str.parse::<usize>() {
                        slide_entries.push((num, name));
                    }
                }
            }
        }
    }
    slide_entries.sort_by_key(|(num, _)| *num);
    if slide_entries.is_empty() {
        return Err("В презентации PPTX не найдено слайдов".to_string());
    }

    let mut all_out = String::new();
    for (num, entry_name) in slide_entries {
        let mut xml = String::new();
        {
            let Ok(slide) = archive.by_name(&entry_name) else {
                continue;
            };
            let mut limited = slide.take(MAX_PPTX_SLIDE_XML_BYTES + 1);
            if limited.read_to_string(&mut xml).is_err() || xml.len() as u64 > MAX_PPTX_SLIDE_XML_BYTES {
                continue;
            }
        }

        let mut reader = XmlReader::from_str(&xml);
        let mut buf = Vec::new();
        let mut slide_text = String::new();
        let mut in_text = false;

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => {
                    if e.local_name().as_ref() == b"t" {
                        in_text = true;
                    }
                }
                Ok(Event::Empty(e)) => {
                    if e.local_name().as_ref() == b"br" {
                        slide_text.push('\n');
                    }
                }
                Ok(Event::Text(e)) => {
                    if in_text {
                        if let Ok(t) = e.unescape() {
                            slide_text.push_str(&t);
                        }
                    }
                }
                Ok(Event::End(e)) => {
                    let local = e.local_name();
                    if local.as_ref() == b"t" {
                        in_text = false;
                    } else if local.as_ref() == b"p" {
                        slide_text.push('\n');
                    }
                }
                Ok(Event::Eof) => break,
                Err(_) => break,
                _ => {}
            }
            buf.clear();
        }

        let cleaned = collapse_blank_lines(&slide_text);
        all_out.push_str(&format!("--- Слайд {num} ---\n"));
        if cleaned.is_empty() {
            all_out.push_str("(без текста)\n\n");
        } else {
            all_out.push_str(&cleaned);
            all_out.push_str("\n\n");
        }
    }

    Ok(all_out.trim().to_string())
}

fn extract_pdf_text(path: &Path) -> Result<(String, Option<String>), String> {
    let path_owned = path.to_path_buf();
    let res = std::panic::catch_unwind(move || pdf_extract::extract_text(&path_owned));
    match res {
        Ok(Ok(raw)) => {
            let cleaned = collapse_blank_lines(&raw);
            let non_ws = cleaned.chars().filter(|c| !c.is_whitespace()).count();
            if non_ws < 15 {
                Ok((
                    cleaned,
                    Some(
                        "Текст в PDF почти не найден — возможно, это скан или изображение без текстового слоя."
                            .to_string(),
                    ),
                ))
            } else {
                Ok((cleaned, None))
            }
        }
        Ok(Err(e)) => Err(format!("Не удалось извлечь текст из PDF: {e}")),
        Err(_) => Err("Не удалось разобрать структуру этого PDF-файла (нестандартный формат).".to_string()),
    }
}

fn cell_to_string(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.replace(['\r', '\n'], " ").trim().to_string(),
        Data::Float(f) => {
            if f.fract().abs() < 1e-9 && f.abs() < 1e15 {
                format!("{}", *f as i64)
            } else {
                format!("{f}")
            }
        }
        Data::Int(i) => i.to_string(),
        Data::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Data::DateTime(dt) => format!("{dt}"),
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("#{e:?}"),
    }
}

fn extract_spreadsheet(
    path: &Path,
    rel_path: &str,
    ext: &str,
    sheet: Option<String>,
    start_row: usize,
    max_rows: usize,
    max_chars: usize,
) -> Result<ReadDocumentResult, String> {
    let mut wb =
        open_workbook_auto(path).map_err(|e| format!("Не удалось открыть таблицу ({ext}): {e}"))?;
    let sheet_names = wb.sheet_names().to_vec();
    if sheet_names.is_empty() {
        return Err("В таблице нет ни одного листа".to_string());
    }
    let active_sheet = match sheet {
        Some(ref name) if !name.trim().is_empty() => {
            let target = name.trim();
            if sheet_names.iter().any(|s| s == target) {
                target.to_string()
            } else {
                return Err(format!(
                    "Лист «{target}» не найден. Доступные листы: {}",
                    sheet_names.join(", ")
                ));
            }
        }
        _ => sheet_names[0].clone(),
    };

    let range = wb
        .worksheet_range(&active_sheet)
        .map_err(|e| format!("Не удалось прочитать лист «{active_sheet}»: {e}"))?;

    let total_rows = range.height();
    let skip_rows = start_row.saturating_sub(1);
    let mut lines: Vec<String> = Vec::new();
    let mut char_count = 0usize;
    let mut truncated = false;
    let mut rows_emitted = 0usize;

    for (idx, row) in range.rows().enumerate().skip(skip_rows) {
        if rows_emitted >= max_rows {
            truncated = true;
            break;
        }
        let cells: Vec<String> = row.iter().map(cell_to_string).collect();
        // Trim trailing empty cells for compact output
        let mut last_non_empty = cells.len();
        while last_non_empty > 0 && cells[last_non_empty - 1].is_empty() {
            last_non_empty -= 1;
        }
        let line = if last_non_empty == 0 {
            format!("{}: ", idx + 1)
        } else {
            format!("{}: {}", idx + 1, cells[..last_non_empty].join(" | "))
        };
        let remaining = max_chars.saturating_sub(char_count + usize::from(!lines.is_empty()));
        let length = line.chars().count();
        if length > remaining {
            truncated = true;
            if lines.is_empty() {
                lines.push(line.chars().take(remaining).collect());
            }
            break;
        }
        char_count += length + usize::from(!lines.is_empty());
        lines.push(line);
        rows_emitted += 1;
    }

    if skip_rows + rows_emitted < total_rows {
        truncated = true;
    }

    let content = lines.join("\n");
    let total_chars = content.chars().count();
    Ok(ReadDocumentResult {
        path: rel_path.to_string(),
        format: ext.to_string(),
        content,
        total_chars,
        offset_chars: 0,
        truncated,
        sheets: Some(sheet_names),
        active_sheet: Some(active_sheet),
        total_rows: Some(total_rows),
        note: None,
    })
}

fn extract_csv(
    path: &Path,
    rel_path: &str,
    ext: &str,
    start_row: usize,
    max_rows: usize,
    max_chars: usize,
) -> Result<ReadDocumentResult, String> {
    let file = File::open(path).map_err(|e| format!("Не удалось открыть {ext}: {e}"))?;
    let reader = BufReader::new(file);
    let skip_rows = start_row.saturating_sub(1);
    let mut lines: Vec<String> = Vec::new();
    let mut total_rows = 0usize;
    let mut char_count = 0usize;
    let mut truncated = false;

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("Ошибка чтения {ext}: {e}"))?;
        total_rows += 1;
        if total_rows <= skip_rows {
            continue;
        }
        if truncated || lines.len() >= max_rows {
            truncated = true;
            continue;
        }
        let formatted = format!("{total_rows}: {line}");
        let remaining = max_chars.saturating_sub(char_count + usize::from(!lines.is_empty()));
        let length = formatted.chars().count();
        if length > remaining {
            truncated = true;
            if lines.is_empty() {
                lines.push(formatted.chars().take(remaining).collect());
            }
            continue;
        }
        char_count += length + usize::from(!lines.is_empty());
        lines.push(formatted);
    }

    let content = lines.join("\n");
    let total_chars = content.chars().count();
    Ok(ReadDocumentResult {
        path: rel_path.to_string(),
        format: ext.to_string(),
        content,
        total_chars,
        offset_chars: 0,
        truncated,
        sheets: None,
        active_sheet: None,
        total_rows: Some(total_rows),
        note: None,
    })
}

pub fn read_document_impl(
    abs_path: &Path,
    rel_path: &str,
    sheet: Option<String>,
    start_row: Option<usize>,
    max_rows: Option<usize>,
    offset_chars: Option<usize>,
    max_chars: Option<usize>,
) -> Result<ReadDocumentResult, String> {
    let meta = fs::metadata(abs_path).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    if !meta.is_file() {
        return Err("Указанный путь не является файлом".to_string());
    }
    if meta.len() > MAX_DOCUMENT_BYTES {
        return Err(format!(
            "Файл слишком большой ({} МБ, максимум {} МБ)",
            meta.len() / (1024 * 1024),
            MAX_DOCUMENT_BYTES / (1024 * 1024)
        ));
    }

    let ext = abs_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();

    let eff_max_chars = max_chars
        .unwrap_or(DEFAULT_DOC_MAX_CHARS)
        .clamp(500, HARD_DOC_MAX_CHARS);
    let eff_offset = offset_chars.unwrap_or(0);
    let eff_start_row = start_row.unwrap_or(1).max(1);
    let eff_max_rows = max_rows
        .unwrap_or(DEFAULT_TABLE_MAX_ROWS)
        .clamp(1, HARD_TABLE_MAX_ROWS);

    match ext.as_str() {
        "xlsx" | "xls" | "ods" | "xlsb" => {
            extract_spreadsheet(abs_path, rel_path, &ext, sheet, eff_start_row, eff_max_rows, eff_max_chars)
        }
        "csv" | "tsv" => {
            extract_csv(abs_path, rel_path, &ext, eff_start_row, eff_max_rows, eff_max_chars)
        }
        "docx" => {
            let full = extract_docx_text(abs_path)?;
            let (content, total_chars, truncated) = slice_chars(&full, eff_offset, eff_max_chars);
            Ok(ReadDocumentResult {
                path: rel_path.to_string(),
                format: "docx".to_string(),
                content,
                total_chars,
                offset_chars: eff_offset,
                truncated,
                sheets: None,
                active_sheet: None,
                total_rows: None,
                note: None,
            })
        }
        "pptx" => {
            let full = extract_pptx_text(abs_path)?;
            let (content, total_chars, truncated) = slice_chars(&full, eff_offset, eff_max_chars);
            Ok(ReadDocumentResult {
                path: rel_path.to_string(),
                format: "pptx".to_string(),
                content,
                total_chars,
                offset_chars: eff_offset,
                truncated,
                sheets: None,
                active_sheet: None,
                total_rows: None,
                note: None,
            })
        }
        "pdf" => {
            let (full, note) = extract_pdf_text(abs_path)?;
            let (content, total_chars, truncated) = slice_chars(&full, eff_offset, eff_max_chars);
            Ok(ReadDocumentResult {
                path: rel_path.to_string(),
                format: "pdf".to_string(),
                content,
                total_chars,
                offset_chars: eff_offset,
                truncated,
                sheets: None,
                active_sheet: None,
                total_rows: None,
                note,
            })
        }
        _ => Err(format!(
            "Формат .{ext} не поддерживается read_document (поддерживаются pdf, docx, pptx, xlsx, xls, ods, csv, tsv). Для текстовых файлов используй read_file."
        )),
    }
}
