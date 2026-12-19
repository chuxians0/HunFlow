// 本机汽水音乐（SodaMusic 桌面端）接入。
//
// 方法参考开源项目「岛仔 Daozai」(Renly1994/xiaotang-daozai，MIT)：
// 汽水没有公开歌单接口，岛仔也不拉歌单——它通过 Windows 系统媒体
// 会话（SMTC）读正在播放的歌名/歌手/进度并控制播放，再只读解析
// 汽水桌面端本地媒体缓存 LunaCacheV2/entries.db 里的原生歌词。
// 本文件按同样的公开方法独立实现（LMDB 页遍历 + MessagePack record
// 扩展解码为格式所必需），不复制岛仔代码；缓存里能拿到的是在汽水
// 桌面端播过的歌（歌名/歌手/时长/歌词），不是账号歌单/喜欢列表，
// 界面上如实标注「本机缓存」。不读取登录配置，不读取音频文件。

use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

use crate::{LyricLine, SharedSong};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SodaCacheResult {
    pub songs: Vec<SharedSong>,
    pub note: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SodaNowPlaying {
    pub title: String,
    pub artist: String,
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    pub source: String,
    pub lyrics: Vec<LyricLine>,
    pub cover: Option<String>,
}

fn cache_path() -> Option<std::path::PathBuf> {
    std::env::var_os("APPDATA")
        .map(|d| std::path::PathBuf::from(d).join("SodaMusic/LunaCacheV2/entries.db"))
}

// ---------- LMDB entries.db 只读遍历 ----------
// 文件是 LMDB 格式：两页元页（magic 0xbeefc0de、版本 2），取事务号
// 较大的那页的根页，沿分支页（flags=1）走到叶子页（flags=2），
// 叶子节点值可能是内联数据或溢出页（flags_node=1）。

fn le(data: &[u8], offset: usize, n: usize) -> Option<usize> {
    let bytes = data.get(offset..offset.checked_add(n)?)?;
    let mut v = 0usize;
    for (i, b) in bytes.iter().enumerate() {
        v |= (*b as usize) << (8 * i);
    }
    Some(v)
}

fn lmdb_values(data: &[u8]) -> Option<Vec<&[u8]>> {
    if le(data, 24, 4)? != 0xbeef_c0de || le(data, 28, 4)? != 2 {
        return None;
    }
    let page_size = le(data, 48, 4)?;
    if !page_size.is_power_of_two() || !(512..=65536).contains(&page_size) {
        return None;
    }
    if le(data, page_size + 24, 4)? != 0xbeef_c0de || le(data, page_size + 28, 4)? != 2 {
        return None;
    }
    let meta = if le(data, 152, 8)? > le(data, page_size + 152, 8)? { 0 } else { page_size };
    let total_pages = data.len() / page_size;
    let mut pending = vec![le(data, meta + 136, 8)?];
    let mut visited: HashSet<usize> = HashSet::new();
    let mut values = Vec::new();
    while let Some(page_no) = pending.pop() {
        if !visited.insert(page_no) || visited.len() > total_pages {
            return None;
        }
        let base = page_no.checked_mul(page_size)?;
        let page = data.get(base..base.checked_add(page_size)?)?;
        if le(page, 0, 8)? != page_no {
            return None;
        }
        let flags = le(page, 18, 2)?;
        if flags != 1 && flags != 2 {
            return None;
        }
        let lower = le(page, 20, 2)?;
        if lower % 2 != 0 || lower > page_size - 24 {
            return None;
        }
        for i in 0..lower / 2 {
            let node = 24 + le(page, 24 + i * 2, 2)?;
            let len = le(page, node, 4)?;
            let node_flags = le(page, node + 4, 2)?;
            let key_len = le(page, node + 6, 2)?;
            if flags == 1 {
                pending.push(len | (node_flags << 32));
                continue;
            }
            if node_flags & 6 != 0 || len > 2 * 1024 * 1024 {
                continue; // 子库/重复项与超大记录跳过
            }
            let start = node.checked_add(8 + key_len)?;
            let value = match node_flags {
                0 => page.get(start..start.checked_add(len)?)?,
                1 => {
                    let overflow = le(page, start, 8)?;
                    let obase = overflow.checked_mul(page_size)?;
                    if le(data, obase, 8)? != overflow || le(data, obase + 18, 2)? != 4 {
                        return None;
                    }
                    let count = le(data, obase + 20, 4)?;
                    if len > count.checked_mul(page_size)?.checked_sub(24)? {
                        return None;
                    }
                    data.get(obase + 24..(obase + 24).checked_add(len)?)?
                }
                _ => return None,
            };
            values.push(value);
        }
    }
    Some(values)
}

// ---------- MessagePack（汽水内联 record 扩展）解码 ----------
// 汽水缓存值是 MessagePack 变体：0xd4/0xd5 + 0x72 定义 record 字段表，
// 之后 0x40..=0x7f 直接引用已定义的 record。按格式独立解码为 JSON。

struct Decoder<'a> {
    data: &'a [u8],
    pos: usize,
    records: HashMap<i32, Vec<String>>,
    two_byte: HashSet<i32>,
    budget: usize,
}

impl<'a> Decoder<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(n)?;
        let slice = self.data.get(self.pos..end)?;
        self.pos = end;
        Some(slice)
    }
    fn uint(&mut self, n: usize) -> Option<u64> {
        let mut v = 0u64;
        for b in self.take(n)? {
            v = (v << 8) | *b as u64;
        }
        Some(v)
    }
    fn text(&mut self, n: usize) -> Option<Value> {
        Some(Value::String(std::str::from_utf8(self.take(n)?).ok()?.to_string()))
    }
    fn record(&mut self, id: i32, depth: usize) -> Option<Value> {
        let keys = self.records.get(&id)?.clone();
        let mut map = Map::new();
        for key in keys {
            let value = self.value(depth + 1)?;
            map.insert(key, value);
        }
        Some(Value::Object(map))
    }
    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > 64 || self.budget == 0 {
            return None;
        }
        self.budget -= 1;
        let tag = self.uint(1)? as u8;
        match tag {
            0x40..=0x7f if self.records.contains_key(&((tag - 0x40) as i32)) => {
                let mut id = (tag - 0x40) as i32;
                if self.two_byte.contains(&id) {
                    let high = self.uint(1)? as i32;
                    id = if id < 32 { -((high << 5) + id) } else { (high << 5) + id };
                }
                self.record(id, depth)
            }
            0x00..=0x7f => Some(Value::from(tag)),
            0xe0..=0xff => Some(Value::from(tag as i8)),
            0xc0 => Some(Value::Null),
            0xc2 => Some(Value::Bool(false)),
            0xc3 => Some(Value::Bool(true)),
            0xa0..=0xbf => self.text((tag & 31) as usize),
            0xd9..=0xdb => {
                let n = self.uint(1usize << (tag - 0xd9))? as usize;
                self.text(n)
            }
            0xcc..=0xcf => Some(Value::from(self.uint(1usize << (tag - 0xcc))?)),
            0xd0..=0xd3 => {
                let n = 1usize << (tag - 0xd0);
                let v = self.uint(n)?;
                Some(Value::from(((v << (64 - n * 8)) as i64) >> (64 - n * 8)))
            }
            0xca => {
                let v = f32::from_bits(self.uint(4)? as u32);
                serde_json::Number::from_f64(v as f64).map(Value::Number)
            }
            0xcb => {
                let v = f64::from_bits(self.uint(8)?);
                serde_json::Number::from_f64(v).map(Value::Number)
            }
            0x90..=0x9f | 0xdc | 0xdd => {
                let n = if tag < 0xa0 {
                    (tag & 15) as usize
                } else {
                    self.uint(if tag == 0xdc { 2 } else { 4 })? as usize
                };
                if n > self.budget {
                    return None;
                }
                let mut arr = Vec::with_capacity(n.min(4096));
                for _ in 0..n {
                    arr.push(self.value(depth + 1)?);
                }
                Some(Value::Array(arr))
            }
            0x80..=0x8f | 0xde | 0xdf => {
                let n = if tag < 0x90 {
                    (tag & 15) as usize
                } else {
                    self.uint(if tag == 0xde { 2 } else { 4 })? as usize
                };
                if n > self.budget / 2 {
                    return None;
                }
                let mut map = Map::new();
                for _ in 0..n {
                    let key = self.value(depth + 1)?.as_str()?.to_string();
                    let value = self.value(depth + 1)?;
                    map.insert(key, value);
                }
                Some(Value::Object(map))
            }
            0xd4 | 0xd5 => {
                let kind = self.uint(1)?;
                let first = self.uint(1)? as i32;
                if kind == 0 && tag == 0xd4 {
                    return Some(Value::Null);
                }
                if kind != 0x72 {
                    return None;
                }
                let first = first & 63;
                let id = if tag == 0xd5 {
                    let high = self.uint(1)? as i32;
                    self.two_byte.insert(first);
                    if first < 32 { -((high << 5) + first) } else { (high << 5) + first }
                } else {
                    first
                };
                let keys = self
                    .value(depth + 1)?
                    .as_array()?
                    .iter()
                    .map(|v| v.as_str().map(|s| s.to_string()))
                    .collect::<Option<Vec<_>>>()?;
                self.records.insert(id, keys);
                self.record(id, depth)
            }
            _ => None,
        }
    }
}

fn decode_value(data: &[u8]) -> Option<Value> {
    let mut decoder = Decoder {
        data,
        pos: 0,
        records: HashMap::new(),
        two_byte: HashSet::new(),
        budget: 200_000,
    };
    let value = decoder.value(0)?;
    (decoder.pos == data.len()).then_some(value)
}

// ---------- 歌词解析（krc 逐字 / lrc 逐行） ----------

pub fn parse_lyrics(content: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();
    for raw in content.lines() {
        let raw = raw.trim();
        if !raw.starts_with('[') {
            continue;
        }
        let Some(close) = raw.find(']') else { continue };
        let head = &raw[1..close];
        let body = raw[close + 1..].trim();
        if let Some((start, dur)) = head.split_once(',') {
            // krc: [startMs,durMs]<off,dur,0>字<off,dur,0>字…
            let (Ok(start), Ok(dur)) = (start.parse::<i64>(), dur.parse::<i64>()) else {
                continue;
            };
            let mut text = String::new();
            let mut rest = body;
            while let Some(open) = rest.find('<') {
                text.push_str(&rest[..open]);
                match rest[open..].find('>') {
                    Some(end) => rest = &rest[open + end + 1..],
                    None => {
                        rest = "";
                        break;
                    }
                }
            }
            text.push_str(rest);
            let text = text.trim().to_string();
            if !text.is_empty() {
                lines.push(LyricLine { start_ms: start, end_ms: start + dur, text });
            }
        } else if let Some((min, sec)) = head.split_once(':') {
            // lrc: [mm:ss.xx]歌词
            let (Ok(min), Ok(sec)) = (min.parse::<f64>(), sec.parse::<f64>()) else {
                continue;
            };
            if !body.is_empty() {
                lines.push(LyricLine {
                    start_ms: ((min * 60.0 + sec) * 1000.0) as i64,
                    end_ms: 0,
                    text: body.to_string(),
                });
            }
        }
    }
    lines.sort_by_key(|l| l.start_ms);
    for i in 0..lines.len() {
        if lines[i].end_ms <= lines[i].start_ms {
            lines[i].end_ms = lines.get(i + 1).map(|n| n.start_ms).unwrap_or(lines[i].start_ms + 5000);
        }
    }
    lines
}

// ---------- 从缓存记录提取歌曲 ----------

fn find_cover(value: &Value, depth: usize) -> Option<String> {
    if depth > 4 {
        return None;
    }
    match value {
        Value::Object(map) => {
            for (key, v) in map {
                let k = key.to_ascii_lowercase();
                if (k.contains("cover") || k.contains("pic") || k.contains("image"))
                    && v.as_str().is_some_and(|s| s.starts_with("http"))
                {
                    return v.as_str().map(|s| s.to_string());
                }
            }
            map.values().find_map(|v| find_cover(v, depth + 1))
        }
        Value::Array(arr) => arr.iter().find_map(|v| find_cover(v, depth + 1)),
        _ => None,
    }
}

fn song_from_record(value: &Value) -> Option<SharedSong> {
    let detail = value.pointer("/info/mediaDetail")?;
    let track = detail.get("playable")?;
    let title = track.get("name")?.as_str()?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let artists: Vec<String> = track
        .get("artists")?
        .as_array()?
        .iter()
        .filter_map(|a| a.get("name").and_then(|n| n.as_str()).map(|s| s.to_string()))
        .collect();
    let artist = if artists.is_empty() { "未知歌手".to_string() } else { artists.join(" / ") };
    let duration = track.get("duration").and_then(|d| d.as_f64()).map(|ms| ms / 1000.0);
    let track_id = ["id", "trackId", "track_id"].iter().find_map(|k| {
        track.get(*k).and_then(|v| {
            v.as_str().map(|s| s.to_string()).or_else(|| v.as_i64().map(|n| n.to_string()))
        })
    });
    let lyrics = detail
        .pointer("/lyrics/content")
        .and_then(|c| c.as_str())
        .map(parse_lyrics)
        .unwrap_or_default();
    Some(SharedSong {
        id: format!("soda-cache-{}", track_id.clone().unwrap_or_else(|| format!("{title}|{artist}"))),
        title,
        artist,
        cover: find_cover(track, 0),
        duration,
        lyrics,
        audio_url: None,
        share_url: String::new(),
        track_id,
        netease_id: None,
        soda_cache: true,
    })
}

pub fn read_cache_songs() -> SodaCacheResult {
    let Some(path) = cache_path() else {
        return SodaCacheResult {
            songs: vec![],
            note: "找不到汽水音乐桌面端缓存（%APPDATA%\\SodaMusic）。装上汽水音乐电脑版并播几首歌，这里会出现播过的歌。".into(),
        };
    };
    let data = match std::fs::read(&path) {
        Ok(d) => d,
        Err(_) => {
            return SodaCacheResult {
                songs: vec![],
                note: "没读到汽水缓存文件。装上汽水音乐电脑版并播几首歌，这里会出现播过的歌。".into(),
            }
        }
    };
    if data.len() > 1024 * 1024 * 1024 {
        return SodaCacheResult { songs: vec![], note: "汽水缓存文件异常过大，已跳过读取。".into() };
    }
    let Some(values) = lmdb_values(&data) else {
        return SodaCacheResult {
            songs: vec![],
            note: "汽水缓存格式无法识别（可能汽水更新了缓存格式），分享链接导入仍可用。".into(),
        };
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut songs = Vec::new();
    for value in values {
        // 先粗筛：记录里没有 mediaDetail 字样就跳过解码
        if !value.windows(11).any(|w| w == b"mediaDetail") {
            continue;
        }
        let Some(decoded) = decode_value(value) else { continue };
        let Some(song) = song_from_record(&decoded) else { continue };
        if seen.insert(song.id.clone()) {
            songs.push(song);
        }
        if songs.len() >= 500 {
            break;
        }
    }
    songs.sort_by(|a, b| a.title.cmp(&b.title));
    let note = if songs.is_empty() {
        "汽水缓存里还没有歌曲。在汽水音乐电脑版播几首歌，再点刷新。".into()
    } else {
        format!("来自本机汽水音乐桌面端缓存（播过的歌），共 {} 首。", songs.len())
    };
    SodaCacheResult { songs, note }
}

#[tauri::command]
pub async fn soda_cache_songs() -> SodaCacheResult {
    tauri::async_runtime::spawn_blocking(read_cache_songs)
        .await
        .unwrap_or(SodaCacheResult { songs: vec![], note: "读取汽水缓存失败。".into() })
}

// ---------- Windows 系统媒体会话（SMTC） ----------
// 汽水桌面端播放时会在系统媒体会话里报歌名/歌手/进度，岛仔同法。
// 只认 SodaMusic.exe 的会话；控制走 TryPlay/TryPause/TrySkip。

#[cfg(windows)]
fn soda_session() -> Option<windows::Media::Control::GlobalSystemMediaTransportControlsSession> {
    use windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager as Manager;
    unsafe {
        let _ = windows::Win32::System::Com::CoIncrementMTAUsage();
    }
    let manager = Manager::RequestAsync().ok()?.get().ok()?;
    let sessions = manager.GetSessions().ok()?;
    sessions.into_iter().find(|s| {
        s.SourceAppUserModelId()
            .map(|id| {
                let id = id.to_string().to_ascii_lowercase();
                id.contains("sodamusic") || id.contains("汽水")
            })
            .unwrap_or(false)
    })
}

#[cfg(windows)]
fn now_playing() -> Option<SodaNowPlaying> {
    use windows::Media::Control::GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status;
    let session = soda_session()?;
    let props = session.TryGetMediaPropertiesAsync().ok()?.get().ok()?;
    let title = props.Title().map(|t| t.to_string()).unwrap_or_default();
    if title.is_empty() {
        return None;
    }
    let artist = props.Artist().map(|t| t.to_string()).unwrap_or_default();
    let playing = session
        .GetPlaybackInfo()
        .and_then(|info| info.PlaybackStatus())
        .map(|status| status == Status::Playing)
        .unwrap_or(false);
    let (mut position, mut duration) = (0.0, 0.0);
    if let Ok(timeline) = session.GetTimelineProperties() {
        if let Ok(p) = timeline.Position() {
            position = p.Duration as f64 / 10_000_000.0;
        }
        if let Ok(e) = timeline.EndTime() {
            duration = e.Duration as f64 / 10_000_000.0;
        }
    }
    let source = session
        .SourceAppUserModelId()
        .map(|id| id.to_string())
        .unwrap_or_else(|_| "SodaMusic.exe".into());
    // 歌词/封面从本机缓存按歌名+歌手匹配
    let cache = read_cache_songs();
    let matched = cache.songs.iter().find(|s| {
        s.title == title && (artist.is_empty() || s.artist.contains(artist.trim()))
    });
    Some(SodaNowPlaying {
        title,
        artist,
        playing,
        position,
        duration,
        source,
        lyrics: matched.map(|s| s.lyrics.clone()).unwrap_or_default(),
        cover: matched.and_then(|s| s.cover.clone()),
    })
}

#[tauri::command]
pub async fn soda_now_playing() -> Option<SodaNowPlaying> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(now_playing).await.ok().flatten()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[tauri::command]
pub async fn soda_control(action: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let session = soda_session()
                .ok_or_else(|| "没找到正在运行的汽水音乐，先打开汽水音乐电脑版播放。".to_string())?;
            let result = match action.as_str() {
                "play" => session.TryPlayAsync(),
                "pause" => session.TryPauseAsync(),
                "toggle" => session.TryTogglePlayPauseAsync(),
                "next" => session.TrySkipNextAsync(),
                "prev" => session.TrySkipPreviousAsync(),
                _ => return Err("未知控制动作".into()),
            };
            match result {
                Ok(op) => match op.get() {
                    Ok(true) => Ok(()),
                    _ => Err("汽水音乐没接受这个控制，确认它正在播放。".into()),
                },
                Err(e) => Err(format!("控制汽水失败：{e}")),
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = action;
        Err("本机汽水接入只支持 Windows。".into())
    }
}

#[tauri::command]
pub fn soda_launch() -> Result<(), String> {
    #[cfg(windows)]
    {
        // 常见安装位置找 SodaMusic.exe，找不到就如实报错
        let mut candidates: Vec<std::path::PathBuf> = Vec::new();
        for var in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(dir) = std::env::var_os(var) {
                let base = std::path::PathBuf::from(dir);
                candidates.push(base.join("Programs/SodaMusic/SodaMusic.exe"));
                candidates.push(base.join("SodaMusic/SodaMusic.exe"));
                candidates.push(base.join("ByteDance/SodaMusic/SodaMusic.exe"));
            }
        }
        for path in candidates {
            if path.exists() {
                return std::process::Command::new(&path)
                    .spawn()
                    .map(|_| ())
                    .map_err(|e| format!("打开汽水音乐失败：{e}"));
            }
        }
        Err("没找到汽水音乐电脑版，先安装并打开它播放，这里就能同步。".into())
    }
    #[cfg(not(windows))]
    {
        Err("本机汽水接入只支持 Windows。".into())
    }
}
