mod soda;

use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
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

const CHILD_LABELS: [&str; 6] = ["content", "search", "bookmark", "corner", "music", "playlist"];

// ---------- 启动自检日志 ----------
// v0.1.8 真机顶部/底部图层等约 4 分钟才出现：图层初始隐藏、靠主界面
// 挂载后 invoke 定位显示，启动期任何主线程/命令队列阻塞都会把显示
// 排到后面且无任何反馈。v0.1.9 图层 setup 即按默认布局显示，后台
// 任务全部延后；每段耗时落日志，设置→关于可查看/复制定位。
fn startup_log_path(app: &AppHandle) -> PathBuf {
    app.path().app_data_dir().map(|d| d.join("hunflow-startup.log"))
        .unwrap_or_else(|_| PathBuf::from("hunflow-startup.log"))
}
fn log_line(app: &AppHandle, msg: &str) {
    use std::io::Write;
    let path = startup_log_path(app);
    if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
    // 日志超 256KB 截断重写，避免无限增长
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > 256 * 1024 {
        let _ = std::fs::write(&path, "");
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let _ = writeln!(f, "[{ts}] {msg}");
    }
    eprintln!("[hunflow] {msg}");
}
#[tauri::command]
fn log_event(app: AppHandle, msg: String) { log_line(&app, &msg); }
#[tauri::command]
fn read_startup_log(app: AppHandle) -> String {
    let text = std::fs::read_to_string(startup_log_path(&app)).unwrap_or_default();
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(200)..].join("\n")
}

// ---------- v1.0.2 闪退深修：兼容模式 + ProcessFailed 原生事件 ----------
// v1.0.1 只有前端 15 秒看门狗：渲染/GPU/浏览器进程真崩时事件根本
// 没人接，浏览器进程一死全部 WebView 关闭、程序闪退无痕。本版：
// 1) 每个 WebView（含主界面/浮层/内容池）注册 ICoreWebView2::
//    ProcessFailed，按进程类型恢复：渲染退出重载该标签、GPU 退出
//    落日志并自动开启兼容模式（下次启动生效）、浏览器退出自动
//    重启程序（防循环上限）、无响应累计 3 次重载。
// 2) 兼容模式默认开：--disable-gpu 等安全参数，抖音视频页先保
//    稳定；设置→通用可关，关后重启生效。状态存 app 数据目录
//    文件（WebView 创建前就要读，不能等前端 localStorage）。
fn compat_mode_path(app: &AppHandle) -> PathBuf {
    app.path().app_data_dir().map(|d| d.join("compat-mode.txt"))
        .unwrap_or_else(|_| PathBuf::from("compat-mode.txt"))
}
fn compat_mode_enabled(app: &AppHandle) -> bool {
    // 文件不存在 = 默认开（浩平真机已连续闪退，先保稳定）
    match std::fs::read_to_string(compat_mode_path(app)) {
        Ok(s) => s.trim() != "off",
        Err(_) => true,
    }
}
fn set_compat_mode_file(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let path = compat_mode_path(app);
    if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
    std::fs::write(&path, if enabled { "on" } else { "off" })
        .map_err(|e| format!("写入兼容模式设置失败：{e}"))
}
#[tauri::command]
fn compat_mode_status(app: AppHandle) -> bool { compat_mode_enabled(&app) }
#[tauri::command]
fn set_compat_mode(app: AppHandle, enabled: bool) -> Result<bool, String> {
    set_compat_mode_file(&app, enabled)?;
    log_line(&app, &format!("兼容模式（禁用 GPU）已{}，重启程序后生效", if enabled { "开启" } else { "关闭" }));
    Ok(compat_mode_enabled(&app))
}
fn browser_args(app: &AppHandle) -> String {
    let base = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion \
                --autoplay-policy=no-user-gesture-required";
    if compat_mode_enabled(app) {
        // 安全模式：禁 GPU 加速/合成与 GPU 沙箱、渲染进程限 2，
        // 视频页走软件解码保稳定（画质/功耗让位于不闪退）
        format!("{base} --disable-gpu --disable-gpu-compositing --disable-gpu-sandbox --renderer-process-limit=2")
    } else {
        format!("{base} --renderer-process-limit=3")
    }
}
/// ProcessFailed 恢复限流：同标签 60 秒最多自动重载 3 次，防崩溃循环刷屏
fn crash_reload_allowed(label: &str) -> bool {
    static HISTORY: Mutex<Option<HashMap<String, Vec<u64>>>> = Mutex::new(None);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut guard = HISTORY.lock().unwrap();
    let map = guard.get_or_insert_with(HashMap::new);
    let v = map.entry(label.to_string()).or_default();
    v.retain(|t| now.saturating_sub(*t) < 60);
    if v.len() >= 3 { return false; }
    v.push(now);
    true
}
fn handle_process_failed(app: &AppHandle, label: &str, kind: i32) {
    // COREWEBVIEW2_PROCESS_FAILED_KIND 数值（WebView2 SDK 固定枚举）
    let (name, action) = match kind {
        1 => ("浏览器进程退出", "restart"),
        2 => ("渲染进程退出", "reload"),
        3 => ("渲染进程无响应", "unresponsive"),
        4 => ("框架渲染进程退出", "reload"),
        5 => ("实用工具进程退出", "log"),
        6 => ("沙箱辅助进程退出", "log"),
        7 => ("GPU 进程退出", "gpu"),
        8 => ("PPAPI 插件进程退出", "log"),
        9 => ("PPAPI 代理进程退出", "log"),
        _ => ("未知进程失败", "log"),
    };
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    log_line(app, &format!("崩溃日志：ProcessFailed 图层={label} 进程类型={name}(kind={kind}) 时间={ts}"));
    let _ = app.emit_to("main", "webview-crashed",
        serde_json::json!({ "label": label, "kind": kind, "name": name }));
    match action {
        "reload" => {
            if crash_reload_allowed(label) {
                if let Some(wv) = app.get_webview(label) {
                    let _ = wv.eval("location.reload()");
                    log_line(app, &format!("崩溃恢复：{label} {name}，已自动重载该页面"));
                }
            } else {
                log_line(app, &format!("崩溃恢复：{label} 60 秒内已重载 3 次，停止自动重载防循环"));
            }
        }
        "unresponsive" => {
            // 无响应事件会每几秒重复触发，累计到限流阈值才重载一次
            if !crash_reload_allowed(&format!("{label}-unresponsive")) {
                if let Some(wv) = app.get_webview(label) {
                    let _ = wv.eval("location.reload()");
                    log_line(app, &format!("崩溃恢复：{label} 持续无响应，已自动重载"));
                }
            }
        }
        "gpu" => {
            // GPU 进程 WebView2 一般自愈；同时自动开启兼容模式，
            // 下次启动禁 GPU，避免同机驱动反复崩
            if !compat_mode_enabled(app) {
                let _ = set_compat_mode_file(app, true);
                log_line(app, "崩溃恢复：GPU 进程退出，已自动开启兼容模式（禁用 GPU），重启程序后生效");
            }
        }
        "restart" => {
            // 浏览器进程退出后全部 WebView 已关闭，进程内无法恢复，
            // 只能重启程序。防循环：120 秒内已自动重启过则不再重启。
            let marker = app.path().app_data_dir()
                .map(|d| d.join("last-crash-restart.txt"))
                .unwrap_or_else(|_| PathBuf::from("last-crash-restart.txt"));
            let now = ts / 1000;
            let last: u64 = std::fs::read_to_string(&marker)
                .ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
            let _ = set_compat_mode_file(app, true);
            if now.saturating_sub(last as u128) < 120 {
                log_line(app, "崩溃恢复：浏览器进程退出，但 120 秒内已自动重启过，停止重启防循环，请手动重开（兼容模式已开启）");
                return;
            }
            let _ = std::fs::write(&marker, now.to_string());
            log_line(app, "崩溃恢复：浏览器进程退出，兼容模式已开启，正在自动重启程序");
            if let Ok(exe) = std::env::current_exe() {
                let _ = std::process::Command::new(exe).spawn();
            }
            app.exit(0);
        }
        _ => {}
    }
}
/// 给一个 WebView 注册 ProcessFailed 原生事件（Windows）。
/// webview2-com 0.39 与 wry 0.58 对齐；tauri 升 minor 时须同步核对。
fn watch_process_failed(wv: &tauri::Webview) {
    #[cfg(windows)]
    {
        let app = wv.app_handle().clone();
        let label = wv.label().to_string();
        let app_log = app.clone();
        let label_log = label.clone();
        let dispatched = wv.with_webview(move |platform| {
            use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PROCESS_FAILED_KIND;
            use webview2_com::ProcessFailedEventHandler;
            let core = match unsafe { platform.controller().CoreWebView2() } {
                Ok(c) => c,
                Err(e) => {
                    log_line(&app_log, &format!("ProcessFailed 注册失败 {label_log}：取 CoreWebView2 失败 {e}"));
                    return;
                }
            };
            let mut token = 0i64;
            let app_cb = app.clone();
            let label_cb = label.clone();
            let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    if unsafe { args.ProcessFailedKind(&mut kind) }.is_ok() {
                        handle_process_failed(&app_cb, &label_cb, kind.0);
                    }
                }
                Ok(())
            }));
            match unsafe { core.add_ProcessFailed(&handler, &mut token) } {
                Ok(()) => log_line(&app_log, &format!("ProcessFailed 已注册：{label_log}")),
                Err(e) => log_line(&app_log, &format!("ProcessFailed 注册失败 {label_log}：{e}")),
            }
        });
        if let Err(e) = dispatched {
            log_line(wv.app_handle(), &format!("ProcessFailed 注册派发失败 {}：{e}", wv.label()));
        }
    }
    #[cfg(not(windows))]
    let _ = wv;
}

/// 图层看门狗重试：重载图层页面（JS 卡死/未就绪时恢复）。
/// v0.2.4：只重载传入的缺失图层（kinds 为空/null 才全部重载，
/// 用户点重试时用）。旧版一个图层慢就全部重载，已就绪图层被
/// 打回重来，真机 3-8 秒轮流未就绪、越重载越慢。
#[tauri::command]
fn reload_chrome_layers(app: AppHandle, kinds: Option<Vec<String>>) -> Result<(), String> {
    let targets: Vec<String> = match kinds {
        Some(k) if !k.is_empty() => k,
        _ => ["search", "bookmark", "corner", "music", "playlist"]
            .iter().map(|s| s.to_string()).collect(),
    };
    log_line(&app, &format!("看门狗：重载浮层图层页面 {}", targets.join(",")));
    for kind in &targets {
        if let Some(wv) = app.get_webview(kind) {
            let _ = wv.eval("location.reload()");
        } else {
            log_line(&app, &format!("看门狗：图层 {kind} 不存在"));
        }
    }
    Ok(())
}

/// 图层 z 序：bookmark/search/corner/music/playlist 永远在网页层之上。
/// 池标签 WebView 后创建，天然盖住先创建的浮层图层，书签行滑出
/// 被网页盖住（真机截图）。每次网页层/书签层显示后，把浮层图层
/// 按序 SetWindowPos(HWND_TOP) 提到最前，bookmark 最后提、最高。
fn bring_chrome_layers_to_front(app: &AppHandle) {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
        use windows::Win32::UI::WindowsAndMessaging::{
            EnumChildWindows, GetWindowRect, SetWindowPos, HWND_TOP,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        };
        let Some(main) = app.get_window("main") else { return };
        let Ok(main_hwnd) = main.hwnd() else { return };
        let main_hwnd = HWND(main_hwnd.0 as *mut core::ffi::c_void);
        // Tauri Webview 不暴露子 HWND：枚举主窗口直接子窗口，
        // 浮层图层高度 <=460（书签/搜索/右上角/音乐 40-42、
        // 歌单 460），网页层与主界面接近全高。按高度从大到小
        // 依次提到最前，最终书签行等矮图层在最上层。
        let mut children: Vec<HWND> = Vec::new();
        unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let vec = &mut *(lparam.0 as *mut Vec<HWND>);
            vec.push(hwnd);
            BOOL(1)
        }
        unsafe {
            let _ = EnumChildWindows(
                main_hwnd, Some(collect),
                LPARAM(&mut children as *mut Vec<HWND> as isize));
            let mut layers: Vec<(i32, HWND)> = children.into_iter()
                .filter_map(|hwnd| {
                    let mut rect = RECT::default();
                    if GetWindowRect(hwnd, &mut rect).is_err() { return None; }
                    let h = rect.bottom - rect.top;
                    if h > 0 && h <= 470 { Some((h, hwnd)) } else { None }
                })
                .collect();
            layers.sort_by_key(|(h, _)| std::cmp::Reverse(*h));
            for (_, hwnd) in layers {
                let _ = SetWindowPos(
                    hwnd, HWND_TOP, 0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = app;
}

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
    force: bool,
) -> Result<(), String> {
    // 池标签 content-<id> 也是合法图层（v0.1.8 漏了，白名单拒绝导致
    // 池标签 bounds 永远失败）
    if !CHILD_LABELS.contains(&label.as_str()) && !label.starts_with("content-") {
        log_line(&app, &format!("bounds 拒绝：未知图层 {label}"));
        return Err(format!("未知图层：{label}"));
    }
    let key = (
        x.round() as i32,
        y.round() as i32,
        width.max(1.0).round() as u32,
        height.max(1.0).round() as u32,
        visible,
    );
    // v0.2.2 根因：旧版先把 key 写进 bounds_applied 缓存、再查图层是否存在。
    // 池标签刚 touchPool 时前端布局 effect 先发 bounds、Rust 还没创建完
    // content-<id>，这次调用失败却被缓存；之后相同矩形全部命中缓存直接
    // 返回 Ok，网页永远停在创建时的默认矩形 (246,14,800,600)，
    // 真机表现为网页悬浮小页面、下面大片空白、右侧书签行露出。
    // 修法：先确认图层存在，全部应用成功后才写缓存；任何失败都清掉
    // 该标签缓存并落日志，下一次相同矩形必须真正重试。
    let Some(wv) = app.get_webview(&label) else {
        state.bounds_applied.lock().unwrap().remove(&label);
        log_line(&app, &format!(
            "bounds 拒绝：图层 {label} 尚不存在（矩形 {key:?} 未缓存，待创建后重试）"));
        return Err(format!("图层 {label} 不存在，程序内视图未就绪"));
    };
    if !force && state.bounds_applied.lock().unwrap().get(&label) == Some(&key) {
        return Ok(());
    }
    let applied = (|| -> Result<(), String> {
        wv.set_position(Position::Logical(LogicalPosition::new(x, y)))
            .map_err(|e| format!("图层 {label} 定位失败：{e}"))?;
        wv.set_size(Size::Logical(LogicalSize::new(width.max(1.0), height.max(1.0))))
            .map_err(|e| format!("图层 {label} 尺寸设置失败：{e}"))?;
        if visible {
            wv.show().map_err(|e| format!("图层 {label} 显示失败：{e}"))?;
        } else {
            wv.hide().map_err(|e| format!("图层 {label} 隐藏失败：{e}"))?;
        }
        Ok(())
    })();
    match applied {
        Ok(()) => {
            state.bounds_applied.lock().unwrap().insert(label.clone(), key);
            // 网页层或浮层刚显示：浮层图层提到网页之上（书签最高）
            if visible {
                bring_chrome_layers_to_front(&app);
            }
            // bounds 日志限流：侧栏动画时每帧四视图 bounds 刷屏，
            // 写文件本身就是响应慢来源之一。同图层 2 秒内只记一次，
            // 显隐变化必记；被抑制次数合并进下一条。
            {
                use std::sync::atomic::{AtomicU64, Ordering};
                static LAST_LOG_MS: Mutex<Option<HashMap<String, (u64, bool, u64)>>> = Mutex::new(None);
                static SUPPRESSED: AtomicU64 = AtomicU64::new(0);
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64).unwrap_or(0);
                let mut guard = LAST_LOG_MS.lock().unwrap();
                let map = guard.get_or_insert_with(HashMap::new);
                let (last, last_vis, _) = map.get(&label).copied().unwrap_or((0, !visible, 0));
                if visible != last_vis || now.saturating_sub(last) >= 2000 {
                    let suppressed = SUPPRESSED.swap(0, Ordering::Relaxed);
                    map.insert(label.clone(), (now, visible, 0));
                    drop(guard);
                    if suppressed > 0 {
                        log_line(&app, &format!("bounds 已应用：{label} {key:?}（期间抑制 {suppressed} 条重复日志）"));
                    } else if label == "content" || label.starts_with("content-") {
                        log_line(&app, &format!("bounds 已应用：{label} {key:?}"));
                    }
                } else {
                    SUPPRESSED.fetch_add(1, Ordering::Relaxed);
                }
            }
            Ok(())
        }
        Err(e) => {
            state.bounds_applied.lock().unwrap().remove(&label);
            log_line(&app, &format!("bounds 应用失败（已清缓存待重试）：{e}"));
            Err(e)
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
async fn read_bookmarks() -> Bookmarks {
    tauri::async_runtime::spawn_blocking(read_bookmarks_blocking)
        .await
        .unwrap_or_else(|_| Bookmarks { chrome: vec![], edge: vec![], notes: vec!["书签读取被中断。".into()] })
}

fn read_bookmarks_blocking() -> Bookmarks {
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

// ---------- 程序内子 WebView 池（每标签一个，切换只切显隐） ----------
// v0.1.7 前所有标签共用一个子 WebView，切换标签 = 整页重新导航加载，
// 这是切换卡顿的主因。v0.1.8 改 WebView 池：每个打开过的标签保留
// 自己的 WebView（前端 LRU 上限 6 个，超出回收），切换只切显隐、
// 保留页面状态。创建必须在主线程（同步命令里现场创建会在 Windows
// 死锁，v0.1.0 根因），走 run_on_main_thread；创建失败回退共用视图。

// ---------- 双浏览器隔离容器（v0.2.5） ----------
// Google 模式与 Edge 模式是两个独立会话容器：各自的数据目录
// （cookie/登录态/本地存储互不互通），同一网站可在两容器同时
// 登录不同账号（如抖音 Chrome 模式一个号、Edge 模式另一个号）。
// Google 容器沿用旧目录 webview-data，存量登录态不丢；
// Edge 容器用新目录 webview-data-edge。标签 label 带容器前缀
// content-g-<id> / content-m-<id>，共用回退视图 content（Google）
// 与 content-edge（Edge），回退也不许串容器。
fn norm_container(c: Option<&str>) -> &'static str {
    match c { Some("microsoft") | Some("edge") | Some("bing") => "microsoft", _ => "google" }
}
fn container_data_dir(app: &AppHandle, container: &str) -> PathBuf {
    let name = if container == "microsoft" { "webview-data-edge" } else { "webview-data" };
    app.path().app_data_dir().map(|d| d.join(name))
        .unwrap_or_else(|_| PathBuf::from(name))
}
fn container_fallback_label(container: &str) -> &'static str {
    if container == "microsoft" { "content-edge" } else { "content" }
}
fn tab_webview_label(tab_id: &str, container: &str) -> String {
    let clean: String = tab_id.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    if container == "microsoft" { format!("content-m-{clean}") } else { format!("content-g-{clean}") }
}
fn label_container(label: &str) -> &'static str {
    if label == "content-edge" || label.starts_with("content-m-") { "microsoft" } else { "google" }
}

fn content_webviews(app: &AppHandle) -> Vec<tauri::Webview> {
    app.webviews()
        .into_values()
        .filter(|w| w.label() == "content" || w.label().starts_with("content-"))
        .collect()
}

/// 只取某容器的内容视图（账号/网易云 cookie 按容器读，不串读）
fn content_webviews_in(app: &AppHandle, container: &str) -> Vec<tauri::Webview> {
    content_webviews(app).into_iter()
        .filter(|w| label_container(w.label()) == container)
        .collect()
}

fn make_content_builder(
    handle: &AppHandle,
    label: &str,
    initial: WebviewUrl,
) -> WebviewBuilder<tauri::Wry> {
    // 数据目录由 label 的容器决定：content-m-*/content-edge 走
    // Edge 容器目录，其余走 Google 容器目录（旧目录保登录态）
    let data_dir = container_data_dir(handle, label_container(label));
    let app_nav = handle.clone();
    let app_new = handle.clone();
    let app_title = handle.clone();
    let label_nav = label.to_string();
    let label_title = label.to_string();
    let label_new = label.to_string();
    WebviewBuilder::new(label, initial)
        .data_directory(data_dir)
        // 视频页白屏/闪退缓解（抖音等）：关原生窗口遮挡计算
        // （CalculateNativeWinOcclusion 会让子 WebView 误判被遮挡
        // 不绘制首帧、呈白屏），限制渲染进程数防内存池膨胀，
        // 保留 wry 默认关闭的 msWebOOUI/msPdfOOUI/msSmartScreenProtection。
        .additional_browser_args(&browser_args(handle))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0")
        .on_navigation(move |url| match url.scheme() {
            "http" | "https" => {
                let _ = app_nav.emit_to(
                    "main",
                    "content-url",
                    serde_json::json!({ "url": url.to_string(), "label": label_nav }),
                );
                true
            }
            "about" | "data" | "blob" => true,
            _ => false,
        })
        .on_page_load({
            let app_load = handle.clone();
            let label_load = label.to_string();
            move |_wv, payload| {
                let event = match payload.event() {
                    PageLoadEvent::Started => "started",
                    PageLoadEvent::Finished => "finished",
                };
                let _ = app_load.emit_to(
                    "main", "content-load",
                    serde_json::json!({
                        "event": event,
                        "url": payload.url().to_string(),
                        "label": label_load,
                    }));
            }
        })
        .on_document_title_changed(move |_wv, title| {
            if !title.trim().is_empty() {
                let _ = app_title.emit_to(
                    "main",
                    "content-title",
                    serde_json::json!({ "title": title, "label": label_title }),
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
                        "title": url.host_str().unwrap_or(""),
                        // 来源标签 label：前端据此继承容器，新窗口不串容器
                        "label": label_new,
                        "container": label_container(&label_new)
                    }),
                );
            }
            NewWindowResponse::Deny
        })
}

/// 确保某标签的 WebView 存在，返回其 label；创建失败回退共用 "content"。
async fn ensure_tab_webview(app: &AppHandle, tab_id: &str, container: &str) -> String {
    let label = tab_webview_label(tab_id, container);
    if app.get_webview(&label).is_some() {
        return label;
    }
    let (tx, rx) = std::sync::mpsc::channel::<bool>();
    let app2 = app.clone();
    let label2 = label.clone();
    let queued = app.run_on_main_thread(move || {
        let ok = (|| {
            let Some(main) = app2.get_window("main") else { return false };
            if app2.get_webview(&label2).is_some() {
                return true;
            }
            let builder = make_content_builder(
                &app2,
                &label2,
                WebviewUrl::External("about:blank".parse().unwrap()),
            );
            match main.add_child(
                builder,
                LogicalPosition::new(246.0, 14.0),
                LogicalSize::new(800.0, 600.0),
            ) {
                Ok(wv) => {
                    watch_process_failed(&wv);
                    let _ = wv.hide();
                    true
                }
                Err(e) => {
                    eprintln!("创建标签 WebView {label2} 失败，回退共用视图：{e}");
                    false
                }
            }
        })();
        let _ = tx.send(ok);
    });
    if queued.is_err() {
        return container_fallback_label(container).to_string();
    }
    let ok = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or(false)
    })
    .await
    .unwrap_or(false);
    if ok && app.get_webview(&label).is_some() {
        label
    } else {
        // 回退也只回退到本容器共用视图，绝不串到另一容器
        container_fallback_label(container).to_string()
    }
}

#[tauri::command]
async fn content_navigate(
    app: AppHandle,
    tab_id: Option<String>,
    url: String,
    container: Option<String>,
) -> Result<String, String> {
    let container = norm_container(container.as_deref());
    // 只允许 http/https 在程序内打开；其他协议一律拒绝，不跳外部浏览器。
    let parsed: tauri::Url = url.parse().map_err(|e| format!("网址不对：{e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("不支持的网址协议：{}", parsed.scheme()));
    }
    let label = match &tab_id {
        Some(id) if !id.is_empty() => ensure_tab_webview(&app, id, container).await,
        _ => container_fallback_label(container).to_string(),
    };
    let wv = app
        .get_webview(&label)
        .ok_or("程序内网页视图尚未就绪，请稍后再试")?;
    wv.navigate(parsed).map_err(|e| e.to_string())?;
    // 不在这里 show：新池视图还在默认矩形 (246,14,800,600)，先显示会
    // 以悬浮小页面闪现。前端导航返回后按主面板矩形 force bounds，
    // 那次调用带 visible=true，贴合的同时才显示。
    Ok(label)
}

#[tauri::command]
fn content_history(app: AppHandle, tab_id: Option<String>, action: String, container: Option<String>) {
    let container = norm_container(container.as_deref());
    let label = tab_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .map(|id| tab_webview_label(id, container))
        .filter(|l| app.get_webview(l).is_some())
        .unwrap_or_else(|| container_fallback_label(container).to_string());
    if let Some(wv) = app.get_webview(&label) {
        let script = match action.as_str() {
            "back" => "history.back()",
            "forward" => "history.forward()",
            "stop" => "window.stop()",
            _ => "location.reload()",
        };
        let _ = wv.eval(script);
    }
}

#[tauri::command]
fn close_tab_webview(app: AppHandle, tab_id: String, container: Option<String>) {
    // 两容器同 id 标签都关（前端一般带容器，这里兜底全关防泄漏）
    let _ = container;
    for c in ["google", "microsoft"] {
        let label = tab_webview_label(&tab_id, c);
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.close();
        }
    }
}

// ---------- 汽水分享链接解析 ----------
// 汽水没有网页听歌入口（music.douyin.com 是音乐人合作平台）。
// 分享页 HTML 的 _ROUTER_DATA 里有歌名/歌手/封面/带时间歌词/音频流，
// 在 Rust 侧抓取解析（前端 fetch 有 CORS 问题），返回给前端导入播放。
// 音频流是签名地址会过期，前端播放前按分享链接重新解析。

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SharedSong {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub cover: Option<String>,
    pub duration: Option<f64>,
    pub lyrics: Vec<LyricLine>,
    pub audio_url: Option<String>,
    pub share_url: String,
    pub track_id: Option<String>,
    pub netease_id: Option<i64>,
    pub soda_cache: bool,
}


// ---------- 统一 HTTP 客户端：走 Windows 系统代理 ----------
// 浩平电脑用 v2rayN 系统代理：Chrome 走代理、直连 Google 被墙。
// 旧版 reqwest 直连，账号资料请求直接失败报英文错。现在读取注册表
// Internet Settings 的系统代理（ProxyEnable/ProxyServer/ProxyOverride），
// 账号/网易云/汽水等所有外部请求统一走它；无系统代理时看环境变量。
fn parse_proxy_server(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() { return None; }
    // 形如 http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808
    if raw.contains('=') {
        for key in ["https", "http", "socks"] {
            for part in raw.split(';') {
                if let Some((k, v)) = part.split_once('=') {
                    if k.trim().eq_ignore_ascii_case(key) && !v.trim().is_empty() {
                        let v = v.trim();
                        if v.contains("://") { return Some(v.to_string()); }
                        let scheme = if key == "socks" { "socks5" } else { "http" };
                        return Some(format!("{scheme}://{v}"));
                    }
                }
            }
        }
        return None;
    }
    if raw.contains("://") { Some(raw.to_string()) } else { Some(format!("http://{raw}")) }
}

#[cfg(windows)]
fn reg_query_value(name: &str) -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("reg")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            "/v", name,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with(name) {
            // ProxyServer    REG_SZ    127.0.0.1:10809
            let mut parts = line.split_whitespace();
            let _ = parts.next(); // 值名
            let _ = parts.next(); // REG_SZ / REG_DWORD
            let value = parts.collect::<Vec<_>>().join(" ");
            if !value.is_empty() { return Some(value); }
        }
    }
    None
}

fn system_proxy() -> Option<(String, Option<String>)> {
    #[cfg(windows)]
    {
        let enabled = reg_query_value("ProxyEnable")
            .map(|v| v != "0x0" && v != "0")
            .unwrap_or(false);
        if enabled {
            if let Some(server) = reg_query_value("ProxyServer") {
                if let Some(url) = parse_proxy_server(&server) {
                    let bypass = reg_query_value("ProxyOverride")
                        .map(|v| v.replace(';', ","));
                    return Some((url, bypass));
                }
            }
        }
    }
    for key in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(v) = std::env::var(key) {
            if let Some(url) = parse_proxy_server(&v) {
                return Some((url, None));
            }
        }
    }
    None
}

fn http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    // 必须有超时：代理/网络不通时无超时请求能挂几分钟，界面一直转圈
    let mut builder = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")
        .connect_timeout(std::time::Duration::from_secs(4))
        .timeout(std::time::Duration::from_secs(timeout_secs));
    if let Some((proxy_url, bypass)) = system_proxy() {
        if let Ok(mut proxy) = reqwest::Proxy::all(&proxy_url) {
            let no_proxy = bypass
                .as_deref()
                .and_then(reqwest::NoProxy::from_string)
                .or_else(|| reqwest::NoProxy::from_string("localhost,127.0.0.1"));
            proxy = proxy.no_proxy(no_proxy);
            builder = builder.proxy(proxy);
        }
    }
    builder.build().map_err(|_| "网络组件初始化失败，请重启混流再试".to_string())
}

/// 网络错误改人话：不露原始英文报错，说清大概率原因和下一步
fn friendly_net_error(service: &str, e: &reqwest::Error) -> String {
    if e.is_timeout() {
        format!("连接{service}超时（网络或代理问题）：请确认代理软件已开启并启用系统代理，再点重新检测/重试。")
    } else if e.is_connect() {
        format!("连不上{service}（网络或代理问题）：请确认代理软件已开启并启用系统代理，再点重新检测/重试。")
    } else if e.is_status() {
        format!("{service}服务器返回异常，稍后再重试。")
    } else {
        format!("{service}请求失败（网络或代理问题），确认代理开启后重试。")
    }
}

#[tauri::command]
async fn resolve_qishui_share(url: String) -> Result<SharedSong, String> {
    let parsed: tauri::Url = url.parse().map_err(|e| format!("链接格式不对：{e}"))?;
    let host = parsed.host_str().unwrap_or("");
    if !(host == "douyin.com" || host.ends_with(".douyin.com")) {
        return Err("只支持汽水音乐分享链接（qishui.douyin.com）".to_string());
    }
    let client = http_client(8)?;
    let html = client
        .get(url.clone())
        .send()
        .await
        .map_err(|e| friendly_net_error("汽水分享页", &e))?
        .error_for_status()
        .map_err(|e| friendly_net_error("汽水分享页", &e))?
        .text()
        .await
        .map_err(|e| friendly_net_error("汽水分享页", &e))?;
    let marker = "_ROUTER_DATA = ";
    let start = html
        .find(marker)
        .map(|i| i + marker.len())
        .ok_or("分享页里没找到歌曲数据，可能不是汽水歌曲分享链接")?;
    let mut stream = serde_json::Deserializer::from_str(&html[start..]).into_iter::<serde_json::Value>();
    let data = stream
        .next()
        .ok_or("分享页数据不完整")?
        .map_err(|e| format!("分享页数据解析失败：{e}"))?;
    let aw = data
        .pointer("/loaderData/track_page/audioWithLyricsOption")
        .ok_or("没解析到歌曲，可能不是单曲分享链接（歌单链接暂不支持）")?;
    let title = aw
        .get("trackName")
        .and_then(|v| v.as_str())
        .ok_or("没解析到歌名，可能不是单曲分享链接（歌单链接暂不支持）")?
        .to_string();
    let track_id = aw.get("track_id").and_then(|v| {
        v.as_str().map(|s| s.to_string()).or_else(|| v.as_i64().map(|n| n.to_string()))
    });
    let lyrics = aw
        .pointer("/lyrics/sentences")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| {
                    Some(LyricLine {
                        start_ms: x.get("startMs")?.as_i64().unwrap_or(0),
                        end_ms: x.get("endMs")?.as_i64().unwrap_or(0),
                        text: x.get("text")?.as_str()?.trim().to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(SharedSong {
        id: format!("qishui-{}", track_id.clone().unwrap_or_else(|| url.clone())),
        title,
        artist: aw
            .get("artistName")
            .and_then(|v| v.as_str())
            .unwrap_or("未知歌手")
            .to_string(),
        cover: aw.get("coverURL").and_then(|v| v.as_str()).map(|s| s.to_string()),
        duration: aw.get("duration").and_then(|v| v.as_f64()),
        lyrics,
        audio_url: aw.get("url").and_then(|v| v.as_str()).map(|s| s.to_string()),
        share_url: url,
        track_id,
        netease_id: None,
        soda_cache: false,
    })
}

// ---------- 网易云真实歌单 ----------
// 利用程序内已登录的网易云会话：从内容子 WebView 读 music.163.com 的
// cookie（MUSIC_U），在 Rust 侧带 cookie 请求官方接口。已登录自动同步
// 歌单与歌曲；播放地址/歌词点歌时现取。拿不到如实返回，不用示例冒充。

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NeteasePlaylist {
    pub id: i64,
    name: String,
    count: i64,
    pub cover: Option<String>,
    own: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NeteaseSync {
    logged_in: bool,
    nickname: String,
    playlists: Vec<NeteasePlaylist>,
    playlist_id: i64,
    songs: Vec<SharedSong>,
    liked_ids: Vec<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NeteaseSongPlay {
    pub audio_url: Option<String>,
    pub lyrics: Vec<LyricLine>,
}

fn netease_cookie_header(app: &AppHandle) -> Result<String, String> {
    let url: tauri::Url = "https://music.163.com/".parse().unwrap();
    let mut seen = std::collections::HashSet::new();
    let mut parts = vec![];
    // 网易云登录在 Google 容器（旧目录），只读该容器
    for wv in content_webviews_in(app, "google") {
        if let Ok(cookies) = wv.cookies_for_url(url.clone()) {
            for c in cookies {
                if seen.insert(c.name().to_string()) {
                    parts.push(format!("{}={}", c.name(), c.value()));
                }
            }
        }
    }
    if parts.is_empty() {
        return Err("还没检测到网易云登录".to_string());
    }
    Ok(parts.join("; "))
}

async fn netease_get(
    client: &reqwest::Client,
    cookie: &str,
    path: &str,
) -> Result<serde_json::Value, String> {
    client
        .get(format!("https://music.163.com{path}"))
        .header("Cookie", cookie)
        .header("Referer", "https://music.163.com/")
        .send()
        .await
        .map_err(|e| friendly_net_error("网易云", &e))?
        .error_for_status()
        .map_err(|e| friendly_net_error("网易云", &e))?
        .json::<serde_json::Value>()
        .await
        .map_err(|e| format!("网易云接口数据解析失败：{e}"))
}


async fn netease_playlist_songs(
    client: &reqwest::Client,
    cookie: &str,
    playlist_id: i64,
) -> Result<Vec<SharedSong>, String> {
    let detail = netease_get(client, cookie, &format!("/api/v1/playlist/detail?id={playlist_id}")).await?;
    let ids: Vec<i64> = detail
        .pointer("/playlist/trackIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.get("id").and_then(|i| i.as_i64()))
                .take(300)
                .collect()
        })
        .unwrap_or_default();
    let mut songs = Vec::new();
    for chunk in ids.chunks(100) {
        let c = chunk
            .iter()
            .map(|id| format!("{{\"id\":{id}}}"))
            .collect::<Vec<_>>()
            .join(",");
        let encoded = format!("[{c}]")
            .replace('[', "%5B")
            .replace(']', "%5D")
            .replace('{', "%7B")
            .replace('}', "%7D")
            .replace('"', "%22")
            .replace(',', "%2C");
        let data = netease_get(client, cookie, &format!("/api/v3/song/detail?c={encoded}")).await?;
        if let Some(arr) = data.get("songs").and_then(|v| v.as_array()) {
            for t in arr {
                let Some(id) = t.get("id").and_then(|v| v.as_i64()) else { continue };
                let artist = t
                    .get("ar")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.get("name").and_then(|n| n.as_str()))
                            .collect::<Vec<_>>()
                            .join(" / ")
                    })
                    .unwrap_or_default();
                songs.push(SharedSong {
                    id: format!("netease-{id}"),
                    title: t.get("name").and_then(|v| v.as_str()).unwrap_or("未知歌曲").to_string(),
                    artist,
                    cover: t.pointer("/al/picUrl").and_then(|v| v.as_str()).map(|s| s.to_string()),
                    duration: t.get("dt").and_then(|v| v.as_f64()).map(|ms| ms / 1000.0),
                    lyrics: vec![],
                    audio_url: None,
                    share_url: format!("https://music.163.com/song?id={id}"),
                    track_id: None,
                    netease_id: Some(id),
                    soda_cache: false,
                });
            }
        }
    }
    Ok(songs)
}

/// 汽水音频代理：签名流直连在 WebView2 里常被 Referer/UA 防盗链拦或
/// 签名过期（真机《隐身刺客》时间不动）。播放前重新解析分享页，
/// Rust 带浏览器头下载到临时文件，前端用 asset 协议播本地文件。
#[tauri::command]
async fn fetch_qishui_audio(share_url: String) -> Result<String, String> {
    let song = resolve_qishui_share(share_url).await?;
    let audio_url = song.audio_url.ok_or("分享页没有解析到音频流")?;
    let client = http_client(30)?;
    let bytes = client.get(&audio_url)
        .header("Referer", "https://qishui.douyin.com/")
        .send().await.map_err(|e| friendly_net_error("汽水音频", &e))?
        .error_for_status().map_err(|e| friendly_net_error("汽水音频", &e))?
        .bytes().await.map_err(|e| friendly_net_error("汽水音频", &e))?;
    if bytes.len() < 10240 {
        return Err(format!("音频流异常（仅 {} 字节），可能被防盗链拦截", bytes.len()));
    }
    let name = format!("hunflow-audio-{}.m4a", song.track_id.clone().unwrap_or_else(|| song.id.clone()));
    let path = std::env::temp_dir().join(name);
    std::fs::write(&path, &bytes).map_err(|e| format!("音频缓存写入失败：{e}"))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
async fn netease_sync(app: AppHandle, playlist_id: Option<i64>) -> Result<NeteaseSync, String> {
    let cookie = netease_cookie_header(&app)?;
    if !cookie.contains("MUSIC_U=") {
        return Ok(NeteaseSync {
            logged_in: false,
            nickname: String::new(),
            playlists: vec![],
            playlist_id: 0,
            songs: vec![],
            liked_ids: vec![],
        });
    }
    let client = http_client(8)?;
    let account = netease_get(&client, &cookie, "/api/nuser/account/get").await?;
    let profile = account.get("profile").cloned().unwrap_or(serde_json::Value::Null);
    let uid = profile.get("userId").and_then(|v| v.as_i64());
    let Some(uid) = uid else {
        return Ok(NeteaseSync {
            logged_in: false,
            nickname: String::new(),
            playlists: vec![],
            playlist_id: 0,
            songs: vec![],
            liked_ids: vec![],
        });
    };
    let nickname = profile
        .get("nickname")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let list = netease_get(
        &client,
        &cookie,
        &format!("/api/user/playlist?uid={uid}&limit=100&offset=0"),
    )
    .await?;
    let mut playlists: Vec<NeteasePlaylist> = list
        .get("playlist")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|p| {
                    Some(NeteasePlaylist {
                        id: p.get("id")?.as_i64()?,
                        name: p.get("name")?.as_str()?.to_string(),
                        count: p.get("trackCount").and_then(|v| v.as_i64()).unwrap_or(0),
                        cover: p.get("coverImgUrl").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        own: p.pointer("/creator/userId").and_then(|v| v.as_i64()) == Some(uid),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    playlists.sort_by_key(|p| !p.own);
    let chosen = playlist_id
        .filter(|id| playlists.iter().any(|p| p.id == *id))
        .or_else(|| playlists.first().map(|p| p.id))
        .unwrap_or(0);
    let songs = if chosen != 0 {
        netease_playlist_songs(&client, &cookie, chosen).await?
    } else {
        vec![]
    };
    // 「我喜欢的音乐」歌单的歌曲 id 集合：所有歌单里属于喜欢的红心点亮
    let liked_playlist = playlists.iter()
        .find(|p| p.own && p.name.contains("喜欢的音乐"))
        .map(|p| p.id);
    let mut liked_ids: Vec<i64> = vec![];
    if let Some(lid) = liked_playlist {
        if let Ok(detail) = netease_get(&client, &cookie, &format!("/api/v1/playlist/detail?id={lid}")).await {
            if let Some(ids) = detail.pointer("/playlist/trackIds").and_then(|v| v.as_array()) {
                liked_ids = ids.iter().filter_map(|t| t.get("id").and_then(|v| v.as_i64())).collect();
            }
        }
    }
    Ok(NeteaseSync {
        logged_in: true,
        nickname,
        playlists,
        playlist_id: chosen,
        songs,
        liked_ids,
    })
}

fn parse_lrc(lrc: &str) -> Vec<LyricLine> {
    let mut lines: Vec<(i64, String)> = vec![];
    for raw in lrc.lines() {
        let mut rest = raw;
        let mut stamps = vec![];
        while rest.starts_with('[') {
            let Some(close) = rest.find(']') else { break };
            let tag = &rest[1..close];
            let parts: Vec<&str> = tag.split(':').collect();
            if parts.len() == 2 {
                if let (Ok(min), Ok(sec)) = (parts[0].parse::<i64>(), parts[1].parse::<f64>()) {
                    stamps.push(min * 60000 + (sec * 1000.0) as i64);
                }
            }
            rest = &rest[close + 1..];
        }
        let text = rest.trim().to_string();
        if !text.is_empty() {
            for st in stamps {
                lines.push((st, text.clone()));
            }
        }
    }
    lines.sort_by_key(|(st, _)| *st);
    lines
        .iter()
        .enumerate()
        .map(|(i, (st, text))| LyricLine {
            start_ms: *st,
            end_ms: lines.get(i + 1).map(|(n, _)| *n).unwrap_or(st + 5000),
            text: text.clone(),
        })
        .collect()
}

/// 点红心真同步网易云喜欢状态
#[tauri::command]
async fn netease_like(app: AppHandle, id: i64, like: bool) -> Result<(), String> {
    let cookie = netease_cookie_header(&app)?;
    let csrf = cookie.split(';').map(|x| x.trim())
        .find_map(|x| x.strip_prefix("__csrf=")).unwrap_or("").to_string();
    let client = http_client(8)?;
    let resp = client
        .post(format!("https://music.163.com/api/song/like?trackId={id}&like={like}&csrf_token={csrf}"))
        .header("Cookie", &cookie)
        .header("Referer", "https://music.163.com/")
        .send().await.map_err(|e| format!("红心同步失败：{e}"))?;
    let v: serde_json::Value = resp.json().await.map_err(|e| format!("红心同步失败：{e}"))?;
    if v.get("code").and_then(|c| c.as_i64()) == Some(200) { Ok(()) }
    else { Err(format!("红心同步失败：{}", v.get("message").and_then(|m| m.as_str()).unwrap_or("网易云拒绝"))) }
}

#[tauri::command]
async fn netease_song(app: AppHandle, id: i64) -> Result<NeteaseSongPlay, String> {
    let cookie = netease_cookie_header(&app)?;
    let client = http_client(8)?;
    let play = netease_get(
        &client,
        &cookie,
        &format!("/api/song/enhance/player/url/v1?ids=%5B{id}%5D&level=standard&encodeType=mp3"),
    )
    .await?;
    let audio_url = play
        .pointer("/data/0/url")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let lyric = netease_get(
        &client,
        &cookie,
        &format!("/api/song/lyric?id={id}&lv=-1&kv=-1&tv=-1"),
    )
    .await
    .unwrap_or(serde_json::Value::Null);
    let lyrics = lyric
        .pointer("/lrc/lyric")
        .and_then(|v| v.as_str())
        .map(parse_lrc)
        .unwrap_or_default();
    Ok(NeteaseSongPlay { audio_url, lyrics })
}

// ---------- 同步标签页 / 历史记录：读本机 Chrome / Edge 本地数据 ----------
// 和书签同思路，只读本机文件、不上传。Google 对应 Chrome，
// Microsoft 对应 Edge，开关分别控制。
// 历史：History 是 SQLite，浏览器运行时被锁，先复制副本再只读查询
// urls 表最近访问。标签：只读最新一份 Session_* 会话文件，按 SNSS
// 命令流重放，只保留当前打开标签的当前页（关闭的、历史导航不算）。
// 这是只读本机文件，不走 Google/Microsoft 账号云同步。

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct HistoryEntry {
    source: String, // chrome | edge
    pub title: String,
    url: String,
    last_visit_ms: i64,
    visit_count: i64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct BrowserTabEntry {
    source: String,
    pub title: String,
    url: String,
}

#[derive(Serialize)]
struct BrowserSyncData {
    history: Vec<HistoryEntry>,
    tabs: Vec<BrowserTabEntry>,
    notes: Vec<String>,
}

fn browser_user_data(kind: &str) -> Option<PathBuf> {
    let local = std::env::var("LOCALAPPDATA").ok()?;
    if local.is_empty() {
        return None;
    }
    let base = PathBuf::from(local);
    Some(match kind {
        "chrome" => base.join("Google").join("Chrome").join("User Data"),
        _ => base.join("Microsoft").join("Edge").join("User Data"),
    })
}

fn profile_dirs(user_data: &PathBuf) -> Vec<PathBuf> {
    let mut out = vec![];
    if let Ok(entries) = std::fs::read_dir(user_data) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir()
                && (p.join("History").is_file()
                    || p.join("Sessions").is_dir()
                    || p.file_name().map(|n| n == "Default").unwrap_or(false))
            {
                out.push(p);
            }
        }
    }
    out.sort();
    out
}

fn read_history_kind(kind: &str, notes: &mut Vec<String>) -> Vec<HistoryEntry> {
    let label = if kind == "chrome" { "Chrome" } else { "Edge" };
    let Some(user_data) = browser_user_data(kind) else {
        notes.push(format!("当前系统不是 Windows，读不到 {label} 历史记录。"));
        return vec![];
    };
    let mut out = vec![];
    let mut found = false;
    for profile in profile_dirs(&user_data) {
        let hist = profile.join("History");
        if !hist.is_file() {
            continue;
        }
        found = true;
        // 复制副本再读：浏览器运行时 History 被锁，直接打开会失败
        let tmp = std::env::temp_dir().join(format!(
            "hunflow-history-{kind}-{}.db",
            std::process::id()
        ));
        if std::fs::copy(&hist, &tmp).is_err() {
            notes.push(format!("{label} 历史记录文件复制失败（可能被占用），稍后再试。"));
            continue;
        }
        let result = (|| -> Result<Vec<HistoryEntry>, String> {
            let conn = rusqlite::Connection::open_with_flags(
                &tmp,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT url, title, last_visit_time, visit_count FROM urls \
                     WHERE url LIKE 'http%' ORDER BY last_visit_time DESC LIMIT 300",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            let mut v = vec![];
            for r in rows.flatten() {
                let (url, title, chrome_time, visit_count) = r;
                // Chrome 时间是 1601-01-01 起的微秒，转 Unix 毫秒
                let last_visit_ms = if chrome_time > 0 {
                    chrome_time / 1000 - 11644473600000
                } else {
                    0
                };
                v.push(HistoryEntry {
                    source: kind.to_string(),
                    title: title.filter(|t| !t.trim().is_empty()).unwrap_or_else(|| url.clone()),
                    url,
                    last_visit_ms,
                    visit_count,
                });
            }
            Ok(v)
        })();
        let _ = std::fs::remove_file(&tmp);
        match result {
            Ok(mut v) => out.append(&mut v),
            Err(e) => notes.push(format!("{label} 历史记录读取失败：{e}")),
        }
    }
    if !found {
        notes.push(format!("没有找到 {label} 的 History 文件，历史记录为空。"));
    }
    out.sort_by_key(|e| -e.last_visit_ms);
    out.truncate(300);
    out
}

/// Chromium 会话文件是 SNSS 命令流，不是可扫描的文本：
/// 头 8 字节（"SNSS" + 版本），之后每条命令 u16 长度（含命令字节）
/// + u8 命令号 + 负载。按命令顺序重放才能得到「当前打开的标签」；
/// 扫字节提取网址会把每个标签的历史导航、已关闭标签全算进来
/// （真机曾显示 100 个而 Chrome 只开了几个），标题也会错位乱码。
/// 命令号（components/sessions/core/session_service_commands.cc）：
/// 0=标签所属窗口 2=标签在窗口内序号 6=更新标签导航(Pickle)
/// 7=选中导航序号 16=标签关闭 17=窗口关闭 255=初始状态标记(重置)
/// 导航 Pickle 顺序：tab_id, index, virtual_url(UTF-8), title(UTF-16LE), …
struct PickleReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> PickleReader<'a> {
    fn new(buf: &'a [u8]) -> Option<Self> {
        // Pickle 头是 u32 负载长度
        if buf.len() < 4 {
            return None;
        }
        let payload = u32::from_le_bytes(buf[0..4].try_into().ok()?) as usize;
        if payload > buf.len() - 4 {
            return None;
        }
        Some(Self { buf: &buf[4..4 + payload], pos: 0 })
    }
    fn align4(&mut self) {
        self.pos = (self.pos + 3) & !3;
    }
    fn i32(&mut self) -> Option<i32> {
        self.align4();
        let v = i32::from_le_bytes(self.buf.get(self.pos..self.pos + 4)?.try_into().ok()?);
        self.pos += 4;
        Some(v)
    }
    fn string(&mut self) -> Option<String> {
        let len = self.i32()?;
        if len < 0 || len as usize > self.buf.len() {
            return None;
        }
        let bytes = self.buf.get(self.pos..self.pos + len as usize)?;
        let out = String::from_utf8(bytes.to_vec()).ok()?;
        self.pos += len as usize;
        Some(out)
    }
    fn string16(&mut self) -> Option<String> {
        // WriteString16 先写字符数（不是字节数），再写 UTF-16LE 单元
        let chars = self.i32()?;
        if chars < 0 || chars as usize > self.buf.len() / 2 {
            return None;
        }
        let mut units = Vec::with_capacity(chars as usize);
        for i in 0..chars as usize {
            let at = self.pos + i * 2;
            units.push(u16::from_le_bytes(
                self.buf.get(at..at + 2)?.try_into().ok()?,
            ));
        }
        self.pos += chars as usize * 2;
        String::from_utf16(&units).ok()
    }
}

#[derive(Default)]
struct SessionTabState {
    window: i32,
    index_in_window: i32,
    order: usize,
    // 导航序号 -> (网址, 标题)。同一标签只有选中那条是当前页，
    // 其余是前进/后退历史，不能当成独立标签。
    navs: std::collections::BTreeMap<i32, (String, String)>,
    selected: Option<i32>,
}

fn raw_i32_pair(payload: &[u8]) -> Option<(i32, i32)> {
    if payload.len() < 8 {
        return None;
    }
    Some((
        i32::from_le_bytes(payload[0..4].try_into().ok()?),
        i32::from_le_bytes(payload[4..8].try_into().ok()?),
    ))
}

fn clean_tab_title(title: &str, url: &str) -> String {
    let t = title.trim();
    // 标题为空、含替换符/控制字符时显示域名，绝不显示乱码
    let bad = t.is_empty()
        || t.chars().any(|c| c == '\u{fffd}' || (c.is_control() && c != '\t'));
    if bad {
        url.split('/').nth(2).unwrap_or(url).to_string()
    } else {
        t.to_string()
    }
}

fn is_web_url(url: &str) -> bool {
    (url.starts_with("https://") || url.starts_with("http://"))
        && url.len() > 12
        && !url.contains("google.com/search")
        && !url.contains("bing.com/search")
}

/// 重放一个 SNSS 会话文件，只返回当前打开标签的当前页。
fn parse_snss_open_tabs(bytes: &[u8], source: &str) -> Vec<BrowserTabEntry> {
    if bytes.len() < 8 || &bytes[0..4] != b"SNSS" {
        return vec![];
    }
    let mut tabs: std::collections::HashMap<i32, SessionTabState> = Default::default();
    let mut order = 0usize;
    let mut pos = 8usize;
    while pos + 3 <= bytes.len() {
        let size = u16::from_le_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if size == 0 || pos + 2 + size > bytes.len() {
            break;
        }
        let cmd = bytes[pos + 2];
        let payload = &bytes[pos + 3..pos + 2 + size];
        pos += 2 + size;
        match cmd {
            255 => tabs.clear(),
            0 => {
                // SetTabWindow: window_id, tab_id
                if let Some((window, tab)) = raw_i32_pair(payload) {
                    let st = tabs.entry(tab).or_insert_with(|| {
                        order += 1;
                        SessionTabState { order, ..Default::default() }
                    });
                    st.window = window;
                }
            }
            2 => {
                // SetTabIndexInWindow: tab_id, index
                if let Some((tab, index)) = raw_i32_pair(payload) {
                    let st = tabs.entry(tab).or_insert_with(|| {
                        order += 1;
                        SessionTabState { order, ..Default::default() }
                    });
                    st.index_in_window = index;
                }
            }
            6 => {
                // UpdateTabNavigation: Pickle(tab_id, index, url, title16, …)
                let parsed = (|| {
                    let mut r = PickleReader::new(payload)?;
                    let tab = r.i32()?;
                    let index = r.i32()?;
                    let url = r.string()?;
                    let title = r.string16().unwrap_or_default();
                    Some((tab, index, url, title))
                })();
                if let Some((tab, index, url, title)) = parsed {
                    let st = tabs.entry(tab).or_insert_with(|| {
                        order += 1;
                        SessionTabState { order, ..Default::default() }
                    });
                    st.navs.insert(index, (url, title));
                }
            }
            7 => {
                // SetSelectedNavigationIndex: tab_id, index
                if let Some((tab, index)) = raw_i32_pair(payload) {
                    if let Some(st) = tabs.get_mut(&tab) {
                        st.selected = Some(index);
                    }
                }
            }
            16 => {
                // TabClosed: id, close_time
                if payload.len() >= 4 {
                    let tab = i32::from_le_bytes(payload[0..4].try_into().unwrap());
                    tabs.remove(&tab);
                }
            }
            17 => {
                // WindowClosed: 该窗口的标签全部关闭
                if payload.len() >= 4 {
                    let window = i32::from_le_bytes(payload[0..4].try_into().unwrap());
                    tabs.retain(|_, st| st.window != window);
                }
            }
            _ => {}
        }
    }
    let mut states: Vec<&SessionTabState> = tabs.values().collect();
    states.sort_by_key(|st| (st.window, st.index_in_window, st.order));
    let mut seen = std::collections::HashSet::new();
    let mut out = vec![];
    for st in states {
        // 当前页 = 选中导航；没记录选中序号时取序号最大的一条
        let current = st
            .selected
            .and_then(|i| st.navs.get(&i))
            .or_else(|| st.navs.values().next_back());
        let Some((url, title)) = current else { continue };
        if !is_web_url(url) || !seen.insert(url.clone()) {
            continue;
        }
        out.push(BrowserTabEntry {
            source: source.to_string(),
            title: clean_tab_title(title, url),
            url: url.clone(),
        });
    }
    out
}

fn read_tabs_kind(kind: &str, notes: &mut Vec<String>) -> Vec<BrowserTabEntry> {
    let label = if kind == "chrome" { "Chrome" } else { "Edge" };
    let Some(user_data) = browser_user_data(kind) else {
        notes.push(format!("当前系统不是 Windows，读不到 {label} 标签页。"));
        return vec![];
    };
    let mut out: Vec<BrowserTabEntry> = vec![];
    let mut seen = std::collections::HashSet::new();
    let mut found = false;
    for profile in profile_dirs(&user_data) {
        // 只读每个配置最新的一份 Session 文件（当前打开的标签）。
        // Tabs_* 是最近关闭列表，旧 Session 是历史会话，都不能算进来，
        // 否则数量会虚高到上百。旧版根目录只认 Current Session。
        let mut files: Vec<(std::time::SystemTime, PathBuf)> = vec![];
        for dir in [profile.join("Sessions"), profile.clone()] {
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for e in entries.flatten() {
                    let name = e.file_name().to_string_lossy().to_string();
                    let in_sessions = dir.ends_with("Sessions");
                    let ok = if in_sessions {
                        name.starts_with("Session_")
                    } else {
                        name == "Current Session"
                    };
                    if ok {
                        if let Ok(meta) = e.metadata() {
                            if meta.is_file() {
                                files.push((meta.modified().unwrap_or(std::time::UNIX_EPOCH), e.path()));
                            }
                        }
                    }
                }
            }
        }
        files.sort_by_key(|(t, _)| std::cmp::Reverse(*t));
        if let Some((_, path)) = files.first() {
            found = true;
            if let Ok(bytes) = std::fs::read(path) {
                for tab in parse_snss_open_tabs(&bytes, kind) {
                    if seen.insert(tab.url.clone()) {
                        out.push(tab);
                    }
                }
            }
        }
    }
    if !found {
        notes.push(format!(
            "没有找到 {label} 的 Sessions 会话文件，标签页为空（打开过 {label} 并留有标签后会自动出现）。"
        ));
    } else if out.is_empty() {
        notes.push(format!(
            "{label} 当前没有打开的网页标签（或会话格式已变化）；历史记录同步不受影响。"
        ));
    }
    out
}

#[tauri::command]
async fn read_browser_sync(
    chrome_history: bool,
    edge_history: bool,
    chrome_tabs: bool,
    edge_tabs: bool,
) -> BrowserSyncData {
    // 文件/SQLite 读取是同步 IO，挪到阻塞线程池，不卡界面与其它命令
    tauri::async_runtime::spawn_blocking(move || {
        read_browser_sync_blocking(chrome_history, edge_history, chrome_tabs, edge_tabs)
    })
    .await
    .unwrap_or_else(|_| BrowserSyncData {
        history: vec![],
        tabs: vec![],
        notes: vec!["同步读取被中断，稍后点重新同步。".into()],
    })
}

fn read_browser_sync_blocking(
    chrome_history: bool,
    edge_history: bool,
    chrome_tabs: bool,
    edge_tabs: bool,
) -> BrowserSyncData {
    let mut notes = vec![];
    let mut history = vec![];
    let mut tabs = vec![];
    if chrome_history {
        history.extend(read_history_kind("chrome", &mut notes));
    }
    if edge_history {
        history.extend(read_history_kind("edge", &mut notes));
    }
    if chrome_tabs {
        tabs.extend(read_tabs_kind("chrome", &mut notes));
    }
    if edge_tabs {
        tabs.extend(read_tabs_kind("edge", &mut notes));
    }
    history.sort_by_key(|e| -e.last_visit_ms);
    history.truncate(300);
    BrowserSyncData { history, tabs, notes }
}

// ---------- 账号头像/名字自动获取 ----------
// 程序内登录 Google / Microsoft 后，用内容子 WebView 的登录 cookie
// 请求账号页解析名字/邮箱/头像，右上角显示真实头像。拿不到如实返回
// logged_in=false，不编假资料。

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AccountProfile {
    provider: String,
    logged_in: bool,
    name: String,
    email: String,
    avatar: Option<String>,
    error: Option<String>,
}

#[derive(Serialize)]
struct AccountProfiles {
    google: AccountProfile,
    microsoft: AccountProfile,
}

fn cookie_header_for(app: &AppHandle, urls: &[&str], container: &str) -> String {
    // v0.2.3：合并全部内容视图 cookie 按名去重（只记名字不记值）。
    // v1.0.1 Microsoft 误报未登录：个人账号登录 cookie 在
    // login.live.com / live.com 域，旧版只查 account.microsoft.com
    // 等三个域且只读 M 容器；用户若在 Google 容器打开 Microsoft
    // 登录页，cookie 就在 G 容器。现逐域名查、逐容器查并落每域名
    // cookie 项数日志，优先本容器、无登录 cookie 时回退另一容器。
    let other = if container == "microsoft" { "google" } else { "microsoft" };
    let mut best: Option<(bool, usize, String)> = None; // (有登录cookie, 项数, header)
    for cont in [container, other] {
        let mut seen = std::collections::HashSet::new();
        let mut parts = vec![];
        let mut names: Vec<String> = vec![];
        let views = content_webviews_in(app, cont);
        let mut per_domain: Vec<String> = vec![];
        for u in urls {
            let host = u.split('/').nth(2).unwrap_or(u).to_string();
            let mut count = 0usize;
            for wv in &views {
                let Ok(url) = u.parse::<tauri::Url>() else { continue };
                if let Ok(cookies) = wv.cookies_for_url(url) {
                    for c in cookies {
                        count += 1;
                        if seen.insert(c.name().to_string()) {
                            names.push(c.name().to_string());
                            parts.push(format!("{}={}", c.name(), c.value()));
                        }
                    }
                }
            }
            per_domain.push(format!("{host}:{count}"));
        }
        let has_auth = names.iter().any(|n| {
            let n = n.as_str();
            n == "SID" || n.contains("PSID") || n == "SAPISID"
                || ["ESTSAUTH", "ESTSAUTHPERSISTENT", "MSPAuth", "MSPProf",
                    "RPSSecAuth", "WLSSC", "MSAAUTH", "__Host-MSAAUTH",
                    "FedAuth", "rtFa"].contains(&n)
                || n.starts_with(".AspNetCore.Cookies")
        });
        log_line(app, &format!(
            "账号检测 cookie[{cont} 容器, {} 个视图] {} 登录cookie={}",
            views.len(), per_domain.join(" "), if has_auth { "有" } else { "无" }));
        let cand = (has_auth, parts.len(), parts.join("; "));
        let better = match &best {
            None => true,
            Some((ba, bc, _)) => (cand.0 && !ba) || (cand.0 == *ba && cand.1 > *bc),
        };
        if better { best = Some(cand); }
        if best.as_ref().map(|b| b.0).unwrap_or(false) && cont == container {
            break; // 本容器已有登录 cookie，不必再查另一容器
        }
    }
    best.map(|b| b.2).unwrap_or_default()
}

fn unescape_html_json(s: &str) -> String {
    // v0.2.4 根因之一：旧版只解 \\u003d/\\u0026 等几个写死转义。
    // Google WIZ 数据块里邮箱的 @ 常写成 \\u0040、头像 URL 的
    // / 写成 \\u002f 或 \\/，旧版解不出来，find_email 找不到邮箱，
    // myaccount 明明 HTTP 200 却判「没解析到」。改通用解码：
    // \\uXXXX、\\xXX、\\/、\\&quot; 等 HTML 实体一并处理。
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let n = bytes[i + 1];
            if n == b'u' && i + 5 < bytes.len() {
                if let Ok(code) =
                    u32::from_str_radix(&s[i + 2..i + 6], 16)
                {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                        i += 6;
                        continue;
                    }
                }
            }
            if n == b'x' && i + 3 < bytes.len() {
                if let Ok(code) =
                    u32::from_str_radix(&s[i + 2..i + 4], 16)
                {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                        i += 4;
                        continue;
                    }
                }
            }
            match n {
                b'/' => { out.push('/'); i += 2; continue; }
                b'"' => { out.push('"'); i += 2; continue; }
                b'\'' => { out.push('\''); i += 2; continue; }
                b'n' => { out.push('\n'); i += 2; continue; }
                b't' => { out.push('\t'); i += 2; continue; }
                b'r' => { out.push('\r'); i += 2; continue; }
                _ => {}
            }
        }
        // 按 UTF-8 字符推进，避免切碎中文
        let ch_len = utf8_len(bytes[i]);
        let end = (i + ch_len).min(bytes.len());
        out.push_str(&s[i..end]);
        i = end;
    }
    out.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

fn utf8_len(b: u8) -> usize {
    if b < 0x80 { 1 } else if b >> 5 == 0b110 { 2 }
    else if b >> 4 == 0b1110 { 3 } else if b >> 3 == 0b11110 { 4 } else { 1 }
}


/// 严格邮箱校验。v0.2.6 真机：myaccount 页面模板里的 "%.@.null"
/// 被旧版当成邮箱（本地部分 "%"、域名 ".null" 都蒙混过关），名字
/// 又取了邻近脚本路径 "/idvp_worker.js"。本地部分须字母数字开头
/// 结尾、域名每段合法、顶级域为真实字母串且拒绝 null/localhost。
fn valid_email(cand: &str) -> bool {
    let Some((local, domain)) = cand.split_once('@') else { return false };
    if local.is_empty() || local.len() > 64 || domain.len() > 253 { return false; }
    let lb = local.as_bytes();
    if !lb[0].is_ascii_alphanumeric() || !lb[lb.len() - 1].is_ascii_alphanumeric() { return false; }
    if !local.chars().all(|c| c.is_ascii_alphanumeric() || "._%+-".contains(c)) { return false; }
    if local.contains("..") { return false; }
    let labels: Vec<&str> = domain.split('.').collect();
    if labels.len() < 2 { return false; }
    for lab in &labels {
        if lab.is_empty() || lab.len() > 63 { return false; }
        let b = lab.as_bytes();
        if !b[0].is_ascii_alphanumeric() || !b[b.len() - 1].is_ascii_alphanumeric() { return false; }
        if !lab.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') { return false; }
    }
    let tld = labels[labels.len() - 1].to_lowercase();
    tld.len() >= 2 && tld.chars().all(|c| c.is_ascii_alphabetic())
        && !["null", "localhost", "invalid", "local", "internal"].contains(&tld.as_str())
}

/// 显示名校验：拒绝路径/文件名/URL/模板残片。真名只含文字、空格、
/// 常见标点；含斜杠、反斜杠、文件扩展名、% 占位、等号一律拒绝。
fn valid_name(raw: &str) -> Option<String> {
    let n = raw.trim().trim_matches(['"', '\'', '(', ')', '（', '）', ':', '：', ',', ' ']).trim();
    if n.is_empty() || n.chars().count() > 40 { return None; }
    if n.contains(['@', '/', '\\', '<', '>', '=', '%', '{', '}', '[', ']', '|', '#', '?', '&', ';']) { return None; }
    let low = n.to_lowercase();
    if [".js", ".css", ".html", ".htm", ".json", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".woff", ".woff2", ".map", ".txt", ".xml"]
        .iter().any(|e| low.ends_with(e)) { return None; }
    if low.starts_with("http") || low.starts_with("www.") { return None; }
    if n.contains("Google") && (n.contains("账号") || n.contains("Account")) { return None; }
    if ["email","name","id","url","type","value","key","data","null","true","false",
        "displayname","givenname","familyname","photo","avatar","profile","undefined"]
        .contains(&low.as_str()) { return None; }
    // 必须含至少一个字母或汉字，不能是纯数字/符号
    if !n.chars().any(|c| c.is_alphabetic()) { return None; }
    // 拒绝随机 token 串（真机右上角显示 WIy0h3p0_... 这类）：
    // 无空格、无汉字，含下划线且字母数字混排，或大小写数字
    // 高频交替的长串，都不是人名。真名字要么有空格/汉字，
    // 要么是纯字母单词（可带连字符/撇号/点）。
    let has_cjk = n.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
    if !has_cjk && !n.contains(' ') {
        let has_digit = n.chars().any(|c| c.is_ascii_digit());
        let has_underscore = n.contains('_');
        if has_underscore && has_digit { return None; }
        if has_underscore && n.chars().count() >= 8 { return None; }
        if has_digit && n.chars().count() >= 6 { return None; }
        // 大小写交替 >=3 次的长串视为随机串（如 WIy0h3p0）
        let mut transitions = 0;
        let mut prev_upper: Option<bool> = None;
        for c in n.chars().filter(|c| c.is_ascii_alphabetic()) {
            let up = c.is_ascii_uppercase();
            if let Some(pu) = prev_upper { if pu != up { transitions += 1; } }
            prev_upper = Some(up);
        }
        if transitions >= 3 && n.chars().count() >= 8 { return None; }
        if n.contains("...") || n.ends_with('…') { return None; }
    }
    Some(n.to_string())
}

/// 从 HTML/JSON 文本里找第一个邮箱
fn find_email(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b != b'@' {
            continue;
        }
        let mut start = i;
        while start > 0 {
            let c = bytes[start - 1] as char;
            if c.is_ascii_alphanumeric() || "._%+-".contains(c) {
                start -= 1;
            } else {
                break;
            }
        }
        let mut end = i + 1;
        while end < bytes.len() {
            let c = bytes[end] as char;
            if c.is_ascii_alphanumeric() || ".-".contains(c) {
                end += 1;
            } else {
                break;
            }
        }
        let cand = text[start..end].trim_end_matches(['.', '-']);
        if valid_email(cand) {
            return Some(cand.to_lowercase());
        }
    }
    None
}

/// 找 `"key":"value"` 形式的值
fn json_str_value(text: &str, key: &str) -> Option<String> {
    let pat = format!("\"{key}\":\"");
    let i = text.find(&pat)? + pat.len();
    let rest = &text[i..];
    let end = rest.find('"')?;
    let v = unescape_html_json(&rest[..end]);
    if v.is_empty() { None } else { Some(v) }
}

/// 全部邮箱候选（去重保序）。myaccount 页面里可能混有支持邮箱、
/// 示例邮箱；挑出现次数最多、且像个人账号的那个。
fn find_all_emails(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out: Vec<String> = vec![];
    for (i, &b) in bytes.iter().enumerate() {
        if b != b'@' { continue; }
        let mut start = i;
        while start > 0 {
            let c = bytes[start - 1] as char;
            if c.is_ascii_alphanumeric() || "._%+-".contains(c) { start -= 1; } else { break; }
        }
        let mut end = i + 1;
        while end < bytes.len() {
            let c = bytes[end] as char;
            if c.is_ascii_alphanumeric() || ".-".contains(c) { end += 1; } else { break; }
        }
        let cand = text[start..end].trim_end_matches(['.', '-']).to_lowercase();
        if !valid_email(&cand) { continue; }
        let (local, domain) = match cand.split_once('@') {
            Some(v) => v,
            None => continue,
        };
        if ["noreply", "no-reply", "support", "example", "privacy", "abuse"]
            .iter().any(|k| local.contains(k)) { continue; }
        if domain.ends_with("google.com") && local != "gmail" && !cand.ends_with("@gmail.com") {
            // accounts.google.com 之类域名拼出的假邮箱跳过；gmail 本身保留
            if domain != "gmail.com" && domain != "googlemail.com" { continue; }
        }
        if !out.contains(&cand) { out.push(cand); }
    }
    out
}

fn pick_email(text: &str) -> Option<String> {
    let cands = find_all_emails(text);
    // 出现次数最多优先；并列时 gmail/googlemail 优先
    cands.into_iter().max_by_key(|e| {
        let n = text.matches(e.as_str()).count();
        let bonus = if e.ends_with("@gmail.com") || e.ends_with("@googlemail.com") { 3 } else { 0 };
        n + bonus
    })
}

/// 在邮箱出现位置附近找显示名：Google 页头 aria-label 形如
/// 「Google 账号：名字 (邮箱)」/「Google Account: Name (email)」；
/// WIZ 数据块形如 ["名字","邮箱",...] 或 ["邮箱","名字"]。
fn name_near_email(text: &str, email: &str) -> Option<String> {
    let valid = |n: &str| -> Option<String> { valid_name(n) };
    let mut from = 0;
    while let Some(rel) = text[from..].find(email) {
        let pos = from + rel;
        // 往前 300 字节窗口（对齐字符边界）
        let mut ws = pos.saturating_sub(300);
        while ws < pos && !text.is_char_boundary(ws) { ws += 1; }
        let before = &text[ws..pos];
        // aria-label 模式：取最后一个冒号后的文本
        if before.contains("aria-label") || before.contains("Google 账号") || before.contains("Google Account") {
            if let Some(seg) = before.rsplit([':', '：']).next() {
                if let Some(n) = valid(seg) { return Some(n); }
            }
        }
        // JSON 数组模式：邮箱前一个带引号字符串
        if let Some(q2) = before.rfind('"') {
            if let Some(q1) = before[..q2].rfind('"') {
                if let Some(n) = valid(&before[q1 + 1..q2]) { return Some(n); }
            }
        }
        // 邮箱后一个带引号字符串
        let after_start = pos + email.len();
        let mut we = (after_start + 200).min(text.len());
        while we > after_start && !text.is_char_boundary(we) { we -= 1; }
        let after = &text[after_start..we];
        if let Some(q1) = after.find('"') {
            if let Some(q2) = after[q1 + 1..].find('"') {
                if let Some(n) = valid(&after[q1 + 1..q1 + 1 + q2]) { return Some(n); }
            }
        }
        from = pos + email.len();
        if from >= text.len() { break; }
    }
    None
}

/// 提取 lh3 头像：优先 /a/ /a-/ 个人头像路径，跳过 default-user；
/// 只剥尾部尺寸参数（=s96-c 之类），不误切 token。
fn extract_avatar(text: &str) -> Option<String> {
    let mut fallback: Option<String> = None;
    let mut from = 0;
    while let Some(rel) = text[from..].find("https://lh3.googleusercontent.com/") {
        let i = from + rel;
        let rest = &text[i..];
        let end = rest.find(|c: char| c == '"' || c == '\'' || c == '<' || c == '>' || c.is_whitespace() || c == ')')
            .unwrap_or(rest.len());
        let mut av = rest[..end].trim_end_matches(['\\', ',']).to_string();
        if let Some(eq) = av.rfind('=') {
            let suffix = &av[eq + 1..];
            // 尺寸参数形如 s96-c / w192-h192 / s64
            if suffix.len() <= 24 && suffix.chars().next().map(|c| "swh".contains(c)).unwrap_or(false)
                && suffix.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                av.truncate(eq);
            }
        }
        if !av.contains("default-user") && av.len() > 40 {
            if av.contains("/a/") || av.contains("/a-/") || av.contains("/ogw/") {
                return Some(format!("{av}=s96-c"));
            }
            if fallback.is_none() { fallback = Some(format!("{av}=s96-c")); }
        }
        from = i + 10;
        if from >= text.len() { break; }
    }
    fallback
}


/// aria-label「Google 账号：名字 (邮箱)」/「Google Account: Name (email)」
/// 是页面里最可靠的名字来源，候选评分排第一。
fn aria_account_name(text: &str) -> Option<(String, Option<String>)> {
    for pat in ["Google 账号：", "Google 账号:", "Google Account:", "Google Account："] {
        let mut from = 0;
        while let Some(rel) = text[from..].find(pat) {
            let start = from + rel + pat.len();
            let rest = &text[start..];
            let seg_end = rest.find(['"', '<']).unwrap_or(rest.len().min(120));
            let seg = &rest[..seg_end.min(rest.len())];
            // seg 形如 名字 (邮箱) 或 名字（邮箱）
            let (name_part, email_part) = match seg.find(['(', '（']) {
                Some(i) => (&seg[..i], Some(seg[i..].trim_matches(['(', ')', '（', '）', ' ']))),
                None => (seg, None),
            };
            if let Some(n) = valid_name(name_part) {
                let em = email_part.filter(|e| valid_email(e)).map(|e| e.to_lowercase());
                return Some((n, em));
            }
            from = start;
            if from >= text.len() { break; }
        }
    }
    None
}

/// myaccount 页面解析：返回 (名字, 邮箱, 头像, 诊断串)。
/// 诊断只记是否提取到与候选数，不记完整邮箱/名字进日志。
fn parse_google_page(html: &str) -> (String, String, Option<String>, String) {
    let clean = unescape_html_json(html);
    let avatar = extract_avatar(&clean);
    let mut name = String::new();
    let mut name_src = "无";
    let mut email = String::new();
    // 候选评分：aria-label 第一，JSON name/email 字段第二，邮箱邻近第三。
    if let Some((n, em)) = aria_account_name(&clean) {
        name = n; name_src = "aria-label";
        if let Some(e) = em { email = e; }
    }
    if email.is_empty() {
        for key in ["email", "emailAddress"] {
            if let Some(e) = json_str_value(&clean, key).filter(|e| valid_email(e)) {
                email = e.to_lowercase(); break;
            }
        }
    }
    if email.is_empty() { email = pick_email(&clean).unwrap_or_default(); }
    if name.is_empty() {
        for key in ["displayName", "name", "fullName", "givenName"] {
            if let Some(n) = json_str_value(&clean, key).and_then(|v| valid_name(&v)) {
                name = n; name_src = "JSON字段"; break;
            }
        }
    }
    if name.is_empty() && !email.is_empty() {
        if let Some(n) = name_near_email(&clean, &email) { name = n; name_src = "邮箱邻近"; }
    }
    // 解析不到名字就留空，调用方显示「Google 账号·已登录」+头像，
    // 绝不拿邮箱前缀/乱码凑数。
    let diag = format!(
        "邮箱{} 名字{}({}) 头像{} 邮箱候选{}个",
        if email.is_empty() { "未提取" } else { "已提取" },
        if name.is_empty() { "未提取" } else { "已提取" }, name_src,
        if avatar.is_some() { "已提取" } else { "未提取" },
        find_all_emails(&clean).len(),
    );
    (name, email, avatar, diag)
}

async fn google_profile_once(app: &AppHandle) -> AccountProfile {
    let mut p = AccountProfile {
        provider: "google".into(),
        logged_in: false,
        name: String::new(),
        email: String::new(),
        avatar: None,
        error: None,
    };
    let cookie = cookie_header_for(
        app,
        &[
            "https://myaccount.google.com/",
            "https://accounts.google.com/",
            "https://www.google.com/",
        ],
        "google",
    );
    let has_login_cookie = cookie.contains("SID=")
        || cookie.contains("__Secure-1PSID=")
        || cookie.contains("SAPISID=");
    log_line(app, &format!(
        "账号检测 Google：cookie {} 项，登录 cookie {}，代理 {}",
        if cookie.is_empty() { 0 } else { cookie.matches(';').count() + 1 },
        if has_login_cookie { "有" } else { "无" },
        system_proxy().map(|(u, _)| u).unwrap_or_else(|| "无（直连）".into()),
    ));
    if !has_login_cookie {
        p.error = Some("还没检测到 Google 登录".into());
        return p;
    }
    let client = match http_client(6) {
        Ok(c) => c,
        Err(e) => {
            p.error = Some(e);
            return p;
        }
    };
    // 路线一：ListAccounts（Chromium 账号列表接口）。
    // v0.2.4 根因：旧版用 GET 请求，真机两次 HTTP 400。Chromium 实际
    // 发的是 POST（Content-Length 1、Origin https://www.google.com、
    // Content-Type application/x-www-form-urlencoded），改按此发。
    for url in [
        "https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard",
        "https://accounts.google.com/ListAccounts?listAccounts=0&json=standard",
    ] {
        if let Ok(resp) = client
            .post(url)
            .header("Cookie", &cookie)
            .header("Origin", "https://www.google.com")
            .header("Referer", "https://www.google.com/")
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(" ")
            .send()
            .await
        {
            let status = resp.status().as_u16();
            if let Ok(text) = resp.text().await {
                log_line(app, &format!(
                    "账号检测 Google ListAccounts：HTTP {status}，响应 {} 字节", text.len()));
                let body = text.trim_start_matches(")]}'").trim();
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(body) {
                    // 形如 [["gaia.l.a.r",[["gaia.l.a",1,"名字","邮箱","头像URL",...]]]]
                    if let Some(acct) = v
                        .get(0)
                        .and_then(|x| x.get(1))
                        .and_then(|x| x.get(0))
                    {
                        let name = acct.get(2).and_then(|x| x.as_str()).unwrap_or("");
                        let email = acct.get(3).and_then(|x| x.as_str()).unwrap_or("");
                        let avatar = acct.get(4).and_then(|x| x.as_str());
                        // 严格校验：邮箱不合法或名字是路径/文件名时不采信，
                        // 落到 myaccount 路线，绝不显示乱码。
                        if valid_email(email) {
                            let name = valid_name(name).unwrap_or_else(|| "Google 账号·已登录".into());
                            log_line(app, "账号检测 Google：ListAccounts 解析成功（名字/邮箱/头像已提取）");
                            p.logged_in = true;
                            p.name = name;
                            p.email = email.to_lowercase();
                            p.avatar = avatar.map(|s| s.to_string());
                            return p;
                        }
                    }
                }
            }
        }
    }
    // 路线二：myaccount.google.com 页面解析（名字/邮箱/头像都在页面数据里）
    match client
        .get("https://myaccount.google.com/")
        .header("Cookie", &cookie)
        .header("Accept-Language", "zh-CN,zh;q=0.9")
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let final_url = resp.url().to_string();
            let text = resp.text().await.unwrap_or_default();
            log_line(app, &format!(
                "账号检测 Google myaccount：HTTP {status}，最终地址 {}，响应 {} 字节",
                final_url.split('?').next().unwrap_or(""), text.len()));
            // v0.2.4 根因：旧版只要页面含 "ServiceLogin" 字样就判登录
            // 失效。已登录的 myaccount 页面脚本/链接里也含这个词，
            // 真机 HTTP 200、1.33MB 却被误判，右上角一直未登录。
            // 只以最终地址跳到 accounts.google.com 登录页为准。
            if final_url.contains("accounts.google.com") {
                p.error = Some("Google 登录已失效，请重新登录".into());
                return p;
            }
            let (name, email, avatar, diag) = parse_google_page(&text);
            log_line(app, &format!("账号检测 Google myaccount 解析：{diag}"));
            if !email.is_empty() || (!name.is_empty() && avatar.is_some()) {
                p.logged_in = true;
                p.name = if name.is_empty() { "Google 账号·已登录".into() } else { name };
                p.email = email;
                p.avatar = avatar;
                return p;
            }
            // 已有登录 cookie 且 myaccount 200 未跳登录页，说明确实
            // 已登录，只是资料没解析出来；如实显示已登录（无头像名字
            // 用占位文案），不再误报未登录，诊断已落日志。
            if status == 200 {
                p.logged_in = true;
                p.name = "Google 账号·已登录".into();
                p.avatar = avatar;
                p.error = Some("已登录，但头像名字没解析出来，详情见启动日志".into());
                return p;
            }
            p.error = Some("已登录但没解析到账号资料".into());
            p
        }
        Err(e) => {
            log_line(app, &format!(
                "账号检测 Google myaccount 请求失败：timeout={} connect={} status={:?}",
                e.is_timeout(), e.is_connect(), e.status().map(|s| s.as_u16())));
            p.error = Some(friendly_net_error("Google 账号", &e));
            p
        }
    }
}

async fn microsoft_profile_once(app: &AppHandle) -> AccountProfile {
    let mut p = AccountProfile {
        provider: "microsoft".into(),
        logged_in: false,
        name: String::new(),
        email: String::new(),
        avatar: None,
        error: None,
    };
    // 个人账号登录 cookie 在 login.live.com/live.com，工作账号在
    // login.microsoftonline.com，账号页在 account.microsoft.com：
    // 逐域名都查（每域名项数落日志），容器回退在 cookie_header_for。
    let cookie = cookie_header_for(
        app,
        &[
            "https://login.live.com/",
            "https://live.com/",
            "https://account.live.com/",
            "https://account.microsoft.com/",
            "https://login.microsoftonline.com/",
            "https://login.microsoft.com/",
            "https://outlook.live.com/",
            "https://www.microsoft.com/",
        ],
        "microsoft",
    );
    let has_auth = ["ESTSAUTH", "ESTSAUTHPERSISTENT", "MSPAuth", "MSPProf",
        "RPSSecAuth", "WLSSC", "MSAAUTH", "__Host-MSAAUTH", "FedAuth", "rtFa",
        ".AspNetCore.Cookies"]
        .iter().any(|k| cookie.contains(k));
    log_line(app, &format!(
        "账号检测 Microsoft：登录 cookie {}，cookie 总长 {}",
        if has_auth { "有" } else { "无" }, cookie.len()));
    if cookie.is_empty() {
        p.error = Some("还没检测到 Microsoft 登录".into());
        return p;
    }
    // 不只靠 cookie 名判定：带 cookie 请求账号页，以是否跳登录页
    // + 能否解析邮箱/名字为准，避免已登录误报未登录。
    let client = match http_client(6) {
        Ok(c) => c,
        Err(e) => { p.error = Some(e); return p; }
    };
    match client
        .get("https://account.microsoft.com/account/manage-my-account")
        .header("Cookie", &cookie)
        .header("Accept-Language", "zh-CN,zh;q=0.9")
        .send().await
    {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let final_url = resp.url().to_string();
            let text = resp.text().await.unwrap_or_default();
            let clean = unescape_html_json(&text);
            let email = find_email(&clean);
            let name = json_str_value(&clean, "displayName")
                .or_else(|| json_str_value(&clean, "fullName"))
                .or_else(|| json_str_value(&clean, "preferredName"))
                .or_else(|| json_str_value(&clean, "name"))
                .and_then(|n| valid_name(&n));
            let on_login_page = final_url.contains("login.live.com")
                || final_url.contains("login.microsoftonline.com")
                || final_url.contains("login.microsoft.com");
            log_line(app, &format!(
                "账号检测 Microsoft 账号页：HTTP {status}，最终地址 {}，响应 {} 字节，邮箱{} 名字{}",
                final_url.split('?').next().unwrap_or(""),
                text.len(),
                if email.is_some() { "已提取" } else { "未提取" },
                if name.is_some() { "已提取" } else { "未提取" }));
            if on_login_page && email.is_none() && name.is_none() && !has_auth {
                p.error = Some("还没检测到 Microsoft 登录".into());
                return p;
            }
            if !on_login_page || email.is_some() || name.is_some() || has_auth {
                p.logged_in = true;
                if let Some(email) = email {
                    p.avatar = Some(format!(
                        "https://outlook.office.com/owa/service.svc/s/GetPersonaPhoto?email={}&size=HR96x96",
                        email.replace('@', "%40")));
                    p.email = email;
                }
                p.name = name.unwrap_or_else(|| "Microsoft 账号·已登录".to_string());
                return p;
            }
            p.error = Some("还没检测到 Microsoft 登录".into());
            p
        }
        Err(e) => {
            log_line(app, &format!(
                "账号检测 Microsoft 账号页请求失败：timeout={} connect={} status={:?}",
                e.is_timeout(), e.is_connect(), e.status().map(|s| s.as_u16())));
            if has_auth {
                // 有登录 cookie 但网络失败：如实显示已登录，不误报未登录
                p.logged_in = true;
                p.name = "Microsoft 账号·已登录".into();
                p.error = Some(friendly_net_error("Microsoft 账号", &e));
            } else {
                p.error = Some(friendly_net_error("Microsoft 账号", &e));
            }
            p
        }
    }
}

/// 账号资料失败自动重试：代理刚启动/网络抖动时第二次常能通；
/// 两条路线（ListAccounts 备用 + myaccount 解析）都在 once 里。
async fn google_profile(app: &AppHandle) -> AccountProfile {
    let mut p = google_profile_once(app).await;
    if !p.logged_in && p.error.as_deref().map(|e| e.contains("网络或代理")).unwrap_or(false) {
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        p = google_profile_once(app).await;
    }
    p
}

async fn microsoft_profile(app: &AppHandle) -> AccountProfile {
    let mut p = microsoft_profile_once(app).await;
    if !p.logged_in && p.error.as_deref().map(|e| e.contains("网络或代理") || e.contains("还没检测到")).unwrap_or(false) {
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        p = microsoft_profile_once(app).await;
    }
    p
}

#[tauri::command]
async fn account_profiles(app: AppHandle) -> AccountProfiles {
    // Google/Microsoft 并行查，不串行等两轮超时
    let app2 = app.clone();
    let g = tauri::async_runtime::spawn(async move { google_profile(&app2).await });
    let microsoft = microsoft_profile(&app).await;
    let google = g.await.unwrap_or_else(|_| AccountProfile {
        provider: "google".into(),
        logged_in: false,
        name: String::new(),
        email: String::new(),
        avatar: None,
        error: Some("Google 账号检测被中断".into()),
    });
    AccountProfiles { google, microsoft }
}

// ---------- 缓存清理 ----------
// 只清网页缓存/临时文件：WebView2 数据目录里的 Cache、Code Cache、
// GPUCache、Service Worker CacheStorage 等缓存目录。
// 不清：Cookies（登录状态）、Local Storage、IndexedDB（歌单/设置在
// 主界面 localStorage，不在此目录）、书签（读浏览器文件）。
// 占用中的文件跳过并如实报告，不强删。

const CACHE_DIR_NAMES: [&str; 9] = [
    "Cache",
    "Code Cache",
    "GPUCache",
    "DawnCache",
    "DawnGraphiteCache",
    "ShaderCache",
    "CacheStorage",
    "blob_storage",
    "Session Storage",
];

fn dir_size(path: &PathBuf) -> u64 {
    let mut total = 0u64;
    if let Ok(entries) = std::fs::read_dir(path) {
        for e in entries.flatten() {
            if let Ok(meta) = e.metadata() {
                if meta.is_dir() {
                    total += dir_size(&e.path());
                } else {
                    total += meta.len();
                }
            }
        }
    }
    total
}

fn collect_cache_dirs(root: &PathBuf, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 4 {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(root) {
        for e in entries.flatten() {
            let p = e.path();
            if !p.is_dir() {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            if CACHE_DIR_NAMES.contains(&name.as_str()) {
                out.push(p);
            } else {
                collect_cache_dirs(&p, depth + 1, out);
            }
        }
    }
}

fn webview_data_dirs(app: &AppHandle) -> Vec<PathBuf> {
    // 双容器缓存都清：Google 容器 webview-data + Edge 容器 webview-data-edge
    vec![container_data_dir(app, "google"), container_data_dir(app, "microsoft")]
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheInfo {
    cache_bytes: u64,
    threshold_bytes: u64,
    over_threshold: bool,
}

#[tauri::command]
async fn cache_info(app: AppHandle) -> CacheInfo {
    // 递归扫缓存目录可能很慢，挪阻塞线程池
    let roots = webview_data_dirs(&app);
    tauri::async_runtime::spawn_blocking(move || cache_info_blocking(roots))
        .await
        .unwrap_or(CacheInfo { cache_bytes: 0, threshold_bytes: 1024 * 1024 * 1024, over_threshold: false })
}

fn cache_info_blocking(roots: Vec<PathBuf>) -> CacheInfo {
    let mut dirs = vec![];
    for root in &roots { collect_cache_dirs(root, 0, &mut dirs); }
    let cache_bytes: u64 = dirs.iter().map(|d| dir_size(d)).sum();
    let threshold_bytes: u64 = 1024 * 1024 * 1024; // 1GB
    CacheInfo {
        cache_bytes,
        threshold_bytes,
        over_threshold: cache_bytes > threshold_bytes,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClearCacheResult {
    freed_bytes: u64,
    remaining_bytes: u64,
    skipped: usize,
}

#[tauri::command]
async fn clear_cache(app: AppHandle) -> ClearCacheResult {
    let roots = webview_data_dirs(&app);
    tauri::async_runtime::spawn_blocking(move || clear_cache_blocking(roots))
        .await
        .unwrap_or(ClearCacheResult { freed_bytes: 0, remaining_bytes: 0, skipped: 0 })
}

fn clear_cache_blocking(roots: Vec<PathBuf>) -> ClearCacheResult {
    let mut dirs = vec![];
    for root in &roots { collect_cache_dirs(root, 0, &mut dirs); }
    let before: u64 = dirs.iter().map(|d| dir_size(d)).sum();
    let mut skipped = 0usize;
    for dir in &dirs {
        // 逐个删缓存目录内容；占用中的文件跳过计数，不强删
        fn clear_dir(path: &PathBuf, skipped: &mut usize) {
            if let Ok(entries) = std::fs::read_dir(path) {
                for e in entries.flatten() {
                    let p = e.path();
                    if p.is_dir() {
                        clear_dir(&p, skipped);
                        if std::fs::remove_dir(&p).is_err() {
                            *skipped += 1;
                        }
                    } else if std::fs::remove_file(&p).is_err() {
                        *skipped += 1;
                    }
                }
            }
        }
        clear_dir(dir, &mut skipped);
    }
    // 临时文件：历史记录读取的副本残留
    if let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) {
        for e in entries.flatten() {
            if e.file_name().to_string_lossy().starts_with("hunflow-history-") {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let remaining: u64 = dirs.iter().map(|d| dir_size(d)).sum();
    ClearCacheResult {
        freed_bytes: before.saturating_sub(remaining),
        remaining_bytes: remaining,
        skipped,
    }
}


/// 书签固定按钮可靠链路：corner 图层点击走 Rust 命令广播目标状态，
/// 不依赖图层间 emitTo（真机 v0.2.5 点击无作用，事件可能在监听
/// 重注册间隙丢失）。Rust 落日志并 emit 到 main，主界面收到再落日志。
#[tauri::command]
fn set_bookmark_pinned(app: AppHandle, pinned: bool) -> Result<(), String> {
    log_line(&app, &format!("书签固定命令：pinned={pinned}（corner 经 Rust 广播）"));
    app.emit_to("main", "chrome-toggle-pin", serde_json::json!({ "pinned": pinned }))
        .map_err(|e| format!("广播固定状态失败：{e}"))
}


// ---------- 网站真实图标（多源，走系统代理，文件缓存） ----------
// v1.0.0：抖音等站点字母占位问题。旧版只靠 WebView <img> 直连
// /favicon.ico，部分站点该路径返回 HTML 或被拦。改 Rust 多源抓取：
// 页面声明的 <link rel=icon>、/favicon.ico、apple-touch-icon、
// Google s2、DuckDuckGo，逐个验图片魔数，成功缓存文件，失败落日志。
fn b64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for ch in data.chunks(3) {
        let b = [ch[0], *ch.get(1).unwrap_or(&0), *ch.get(2).unwrap_or(&0)];
        out.push(T[(b[0] >> 2) as usize] as char);
        out.push(T[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if ch.len() > 1 { T[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if ch.len() > 2 { T[(b[2] & 63) as usize] as char } else { '=' });
    }
    out
}

fn image_mime(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(&[0x89, b'P', b'N', b'G']) { Some("image/png") }
    else if data.starts_with(&[0, 0, 1, 0]) || data.starts_with(&[0, 0, 2, 0]) { Some("image/x-icon") }
    else if data.starts_with(&[0xFF, 0xD8, 0xFF]) { Some("image/jpeg") }
    else if data.starts_with(b"GIF8") { Some("image/gif") }
    else if data.len() > 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" { Some("image/webp") }
    else if std::str::from_utf8(&data[..data.len().min(256)]).map(|t| t.trim_start().starts_with('<') && t.contains("<svg")).unwrap_or(false) { Some("image/svg+xml") }
    else { None }
}

/// 从页面 HTML 提取声明图标（rel 含 icon，含 apple-touch-icon），
/// 相对地址补全为绝对地址。按声明顺序返回，去重。
fn declared_icons(html: &str, page_url: &str) -> Vec<String> {
    let base = match reqwest::Url::parse(page_url) { Ok(u) => u, Err(_) => return vec![] };
    let low = html.to_lowercase();
    let mut out: Vec<String> = vec![];
    let mut from = 0;
    while let Some(rel) = low[from..].find("<link") {
        let start = from + rel;
        let end = low[start..].find('>').map(|e| start + e).unwrap_or(low.len());
        let tag = &html[start..end];
        let tag_low = &low[start..end];
        if tag_low.contains("icon") {
            if let Some(h) = tag_low.find("href") {
                let rest = &tag[h + 4..];
                if let Some(q) = rest.find(['"', '\'']) {
                    let quote = rest.as_bytes()[q] as char;
                    if let Some(e) = rest[q + 1..].find(quote) {
                        let href = &rest[q + 1..q + 1 + e];
                        // 抖音等站点声明空 data: 图标，跳过走常规路径
                        if href.starts_with("data:") { from = end + 1; continue; }
                        if let Ok(u) = base.join(href) {
                            let u = u.to_string();
                            if !out.contains(&u) { out.push(u); }
                        }
                    }
                }
            }
        }
        from = end + 1;
        if from >= low.len() || out.len() >= 6 { break; }
    }
    out
}

#[tauri::command]
async fn fetch_favicon(app: AppHandle, url: String) -> Result<String, String> {
    let parsed = reqwest::Url::parse(&url).map_err(|_| "网址不合法".to_string())?;
    let host = parsed.host_str().unwrap_or("").to_string();
    if host.is_empty() { return Err("网址没有域名".into()); }
    let cache_dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("favicons");
    let cache_file = cache_dir.join(format!("{}.txt", host.replace(['/', ':', '*', '?', '"', '<', '>', '|'], "_")));
    if let Ok(cached) = std::fs::read_to_string(&cache_file) {
        if cached.starts_with("data:image/") { return Ok(cached); }
    }
    let client = http_client(5)?;
    let origin = format!("{}://{}", parsed.scheme(), parsed.host_str().unwrap_or(""));
    let mut candidates: Vec<String> = vec![];
    // 1) 页面声明图标
    if let Ok(resp) = client.get(&url).send().await {
        if resp.status().is_success() {
            if let Ok(html) = resp.text().await {
                candidates.extend(declared_icons(&html[..html.len().min(300_000)], &url));
            }
        }
    }
    // 2) 常规路径 + 3) 公共服务
    for u in [
        format!("{origin}/favicon.ico"),
        format!("{origin}/apple-touch-icon.png"),
        format!("{origin}/apple-touch-icon-precomposed.png"),
        format!("https://www.google.com/s2/favicons?domain={host}&sz=64"),
        format!("https://icons.duckduckgo.com/ip3/{host}.ico"),
    ] {
        if !candidates.contains(&u) { candidates.push(u); }
    }
    let mut failures: Vec<String> = vec![];
    for cand in &candidates {
        match client.get(cand).send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                match resp.bytes().await {
                    Ok(bytes) if status == 200 && bytes.len() > 70 && bytes.len() < 512_000 => {
                        if let Some(mime) = image_mime(&bytes) {
                            // Google s2 对未知域名返回默认地球图标（小尺寸），
                            // 仍算真实服务结果；站点自有源排在前面优先。
                            let data_url = format!("data:{mime};base64,{}", b64_encode(&bytes));
                            let _ = std::fs::create_dir_all(&cache_dir);
                            let _ = std::fs::write(&cache_file, &data_url);
                            log_line(&app, &format!("图标 {host}：来源 {cand} 成功（{mime} {} 字节）", bytes.len()));
                            return Ok(data_url);
                        }
                        failures.push(format!("{cand} 非图片"));
                    }
                    Ok(bytes) => failures.push(format!("{cand} HTTP {status} {} 字节", bytes.len())),
                    Err(e) => failures.push(format!("{cand} 读取失败 timeout={}", e.is_timeout())),
                }
            }
            Err(e) => failures.push(format!("{cand} 请求失败 timeout={} connect={}", e.is_timeout(), e.is_connect())),
        }
    }
    log_line(&app, &format!("图标 {host}：全部来源失败，字母占位兜底。{}", failures.join("；")));
    Err(format!("{host} 图标全部来源失败"))
}


// ---------- 开机自启动（v1.0.1） ----------
// 写当前用户注册表 Run 项（HKCU\...\Run\HunFlow），不需要管理员权限，
// 指向当前 exe 路径；静默启动带 --minimized 参数，setup 里据此最小化。
// 开关状态以注册表为准（前端打开设置时读 autostart_status 同步），
// 不拿本地设置冒充。卸载时 NSIS 钩子删除该注册表项，不残留。
const AUTOSTART_VALUE: &str = "HunFlow";
const AUTOSTART_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AutostartStatus {
    enabled: bool,
    minimized: bool,
    command: Option<String>,
    exe_path: String,
}

fn autostart_command(minimized: bool) -> Result<String, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("找不到当前程序路径：{e}"))?;
    let exe = exe.to_string_lossy().to_string();
    Ok(if minimized {
        format!("\"{exe}\" --minimized")
    } else {
        format!("\"{exe}\"")
    })
}

#[cfg(windows)]
fn reg_run_query() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("reg")
        .args(["query", AUTOSTART_RUN_KEY, "/v", AUTOSTART_VALUE])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() { return None; }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with(AUTOSTART_VALUE) {
            let mut parts = line.split_whitespace();
            let _ = parts.next(); // 值名
            let _ = parts.next(); // REG_SZ
            let value = parts.collect::<Vec<_>>().join(" ");
            if !value.is_empty() { return Some(value); }
        }
    }
    None
}

fn autostart_status_inner() -> AutostartStatus {
    let exe_path = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    #[cfg(windows)]
    let command = reg_run_query();
    #[cfg(not(windows))]
    let command: Option<String> = None;
    let minimized = command.as_deref()
        .map(|c| c.contains("--minimized"))
        .unwrap_or(false);
    AutostartStatus { enabled: command.is_some(), minimized, command, exe_path }
}

#[tauri::command]
fn autostart_status() -> AutostartStatus {
    autostart_status_inner()
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool, minimized: bool) -> Result<AutostartStatus, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let status = if enabled {
            let cmd = autostart_command(minimized)?;
            let out = std::process::Command::new("reg")
                .args(["add", AUTOSTART_RUN_KEY, "/v", AUTOSTART_VALUE,
                       "/t", "REG_SZ", "/d", &cmd, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("写入注册表失败：{e}"))?;
            if !out.status.success() {
                return Err(format!("写入注册表失败：{}",
                    String::from_utf8_lossy(&out.stderr).trim()));
            }
            log_line(&app, &format!("开机自启动已开启：{cmd}"));
            out.status
        } else {
            let out = std::process::Command::new("reg")
                .args(["delete", AUTOSTART_RUN_KEY, "/v", AUTOSTART_VALUE, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("删除注册表自启动项失败：{e}"))?;
            // 值本来就不存在时 reg 返回非零，视为已关闭，不报错
            log_line(&app, "开机自启动已关闭：注册表 Run 项已删除");
            out.status
        };
        let _ = status;
        // 回读注册表确认，开关状态与注册表一致才算成功
        let st = autostart_status_inner();
        if st.enabled != enabled {
            return Err("注册表写入后回读不一致，请重试".to_string());
        }
        if enabled && st.minimized != minimized {
            return Err("注册表最小化参数回读不一致，请重试".to_string());
        }
        Ok(st)
    }
    #[cfg(not(windows))]
    {
        let _ = (app, enabled, minimized);
        Err("开机自启动只支持 Windows".to_string())
    }
}

pub fn run() {
    // 崩溃日志：Rust panic 先落文件再退出，下次启动设置→关于
    // 启动日志里能看到崩溃原因，不再闪退无痕。
    std::panic::set_hook(Box::new(|info| {
        let msg = format!("崩溃日志：panic {info}");
        eprintln!("[hunflow] {msg}");
        if let Ok(dir) = std::env::var("APPDATA") {
            let path = PathBuf::from(dir)
                .join("com.chuxians.hunflow").join("hunflow-startup.log");
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            use std::io::Write;
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true).append(true).open(&path) {
                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis()).unwrap_or(0);
                let _ = writeln!(f, "[{ts}] {msg}");
            }
        }
    }));
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            read_bookmarks,
            webview_set_bounds,
            content_navigate,
            content_history,
            close_tab_webview,
            resolve_qishui_share,
            fetch_qishui_audio,
            netease_sync,
            netease_like,
            netease_song,
            account_profiles,
            read_browser_sync,
            cache_info,
            clear_cache,
            log_event,
            read_startup_log,
            reload_chrome_layers,
            set_bookmark_pinned,
            fetch_favicon,
            compat_mode_status,
            set_compat_mode,
            autostart_status,
            set_autostart,
            soda::soda_cache_songs,
            soda::soda_now_playing,
            soda::soda_control,
            soda::soda_launch
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            log_line(&handle, &format!(
                "兼容模式（禁用 GPU）：{}（默认开，设置→通用可关，重启生效）",
                if compat_mode_enabled(&handle) { "开" } else { "关" }));
            if let Some(main_wv) = handle.get_webview("main") {
                watch_process_failed(&main_wv);
            }
            let Some(main) = handle.get_window("main") else {
                return Ok(());
            };
            // 开机自启动静默模式：注册表命令带 --minimized 时启动即最小化，
            // 不弹窗打扰；正常双击打开不带参数，照常显示。
            if std::env::args().any(|a| a == "--minimized") {
                let _ = main.show();
                let _ = main.minimize();
                log_line(&handle, "开机自启动静默模式：--minimized，窗口已最小化");
            }

            // 1) 程序内网页子 WebView（主线程预创建、about:blank、隐藏）。
            // 所有入口（书签、搜索、设置链接、音乐登录、页面内
            // target=_blank / window.open）都只 navigate 它或转程序内
            // 新标签，绝不跳 Chrome / Edge。登录态存在独立数据目录。
            // 双容器共用回退视图各一个：content=Google 容器（旧目录），
            // content-edge=Edge 容器（新目录），登录态互不互通
            for label in ["content", "content-edge"] {
                let builder = make_content_builder(
                    &handle,
                    label,
                    WebviewUrl::External("about:blank".parse().unwrap()),
                );
                match main.add_child(
                    builder,
                    LogicalPosition::new(246.0, 14.0),
                    LogicalSize::new(800.0, 600.0),
                ) {
                    Ok(wv) => { watch_process_failed(&wv); let _ = wv.hide(); }
                    Err(e) => eprintln!("预创建程序内网页视图 {label} 失败：{e}"),
                }
            }

            // 2) 浮层子 WebView 图层：搜索 / 书签 / 右上角 / 音乐。
            // 透明背景、紧贴组件矩形、创建顺序在网页层之后所以浮在网页上。
            // 它们是主窗口的子图层，不是独立窗口：随主窗口移动/最小化/
            // 缩放天然跟随，不抢窗口焦点，不需要位置同步。
            // 初始隐藏，主界面挂载后按布局逐个定位显示。
            // 图层按默认窗口 1440x900 布局直接显示，不等主界面 invoke：
            // 主界面挂载后会按真实尺寸纠正。初始隐藏等定位是 v0.1.8
            // 图层迟迟不出现的一环，启动任务再忙顶部/底部也先有。
            log_line(&handle, &format!(
                "双容器隔离：Google 容器目录 {} / Edge 容器目录 {}",
                container_data_dir(&handle, "google").display(),
                container_data_dir(&handle, "microsoft").display()));
            log_line(&handle, "setup 开始：预创建网页层与浮层图层");
            let layer_rects: [(&str, f64, f64, f64, f64, bool); 5] = [
                ("search", 276.0, 0.0, 888.0, 42.0, true),
                ("bookmark", 246.0, 14.0, 1180.0, 42.0, false),
                ("corner", 1132.0, 0.0, 300.0, 42.0, true),
                ("music", 0.0, 860.0, 1440.0, 40.0, true),
                ("playlist", 0.0, 400.0, 428.0, 460.0, false),
            ];
            for (kind, x, y, w, h, visible) in layer_rects {
                let builder = WebviewBuilder::new(
                    kind,
                    WebviewUrl::App(format!("chrome.html#{kind}").into()),
                )
                .transparent(true)
                .additional_browser_args(&browser_args(&handle));
                match main.add_child(
                    builder,
                    LogicalPosition::new(x, y),
                    LogicalSize::new(w, h),
                ) {
                    Ok(wv) => {
                        watch_process_failed(&wv);
                        if !visible { let _ = wv.hide(); }
                        log_line(&handle, &format!("图层 {kind} 已创建 visible={visible}"));
                    }
                    Err(e) => log_line(&handle, &format!("预创建浮层图层 {kind} 失败：{e}")),
                }
            }
            log_line(&handle, "setup 完成：图层已按默认布局显示");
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

#[cfg(test)]
mod snss_tests {
    use super::*;

    fn pad4(v: &mut Vec<u8>) {
        while v.len() % 4 != 0 {
            v.push(0);
        }
    }
    fn nav_cmd(tab: i32, index: i32, url: &str, title: &str) -> (u8, Vec<u8>) {
        let mut body = Vec::new();
        body.extend(tab.to_le_bytes());
        body.extend(index.to_le_bytes());
        body.extend((url.len() as i32).to_le_bytes());
        body.extend(url.as_bytes());
        pad4(&mut body);
        let units: Vec<u16> = title.encode_utf16().collect();
        body.extend((units.len() as i32).to_le_bytes());
        for u in &units {
            body.extend(u.to_le_bytes());
        }
        pad4(&mut body);
        // 后续字段（page_state 等）解析器不读，补一个空串模拟真实文件
        body.extend(0i32.to_le_bytes());
        let mut payload = (body.len() as u32).to_le_bytes().to_vec();
        payload.extend(body);
        (6, payload)
    }
    fn pair_cmd(id: u8, a: i32, b: i32) -> (u8, Vec<u8>) {
        let mut p = a.to_le_bytes().to_vec();
        p.extend(b.to_le_bytes());
        (id, p)
    }
    fn snss(records: &[(u8, Vec<u8>)]) -> Vec<u8> {
        let mut out = b"SNSS".to_vec();
        out.extend(3i32.to_le_bytes());
        for (id, payload) in records {
            out.extend(((payload.len() + 1) as u16).to_le_bytes());
            out.push(*id);
            out.extend(payload);
        }
        out
    }

    #[test]
    fn only_current_open_tabs_with_correct_titles() {
        let bytes = snss(&[
            pair_cmd(0, 1, 10),
            pair_cmd(2, 10, 0),
            // 标签 10 的历史导航两条，当前页是选中序号 1
            nav_cmd(10, 0, "https://old.example.com/a", "旧页面不该出现"),
            nav_cmd(10, 1, "https://www.douyin.com/", "抖音精选电脑版"),
            pair_cmd(7, 10, 1),
            pair_cmd(0, 1, 11),
            pair_cmd(2, 11, 1),
            nav_cmd(11, 0, "https://element-plus.org/zh-CN/", "组件 | Element Plus"),
            pair_cmd(7, 11, 0),
            // 标签 12 已关闭，不算
            pair_cmd(0, 1, 12),
            nav_cmd(12, 0, "https://closed.example.com/", "已关闭"),
            pair_cmd(16, 12, 0),
            // 内部页过滤
            pair_cmd(0, 1, 13),
            nav_cmd(13, 0, "chrome://settings/", "设置"),
            pair_cmd(7, 13, 0),
            // 重复网址去重，空标题显示域名
            pair_cmd(0, 1, 14),
            nav_cmd(14, 0, "https://www.douyin.com/", ""),
            pair_cmd(7, 14, 0),
            pair_cmd(0, 1, 15),
            nav_cmd(15, 0, "https://cn.vuejs.org/guide/", ""),
            pair_cmd(7, 15, 0),
        ]);
        let tabs = parse_snss_open_tabs(&bytes, "chrome");
        assert_eq!(tabs.len(), 3, "只保留当前打开的 3 个: {:?}", tabs.iter().map(|t| &t.url).collect::<Vec<_>>());
        assert_eq!(tabs[0].title, "抖音精选电脑版");
        assert_eq!(tabs[1].title, "组件 | Element Plus");
        assert_eq!(tabs[2].title, "cn.vuejs.org");
    }

    #[test]
    fn container_labels_and_dirs_are_isolated() {
        assert_eq!(tab_webview_label("abc123", "google"), "content-g-abc123");
        assert_eq!(tab_webview_label("abc123", "microsoft"), "content-m-abc123");
        assert_eq!(label_container("content"), "google");
        assert_eq!(label_container("content-edge"), "microsoft");
        assert_eq!(label_container("content-g-x"), "google");
        assert_eq!(label_container("content-m-x"), "microsoft");
        assert_eq!(norm_container(Some("bing")), "microsoft");
        assert_eq!(norm_container(None), "google");
        assert_ne!(container_fallback_label("google"), container_fallback_label("microsoft"));
    }

    #[test]
    fn rejects_non_snss() {
        assert!(parse_snss_open_tabs(b"not a session file at all", "edge").is_empty());
    }
    #[test]
    fn parses_myaccount_escaped_wiz_data() {
        // 真机形态：邮箱 @ 写成 \u0040、头像斜杠转义、页面含 ServiceLogin 字样
        let html = r#"<html><head><title>Google 账号</title></head><body>
        <a aria-label="Google 账号：chen haoping (mischen2023\u0040gmail.com)" href="https://accounts.google.com/ServiceLogin?x=1">
        <img src="https:\/\/lh3.googleusercontent.com\/a\/ACg8ocK1234567890abcdef=s96-c">
        <script>AF_initDataCallback({data:[["chen haoping","mischen2023\u0040gmail.com","https://lh3.googleusercontent.com/a/ACg8ocK1234567890abcdef=s192-c"]]})</script>
        </body></html>"#;
        let (name, email, avatar, diag) = parse_google_page(html);
        assert_eq!(email, "mischen2023@gmail.com", "{diag}");
        assert_eq!(name, "chen haoping", "{diag}");
        assert_eq!(avatar.as_deref(), Some("https://lh3.googleusercontent.com/a/ACg8ocK1234567890abcdef=s96-c"));
    }

    #[test]
    fn parses_myaccount_json_fields_and_skips_support_email() {
        let html = r#"{"displayName":"浩平","email":"haoping@example.org"}
        联系 support@google.com 或 noreply@google.com
        "https://lh3.googleusercontent.com/a-/ALV-UjVPreEBCPw4TstEZLnavq22uceFSCS3-KjAdHgnmyUfSA9hMKk=s64""#;
        let (name, email, avatar, _diag) = parse_google_page(html);
        assert_eq!(email, "haoping@example.org");
        assert_eq!(name, "浩平");
        assert!(avatar.unwrap().ends_with("=s96-c"));
    }
    #[test]
    fn rejects_garbage_name_and_email_candidates() {
        // 真机 v0.2.5：名字「/idvp_worker.js」、邮箱「%.@.null」
        assert!(!valid_email("%.@.null"));
        assert!(!valid_email("a@.null"));
        assert!(!valid_email("%@gmail.com"));
        assert!(!valid_email("a@gmail"));
        assert!(!valid_email("a@gmail.c"));
        assert!(valid_email("mischen2023@gmail.com"));
        assert!(valid_email("haoping@example.org"));
        assert_eq!(valid_name("/idvp_worker.js"), None);
        assert_eq!(valid_name("worker.js"), None);
        assert_eq!(valid_name("https://example.com/x"), None);
        assert_eq!(valid_name("%.@.null"), None);
        assert_eq!(valid_name("null"), None);
        assert_eq!(valid_name("chen haoping").as_deref(), Some("chen haoping"));
        assert_eq!(valid_name("浩平").as_deref(), Some("浩平"));
        // 页面混有模板乱码 + 真实 aria-label：必须取真实名字邮箱
        let html = r#"<script src="/idvp_worker.js"></script>
        <div>"%.@.null" "%.@.null" "%.@.null" "%.@.null" "%.@.null"</div>
        <a aria-label="Google 账号：chen haoping (mischen2023@gmail.com)"></a>
        <img src="https://lh3.googleusercontent.com/a/ACg8ocK1234567890abcdef=s96-c">"#;
        let (name, email, avatar, diag) = parse_google_page(html);
        assert_eq!(name, "chen haoping", "{diag}");
        assert_eq!(email, "mischen2023@gmail.com", "{diag}");
        assert!(avatar.is_some());
        // 只有乱码候选：名字邮箱留空，调用方显示占位，不显示乱码
        let html2 = r#"<script src="/idvp_worker.js"></script><div>"%.@.null"</div>
        <img src="https://lh3.googleusercontent.com/a/ACg8ocK1234567890abcdef=s96-c">"#;
        let (name2, email2, _, _) = parse_google_page(html2);
        assert_eq!(name2, "");
        assert_eq!(email2, "");
    }

}
