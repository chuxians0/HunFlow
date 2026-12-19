use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder, WebviewWindowBuilder},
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

#[derive(Default, Clone, Copy)]
struct OverlayState {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
}

// 已真正应用到窗口上的状态缓存（物理像素）。v0.1.3 频闪修复：
// apply_overlay 以前每次调用都无条件 set_size + set_position + show，
// 主窗口 Moved/Resized/Focused 与前端上报都会触发，透明覆盖层被
// DWM 反复重合成而频闪。现在只在位置/尺寸/可见性真变化时才调
// 对应的窗口 API，静止时零调用、零重绘。
#[derive(Default, Clone, Copy, PartialEq)]
struct AppliedOverlay {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    visible: bool,
}

#[derive(Default)]
struct AppState {
    bounds: Mutex<ContentBounds>,
    bounds_applied: Mutex<Option<(i32, i32, u32, u32, bool)>>,
    music: Mutex<OverlayState>,
    dropdown: Mutex<OverlayState>,
    music_applied: Mutex<Option<AppliedOverlay>>,
    dropdown_applied: Mutex<Option<AppliedOverlay>>,
    main_focused: Mutex<bool>,
    last_main_size: Mutex<Option<(u32, u32)>>,
}

impl AppState {
    fn new() -> Self {
        Self { main_focused: Mutex::new(true), ..Default::default() }
    }
}

// ---------- 覆盖层窗口（音乐 / 书签下拉） ----------
// 原生子 WebView 永远盖在主窗口 HTML 之上，浮层要真正浮在网页上、
// 又不推挤网页，只能用跟随主窗口的透明覆盖层窗口（尺寸恰好等于组件本身，
// 不挡网页其他区域）。位置由 Rust 按主窗口内框位置统一换算：
// 主窗口移动/缩放/最小化/失焦时在这里同步，上一版悬浮窗不跟随、被裁切
// 是因为没做这层同步。偏移量一律是相对主窗口客户区的逻辑像素。

fn overlay_slot<'a>(state: &'a AppState, kind: &str) -> Option<&'a Mutex<OverlayState>> {
    match kind {
        "music" => Some(&state.music),
        "dropdown" => Some(&state.dropdown),
        _ => None,
    }
}

fn applied_slot<'a>(state: &'a AppState, kind: &str) -> Option<&'a Mutex<Option<AppliedOverlay>>> {
    match kind {
        "music" => Some(&state.music_applied),
        "dropdown" => Some(&state.dropdown_applied),
        _ => None,
    }
}

fn apply_overlay(app: &AppHandle, kind: &str) {
    let state = app.state::<AppState>();
    let (Some(slot), Some(applied_slot)) = (overlay_slot(&state, kind), applied_slot(&state, kind))
    else {
        return;
    };
    let o = *slot.lock().unwrap();
    let (Some(main), Some(win)) = (app.get_window("main"), app.get_webview_window(kind)) else {
        return;
    };
    let focused = *state.main_focused.lock().unwrap();
    let minimized = main.is_minimized().unwrap_or(false);
    let want_visible = o.visible && !minimized && focused;
    let mut applied = applied_slot.lock().unwrap();
    if !want_visible {
        // 只在从可见变隐藏时 hide 一次，之后静止零调用
        if applied.map(|a| a.visible).unwrap_or(true) {
            let _ = win.hide();
            if let Some(a) = applied.as_mut() {
                a.visible = false;
            } else {
                *applied = Some(AppliedOverlay { visible: false, ..Default::default() });
            }
        }
        return;
    }
    let Ok(inner) = main.inner_position() else { return };
    let scale = main.scale_factor().unwrap_or(1.0);
    let target = AppliedOverlay {
        x: inner.x + (o.x * scale).round() as i32,
        y: inner.y + (o.y * scale).round() as i32,
        width: (o.width.max(1.0) * scale).round() as u32,
        height: (o.height.max(1.0) * scale).round() as u32,
        visible: true,
    };
    let prev = *applied;
    if prev == Some(target) {
        return; // 位置/尺寸/可见性都没变：不碰窗口，避免 DWM 重合成频闪
    }
    // 尺寸与位置分开判：主窗口移动时只 set_position，不 resize、不 show
    if prev.map(|a| (a.width, a.height)) != Some((target.width, target.height)) {
        let _ = win.set_size(Size::Logical(LogicalSize::new(
            o.width.max(1.0),
            o.height.max(1.0),
        )));
    }
    if prev.map(|a| (a.x, a.y)) != Some((target.x, target.y)) {
        let _ = win.set_position(Position::Physical(PhysicalPosition::new(target.x, target.y)));
    }
    if !prev.map(|a| a.visible).unwrap_or(false) {
        let _ = win.show();
    }
    *applied = Some(target);
}

#[tauri::command]
async fn overlay_set(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    kind: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<(), String> {
    {
        let slot = overlay_slot(&state, &kind).ok_or("未知覆盖层")?;
        *slot.lock().unwrap() = OverlayState { x, y, width, height, visible };
    }
    apply_overlay(&app, &kind);
    Ok(())
}

#[tauri::command]
async fn overlay_hide(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    kind: String,
) -> Result<(), String> {
    if let Some(slot) = overlay_slot(&state, &kind) {
        slot.lock().unwrap().visible = false;
    }
    apply_overlay(&app, &kind);
    Ok(())
}

fn create_overlay(app: &AppHandle, kind: &str, focusable: bool) {
    // setup 阶段主线程创建，避免同步命令里建窗死锁。
    let url = format!("overlay.html?kind={kind}");
    match WebviewWindowBuilder::new(app, kind, WebviewUrl::App(url.into()))
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focusable(focusable)
        .visible(false)
        .inner_size(10.0, 10.0)
        .build()
    {
        Ok(_) => {}
        Err(e) => eprintln!("创建覆盖层 {kind} 失败：{e}"),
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
    // 与覆盖层同样的去重：ResizeObserver/窗口 resize/状态变化会重复
    // 上报相同边界，无条件 set_position/set_size/show 会让网页层闪。
    let key = (
        x.round() as i32,
        y.round() as i32,
        width.max(1.0).round() as u32,
        height.max(1.0).round() as u32,
        visible,
    );
    {
        let mut applied = state.bounds_applied.lock().unwrap();
        if *applied == Some(key) {
            return;
        }
        *applied = Some(key);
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
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            read_bookmarks,
            content_set_bounds,
            content_navigate,
            content_history,
            overlay_set,
            overlay_hide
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
                let app_title = handle.clone();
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
                .on_document_title_changed(move |_wv, title| {
                    // 标签显示网页真实标题，不再用域名截断冒充。
                    if !title.trim().is_empty() {
                        let _ = app_title.emit_to(
                            "main",
                            "content-title",
                            serde_json::json!({ "title": title }),
                        );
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
            // 音乐组件（不可聚焦，点击不抢主窗口焦点）与书签下拉
            // （可聚焦，点外部失焦即关闭）两个透明覆盖层。
            create_overlay(&handle, "music", false);
            create_overlay(&handle, "dropdown", true);
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::CloseRequested { .. } => {
                    if window.label() == "main" {
                        app.exit(0);
                    }
                }
                // 主窗口移动/缩放/最小化/焦点变化时，覆盖层立刻跟随，
                // 不留在原地、不浮到其他程序上面。
                WindowEvent::Moved(_) | WindowEvent::Resized(_) if window.label() == "main" => {
                    apply_overlay(app, "music");
                    apply_overlay(app, "dropdown");
                    // 只在尺寸真变化时通知音乐层（移动窗口不发），
                    // 免得它重算位置再上报、和定位同步互相触发。
                    if let Ok(size) = window.inner_size() {
                        let state = app.state::<AppState>();
                        let mut last = state.last_main_size.lock().unwrap();
                        if *last != Some((size.width, size.height)) {
                            *last = Some((size.width, size.height));
                            let scale = window.scale_factor().unwrap_or(1.0);
                            let _ = app.emit_to(
                                "music",
                                "main-size",
                                serde_json::json!({
                                    "w": size.width as f64 / scale,
                                    "h": size.height as f64 / scale,
                                }),
                            );
                        }
                    }
                }
                WindowEvent::Focused(focused) if window.label() == "main" => {
                    // 焦点转到书签下拉覆盖层不算主窗口失焦，否则下拉刚打开就被自己藏掉。
                    let dd_focused = app
                        .get_webview_window("dropdown")
                        .map(|w| w.is_focused().unwrap_or(false))
                        .unwrap_or(false);
                    *app.state::<AppState>().main_focused.lock().unwrap() = *focused || dd_focused;
                    apply_overlay(app, "music");
                    apply_overlay(app, "dropdown");
                }
                // 书签下拉失焦（点网页/主界面/其他程序）即关闭，
                // 并通知主界面清掉展开状态，不写死。
                WindowEvent::Focused(false) if window.label() == "dropdown" => {
                    let state = app.state::<AppState>();
                    state.dropdown.lock().unwrap().visible = false;
                    apply_overlay(app, "dropdown");
                    let _ = app.emit_to("main", "dropdown-closed", serde_json::json!({}));
                }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running HunFlow");
}
