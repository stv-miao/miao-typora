use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub relative_path: String,
    pub is_dir: bool,
}

const IGNORED_DIRS: [&str; 8] = [
    ".git", "node_modules", "target", "dist", ".vscode", ".idea", ".cache", "vendor",
];

#[tauri::command]
fn read_file(path: &str) -> Result<String, String> {
    if path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    fs::read_to_string(path).map_err(|e| format!("读取文件失败: {}", e))
}

#[tauri::command]
fn write_file(path: &str, content: &str) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let target = Path::new(path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?;
    }
    fs::write(target, content).map_err(|e| format!("保存文件失败: {}", e))
}

/// 写入二进制文件（用于导出 PDF 等非文本内容）。
#[tauri::command]
fn write_binary_file(path: &str, data: Vec<u8>) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let target = Path::new(path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?;
    }
    fs::write(target, data).map_err(|e| format!("保存文件失败: {}", e))
}

#[tauri::command]
fn list_markdown_files(dir: &str, recursive: Option<bool>) -> Result<Vec<FileEntry>, String> {
    let root = PathBuf::from(dir);
    if !root.is_dir() {
        return Err(format!("目录不存在或不是文件夹: {}", dir));
    }

    let mut entries = Vec::new();
    collect_files(&root, &root, recursive.unwrap_or(true), 0, &mut entries);
    entries.sort_by(|a, b| a.relative_path.to_lowercase().cmp(&b.relative_path.to_lowercase()));
    Ok(entries)
}

fn collect_files(
    root: &Path,
    current: &Path,
    recursive: bool,
    depth: usize,
    out: &mut Vec<FileEntry>,
) {
    if depth > 8 {
        return;
    }
    let Ok(read_dir) = fs::read_dir(current) else {
        return;
    };
    for item in read_dir.flatten() {
        let path = item.path();
        let name = item.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            if recursive && !IGNORED_DIRS.contains(&name.as_str()) {
                collect_files(root, &path, recursive, depth + 1, out);
            }
            continue;
        }
        let is_markdown = path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
            .unwrap_or(false);
        if !is_markdown {
            continue;
        }
        let relative_path = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .into_owned();
        out.push(FileEntry {
            name,
            path: path.to_string_lossy().into_owned(),
            relative_path,
            is_dir: false,
        });
    }
}

/// 把图片源文件复制到目标路径，返回实际写入的文件名（用于生成 Markdown 链接）。
/// 目标路径可以是绝对路径或相对于当前文档目录的相对路径（前端负责解析为绝对路径）。
#[tauri::command]
fn copy_image_file(source: &str, target_dir: &str, filename: &str) -> Result<String, String> {
    if source.trim().is_empty() || target_dir.trim().is_empty() || filename.trim().is_empty() {
        return Err("图片参数不能为空".into());
    }
    let src = Path::new(source);
    if !src.is_file() {
        return Err(format!("图片文件不存在: {}", source));
    }
    let dir = PathBuf::from(target_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("创建图片目录失败: {}", e))?;

    // 避免覆盖同名文件：追加 -1, -2 ... 后缀
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("");
    let stem = Path::new(filename).file_stem().and_then(|s| s.to_str()).unwrap_or("image");
    let mut final_name = filename.to_string();
    let mut counter = 1;
    while dir.join(&final_name).exists() {
        final_name = if ext.is_empty() {
            format!("{}-{}", stem, counter)
        } else {
            format!("{}-{}.{}", stem, counter, ext)
        };
        counter += 1;
    }

    let target = dir.join(&final_name);
    fs::copy(src, &target).map_err(|e| format!("复制图片失败: {}", e))?;
    Ok(final_name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            read_file,
            write_file,
            write_binary_file,
            list_markdown_files,
            copy_image_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
