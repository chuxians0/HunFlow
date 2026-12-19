use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Size, WebviewUrl,
    WindowEvent,
};

#[derive(Default)]
struct ContentBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
}

#[derive(Default)]
struct AppState {
    bounds: Mutex<ContentBounds>,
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

// ---------- 程序内子 WebView（v0.1 单个，随活动标签导航） ----------

#[tauri::command]
fn content_set_bounds(
    app: AppHandle,
    state: tauri::State<AppState>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) {
    {
        let mut b = state.bounds.lock().unwrap();
        *b = ContentBounds { x, y, width, height, visible };
    }
    if let Some(wv) = app.get_webview("content") {
        let _ = wv.set_position(Position::Logical(LogicalPosition::new(x, y)));
        let _ = wv.set_size(Size::Logical(LogicalSize::new(width.max(1.0), height.max(1.0))));
        if visible {
            let _ = wv.show();
        } else {
            let _ = wv.hide();
        }
    }
}

#[tauri::command]
async fn content_navigate(app: AppHandle, url: String) -> Result<(), String> {
    // 只允许 http/https 在程序内打开；其他协议（microsoft-edge:、chrome: 等）
    // 一律拒绝，绝不交给系统默认浏览器。
    let parsed: tauri::Url = url.parse().map_err(|e| format!("网址不对：{e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("不支持的网址协议：{}", parsed.scheme()));
    }
    // 子 WebView 在 setup 阶段已预创建（见 run()）。v0.1.0 是在同步命令里
    // 现场 add_child 创建——这是 Tauri 在 Windows 上的已知死锁问题
    // （WebviewBuilder 在同步命令/事件处理里创建会死锁、导航不触发），
    // 结果程序内页面打不开、新窗口请求落到系统默认浏览器（Edge）。
    // 现在命令只对已存在的子 WebView 做 navigate，稳定可靠。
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
            content_set_bounds,
            content_navigate,
            content_history
        ])
        .setup(|app| {
            // 预创建程序内子 WebView（主线程、about:blank、隐藏）。
            // 之后所有入口（书签、搜索栏、设置链接、音乐登录、页面内
            // target=_blank / window.open）都只 navigate 它或转程序内新标签，
            // 绝不跳 Chrome / Edge。
            let handle = app.handle().clone();
            if let Some(main) = handle.get_window("main") {
                let data_dir = handle
                    .path()
                    .app_data_dir()
                    .map(|d| d.join("webview-data"))
                    .unwrap_or_else(|_| PathBuf::from("webview-data"));
                let app_nav = handle.clone();
                let app_new = handle.clone();
                let builder = WebviewBuilder::new(
                    "content",
                    WebviewUrl::External("about:blank".parse().unwrap()),
                )
                .data_directory(data_dir)
                .on_navigation(move |url| {
                    // 只放行 http/https 与内部页；外部协议一律拦下，
                    // 不让系统协议处理把链接送去 Edge / Chrome。
                    match url.scheme() {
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
                    }
                })
                .on_new_window(move |url, _features| {
                    // target=_blank / window.open：拒绝系统新窗口，
                    // 转成程序内新标签打开。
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
                    builder,
                    LogicalPosition::new(248.0, 62.0),
                    LogicalSize::new(800.0, 600.0),
                ) {
                    Ok(wv) => {
                        let _ = wv.hide();
                    }
                    Err(e) => eprintln!("预创建程序内网页视图失败：{e}"),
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
