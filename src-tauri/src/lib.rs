use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, Position, Size,
    WebviewUrl, WindowEvent,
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
    last_main_pos: Mutex<Option<PhysicalPosition<i32>>>,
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
fn content_navigate(app: AppHandle, state: tauri::State<AppState>, url: String) -> Result<(), String> {
    let parsed: tauri::Url = url.parse().map_err(|e| format!("网址不对：{e}"))?;
    if let Some(wv) = app.get_webview("content") {
        wv.navigate(parsed).map_err(|e| e.to_string())?;
        let _ = wv.show();
        return Ok(());
    }
    let main = app.get_window("main").ok_or("主窗口不存在")?;
    let (x, y, w, h) = {
        let b = state.bounds.lock().unwrap();
        (b.x, b.y, b.width.max(320.0), b.height.max(240.0))
    };
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("webview-data");
    let app_nav = app.clone();
    let app_new = app.clone();
    let builder = WebviewBuilder::new("content", WebviewUrl::External(parsed))
        .data_directory(data_dir)
        .on_navigation(move |url| {
            let _ = app_nav.emit_to("main", "content-url", serde_json::json!({ "url": url.to_string() }));
            true
        })
        .on_new_window(move |url, _features| {
            let _ = app_new.emit_to(
                "main",
                "open-url",
                serde_json::json!({ "url": url.to_string(), "title": url.host_str().unwrap_or("") }),
            );
            NewWindowResponse::Deny
        });
    main.add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(w, h))
        .map_err(|e| e.to_string())?;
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

// ---------- 音乐悬浮窗：定位、靠边吸附、跟随主窗口 ----------

#[derive(Serialize)]
struct RelPos {
    dx: f64,
    dy: f64,
}

fn music_rel(app: &AppHandle) -> Option<RelPos> {
    let main = app.get_webview_window("main")?;
    let music = app.get_webview_window("music")?;
    let scale = main.scale_factor().ok()?;
    let mp = main.outer_position().ok()?;
    let up = music.outer_position().ok()?;
    Some(RelPos {
        dx: (up.x - mp.x) as f64 / scale,
        dy: (up.y - mp.y) as f64 / scale,
    })
}

#[tauri::command]
fn place_music(app: AppHandle, dx: f64, dy: f64) {
    if let (Some(main), Some(music)) = (app.get_webview_window("main"), app.get_webview_window("music")) {
        if let (Ok(mp), Ok(scale)) = (main.outer_position(), main.scale_factor()) {
            let _ = music.set_position(Position::Logical(LogicalPosition::new(
                mp.x as f64 / scale + dx,
                mp.y as f64 / scale + dy,
            )));
        }
    }
}

#[tauri::command]
fn snap_music(app: AppHandle) -> Option<RelPos> {
    let main = app.get_webview_window("main")?;
    let music = app.get_webview_window("music")?;
    let scale = main.scale_factor().ok()?;
    let mp = main.outer_position().ok()?;
    let ms = main.outer_size().ok()?;
    let up = music.outer_position().ok()?;
    let us = music.outer_size().ok()?;
    let margin = 16.0 * scale;
    let snap = 32.0 * scale;
    let mut x = up.x as f64;
    let mut y = up.y as f64;
    if (x - mp.x as f64).abs() < snap {
        x = mp.x as f64 + margin;
    }
    if ((mp.x + ms.width as i32) as f64 - (x + us.width as f64)).abs() < snap {
        x = (mp.x + ms.width as i32) as f64 - us.width as f64 - margin;
    }
    if (y - mp.y as f64).abs() < snap {
        y = mp.y as f64 + margin;
    }
    if ((mp.y + ms.height as i32) as f64 - (y + us.height as f64)).abs() < snap {
        y = (mp.y + ms.height as i32) as f64 - us.height as f64 - margin;
    }
    // 不许拖出主窗口范围
    x = x.clamp(mp.x as f64, (mp.x + ms.width as i32) as f64 - us.width as f64);
    y = y.clamp(mp.y as f64, (mp.y + ms.height as i32) as f64 - us.height as f64);
    let _ = music.set_position(Position::Physical(PhysicalPosition::new(x as i32, y as i32)));
    music_rel(&app)
}

pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            read_bookmarks,
            content_set_bounds,
            content_navigate,
            content_history,
            place_music,
            snap_music
        ])
        .setup(|app| {
            // 音乐窗默认停在主窗口左下角（标签栏右侧）
            let handle = app.handle().clone();
            if let (Some(main), Some(music)) = (
                handle.get_webview_window("main"),
                handle.get_webview_window("music"),
            ) {
                if let (Ok(mp), Ok(ms), Ok(scale)) =
                    (main.outer_position(), main.outer_size(), main.scale_factor())
                {
                    let x = mp.x as f64 / scale + 264.0;
                    let y = (mp.y + ms.height as i32) as f64 / scale - 116.0;
                    let _ = music.set_position(Position::Logical(LogicalPosition::new(x, y)));
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::Moved(pos) if window.label() == "main" => {
                    let state = app.state::<AppState>();
                    let mut last = state.last_main_pos.lock().unwrap();
                    if let Some(prev) = *last {
                        if let Some(music) = app.get_webview_window("music") {
                            if let Ok(up) = music.outer_position() {
                                let _ = music.set_position(Position::Physical(PhysicalPosition::new(
                                    up.x + (pos.x - prev.x),
                                    up.y + (pos.y - prev.y),
                                )));
                            }
                        }
                    }
                    *last = Some(*pos);
                }
                WindowEvent::Resized(_) if window.label() == "main" => {
                    if let Some(music) = app.get_webview_window("music") {
                        if window.is_minimized().unwrap_or(false) {
                            let _ = music.hide();
                        } else {
                            let _ = music.show();
                        }
                    }
                }
                WindowEvent::CloseRequested { .. } if window.label() == "main" => {
                    app.exit(0);
                }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running HunFlow");
}
