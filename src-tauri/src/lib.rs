use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Size, WebviewUrl,
    WindowEvent,
};

// v0.1.4 架构（修 v0.1.2/v0.1.3 频闪、闪退、无响应）：
// 彻底删除音乐/下拉的独立透明覆盖层窗口（always_on_top 顶层窗）。
// 那条路线的根源问题：透明顶层窗点击会抢激活焦点，主窗口 Focused(false)
// 又触发覆盖层隐藏/显示互相打架；覆盖层位置靠 Rust 跟随主窗口同步，
// 主窗口移动/缩放/失焦都要碰窗口 API，DWM 反复重合成透明窗而频闪；
// 覆盖层一旦隐藏状态与缓存不一致，就会以透明状态盖在网页上吞点击，
// 表现为无响应。v0.1.3 去掉 WebGL 后仍闪退/无响应，说明问题在窗口路线本身。
//
// 新架构：所有浮层都是主窗口内的透明子 WebView 图层（和程序内网页
// 同一机制），在 setup 阶段预创建、紧贴组件本身大小、随主窗口天然
// 移动/最小化，不需要位置同步、不抢窗口焦点、不是顶层窗。
// 子 WebView 矩形之外的区域不挡网页点击；矩形只在组件展开/收起时
// 变化，静止时零窗口 API 调用。白色网页面板大小永不变，浮层不占布局。

#[derive(Default)]
struct AppState {
    // 已应用到各子 WebView 的边界缓存，相同边界不重复调窗口 API
    bounds_applied: Mutex<HashMap<String, (i32, i32, u32, u32, bool)>>,
}

const CHILD_LABELS: [&str; 5] = ["content", "search", "bookmark", "corner", "music"];

/// 统一设置子 WebView（网页层 / 搜索 / 书签 / 右上角 / 音乐）的边界与可见性。
/// 前端布局变化时调用；边界没变直接返回，静止零调用、零重绘。
#[tauri::command]
fn webview_set_bounds(
    app: AppHandle,
    state: tauri::State<AppState>,
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) {
    if !CHILD_LABELS.contains(&label.as_str()) {
        return;
    }
    let key = (
        x.round() as i32,
        y.round() as i32,
        width.max(1.0).round() as u32,
        height.max(1.0).round() as u32,
        visible,
    );
    {
        let mut applied = state.bounds_applied.lock().unwrap();
        if applied.get(&label) == Some(&key) {
            return;
        }
        applied.insert(label.clone(), key);
    }
    if let Some(wv) = app.get_webview(&label) {
        let _ = wv.set_position(Position::Logical(LogicalPosition::new(x, y)));
        let _ = wv.set_size(Size::Logical(LogicalSize::new(width.max(1.0), height.max(1.0))));
        if visible {
            let _ = wv.show();
        } else {
            let _ = wv.hide();
        }
    }
}

// ---------- 书签：真实读取本机 Chrome / Edge 的 Bookmarks 文件 ----------

#[derive(Serialize, Clone)]
struct BmNode {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<BmNode>>,
}

#[derive(Serialize)]
struct Bookmarks {
    chrome: Vec<BmNode>,
    edge: Vec<BmNode>,
    notes: Vec<String>,
}

fn parse_node(v: &serde_json::Value) -> Option<BmNode> {
    let name = v.get("name")?.as_str()?.to_string();
    match v.get("type").and_then(|t| t.as_str()) {
        Some("url") => Some(BmNode {
            name,
            url: v.get("url").and_then(|u| u.as_str()).map(|s| s.to_string()),
            children: None,
        }),
        Some("folder") => {
            let children = v
                .get("children")
                .and_then(|c| c.as_array())
                .map(|arr| arr.iter().filter_map(parse_node).collect())
                .unwrap_or_default();
            Some(BmNode { name, url: None, children: Some(children) })
        }
        _ => None,
    }
}

fn read_browser_bookmarks(user_data: &PathBuf, label: &str, notes: &mut Vec<String>) -> Vec<BmNode> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(user_data) {
        Ok(e) => e,
        Err(_) => {
            notes.push(format!("没有找到 {label} 的数据目录，收藏为空。装了 {label} 并收藏过网页后，这里会自动显示。"));
            return out;
        }
    };
    let mut found_file = false;
    for entry in entries.flatten() {
        let path = entry.path().join("Bookmarks");
        if !path.is_file() {
            continue;
        }
        found_file = true;
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        if let Some(children) = json
            .pointer("/roots/bookmark_bar/children")
            .and_then(|c| c.as_array())
        {
            out.extend(children.iter().filter_map(parse_node));
        }
    }
    if !found_file {
        notes.push(format!("{label} 数据目录里没有 Bookmarks 文件，收藏为空。"));
    }
    out
}

#[tauri::command]
fn read_bookmarks() -> Bookmarks {
    let mut notes = Vec::new();
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    if local.is_empty() {
        notes.push("当前系统不是 Windows，读不到 Chrome / Edge 书签。".to_string());
        return Bookmarks { chrome: vec![], edge: vec![], notes };
    }
    let base = PathBuf::from(local);
    let chrome = read_browser_bookmarks(
        &base.join("Google").join("Chrome").join("User Data"),
        "Chrome",
        &mut notes,
    );
    let edge = read_browser_bookmarks(
        &base.join("Microsoft").join("Edge").join("User Data"),
        "Edge",
        &mut notes,
    );
    Bookmarks { chrome, edge, notes }
}

// ---------- 程序内子 WebView（单个，随活动标签导航） ----------

#[tauri::command]
async fn content_navigate(app: AppHandle, url: String) -> Result<(), String> {
    // 只允许 http/https 在程序内打开；其他协议（microsoft-edge:、chrome: 等）
    // 一律拒绝，绝不交给系统默认浏览器。
    let parsed: tauri::Url = url.parse().map_err(|e| format!("网址不对：{e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("不支持的网址协议：{}", parsed.scheme()));
    }
    // 子 WebView 在 setup 阶段已预创建。同步命令里现场创建会在 Windows
    // 死锁（v0.1.0 点击无响应、跳 Edge 的根因），命令只做 navigate。
    let wv = app
        .get_webview("content")
        .ok_or("程序内网页视图尚未就绪，请稍后再试")?;
    wv.navigate(parsed).map_err(|e| e.to_string())?;
    let _ = wv.show();
    Ok(())
}

#[tauri::command]
fn content_history(app: AppHandle, action: String) {
    if let Some(wv) = app.get_webview("content") {
        let script = match action.as_str() {
            "back" => "history.back()",
            "forward" => "history.forward()",
            _ => "location.reload()",
        };
        let _ = wv.eval(script);
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            read_bookmarks,
            webview_set_bounds,
            content_navigate,
            content_history
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let Some(main) = handle.get_window("main") else {
                return Ok(());
            };

            // 1) 程序内网页子 WebView（主线程预创建、about:blank、隐藏）。
            // 所有入口（书签、搜索、设置链接、音乐登录、页面内
            // target=_blank / window.open）都只 navigate 它或转程序内
            // 新标签，绝不跳 Chrome / Edge。登录态存在独立数据目录。
            let data_dir = handle
                .path()
                .app_data_dir()
                .map(|d| d.join("webview-data"))
                .unwrap_or_else(|_| PathBuf::from("webview-data"));
            let app_nav = handle.clone();
            let app_new = handle.clone();
            let app_title = handle.clone();
            let content_builder = WebviewBuilder::new(
                "content",
                WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .data_directory(data_dir)
            .on_navigation(move |url| match url.scheme() {
                "http" | "https" => {
                    let _ = app_nav.emit_to(
                        "main",
                        "content-url",
                        serde_json::json!({ "url": url.to_string() }),
                    );
                    true
                }
                "about" | "data" | "blob" => true,
                _ => false,
            })
            .on_document_title_changed(move |_wv, title| {
                if !title.trim().is_empty() {
                    let _ = app_title.emit_to(
                        "main",
                        "content-title",
                        serde_json::json!({ "title": title }),
                    );
                }
            })
            .on_new_window(move |url, _features| {
                if matches!(url.scheme(), "http" | "https") {
                    let _ = app_new.emit_to(
                        "main",
                        "open-url",
                        serde_json::json!({
                            "url": url.to_string(),
                            "title": url.host_str().unwrap_or("")
                        }),
                    );
                }
                NewWindowResponse::Deny
            });
            match main.add_child(
                content_builder,
                LogicalPosition::new(246.0, 14.0),
                LogicalSize::new(800.0, 600.0),
            ) {
                Ok(wv) => {
                    let _ = wv.hide();
                }
                Err(e) => eprintln!("预创建程序内网页视图失败：{e}"),
            }

            // 2) 浮层子 WebView 图层：搜索 / 书签 / 右上角 / 音乐。
            // 透明背景、紧贴组件矩形、创建顺序在网页层之后所以浮在网页上。
            // 它们是主窗口的子图层，不是独立窗口：随主窗口移动/最小化/
            // 缩放天然跟随，不抢窗口焦点，不需要位置同步。
            // 初始隐藏，主界面挂载后按布局逐个定位显示。
            for kind in ["search", "bookmark", "corner", "music"] {
                let builder = WebviewBuilder::new(
                    kind,
                    WebviewUrl::App(format!("chrome.html#{kind}").into()),
                )
                .transparent(true);
                match main.add_child(
                    builder,
                    LogicalPosition::new(0.0, 0.0),
                    LogicalSize::new(10.0, 10.0),
                ) {
                    Ok(wv) => {
                        let _ = wv.hide();
                    }
                    Err(e) => eprintln!("预创建浮层图层 {kind} 失败：{e}"),
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                if window.label() == "main" {
                    window.app_handle().exit(0);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running HunFlow");
}
