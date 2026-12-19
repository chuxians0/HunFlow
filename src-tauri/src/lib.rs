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

const CHILD_LABELS: [&str; 6] = ["content", "search", "bookmark", "corner", "music", "playlist"];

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

// ---------- 汽水分享链接解析 ----------
// 汽水没有网页听歌入口（music.douyin.com 是音乐人合作平台）。
// 分享页 HTML 的 _ROUTER_DATA 里有歌名/歌手/封面/带时间歌词/音频流，
// 在 Rust 侧抓取解析（前端 fetch 有 CORS 问题），返回给前端导入播放。
// 音频流是签名地址会过期，前端播放前按分享链接重新解析。

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LyricLine {
    start_ms: i64,
    end_ms: i64,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SharedSong {
    id: String,
    title: String,
    artist: String,
    cover: Option<String>,
    duration: Option<f64>,
    lyrics: Vec<LyricLine>,
    audio_url: Option<String>,
    share_url: String,
    track_id: Option<String>,
    netease_id: Option<i64>,
}

#[tauri::command]
async fn resolve_qishui_share(url: String) -> Result<SharedSong, String> {
    let parsed: tauri::Url = url.parse().map_err(|e| format!("链接格式不对：{e}"))?;
    let host = parsed.host_str().unwrap_or("");
    if !(host == "douyin.com" || host.ends_with(".douyin.com")) {
        return Err("只支持汽水音乐分享链接（qishui.douyin.com）".to_string());
    }
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")
        .build()
        .map_err(|e| e.to_string())?;
    let html = client
        .get(url.clone())
        .send()
        .await
        .map_err(|e| format!("分享页打开失败：{e}"))?
        .error_for_status()
        .map_err(|e| format!("分享页打开失败：{e}"))?
        .text()
        .await
        .map_err(|e| format!("分享页读取失败：{e}"))?;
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
    })
}

// ---------- 网易云真实歌单 ----------
// 利用程序内已登录的网易云会话：从内容子 WebView 读 music.163.com 的
// cookie（MUSIC_U），在 Rust 侧带 cookie 请求官方接口。已登录自动同步
// 歌单与歌曲；播放地址/歌词点歌时现取。拿不到如实返回，不用示例冒充。

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NeteasePlaylist {
    id: i64,
    name: String,
    count: i64,
    cover: Option<String>,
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
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NeteaseSongPlay {
    audio_url: Option<String>,
    lyrics: Vec<LyricLine>,
}

fn netease_cookie_header(app: &AppHandle) -> Result<String, String> {
    let wv = app
        .get_webview("content")
        .ok_or("程序内网页视图尚未就绪")?;
    let url: tauri::Url = "https://music.163.com/".parse().unwrap();
    let cookies = wv
        .cookies_for_url(url)
        .map_err(|e| format!("读取网易云登录状态失败：{e}"))?;
    Ok(cookies
        .iter()
        .map(|c| format!("{}={}", c.name(), c.value()))
        .collect::<Vec<_>>()
        .join("; "))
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
        .map_err(|e| format!("网易云接口请求失败：{e}"))?
        .error_for_status()
        .map_err(|e| format!("网易云接口请求失败：{e}"))?
        .json::<serde_json::Value>()
        .await
        .map_err(|e| format!("网易云接口数据解析失败：{e}"))
}

fn netease_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")
        .build()
        .map_err(|e| e.to_string())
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
                });
            }
        }
    }
    Ok(songs)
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
        });
    }
    let client = netease_client()?;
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
    Ok(NeteaseSync {
        logged_in: true,
        nickname,
        playlists,
        playlist_id: chosen,
        songs,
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

#[tauri::command]
async fn netease_song(app: AppHandle, id: i64) -> Result<NeteaseSongPlay, String> {
    let cookie = netease_cookie_header(&app)?;
    let client = netease_client()?;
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

pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            read_bookmarks,
            webview_set_bounds,
            content_navigate,
            content_history,
            resolve_qishui_share,
            netease_sync,
            netease_song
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
            for kind in ["search", "bookmark", "corner", "music", "playlist"] {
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
