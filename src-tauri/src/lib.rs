//! Tauri 后端：为前端提供本地文件系统能力。
//!
//! 前端（Vue）运行在 WebView 沙箱中，无法直接读写磁盘，所有文件操作都通过
//! `invoke('命令名', 参数)` 调用这里用 #[tauri::command] 暴露的函数。
//! 这些命令在 run() 的 generate_handler! 里统一注册。
//!
//! 错误约定：所有命令返回 Result<T, String>，Err 里放可直接展示给用户的中文信息，
//! 前端收到后由 notify() 弹出提示。
//!
//! 线程模型：所有涉及磁盘/网络/凭据库的命令都声明为 async，由 Tauri 放到异步
//! 线程池执行，避免阻塞窗口主线程（同步 command 会在主线程运行，读大文件或扫描
//! 目录树时整个窗口会卡住）。

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;
use tauri::{Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath as DialogFilePath};

mod pdf;
use pdf::PdfBuilder;

/// 文件树里的一条记录。
/// serialize 时用 camelCase，因为前端 JS 按 relativePath 读取。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub relative_path: String,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 规范化为可比较的绝对路径：解析符号链接与短路径；目标尚不存在时沿父目录
/// 向上找到最近存在的祖先再拼回尾部。相对路径或包含 `..` 的未存在路径直接拒绝。
fn normalize_path(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let mut current = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut base = loop {
        if let Ok(resolved) = fs::canonicalize(&current) {
            break resolved;
        }
        let name = current.file_name()?.to_os_string();
        tail.push(name);
        current = current.parent()?.to_path_buf();
    };
    for seg in tail.into_iter().rev() {
        base.push(seg);
    }
    Some(base)
}

fn same_path(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

/// path 是否等于 base 或位于 base 之下（Windows 下不区分大小写）。
fn path_within(path: &Path, base: &Path) -> bool {
    #[cfg(windows)]
    {
        let p = path.to_string_lossy().to_lowercase();
        let b = base.to_string_lossy().to_lowercase();
        let b = b.trim_end_matches(['\\', '/']);
        p == b
            || p.strip_prefix(b)
                .is_some_and(|rest| rest.starts_with('\\') || rest.starts_with('/'))
    }
    #[cfg(not(windows))]
    {
        path.starts_with(base)
    }
}

/// 已授权路径表：只有用户在原生对话框中主动选择的文件/目录（及其子路径）
/// 才允许前端读写，渲染层即使被注入也无法访问用户没选过的路径。
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct AuthorizedPaths {
    dirs: HashSet<PathBuf>,
    files: HashSet<PathBuf>,
}

struct AuthState {
    paths: Mutex<AuthorizedPaths>,
    /// 已加入 asset 协议范围的目录（避免每次保存都往 scope 里重复塞相同 pattern）
    asset_dirs: Mutex<HashSet<PathBuf>>,
    /// 授权表持久化位置（应用配置目录），重启后最近文件、图片目录仍可用
    store: Option<PathBuf>,
}

impl AuthState {
    fn load(app: &tauri::AppHandle) -> Self {
        let store = app
            .path()
            .app_config_dir()
            .ok()
            .map(|dir| dir.join("authorized-paths.json"));
        let mut paths = AuthorizedPaths::default();
        if let Some(file) = &store {
            if let Ok(raw) = fs::read_to_string(file) {
                if let Ok(loaded) = serde_json::from_str::<AuthorizedPaths>(&raw) {
                    paths = loaded;
                }
            }
        }
        Self {
            paths: Mutex::new(paths),
            asset_dirs: Mutex::new(HashSet::new()),
            store,
        }
    }

    fn persist(&self, snapshot: &AuthorizedPaths) {
        let Some(file) = &self.store else { return; };
        if let Ok(json) = serde_json::to_string_pretty(snapshot) {
            let _ = write_atomic(file, json.as_bytes());
        }
    }

    fn authorize_dir(&self, dir: &Path) -> bool {
        let Some(norm) = normalize_path(dir) else { return false; };
        let snapshot = {
            let mut guard = lock(&self.paths);
            if guard.dirs.insert(norm) {
                Some(guard.clone())
            } else {
                None
            }
        };
        if let Some(snapshot) = snapshot {
            self.persist(&snapshot);
        }
        true
    }

    fn authorize_file(&self, file: &Path) -> bool {
        let Some(norm) = normalize_path(file) else { return false; };
        let snapshot = {
            let mut guard = lock(&self.paths);
            if guard.files.insert(norm) {
                Some(guard.clone())
            } else {
                None
            }
        };
        if let Some(snapshot) = snapshot {
            self.persist(&snapshot);
        }
        true
    }

    /// 授权文件所在目录（打开/保存文档后，同目录文档、文件树与图片资源都可用）。
    fn authorize_parent(&self, target: &Path) -> bool {
        let dir = if target.is_dir() {
            target
        } else {
            target.parent().unwrap_or(target)
        };
        self.authorize_dir(dir)
    }

    fn is_allowed(&self, path: &Path) -> bool {
        let Some(norm) = normalize_path(path) else { return false; };
        let guard = lock(&self.paths);
        if guard.files.iter().any(|f| same_path(f, &norm)) {
            return true;
        }
        guard.dirs.iter().any(|dir| path_within(&norm, dir))
    }

    /// 把已授权目录加入 asset 协议范围（同一目录只放行一次），供 webview 加载文档图片。
    fn ensure_asset_dir(&self, app: &tauri::AppHandle, target: &Path) {
        let dir = if target.is_dir() {
            target
        } else {
            target.parent().unwrap_or(target)
        };
        let Some(norm) = normalize_path(dir) else { return; };
        {
            let mut allowed = lock(&self.asset_dirs);
            if !allowed.insert(norm) {
                return;
            }
        }
        let _ = app.asset_protocol_scope().allow_directory(dir, true);
    }

    /// 启动时把持久化的授权目录同步到 asset 协议范围，重启后文档内图片仍可显示。
    fn restore_asset_dirs(&self, app: &tauri::AppHandle) {
        let dirs: Vec<PathBuf> = lock(&self.paths).dirs.iter().cloned().collect();
        for dir in dirs {
            {
                let mut allowed = lock(&self.asset_dirs);
                if !allowed.insert(dir.clone()) {
                    continue;
                }
            }
            let _ = app.asset_protocol_scope().allow_directory(&dir, true);
        }
    }
}

/// 计算与目标文件同目录的临时文件名（同一卷内 rename 才是原子的）。
/// 返回 `(父目录, 临时文件路径)`。
fn temp_sibling(target: &Path) -> Result<(PathBuf, PathBuf), String> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty() && *n != "." && *n != "..")
        .ok_or_else(|| "无效的文件路径".to_string())?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".{}.{}.{}.tmp", name, std::process::id(), nanos));
    Ok((parent, tmp))
}

/// 原子写文件：先写同目录临时文件并刷盘，再 rename 覆盖目标。
/// 若直接 `fs::write` 覆盖原文件，写到一半崩溃/断电会把用户原稿截断。
fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let (parent, tmp) = temp_sibling(target)?;
    fs::create_dir_all(&parent).map_err(|e| format!("创建目录失败: {}", e))?;
    let result = (|| -> Result<(), String> {
        let mut file = File::create(&tmp).map_err(|e| format!("创建临时文件失败: {}", e))?;
        file.write_all(bytes).map_err(|e| format!("写入文件失败: {}", e))?;
        file.sync_all().map_err(|e| format!("写入文件失败: {}", e))?;
        drop(file);
        fs::rename(&tmp, target).map_err(|e| format!("保存文件失败: {}", e))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// 写入结果：实际落盘路径（用于成功提示里展示给用户）与字节数。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenFile {
    pub path: String,
    pub bytes: u64,
}

/// 写入后回读元数据，确认文件确实落盘且大小与写入字节数一致。
/// 若被磁盘/权限/安全软件等拦截，这里会直接报错而不是静默提示成功。
fn verify_written(target: &Path, expected: u64) -> Result<u64, String> {
    let meta = fs::metadata(target)
        .map_err(|e| format!("写入后未找到目标文件（可能被安全软件拦截）: {}", e))?;
    if !meta.is_file() {
        return Err("保存失败：目标路径不是文件".into());
    }
    if meta.len() != expected {
        return Err(format!(
            "文件写入不完整：期望 {} 字节，实际 {} 字节",
            expected,
            meta.len()
        ));
    }
    Ok(meta.len())
}

/// 展示用路径：Windows 的 canonicalize 会带 `\\?\` 前缀，提示里去掉更易读。
fn display_path(target: &Path) -> String {
    let resolved = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let text = resolved.to_string_lossy().into_owned();
    text.strip_prefix(r"\\?\").unwrap_or(text.as_str()).to_string()
}

fn dialog_path_to_string(path: DialogFilePath) -> Result<String, String> {
    path.into_path()
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|_| "无法解析所选路径".to_string())
}

/// 打开文档对话框：选中后授权文件所在目录并放行图片 scope，返回所选路径。
/// 所有磁盘路径都只能通过这里的原生对话框进入授权表，前端无法凭空声明一个路径。
#[tauri::command]
async fn pick_document(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Option<String>, String> {
    let Some(picked) = app
        .dialog()
        .file()
        .add_filter("Markdown", &["md", "markdown", "txt"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = dialog_path_to_string(picked)?;
    let target = PathBuf::from(&path);
    if !auth.authorize_parent(&target) {
        return Err("无效的文件路径".into());
    }
    auth.ensure_asset_dir(&app, &target);
    Ok(Some(path))
}

/// 选择文件夹（打开文件夹 / 选择图片保存目录）：授权该目录及其子路径。
#[tauri::command]
async fn pick_folder(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
    title: String,
) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file();
    if !title.trim().is_empty() {
        builder = builder.set_title(title);
    }
    let Some(picked) = builder.blocking_pick_folder() else {
        return Ok(None);
    };
    let path = dialog_path_to_string(picked)?;
    if !auth.authorize_dir(Path::new(&path)) {
        return Err("无效的目录路径".into());
    }
    Ok(Some(path))
}

/// 保存对话框（Markdown / HTML / PDF）：授权保存目标所在目录并返回所选路径。
/// `default_dir` 为可选的初始目录（通常是当前文档所在目录），避免对话框停在
/// 上一次使用过的无关目录、导致导出文件「找不到」。
#[tauri::command]
async fn pick_save_path(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
    file_name: String,
    kind: String,
    default_dir: Option<String>,
) -> Result<Option<String>, String> {
    let (filter_name, extensions): (&str, &[&str]) = match kind.as_str() {
        "html" => ("HTML", &["html", "htm"]),
        "pdf" => ("PDF", &["pdf"]),
        _ => ("Markdown", &["md", "markdown"]),
    };
    let mut builder = app.dialog().file().add_filter(filter_name, extensions);
    if let Some(dir) = default_dir.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        if Path::new(dir).is_dir() {
            builder = builder.set_directory(dir);
        }
    }
    if !file_name.trim().is_empty() {
        builder = builder.set_file_name(file_name);
    }
    let Some(picked) = builder.blocking_save_file() else {
        return Ok(None);
    };
    let path = dialog_path_to_string(picked)?;
    let target = PathBuf::from(&path);
    if !auth.authorize_parent(&target) {
        return Err("无效的保存路径".into());
    }
    Ok(Some(path))
}

/// 选择智能助手参考文件：逐个授权选中的文件本身（不放开整个目录）。
#[tauri::command]
async fn pick_attachment_files(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Vec<String>, String> {
    let Some(files) = app
        .dialog()
        .file()
        .add_filter(
            "文档与图片",
            &[
                "md", "markdown", "txt", "json", "csv", "tsv", "yaml", "yml", "xml", "html",
                "css", "scss", "js", "ts", "tsx", "vue", "py", "java", "c", "cpp", "go", "rs",
                "sql", "sh", "log", "png", "jpg", "jpeg", "gif", "webp", "bmp",
            ],
        )
        .add_filter("所有文件", &["*"])
        .blocking_pick_files()
    else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for file in files {
        let path = dialog_path_to_string(file)?;
        if auth.authorize_file(Path::new(&path)) {
            out.push(path);
        }
    }
    Ok(out)
}

/// 插入图片对话框：授权所选图片文件本身，并放行该文件的 asset 访问
/// （未复制到文档目录时页面会直接引用原图路径）。
#[tauri::command]
async fn pick_image(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
) -> Result<Option<String>, String> {
    let Some(picked) = app
        .dialog()
        .file()
        .add_filter("图片", &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = dialog_path_to_string(picked)?;
    if !auth.authorize_file(Path::new(&path)) {
        return Err("无效的图片路径".into());
    }
    let _ = app.asset_protocol_scope().allow_file(&path);
    Ok(Some(path))
}

/// 读取文本文件（Markdown 正文）。空路径直接拒绝，避免误读目录。
/// 只放行 Markdown / 纯文本扩展名，且路径必须在用户授权范围内。
#[tauri::command]
async fn read_file(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
    path: String,
) -> Result<String, String> {
    if path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let target = Path::new(&path);
    let is_text = target
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown" | "txt"))
        .unwrap_or(false);
    if !is_text {
        return Err("只能读取 Markdown / 纯文本文件".into());
    }
    if !auth.is_allowed(target) {
        return Err("该路径尚未授权访问，请通过「打开」对话框重新选择文件".into());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {}", e))?;
    let mut text = String::from_utf8(bytes)
        .map_err(|_| "文件不是有效的 UTF-8 编码，请先转换编码后再打开".to_string())?;
    // 去掉 UTF-8 BOM：否则首行 `# 标题` 会带上 \u{FEFF}，前端正则识别不到标题
    if let Some(stripped) = text.strip_prefix('\u{feff}') {
        text = stripped.to_string();
    }
    auth.ensure_asset_dir(&app, target);
    Ok(text)
}

/// 写入文本文件。若父目录不存在会先递归创建，方便保存到尚不存在的图片/输出目录。
/// 采用「临时文件 + rename」原子写入，避免写坏原稿；同时限制扩展名和授权范围。
#[tauri::command]
async fn write_file(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
    path: String,
    content: String,
) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let target = Path::new(&path);
    let writable = target
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "md" | "markdown" | "txt" | "html" | "htm"
            )
        })
        .unwrap_or(false);
    if !writable {
        return Err("只能写入 Markdown / 纯文本 / HTML 文件".into());
    }
    if !auth.is_allowed(target) {
        return Err("该路径尚未授权访问，请通过「保存 / 导出」对话框重新选择保存位置".into());
    }
    write_atomic(target, content.as_bytes())?;
    auth.ensure_asset_dir(&app, target);
    Ok(())
}

/// 正在进行的流式 PDF 导出会话（同一时刻只允许一个）。
struct PdfSession {
    builder: PdfBuilder,
    tmp: PathBuf,
    target: PathBuf,
}

/// PDF 导出会话状态：前端依次调用 pdf_begin / pdf_append_page / pdf_finish
/// （出错或取消时调用 pdf_cancel）。逐页 JPEG 直接流式写入磁盘上的临时文件，
/// 前端与后端都不在内存里累积整份 PDF，避免大文档导出后内存长时间居高不下。
#[derive(Default)]
struct PdfState {
    session: Mutex<Option<PdfSession>>,
}

/// 丢弃当前 PDF 导出会话并删除未写完的临时文件。
fn abort_pdf_session(pdf: &PdfState) {
    let session = lock(&pdf.session).take();
    if let Some(session) = session {
        // 先关闭文件句柄再删，Windows 上才删得掉
        let tmp = session.tmp.clone();
        drop(session);
        let _ = fs::remove_file(&tmp);
    }
}

/// 开始一次流式 PDF 导出：校验目标路径已授权后，在同目录创建临时文件并写入 PDF 头。
#[tauri::command]
async fn pdf_begin(
    auth: State<'_, AuthState>,
    pdf: State<'_, PdfState>,
    path: String,
) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let target = PathBuf::from(&path);
    let is_pdf = target
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if !is_pdf {
        return Err("PDF 导出仅支持 .pdf 文件".into());
    }
    if !auth.is_allowed(&target) {
        return Err("该路径尚未授权访问，请通过「导出」对话框重新选择保存位置".into());
    }
    // 若上一次导出异常中断留下会话，先清理掉半成品
    abort_pdf_session(&pdf);
    let (parent, tmp) = temp_sibling(&target)?;
    fs::create_dir_all(&parent).map_err(|e| format!("创建目录失败: {}", e))?;
    let builder = PdfBuilder::create(&tmp)?;
    *lock(&pdf.session) = Some(PdfSession {
        builder,
        tmp,
        target,
    });
    Ok(())
}

/// 追加一页到当前 PDF 会话。
///
/// 请求体是单页 JPEG 的原始字节（`InvokeBody::Raw`），页面参数放在请求头里：
/// `x-page-width` / `x-page-height`（绘制尺寸 pt）、`x-page-x` / `x-page-y`
/// （图片左上角在页面上的位置，距左、距顶，单位为 pt）。
#[tauri::command]
async fn pdf_append_page(
    pdf: State<'_, PdfState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let jpeg = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes,
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("写入 PDF 页面需要以二进制方式传输图像数据".into());
        }
    };
    let headers = request.headers();
    let param = |name: &str| -> Result<f32, String> {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .and_then(|text| text.parse::<f32>().ok())
            .filter(|value| value.is_finite())
            .ok_or_else(|| format!("缺少或无效的页面参数: {}", name))
    };
    let width_pt = param("x-page-width")?;
    let height_pt = param("x-page-height")?;
    let x_pt = param("x-page-x")?;
    let y_pt = param("x-page-y")?;

    let result = {
        let mut guard = lock(&pdf.session);
        match guard.as_mut() {
            Some(session) => session
                .builder
                .add_jpeg_page(jpeg, width_pt, height_pt, x_pt, y_pt),
            None => Err("PDF 导出会话尚未开始".to_string()),
        }
    };
    if result.is_err() {
        // 单页失败后整个会话已不可用，直接清理临时文件
        abort_pdf_session(&pdf);
    }
    result
}

/// 结束当前 PDF 会话：写完目录、交叉引用表与 trailer，原子改名到目标路径，
/// 回读校验后返回落盘路径与大小。任何一步失败都会删除临时文件。
#[tauri::command]
async fn pdf_finish(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
    pdf: State<'_, PdfState>,
) -> Result<WrittenFile, String> {
    let Some(session) = lock(&pdf.session).take() else {
        return Err("PDF 导出会话尚未开始".into());
    };
    let PdfSession {
        builder,
        tmp,
        target,
    } = session;
    let bytes = match builder.finish() {
        Ok(bytes) => bytes,
        Err(err) => {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
    };
    if let Err(err) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存 PDF 失败: {}", err));
    }
    let verified = verify_written(&target, bytes)?;
    auth.ensure_asset_dir(&app, &target);
    Ok(WrittenFile {
        path: display_path(&target),
        bytes: verified,
    })
}

/// 取消当前 PDF 导出：关闭文件并删除临时文件（用户中途关闭或渲染出错时调用）。
#[tauri::command]
async fn pdf_cancel(pdf: State<'_, PdfState>) -> Result<(), String> {
    abort_pdf_session(&pdf);
    Ok(())
}

/// 浏览器打印导出参数：纸张尺寸与四边页边距，单位均为英寸（Chromium printToPDF 约定）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintPdfOptions {
    paper_width: f64,
    paper_height: f64,
    margin_top: f64,
    margin_bottom: f64,
    margin_left: f64,
    margin_right: f64,
}

/// 组装 DevTools 协议 `Page.printToPDF` 的参数 JSON：
/// 开启背景（代码块、表头底色才能保留）、关闭页眉页脚；纸张尺寸做范围校验，
/// 页边距夹在 0～10 英寸内，避免异常偏好产生超大页面或负边距。
fn build_print_params(options: &PrintPdfOptions) -> Result<String, String> {
    let (w, h) = (options.paper_width, options.paper_height);
    if !(w.is_finite() && h.is_finite()) || !(1.0..=100.0).contains(&w) || !(1.0..=100.0).contains(&h) {
        return Err("纸张尺寸无效".into());
    }
    let clamp_margin = |v: f64| {
        if v.is_finite() {
            v.clamp(0.0, 10.0)
        } else {
            0.0
        }
    };
    Ok(serde_json::json!({
        "printBackground": true,
        "displayHeaderFooter": false,
        "preferCSSPageSize": false,
        "paperWidth": w,
        "paperHeight": h,
        "marginTop": clamp_margin(options.margin_top),
        "marginBottom": clamp_margin(options.margin_bottom),
        "marginLeft": clamp_margin(options.margin_left),
        "marginRight": clamp_margin(options.margin_right),
        "scale": 1
    })
    .to_string())
}

/// 使用浏览器打印导出矢量 PDF（偏好设置「导出 → PDF → 使用浏览器打印」）。
///
/// 前端已把渲染后的文档临时放进打印专用容器，并通过 `@media print` 隐藏应用界面；
/// 这里让 WebView2 按打印媒体排版分页（`Page.printToPDF`），把返回的 PDF 字节
/// 原子写入目标文件并回读校验。相比 html2canvas 逐页截图，文字是矢量的、可选中可搜索，
/// 体积通常小一个量级，也不占用大量 canvas 像素内存。仅 Windows 的 WebView2 支持。
#[tauri::command]
async fn pdf_print_to_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    auth: State<'_, AuthState>,
    path: String,
    options: PrintPdfOptions,
) -> Result<WrittenFile, String> {
    if path.trim().is_empty() {
        return Err("文件路径不能为空".into());
    }
    let target = PathBuf::from(&path);
    let is_pdf = target
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if !is_pdf {
        return Err("二进制写入仅支持 PDF 文件".into());
    }
    if !auth.is_allowed(&target) {
        return Err("该路径尚未授权访问，请通过「导出」对话框重新选择保存位置".into());
    }
    let params = build_print_params(&options)?;
    let bytes = render_pdf_via_browser(&window, params).await?;
    if bytes.is_empty() {
        return Err("浏览器打印返回了空的 PDF".into());
    }
    write_atomic(&target, &bytes)?;
    let verified = verify_written(&target, bytes.len() as u64)?;
    auth.ensure_asset_dir(&app, &target);
    Ok(WrittenFile {
        path: display_path(&target),
        bytes: verified,
    })
}

/// 调用 WebView2 DevTools 协议的 `Page.printToPDF`，等待回调并解码返回的 PDF 字节。
/// 回调在 UI 线程触发，这里用通道把结果交给异步任务，避免阻塞主线程事件循环。
#[cfg(target_os = "windows")]
async fn render_pdf_via_browser(
    window: &tauri::WebviewWindow,
    params: String,
) -> Result<Vec<u8>, String> {
    use base64::engine::general_purpose::STANDARD;
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows_core::PCWSTR;

    let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
    window
        .with_webview(move |webview| {
            let wide = |s: &str| -> Vec<u16> {
                s.encode_utf16().chain(std::iter::once(0)).collect()
            };
            let method = wide("Page.printToPDF");
            let params_wide = wide(&params);
            let handler_tx = tx.clone();
            let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                move |result, response: String| {
                    let outcome = match result {
                        Ok(()) => {
                            // 成功时形如 {"data":"<base64>"}，失败时带 error 字段
                            match serde_json::from_str::<serde_json::Value>(&response) {
                                Ok(value) => match value.get("data").and_then(|d| d.as_str()) {
                                    Some(data) if !data.is_empty() => Ok(data.to_string()),
                                    _ => Err(value
                                        .get("error")
                                        .and_then(|e| e.get("message"))
                                        .and_then(|m| m.as_str())
                                        .unwrap_or("浏览器打印未返回 PDF 数据")
                                        .to_string()),
                                },
                                Err(err) => Err(format!("解析浏览器打印结果失败: {}", err)),
                            }
                        }
                        Err(err) => Err(format!("浏览器打印失败: {}", err)),
                    };
                    let _ = handler_tx.send(outcome);
                    Ok(())
                },
            ));
            unsafe {
                let Ok(core) = webview.controller().CoreWebView2() else {
                    let _ = tx.send(Err("无法访问 WebView2 内核".to_string()));
                    return;
                };
                if let Err(err) = core.CallDevToolsProtocolMethod(
                    PCWSTR::from_raw(method.as_ptr()),
                    PCWSTR::from_raw(params_wide.as_ptr()),
                    &handler,
                ) {
                    let _ = tx.send(Err(format!("调用浏览器打印失败: {}", err)));
                }
            }
        })
        .map_err(|err| format!("无法访问窗口: {}", err))?;

    let joined = tokio::task::spawn_blocking(move || {
        rx.recv_timeout(Duration::from_secs(300))
            .map_err(|_| "浏览器打印超时（5 分钟）".to_string())
    })
    .await
    .map_err(|err| format!("等待浏览器打印结果失败: {}", err))?;
    let data = joined??;
    STANDARD
        .decode(data.as_bytes())
        .map_err(|err| format!("解码 PDF 数据失败: {}", err))
}

#[cfg(not(target_os = "windows"))]
async fn render_pdf_via_browser(
    _window: &tauri::WebviewWindow,
    _params: String,
) -> Result<Vec<u8>, String> {
    Err("当前系统暂不支持使用浏览器打印导出 PDF".into())
}

/// 导出 PDF 结束后，通知 WebView2 渲染进程立即回收内存（仅 Windows 生效，失败静默忽略）。
///
/// 导出大文档时 html2canvas 会在渲染进程里产生大量临时对象；V8 / Blink 不会马上把
/// 空闲内存页归还操作系统，任务管理器里会长时间维持高水位。这里通过 WebView2 的
/// DevTools 协议先触发一次全量 GC，再发一条内存压力通知，促使引擎尽快释放。
#[tauri::command]
fn release_webview_memory(window: tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    {
        let _ = window.with_webview(|webview| {
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2CallDevToolsProtocolMethodCompletedHandler;
            use windows_core::PCWSTR;

            let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
            let method_gc = wide("HeapProfiler.collectGarbage");
            let params_gc = wide("{}");
            let method_pressure = wide("Memory.simulatePressureNotification");
            let params_pressure = wide("{\"level\":\"critical\"}");

            unsafe {
                let Ok(core) = webview.controller().CoreWebView2() else {
                    return;
                };
                let none: Option<&ICoreWebView2CallDevToolsProtocolMethodCompletedHandler> = None;
                let _ = core.CallDevToolsProtocolMethod(
                    PCWSTR::from_raw(method_gc.as_ptr()),
                    PCWSTR::from_raw(params_gc.as_ptr()),
                    none,
                );
                let _ = core.CallDevToolsProtocolMethod(
                    PCWSTR::from_raw(method_pressure.as_ptr()),
                    PCWSTR::from_raw(params_pressure.as_ptr()),
                    none,
                );
            }
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
    }
}

/// 列出目录里的 Markdown 文件（.md / .markdown，大小写不敏感）。
/// 只扫描当前目录的直接子文件，不进入子目录（文件侧栏只展示平铺的当前目录）。
/// 结果按文件名小写排序；只允许列出已授权目录，且不放行 asset scope。
#[tauri::command]
async fn list_markdown_files(
    auth: State<'_, AuthState>,
    dir: String,
) -> Result<Vec<FileEntry>, String> {
    let root = PathBuf::from(&dir);
    if !root.is_dir() {
        return Err(format!("目录不存在或不是文件夹: {}", dir));
    }
    if !auth.is_allowed(&root) {
        return Err("该目录尚未授权访问，请通过「打开文件夹」对话框重新选择".into());
    }

    let mut entries = Vec::new();
    collect_files(&root, &mut entries);
    entries.sort_by(|a, b| a.relative_path.to_lowercase().cmp(&b.relative_path.to_lowercase()));
    Ok(entries)
}

/// 收集当前目录的直接子文件中的 Markdown 文件。
/// 跳过子目录与以 "." 开头的隐藏文件。
fn collect_files(root: &Path, out: &mut Vec<FileEntry>) {
    let Ok(read_dir) = fs::read_dir(root) else {
        return;
    };
    for item in read_dir.flatten() {
        let path = item.path();
        let name = item.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || path.is_dir() {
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
        out.push(FileEntry {
            relative_path: name.clone(),
            name,
            path: path.to_string_lossy().into_owned(),
        });
    }
}

/// 把图片源文件复制到目标路径，返回实际写入的文件名（用于生成 Markdown 链接）。
/// 目标路径可以是绝对路径或相对于当前文档目录的相对路径（前端负责解析为绝对路径）。
#[tauri::command]
async fn copy_image_file(
    app: tauri::AppHandle,
    auth: State<'_, AuthState>,
    source: String,
    target_dir: String,
    filename: String,
) -> Result<String, String> {
    if source.trim().is_empty() || target_dir.trim().is_empty() || filename.trim().is_empty() {
        return Err("图片参数不能为空".into());
    }
    let src = Path::new(&source);
    if !src.is_file() {
        return Err(format!("图片文件不存在: {}", source));
    }
    if !auth.is_allowed(src) {
        return Err("源图片尚未授权访问，请通过「插入图片」对话框重新选择".into());
    }
    let dir = PathBuf::from(&target_dir);
    if !auth.is_allowed(&dir) {
        return Err("目标图片目录尚未授权访问，请先打开对应文档或重新选择图片保存目录".into());
    }
    fs::create_dir_all(&dir).map_err(|e| format!("创建图片目录失败: {}", e))?;

    // 只取纯文件名，拒绝 filename 里夹带 ../ 或路径分隔符越出目标目录
    let safe_name = Path::new(&filename)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .ok_or_else(|| "无效的图片文件名".to_string())?;

    // 避免覆盖同名文件：追加 -1, -2 ... 后缀
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("");
    let stem = Path::new(safe_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let mut final_name = safe_name.to_string();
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
    auth.ensure_asset_dir(&app, &dir);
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
async fn read_ai_attachments(
    auth: State<'_, AuthState>,
    paths: Vec<String>,
) -> Result<Vec<AiAttachment>, String> {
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
        if !auth.is_allowed(&path) {
            out.push(AiAttachment {
                name,
                kind: "skipped".into(),
                text: None,
                mime: None,
                data: None,
                size: 0,
                note: Some("未授权访问该文件，请在附件面板中重新选择".into()),
            });
            continue;
        }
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
        let read_len = size.min(max_bytes);
        // 只读取需要的前 read_len 字节：不能先 fs::read 整个文件再截断，
        // 否则选到几 GB 的日志会先被完整读进内存导致 OOM。
        let bytes = match File::open(&path).and_then(|file| {
            let mut buf = Vec::with_capacity(read_len as usize);
            file.take(read_len).read_to_end(&mut buf)?;
            Ok(buf)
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
        let decoded = match std::str::from_utf8(&bytes) {
            Ok(text) => Some(text.to_string()),
            // 截断点落在多字节字符中间时，丢掉尾部不完整字节即得合法 UTF-8
            Err(e) if truncated && e.error_len().is_none() && e.valid_up_to() > 0 => {
                std::str::from_utf8(&bytes[..e.valid_up_to()]).ok().map(|s| s.to_string())
            }
            Err(_) => None,
        };
        match decoded {
            Some(text) => {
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
            None => out.push(AiAttachment {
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

/// 流式回传给前端的事件：delta（增量文本）/ done。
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

/// 共享的 HTTP 客户端：复用连接池，避免每次对话都重新建 TLS 连接。
/// 只设连接超时与单次读取超时，不设总超时 —— 流式回答可能持续数分钟，总超时会硬切断长回答；
/// read_timeout 只限制两次数据之间的空闲等待，服务端卡住时会报错而不是永久挂起。
fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// 解析一行 SSE 数据（`data: {...}`），把增量文本追加到 full 并通过 channel 推送。
/// 非 data 行（注释、event、空行）直接忽略。
fn handle_sse_line(
    line: &str,
    full: &mut String,
    on_event: &Channel<AiStreamEvent>,
) -> Result<(), String> {
    let line = line.trim_end_matches('\r');
    let Some(data) = line.strip_prefix("data:") else {
        return Ok(());
    };
    let data = data.trim();
    if data.is_empty() || data == "[DONE]" {
        return Ok(());
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else {
        return Ok(());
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
    Ok(())
}

/// 取消令牌：ai_cancel 置位并唤醒正在等待 SSE chunk 的生成任务。
struct CancelToken {
    cancelled: AtomicBool,
    notify: tokio::sync::Notify,
}

impl CancelToken {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        // notify_one 在没有等待者时会保存一个许可，避免「先置位、后 await」丢失通知
        self.notify.notify_one();
    }

    async fn cancelled(&self) {
        if self.cancelled.load(Ordering::SeqCst) {
            return;
        }
        self.notify.notified().await;
    }
}

#[derive(Default)]
struct AiState {
    requests: Mutex<HashMap<String, Arc<CancelToken>>>,
}

const AI_CANCELLED: &str = "已取消生成";

/// 取消正在进行的 AI 生成（用户点「停止」或关闭面板时调用）。
#[tauri::command]
async fn ai_cancel(request_id: String, state: State<'_, AiState>) -> Result<(), String> {
    let token = lock(&state.requests).get(&request_id).cloned();
    if let Some(token) = token {
        token.cancel();
    }
    Ok(())
}

/// 调用 OpenAI 兼容的聊天补全接口（支持 SSE 流式输出，兼容本地 Ollama）。
/// API Key 由前端按当前选用模型传入，不落在后端日志或磁盘。
/// request_id 用于登记取消令牌，生成结束（成功 / 失败 / 取消）后统一清理。
#[tauri::command]
async fn ai_chat(
    request_id: String,
    base_url: String,
    model_id: String,
    api_key: String,
    messages: Vec<ChatMessage>,
    on_event: Channel<AiStreamEvent>,
    state: State<'_, AiState>,
) -> Result<String, String> {
    let token = Arc::new(CancelToken::new());
    lock(&state.requests).insert(request_id.clone(), token.clone());
    let result = ai_chat_inner(&base_url, &model_id, &api_key, messages, &on_event, &token).await;
    {
        let mut requests = lock(&state.requests);
        // 仅移除本次请求自己的令牌，避免误删同一 id 的新请求
        if requests.get(&request_id).is_some_and(|t| Arc::ptr_eq(t, &token)) {
            requests.remove(&request_id);
        }
    }
    result
}

async fn ai_chat_inner(
    base_url: &str,
    model_id: &str,
    api_key: &str,
    messages: Vec<ChatMessage>,
    on_event: &Channel<AiStreamEvent>,
    token: &CancelToken,
) -> Result<String, String> {
    let endpoint = chat_completions_url(base_url);
    if endpoint == "/chat/completions" {
        return Err("请先填写接口地址 (base URL)".into());
    }
    if model_id.trim().is_empty() {
        return Err("请先填写模型 ID".into());
    }

    let client = http_client();

    let mut request = client.post(&endpoint).json(&serde_json::json!({
        "model": model_id.trim(),
        "messages": messages,
        "stream": true
    }));
    if !api_key.trim().is_empty() {
        request = request.bearer_auth(api_key.trim());
    }

    let mut response = tokio::select! {
        biased;
        _ = token.cancelled() => return Err(AI_CANCELLED.to_string()),
        res = request.send() => res.map_err(|e| format!("请求模型失败: {}", e))?,
    };
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        let snippet: String = body.chars().take(400).collect();
        return Err(format!("模型返回错误 {}: {}", status, snippet));
    }

    // 字节缓冲：SSE 分块可能把一个多字节 UTF-8 字符切成两半，
    // 必须先按 '\n' 切出完整行再解码，不能对原始 chunk 直接 from_utf8_lossy。
    let mut buffer: Vec<u8> = Vec::new();
    // 原始响应副本仅用于非流式 JSON 兜底；一旦收到增量文本就清空不再保留。
    let mut raw: Vec<u8> = Vec::new();
    let mut full = String::new();
    loop {
        let next = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(AI_CANCELLED.to_string()),
            res = response.chunk() => res.map_err(|e| {
                if e.is_timeout() {
                    "读取模型响应超时：长时间未收到模型数据".to_string()
                } else {
                    format!("读取模型响应失败: {}", e)
                }
            })?,
        };
        let Some(chunk) = next else { break };
        if full.is_empty() {
            raw.extend_from_slice(&chunk);
        }
        buffer.extend_from_slice(&chunk);
        while let Some(pos) = buffer.iter().position(|&b| b == b'\n') {
            let line_bytes: Vec<u8> = buffer.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line_bytes[..line_bytes.len() - 1]);
            handle_sse_line(&line, &mut full, on_event)?;
        }
    }
    // 最后一行可能没有换行符
    if !buffer.is_empty() {
        let line = String::from_utf8_lossy(&buffer);
        handle_sse_line(&line, &mut full, on_event)?;
    }

    // 部分模型/本地服务不支持 SSE，会直接返回一整段 JSON，这里兜底解析。
    // 注意非 data 行（整段 JSON 带换行、pretty-printed）也必须保留下来整体解析。
    if full.is_empty() && !raw.is_empty() {
        let text = String::from_utf8_lossy(&raw);
        let trimmed = text.trim();
        let whole = trimmed.to_string();
        let data_lines: Vec<String> = trimmed
            .lines()
            .filter_map(|line| line.trim().strip_prefix("data:"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "[DONE]")
            .collect();
        for candidate in std::iter::once(whole).chain(data_lines) {
            if candidate.is_empty() || candidate == "[DONE]" {
                continue;
            }
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&candidate) else {
                continue;
            };
            if let Some(content) = value
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
            {
                if !content.is_empty() {
                    full = content.to_string();
                    let _ = on_event.send(AiStreamEvent {
                        kind: "delta".into(),
                        text: full.clone(),
                    });
                    break;
                }
            }
        }
    }

    if token.cancelled.load(Ordering::SeqCst) {
        return Err(AI_CANCELLED.to_string());
    }
    if full.is_empty() {
        return Err("模型未返回内容".into());
    }

    let _ = on_event.send(AiStreamEvent {
        kind: "done".into(),
        text: String::new(),
    });
    Ok(full)
}

/// 系统凭据库（Windows Credential Manager 等）访问：API Key 不再明文落 localStorage。
/// service 固定为应用标识，account 由前端传入模型 id。
const KEYRING_SERVICE: &str = "miao-typora";

fn secret_entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, account)
        .map_err(|e| format!("访问系统凭据库失败: {}", e))
}

#[tauri::command]
async fn secret_set(account: String, value: String) -> Result<(), String> {
    if account.trim().is_empty() {
        return Err("凭据名不能为空".into());
    }
    secret_entry(&account)?
        .set_password(&value)
        .map_err(|e| format!("写入系统凭据库失败: {}", e))
}

#[tauri::command]
async fn secret_get(account: String) -> Result<Option<String>, String> {
    if account.trim().is_empty() {
        return Err("凭据名不能为空".into());
    }
    match secret_entry(&account)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("读取系统凭据库失败: {}", e)),
    }
}

#[tauri::command]
async fn secret_delete(account: String) -> Result<(), String> {
    if account.trim().is_empty() {
        return Err("凭据名不能为空".into());
    }
    match secret_entry(&account)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("删除系统凭据失败: {}", e)),
    }
}

/// Tauri 应用入口：注册插件与全部 command，生成上下文并运行事件循环。
/// opener 插件用于「在系统默认程序打开链接/文件」，dialog 插件用于文件/文件夹选择框。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let auth = AuthState::load(app.handle());
            // 重启后把用户此前授权过的目录重新加入 asset 协议范围，文档内图片仍可显示
            auth.restore_asset_dirs(app.handle());
            app.manage(auth);
            app.manage(AiState::default());
            app.manage(PdfState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_document,
            pick_folder,
            pick_save_path,
            pick_attachment_files,
            pick_image,
            read_file,
            write_file,
            pdf_begin,
            pdf_append_page,
            pdf_finish,
            pdf_cancel,
            pdf_print_to_file,
            release_webview_memory,
            list_markdown_files,
            copy_image_file,
            read_ai_attachments,
            ai_chat,
            ai_cancel,
            secret_set,
            secret_get,
            secret_delete
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::{build_print_params, PrintPdfOptions};
    use serde_json::Value;

    fn options() -> PrintPdfOptions {
        PrintPdfOptions {
            paper_width: 8.27,
            paper_height: 11.69,
            margin_top: 0.5,
            margin_bottom: 0.5,
            margin_left: 0.5,
            margin_right: 0.5,
        }
    }

    #[test]
    fn print_params_enable_background_and_keep_margins() {
        let params: Value = serde_json::from_str(&build_print_params(&options()).unwrap()).unwrap();
        assert_eq!(params["printBackground"], true);
        assert_eq!(params["displayHeaderFooter"], false);
        assert_eq!(params["paperWidth"], 8.27);
        assert_eq!(params["paperHeight"], 11.69);
        assert_eq!(params["marginTop"], 0.5);
        assert_eq!(params["marginLeft"], 0.5);
        assert_eq!(params["scale"], 1);
    }

    #[test]
    fn print_params_clamp_bad_margins() {
        let mut o = options();
        o.margin_top = -2.0;
        o.margin_left = 99.0;
        o.margin_right = f64::NAN;
        let params: Value = serde_json::from_str(&build_print_params(&o).unwrap()).unwrap();
        assert_eq!(params["marginTop"], 0.0);
        assert_eq!(params["marginLeft"], 10.0);
        assert_eq!(params["marginRight"], 0.0);
    }

    #[test]
    fn print_params_reject_invalid_paper() {
        let mut o = options();
        o.paper_width = f64::NAN;
        assert!(build_print_params(&o).is_err());
        let mut o = options();
        o.paper_height = 0.5;
        assert!(build_print_params(&o).is_err());
    }
}
