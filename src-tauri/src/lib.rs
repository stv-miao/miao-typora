//! Tauri 后端：为前端提供本地文件系统能力。
//!
//! 前端（Vue）运行在 WebView 沙箱中，无法直接读写磁盘，所有文件操作都通过
//! `invoke('命令名', 参数)` 调用这里用 #[tauri::command] 暴露的函数。
//! 这些命令在 run() 的 generate_handler! 里统一注册。
//!
//! 错误约定：所有命令返回 Result<T, String>，Err 里放可直接展示给用户的中文信息，
//! 前端收到后由 notify() 弹出提示。

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::ipc::Channel;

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

/// 上传给智能助手分析的附件。
/// kind = "text" 时 text 有值；kind = "image" 时 mime / data(base64) 有值；
/// kind = "skipped" 表示无法解析（note 给出原因），前端只展示提示不发送。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiAttachment {
    pub name: String,
    pub kind: String,
    pub text: Option<String>,
    pub mime: Option<String>,
    pub data: Option<String>,
    pub size: u64,
    pub note: Option<String>,
}

/// 单个文本附件最多注入 180KB，所有文本附件合计最多 500KB，防止撑爆模型上下文。
const MAX_TEXT_FILE: u64 = 180 * 1024;
const MAX_TEXT_TOTAL: u64 = 500 * 1024;
/// 单张图片最多 4MB，最多 4 张。
const MAX_IMAGE_FILE: u64 = 4 * 1024 * 1024;
const MAX_IMAGES: usize = 4;

fn image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

/// 读取用户在智能助手面板里选择的文件，转换为可注入对话的文本或图片。
/// 由用户通过系统文件对话框主动选择，路径属于显式授权，但仍限制体积避免 OOM。
#[tauri::command]
fn read_ai_attachments(paths: Vec<String>) -> Result<Vec<AiAttachment>, String> {
    let mut out = Vec::new();
    let mut text_total: u64 = 0;
    let mut image_count: usize = 0;

    for path in paths {
        let path = PathBuf::from(&path);
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("未命名文件")
            .to_string();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        let meta = match fs::metadata(&path) {
            Ok(m) if m.is_file() => m,
            _ => {
                out.push(AiAttachment {
                    name,
                    kind: "skipped".into(),
                    text: None,
                    mime: None,
                    data: None,
                    size: 0,
                    note: Some("文件不存在或无法读取".into()),
                });
                continue;
            }
        };
        let size = meta.len();

        if let Some(mime) = image_mime(&ext) {
            if image_count >= MAX_IMAGES {
                out.push(AiAttachment {
                    name,
                    kind: "skipped".into(),
                    text: None,
                    mime: None,
                    data: None,
                    size,
                    note: Some(format!("图片最多 {} 张", MAX_IMAGES)),
                });
                continue;
            }
            if size > MAX_IMAGE_FILE {
                out.push(AiAttachment {
                    name,
                    kind: "skipped".into(),
                    text: None,
                    mime: None,
                    data: None,
                    size,
                    note: Some("图片超过 4MB".into()),
                });
                continue;
            }
            match fs::read(&path) {
                Ok(bytes) => {
                    image_count += 1;
                    out.push(AiAttachment {
                        name,
                        kind: "image".into(),
                        text: None,
                        mime: Some(mime.to_string()),
                        data: Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
                        size,
                        note: None,
                    });
                }
                Err(e) => out.push(AiAttachment {
                    name,
                    kind: "skipped".into(),
                    text: None,
                    mime: None,
                    data: None,
                    size,
                    note: Some(format!("读取失败: {}", e)),
                }),
            }
            continue;
        }

        // 文本类文件：UTF-8 解码（去掉可能存在的 BOM），超过上限则截断并注明。
        let max_bytes = MAX_TEXT_FILE.min(MAX_TEXT_TOTAL.saturating_sub(text_total));
        if max_bytes == 0 {
            out.push(AiAttachment {
                name,
                kind: "skipped".into(),
                text: None,
                mime: None,
                data: None,
                size,
                note: Some("附件文本总量超过 500KB".into()),
            });
            continue;
        }
        let truncated = size > max_bytes;
        let read_len = size.min(max_bytes) as usize;
        let bytes = match fs::read(&path).and_then(|b| {
            if b.len() > read_len {
                // 按字节截断可能落在多字节字符中间，用 from_utf8_lossy 兜底
                Ok(b[..read_len].to_vec())
            } else {
                Ok(b)
            }
        }) {
            Ok(b) => b,
            Err(e) => {
                out.push(AiAttachment {
                    name,
                    kind: "skipped".into(),
                    text: None,
                    mime: None,
                    data: None,
                    size,
                    note: Some(format!("读取失败: {}", e)),
                });
                continue;
            }
        };
        match String::from_utf8(bytes) {
            Ok(text) => {
                let text = text.trim_start_matches('\u{feff}');
                text_total += text.len() as u64;
                let note = if truncated {
                    Some(format!("文件较大，仅读取前 {} KB", max_bytes / 1024))
                } else {
                    None
                };
                out.push(AiAttachment {
                    name,
                    kind: "text".into(),
                    text: Some(text.to_string()),
                    mime: None,
                    data: None,
                    size,
                    note,
                });
            }
            Err(_) => out.push(AiAttachment {
                name,
                kind: "skipped".into(),
                text: None,
                mime: None,
                data: None,
                size,
                note: Some("暂不支持解析该二进制格式，请上传 Markdown/文本/代码或图片".into()),
            }),
        }
    }
    Ok(out)
}

/// 发给模型的一条对话消息。content 既可以是纯字符串，也可以是多模态 parts 数组。
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub role: String,
    pub content: serde_json::Value,
}

/// 流式回传给前端的事件：delta（增量文本）/ done / error。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStreamEvent {
    pub kind: String,
    pub text: String,
}

/// 把 OpenAI 兼容的 base URL 规范为 chat/completions 端点。
fn chat_completions_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{}/chat/completions", trimmed)
    }
}

/// 调用 OpenAI 兼容的聊天补全接口（支持 SSE 流式输出，兼容本地 Ollama）。
/// API Key 由前端按当前选用模型传入，不落在后端日志或磁盘。
#[tauri::command]
async fn ai_chat(
    base_url: String,
    model_id: String,
    api_key: String,
    messages: Vec<ChatMessage>,
    on_event: Channel<AiStreamEvent>,
) -> Result<String, String> {
    let endpoint = chat_completions_url(&base_url);
    if endpoint == "/chat/completions" {
        return Err("请先填写接口地址 (base URL)".into());
    }
    if model_id.trim().is_empty() {
        return Err("请先填写模型 ID".into());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| format!("创建请求客户端失败: {}", e))?;

    let mut request = client.post(&endpoint).json(&serde_json::json!({
        "model": model_id.trim(),
        "messages": messages,
        "stream": true
    }));
    if !api_key.trim().is_empty() {
        request = request.bearer_auth(api_key.trim());
    }

    let mut response = request
        .send()
        .await
        .map_err(|e| format!("请求模型失败: {}", e))?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        let snippet: String = body.chars().take(400).collect();
        return Err(format!("模型返回错误 {}: {}", status, snippet));
    }

    let mut buffer = String::new();
    let mut full = String::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("读取模型响应失败: {}", e))?
    {
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buffer.find('\n') {
            let line = buffer[..pos].trim_end_matches('\r').to_string();
            buffer.drain(..pos + 1);
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else {
                continue;
            };
            if let Some(err) = value.get("error") {
                return Err(format!("模型返回错误: {}", err));
            }
            if let Some(delta) = value
                .pointer("/choices/0/delta/content")
                .and_then(|v| v.as_str())
            {
                if !delta.is_empty() {
                    full.push_str(delta);
                    let _ = on_event.send(AiStreamEvent {
                        kind: "delta".into(),
                        text: delta.into(),
                    });
                }
            }
        }
    }

    // 部分模型/本地服务不支持 SSE，会直接返回一段完整 JSON，这里兜底解析。
    if full.is_empty() {
        let rest = buffer.trim();
        let json_text = rest.strip_prefix("data:").unwrap_or(rest).trim();
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(json_text) {
            if let Some(content) = value
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
            {
                full = content.to_string();
                let _ = on_event.send(AiStreamEvent {
                    kind: "delta".into(),
                    text: full.clone(),
                });
            }
        }
    }

    let _ = on_event.send(AiStreamEvent {
        kind: "done".into(),
        text: String::new(),
    });
    Ok(full)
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
            copy_image_file,
            read_ai_attachments,
            ai_chat
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
