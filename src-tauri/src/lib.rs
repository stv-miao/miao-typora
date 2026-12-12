//! Tauri 后端：为前端提供本地文件系统能力。
//!
//! 前端（Vue）运行在 WebView 沙箱中，无法直接读写磁盘，所有文件操作都通过
//! `invoke('命令名', 参数)` 调用这里用 #[tauri::command] 暴露的函数。
//! 这些命令在 run() 的 generate_handler! 里统一注册。
//!
//! 错误约定：所有命令返回 Result<T, String>，Err 里放可直接展示给用户的中文信息，
//! 前端收到后由 notify() 弹出提示。

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

/// 文件树里的一条记录。
/// serialize 时用 camelCase，因为前端 JS 按 relativePath / isDir 读取。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub relative_path: String,
    pub is_dir: bool,
}

/// 递归列出 Markdown 文件时需要跳过的目录（依赖/构建产物/编辑器元数据）。
const IGNORED_DIRS: [&str; 8] = [
    ".git", "node_modules", "target", "dist", ".vscode", ".idea", ".cache", "vendor",
];

/// 读取文本文件（Markdown 正文）。空路径直接拒绝，避免误读目录。
#[tauri::command]
fn read_file(path: &str) -> Result<String, String> {
    if path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    fs::read_to_string(path).map_err(|e| format!("读取文件失败: {}", e))
}

/// 写入文本文件。若父目录不存在会先递归创建，方便保存到尚不存在的图片/输出目录。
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

/// 列出目录里的 Markdown 文件（.md / .markdown，大小写不敏感）。
/// recursive=None 时默认递归；结果按相对路径小写排序，前端直接按顺序渲染文件树。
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

/// collect_files 的内部递归实现。
/// 用 depth>8 做深度上限，防止误选到超深目录时递归过久；
/// 跳过以 "." 开头的条目与 IGNORED_DIRS，避免把 .git/node_modules 下的 md 全捞出来。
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

/// Tauri 应用入口：注册插件与全部 command，生成上下文并运行事件循环。
/// opener 插件用于「在系统默认程序打开链接/文件」，dialog 插件用于文件/文件夹选择框。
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
