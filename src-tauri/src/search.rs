// ═══════════════════════════════════════════════════════
// search.rs — 全盘文件名索引（NTFS MFT/USN）+ 全局搜索
//
//   · 建库：FSCTL_ENUM_USN_DATA 直接枚举卷 MFT，不遍历目录、不 stat
//   · 增量：FSCTL_READ_USN_JOURNAL 从检查点续读（关机期间的增删改）
//   · 落盘：cache/search/index-v1.bin（快照 + USN 检查点 + 卷序列号）
//   · 全量重建只在：首次启用 / 索引版本变化 / 卷序列号变化 /
//     距上次全量超过 rebuild_days 天 / USN 日志已回绕
//   · 后台线程执行，进度通过 search-index 事件推送，不阻塞 UI
//
//   说明：USN 记录不含文件大小与修改时间，查询结果的这两项由
//   search_query 对「当前页」逐项补读（页大小 300，代价可忽略）。
// ═══════════════════════════════════════════════════════
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::fs::MediaItem;
use crate::utils::kind_by_ext;

const INDEX_MAGIC: &[u8; 8] = b"RVSEARCH";
const INDEX_VERSION: u32 = 1;
const INDEX_FILE: &str = "index-v1.bin";
/// 单次查询返回上限（翻页由前端 offset 控制）
const QUERY_PAGE_MAX: usize = 1000;
/// MFT 枚举缓冲区
const ENUM_BUF: usize = 1 << 20;

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ═══════════════ 索引数据结构 ═══════════════

/// 一个名字条目（文件或目录都保留：目录用于拼路径）
#[derive(Clone)]
pub struct Entry {
    pub frn: u64,
    pub parent: u64,
    pub attrs: u32,
    /// 原始文件名（展示用）
    pub name: Box<str>,
}

impl Entry {
    fn is_dir(&self) -> bool {
        self.attrs & 0x10 != 0
    }
}

pub struct Volume {
    /// 卷根路径，如 "C:\\"
    pub root: String,
    pub serial: u32,
    pub journal_id: u64,
    pub next_usn: i64,
    pub first_usn: i64,
    pub last_full: u64,
    /// 按 frn 升序，二分查找
    pub entries: Vec<Entry>,
    /// 折名连续池（查询时顺序扫描，避免 160 万次堆指针跳转）
    pub pool: Vec<u8>,
    /// pool 中每个条目的起止偏移（长度 = entries.len() + 1）
    pub off: Vec<u32>,
}

impl Volume {
    /// 重建折名池：只在建库/加载/增量后调用一次
    fn rebuild_pool(&mut self) {
        let total: usize = self.entries.iter().map(|e| e.name.len()).sum();
        let mut pool = Vec::with_capacity(total);
        let mut off = Vec::with_capacity(self.entries.len() + 1);
        off.push(0u32);
        for e in &self.entries {
            pool.extend_from_slice(e.name.to_ascii_lowercase().as_bytes());
            off.push(pool.len() as u32);
        }
        self.pool = pool;
        self.off = off;
    }

    fn idx_of(&self, frn: u64) -> Option<usize> {
        self.entries.binary_search_by(|e| e.frn.cmp(&frn)).ok()
    }

    /// 由 FRN 逐级拼出绝对路径；解析失败返回 None
    fn path_of(&self, mut frn: u64) -> Option<String> {
        let mut parts: Vec<&str> = Vec::new();
        let mut depth = 0;
        loop {
            depth += 1;
            if depth > 64 {
                return None;
            }
            let i = self.idx_of(frn)?;
            let e = &self.entries[i];
            // 根目录 FRN 的低 48 位为 5（高位是序列号，不能直接与 5 比较）
            let parent_mft = e.parent & 0x0000_FFFF_FFFF_FFFF;
            if e.parent == frn || parent_mft == 5 || e.parent == 0 {
                parts.push(&e.name);
                break;
            }
            parts.push(&e.name);
            frn = e.parent;
        }
        let mut p = self.root.clone();
        for (n, part) in parts.iter().rev().enumerate() {
            if n > 0 {
                p.push('\\');
            }
            p.push_str(part);
        }
        Some(p)
    }
}

// ═══════════════ 运行状态 ═══════════════

#[derive(Default)]
pub struct Runtime {
    pub volumes: Vec<Volume>,
    pub loaded: bool,
    pub building: bool,
    pub phase: String,
    pub message: String,
    pub enabled: bool,
    pub elevated: bool,
    /// 仅索引媒体文件（查询与建库共用）
    pub media_only: bool,
    pub total: u64,
    pub index_path: PathBuf,
    pub last_full: u64,
}

#[derive(Clone)]
pub struct SearchState {
    pub rt: Arc<Mutex<Runtime>>,
}

impl SearchState {
    pub fn new() -> Self {
        Self { rt: Arc::new(Mutex::new(Runtime::default())) }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VolumeStatus {
    pub root: String,
    pub entries: u64,
    pub last_full: u64,
    pub next_usn: i64,
    pub first_usn: i64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SearchStatus {
    pub enabled: bool,
    pub elevated: bool,
    pub building: bool,
    /// idle | loading | scanning | incremental | ready | error | disabled
    pub phase: String,
    pub message: String,
    pub total: u64,
    pub index_bytes: u64,
    pub index_path: String,
    pub last_full: u64,
    pub volumes: Vec<VolumeStatus>,
}

/// 索引设置（来自 AppConfig，构建线程使用副本）
#[derive(Clone)]
pub struct Policy {
    pub enabled: bool,
    pub media_only: bool,
    pub rebuild_days: u32,
    pub refresh_min: u32,
}

// ═══════════════ Win32 原始 FFI（避免额外 feature 依赖） ═══════════════

#[cfg(windows)]
mod win {
    use std::ffi::c_void;

    pub type Handle = isize;
    pub const INVALID_HANDLE: Handle = -1;

    pub const GENERIC_READ: u32 = 0x8000_0000;
    pub const FILE_SHARE_READ: u32 = 0x0000_0001;
    pub const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    pub const OPEN_EXISTING: u32 = 3;

    pub const DRIVE_FIXED: u32 = 3;

    pub const FSCTL_ENUM_USN_DATA: u32 = 0x0009_00B3;
    pub const FSCTL_READ_USN_JOURNAL: u32 = 0x0009_00BB;
    pub const FSCTL_QUERY_USN_JOURNAL: u32 = 0x0009_00B4;

    pub const USN_REASON_FILE_CREATE: u32 = 0x0000_0100;
    pub const USN_REASON_FILE_DELETE: u32 = 0x0000_0200;
    pub const USN_REASON_RENAME_NEW_NAME: u32 = 0x0000_2000;

    #[repr(C)]
    pub struct MftEnumDataV0 {
        pub start_frn: u64,
        pub low_usn: i64,
        pub high_usn: i64,
    }

    #[repr(C)]
    pub struct UsnJournalDataV0 {
        pub journal_id: u64,
        pub first_usn: i64,
        pub next_usn: i64,
        pub lowest_valid_usn: i64,
        pub max_usn: i64,
        pub maximum_size: u64,
        pub allocation_delta: u64,
    }

    #[repr(C)]
    pub struct ReadUsnJournalDataV0 {
        pub start_usn: i64,
        pub reason_mask: u32,
        pub return_only_on_close: u32,
        pub timeout: u64,
        pub bytes_to_wait_for: u32,
        pub min_major: u16,
        pub max_major: u16,
        pub reserved: u64,
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateFileW(
            name: *const u16,
            access: u32,
            share: u32,
            sa: *const c_void,
            disposition: u32,
            flags: u32,
            template: Handle,
        ) -> Handle;
        pub fn DeviceIoControl(
            h: Handle,
            code: u32,
            in_buf: *const c_void,
            in_size: u32,
            out_buf: *mut c_void,
            out_size: u32,
            returned: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        pub fn CloseHandle(h: Handle) -> i32;
        pub fn GetLogicalDrives() -> u32;
        pub fn GetDriveTypeW(root: *const u16) -> u32;
        pub fn GetVolumeInformationW(
            root: *const u16,
            label: *mut u16,
            label_len: u32,
            serial: *mut u32,
            max_comp: *mut u32,
            flags: *mut u32,
            fs_name: *mut u16,
            fs_name_len: u32,
        ) -> i32;
        pub fn GetLastError() -> u32;
    }

    #[link(name = "shell32")]
    extern "system" {
        pub fn IsUserAnAdmin() -> i32;
        pub fn ShellExecuteW(
            hwnd: isize,
            op: *const u16,
            file: *const u16,
            params: *const u16,
            dir: *const u16,
            show: i32,
        ) -> isize;
    }
}

#[cfg(windows)]
fn is_elevated() -> bool {
    unsafe { win::IsUserAnAdmin() != 0 }
}

#[cfg(not(windows))]
fn is_elevated() -> bool {
    false
}

/// 卷句柄包装
#[cfg(windows)]
struct VolumeHandle(win::Handle);

#[cfg(windows)]
impl Drop for VolumeHandle {
    fn drop(&mut self) {
        if self.0 != win::INVALID_HANDLE {
            unsafe {
                win::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn open_volume(letter: char) -> Result<VolumeHandle, String> {
    let path = format!("\\\\.\\{}:", letter);
    let mut w: Vec<u16> = path.encode_utf16().collect();
    w.push(0);
    let h = unsafe {
        win::CreateFileW(
            w.as_ptr(),
            win::GENERIC_READ,
            win::FILE_SHARE_READ | win::FILE_SHARE_WRITE,
            std::ptr::null(),
            win::OPEN_EXISTING,
            0,
            0,
        )
    };
    if h == win::INVALID_HANDLE {
        let code = unsafe { win::GetLastError() };
        return Err(format!(
            "无法打开卷 {}: 错误 {}（全盘索引需要管理员权限）",
            path, code
        ));
    }
    Ok(VolumeHandle(h))
}

#[cfg(windows)]
fn query_journal(h: &VolumeHandle) -> Option<win::UsnJournalDataV0> {
    let mut jd: win::UsnJournalDataV0 = unsafe { std::mem::zeroed() };
    let mut ret: u32 = 0;
    let ok = unsafe {
        win::DeviceIoControl(
            h.0,
            win::FSCTL_QUERY_USN_JOURNAL,
            std::ptr::null(),
            0,
            &mut jd as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<win::UsnJournalDataV0>() as u32,
            &mut ret,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        None
    } else {
        Some(jd)
    }
}

/// 解析 USN_RECORD（V2，兼容 V3 的 FRN 位置差异忽略）
#[cfg(windows)]
fn parse_usn_records(buf: &[u8], out: &mut Vec<(u64, u64, u32, String)>) {
    let mut off = 8usize; // 前 8 字节是下一条起始 USN / FRN
    while off + 60 <= buf.len() {
        let rec_len = u32::from_le_bytes(buf[off..off + 4].try_into().unwrap()) as usize;
        if rec_len < 60 || off + rec_len > buf.len() {
            break;
        }
        let major = u16::from_le_bytes(buf[off + 4..off + 6].try_into().unwrap());
        if major == 2 {
            let frn = u64::from_le_bytes(buf[off + 8..off + 16].try_into().unwrap());
            let parent = u64::from_le_bytes(buf[off + 16..off + 24].try_into().unwrap());
            let attrs = u32::from_le_bytes(buf[off + 52..off + 56].try_into().unwrap());
            let name_len =
                u16::from_le_bytes(buf[off + 56..off + 58].try_into().unwrap()) as usize;
            let name_off =
                u16::from_le_bytes(buf[off + 58..off + 60].try_into().unwrap()) as usize;
            let start = off + name_off;
            let end = start + name_len;
            if end <= buf.len() && name_len > 0 && name_len % 2 == 0 {
                let units: Vec<u16> = buf[start..end]
                    .chunks_exact(2)
                    .map(|c| u16::from_le_bytes([c[0], c[1]]))
                    .collect();
                out.push((frn, parent, attrs, String::from_utf16_lossy(&units)));
            }
        }
        off += rec_len;
    }
}

/// 全量枚举一个卷的 MFT 名字
#[cfg(windows)]
fn enumerate_volume(letter: char, on_batch: &mut dyn FnMut(usize)) -> Result<Vec<Entry>, String> {
    let h = open_volume(letter)?;
    let mut out: Vec<(u64, u64, u32, String)> = Vec::new();
    let mut start: u64 = 0;
    let mut buf = vec![0u8; ENUM_BUF];
    loop {
        let input = win::MftEnumDataV0 {
            start_frn: start,
            low_usn: 0,
            high_usn: i64::MAX,
        };
        let mut ret: u32 = 0;
        let ok = unsafe {
            win::DeviceIoControl(
                h.0,
                win::FSCTL_ENUM_USN_DATA,
                &input as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<win::MftEnumDataV0>() as u32,
                buf.as_mut_ptr() as *mut std::ffi::c_void,
                buf.len() as u32,
                &mut ret,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || ret < 8 {
            break; // ERROR_HANDLE_EOF：枚举结束
        }
        let next = u64::from_le_bytes(buf[0..8].try_into().unwrap());
        parse_usn_records(&buf[..ret as usize], &mut out);
        on_batch(out.len());
        if next == start || next == 0 {
            break;
        }
        start = next;
    }
    let mut entries: Vec<Entry> = Vec::with_capacity(out.len());
    for (frn, parent, attrs, name) in out {
        if frn == 5 || name.is_empty() || name == "." {
            continue; // 卷根自身
        }
        if name.starts_with('$') {
            continue; // NTFS 元数据文件（$MFT / $Extend 等）
        }
        entries.push(Entry {
            frn,
            parent,
            attrs,
            name: name.into_boxed_str(),
        });
    }
    entries.sort_unstable_by_key(|e| e.frn);
    entries.dedup_by_key(|e| e.frn);
    Ok(entries)
}

#[cfg(not(windows))]
fn enumerate_volume(_letter: char, _on_batch: &mut dyn FnMut(usize)) -> Result<Vec<Entry>, String> {
    Err("全盘索引仅支持 Windows".into())
}

/// 读取卷的卷序列号与文件系统名
#[cfg(windows)]
fn volume_info(letter: char) -> (u32, String) {
    let root = format!("{}:\\", letter);
    let mut w: Vec<u16> = root.encode_utf16().collect();
    w.push(0);
    let mut serial: u32 = 0;
    let mut fs = [0u16; 16];
    let ok = unsafe {
        win::GetVolumeInformationW(
            w.as_ptr(),
            std::ptr::null_mut(),
            0,
            &mut serial,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            fs.as_mut_ptr(),
            fs.len() as u32,
        )
    };
    let name = if ok == 0 {
        String::new()
    } else {
        let len = fs.iter().position(|&c| c == 0).unwrap_or(fs.len());
        String::from_utf16_lossy(&fs[..len])
    };
    (serial, name)
}

#[cfg(not(windows))]
fn volume_info(_letter: char) -> (u32, String) {
    (0, String::new())
}

/// 列出所有固定磁盘的盘符
#[cfg(windows)]
fn fixed_volumes() -> Vec<char> {
    let mut out = Vec::new();
    let mask = unsafe { win::GetLogicalDrives() };
    for i in 0..26u32 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let letter = (b'A' + i as u8) as char;
        let root = format!("{}:\\", letter);
        let mut w: Vec<u16> = root.encode_utf16().collect();
        w.push(0);
        if unsafe { win::GetDriveTypeW(w.as_ptr()) } == win::DRIVE_FIXED {
            out.push(letter);
        }
    }
    out
}

#[cfg(not(windows))]
fn fixed_volumes() -> Vec<char> {
    Vec::new()
}

// ═══════════════ 增量：USN 日志追赶 ═══════════════

#[cfg(windows)]
fn apply_usn_changes(
    letter: char,
    start_usn: i64,
    journal_id: u64,
    vol: &mut Volume,
) -> Result<i64, String> {
    let h = open_volume(letter)?;
    let mut buf = vec![0u8; ENUM_BUF];
    let mut cursor = start_usn;
    let mut removed: Vec<u64> = Vec::new();
    let mut upserts: Vec<(u64, u64, u32, String)> = Vec::new();
    let mut rounds = 0;
    loop {
        rounds += 1;
        if rounds > 64 {
            break; // 防御：异常日志不无限循环
        }
        let input = win::ReadUsnJournalDataV0 {
            start_usn: cursor,
            reason_mask: 0xFFFF_FFFF,
            return_only_on_close: 0,
            timeout: 0,
            bytes_to_wait_for: 0,
            min_major: 2,
            max_major: 2,
            reserved: journal_id,
        };
        let mut ret: u32 = 0;
        let ok = unsafe {
            win::DeviceIoControl(
                h.0,
                win::FSCTL_READ_USN_JOURNAL,
                &input as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<win::ReadUsnJournalDataV0>() as u32,
                buf.as_mut_ptr() as *mut std::ffi::c_void,
                buf.len() as u32,
                &mut ret,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || ret < 8 {
            break;
        }
        let next = i64::from_le_bytes(buf[0..8].try_into().unwrap());
        // 记录级别解析（含 Reason，用于区分删除）
        let mut off = 8usize;
        while off + 60 <= ret as usize {
            let rec_len = u32::from_le_bytes(buf[off..off + 4].try_into().unwrap()) as usize;
            if rec_len < 60 || off + rec_len > ret as usize {
                break;
            }
            let major = u16::from_le_bytes(buf[off + 4..off + 6].try_into().unwrap());
            if major == 2 {
                let frn = u64::from_le_bytes(buf[off + 8..off + 16].try_into().unwrap());
                let parent = u64::from_le_bytes(buf[off + 16..off + 24].try_into().unwrap());
                let reason = u32::from_le_bytes(buf[off + 40..off + 44].try_into().unwrap());
                let attrs = u32::from_le_bytes(buf[off + 52..off + 56].try_into().unwrap());
                let name_len =
                    u16::from_le_bytes(buf[off + 56..off + 58].try_into().unwrap()) as usize;
                let name_off =
                    u16::from_le_bytes(buf[off + 58..off + 60].try_into().unwrap()) as usize;
                let (s, e) = (off + name_off, off + name_off + name_len);
                let (_, _, _, name) = (
                    0,
                    0,
                    0,
                    if e <= ret as usize && name_len > 0 && name_len % 2 == 0 {
                        let units: Vec<u16> = buf[s..e]
                            .chunks_exact(2)
                            .map(|c| u16::from_le_bytes([c[0], c[1]]))
                            .collect();
                        String::from_utf16_lossy(&units)
                    } else {
                        String::new()
                    },
                );
                let deleted = reason & win::USN_REASON_FILE_DELETE != 0
                    && reason & win::USN_REASON_FILE_CREATE == 0;
                if deleted {
                    removed.push(frn);
                } else if reason
                    & (win::USN_REASON_FILE_CREATE | win::USN_REASON_RENAME_NEW_NAME)
                    != 0
                    || !name.is_empty()
                {
                    if !name.is_empty() && !name.starts_with('$') && frn != 5 {
                        upserts.push((frn, parent, attrs, name));
                    }
                }
            }
            off += rec_len;
        }
        if next <= cursor {
            break;
        }
        cursor = next;
    }

    if !removed.is_empty() {
        let rm: std::collections::HashSet<u64> = removed.into_iter().collect();
        vol.entries.retain(|e| !rm.contains(&e.frn));
    }
    if upserts.len() < 2000 {
        // 小批量：二分插入，避免为几十条变更重排整张表
        for (frn, parent, attrs, name) in upserts {
            let e = Entry { frn, parent, attrs, name: name.into_boxed_str() };
            match vol.entries.binary_search_by(|x| x.frn.cmp(&frn)) {
                Ok(i) => vol.entries[i] = e,
                Err(i) => vol.entries.insert(i, e),
            }
        }
    } else {
        // 大批量：先剔除同 FRN 旧记录，再整体排序（O(n log n)，不做逐条搬移）
        let up: std::collections::HashSet<u64> = upserts.iter().map(|u| u.0).collect();
        vol.entries.retain(|e| !up.contains(&e.frn));
        for (frn, parent, attrs, name) in upserts {
            vol.entries.push(Entry {
                frn,
                parent,
                attrs,
                name: name.into_boxed_str(),
            });
        }
        vol.entries.sort_unstable_by_key(|e| e.frn);
    }
    vol.rebuild_pool();
    Ok(cursor)
}

#[cfg(not(windows))]
fn apply_usn_changes(
    _letter: char,
    start_usn: i64,
    _journal_id: u64,
    _vol: &mut Volume,
) -> Result<i64, String> {
    Ok(start_usn)
}

// ═══════════════ 快照读写 ═══════════════

fn snapshot_path() -> PathBuf {
    let base = crate::utils::ensure_project_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let dir = base.join("search");
    let _ = std::fs::create_dir_all(&dir);
    dir.join(INDEX_FILE)
}

fn write_u16(w: &mut Vec<u8>, v: u16) {
    w.extend_from_slice(&v.to_le_bytes());
}
fn write_u32(w: &mut Vec<u8>, v: u32) {
    w.extend_from_slice(&v.to_le_bytes());
}
fn write_u64(w: &mut Vec<u8>, v: u64) {
    w.extend_from_slice(&v.to_le_bytes());
}
fn write_i64(w: &mut Vec<u8>, v: i64) {
    w.extend_from_slice(&v.to_le_bytes());
}

struct Reader<'a> {
    b: &'a [u8],
    p: usize,
}
impl<'a> Reader<'a> {
    fn new(b: &'a [u8]) -> Self {
        Self { b, p: 0 }
    }
    fn u16(&mut self) -> Option<u16> {
        let v = u16::from_le_bytes(self.b.get(self.p..self.p + 2)?.try_into().ok()?);
        self.p += 2;
        Some(v)
    }
    fn u32(&mut self) -> Option<u32> {
        let v = u32::from_le_bytes(self.b.get(self.p..self.p + 4)?.try_into().ok()?);
        self.p += 4;
        Some(v)
    }
    fn u64(&mut self) -> Option<u64> {
        let v = u64::from_le_bytes(self.b.get(self.p..self.p + 8)?.try_into().ok()?);
        self.p += 8;
        Some(v)
    }
    fn i64(&mut self) -> Option<i64> {
        let v = i64::from_le_bytes(self.b.get(self.p..self.p + 8)?.try_into().ok()?);
        self.p += 8;
        Some(v)
    }
    fn bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        let s = self.b.get(self.p..self.p + n)?;
        self.p += n;
        Some(s)
    }
}

fn save_snapshot(path: &PathBuf, vols: &[Volume]) -> Result<(), String> {
    let mut w: Vec<u8> = Vec::new();
    w.extend_from_slice(INDEX_MAGIC);
    write_u32(&mut w, INDEX_VERSION);
    write_u16(&mut w, vols.len() as u16);
    for v in vols {
        let root = v.root.as_bytes();
        write_u16(&mut w, root.len() as u16);
        w.extend_from_slice(root);
        write_u32(&mut w, v.serial);
        write_u64(&mut w, v.journal_id);
        write_i64(&mut w, v.next_usn);
        write_i64(&mut w, v.first_usn);
        write_u64(&mut w, v.last_full);
        write_u64(&mut w, v.entries.len() as u64);
        for e in &v.entries {
            write_u64(&mut w, e.frn);
            write_u64(&mut w, e.parent);
            write_u32(&mut w, e.attrs);
            let name = e.name.as_bytes();
            write_u32(&mut w, name.len() as u32);
            w.extend_from_slice(name);
        }
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, &w).map_err(|e| format!("写入索引快照失败: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("替换索引快照失败: {e}"))?;
    Ok(())
}

fn load_snapshot(path: &PathBuf) -> Option<Vec<Volume>> {
    let data = std::fs::read(path).ok()?;
    if data.len() < 14 || &data[..8] != INDEX_MAGIC {
        return None;
    }
    let mut r = Reader::new(&data[8..]);
    if r.u32()? != INDEX_VERSION {
        return None;
    }
    let vcount = r.u16()? as usize;
    let mut vols = Vec::with_capacity(vcount);
    for _ in 0..vcount {
        let root_len = r.u16()? as usize;
        let root = String::from_utf8(r.bytes(root_len)?.to_vec()).ok()?;
        let serial = r.u32()?;
        let journal_id = r.u64()?;
        let next_usn = r.i64()?;
        let first_usn = r.i64()?;
        let last_full = r.u64()?;
        let count = r.u64()? as usize;
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            let frn = r.u64()?;
            let parent = r.u64()?;
            let attrs = r.u32()?;
            let n = r.u32()? as usize;
            let name = String::from_utf8(r.bytes(n)?.to_vec()).ok()?;
            entries.push(Entry {
                frn,
                parent,
                attrs,
                name: name.into_boxed_str(),
            });
        }
        vols.push(Volume {
            root,
            serial,
            journal_id,
            next_usn,
            first_usn,
            last_full,
            entries,
            pool: Vec::new(),
            off: Vec::new(),
        });
        vols.last_mut()?.rebuild_pool();
    }
    Some(vols)
}

// ═══════════════ 查询编译与匹配 ═══════════════

struct CompiledQuery {
    /// 必须命中的关键词（已折为 ASCII 小写）
    inc: Vec<String>,
    /// 必须不命中的关键词
    exc: Vec<String>,
    /// 扩展名限定（小写，不含点）
    exts: Vec<String>,
}

fn compile_query(raw: &str) -> CompiledQuery {
    let mut q = CompiledQuery { inc: Vec::new(), exc: Vec::new(), exts: Vec::new() };
    for tok in raw.split_whitespace() {
        if tok.is_empty() {
            continue;
        }
        let (neg, body) = match tok.strip_prefix('!') {
            Some(s) => (true, s),
            None => (false, tok),
        };
        let lower = body.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("ext:") {
            for one in v.split([';', ',']) {
                let one = one.trim_start_matches('.');
                if !one.is_empty() {
                    q.exts.push(one.to_string());
                }
            }
            continue;
        }
        if let Some(v) = body.strip_prefix("路径:") {
            if neg { q.exc.push(v.to_ascii_lowercase()) } else { q.inc.push(v.to_ascii_lowercase()) }
            continue;
        }
        if neg {
            q.exc.push(lower);
        } else {
            q.inc.push(lower);
        }
    }
    q
}

/// 字节级子串查找（比 str::contains 少一层 Two-Way 初始化开销，
/// 百万级名字池上差距明显；名字与关键词都已折为 ASCII 小写）
fn contains_bytes(hay: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle.len() > hay.len() {
        return false;
    }
    let first = needle[0];
    let n = needle.len();
    let mut i = 0usize;
    while i + n <= hay.len() {
        match hay[i..].iter().position(|&b| b == first) {
            Some(off) => {
                let s = i + off;
                if s + n > hay.len() {
                    return false;
                }
                if &hay[s..s + n] == needle {
                    return true;
                }
                i = s + 1;
            }
            None => return false,
        }
    }
    false
}

/// 扩展名条件（ext:mp4,mkv）是否命中
fn ext_ok(hay: &[u8], exts: &[String]) -> bool {
    if exts.is_empty() {
        return true;
    }
    for x in exts {
        let n = x.len();
        if hay.len() > n && hay[hay.len() - n - 1] == b'.' && &hay[hay.len() - n..] == x.as_bytes() {
            return true;
        }
    }
    false
}

// ═══════════════ 结果分类（过滤维度） ═══════════════
#[derive(Clone, Copy, PartialEq, Eq)]
enum Cat {
    Image,
    Video,
    Audio,
    Program,
    Document,
    Archive,
    Folder,
    Other,
}

fn cat_name(c: Cat) -> &'static str {
    match c {
        Cat::Image => "image",
        Cat::Video => "video",
        Cat::Audio => "audio",
        Cat::Program => "program",
        Cat::Document => "document",
        Cat::Archive => "archive",
        Cat::Folder => "folder",
        Cat::Other => "other",
    }
}

fn cat(mut ext: &str) -> Cat {
    let dot = ext.rfind('.');
    ext = dot.map(|i| &ext[i + 1..]).unwrap_or(ext);
    match kind_by_ext(ext) {
        Some(crate::utils::MediaKind::Image) => return Cat::Image,
        Some(crate::utils::MediaKind::Video) => return Cat::Video,
        Some(crate::utils::MediaKind::Audio) => return Cat::Audio,
        Some(crate::utils::MediaKind::Folder) => return Cat::Folder,
        _ => {}
    }
    const PROGRAM: &[&str] = &[
        "exe", "dll", "msi", "msix", "bat", "cmd", "ps1", "lnk", "com", "scr", "jar", "apk", "appx",
    ];
    const DOCUMENT: &[&str] = &[
        "txt", "md", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "rtf", "epub",
        "json", "xml", "html", "htm", "log", "ini", "yaml", "yml", "srt", "ass", "vtt", "reg",
    ];
    const ARCHIVE: &[&str] = &[
        "zip", "rar", "7z", "tar", "gz", "bz2", "xz", "iso", "cab", "tgz", "zst", "lzh",
    ];
    if PROGRAM.iter().any(|x| x.eq_ignore_ascii_case(ext)) {
        Cat::Program
    } else if DOCUMENT.iter().any(|x| x.eq_ignore_ascii_case(ext)) {
        Cat::Document
    } else if ARCHIVE.iter().any(|x| x.eq_ignore_ascii_case(ext)) {
        Cat::Archive
    } else {
        Cat::Other
    }
}

fn cat_to_kind(c: Cat) -> crate::utils::MediaKind {
    use crate::utils::MediaKind as K;
    match c {
        Cat::Image => K::Image,
        Cat::Video => K::Video,
        Cat::Audio => K::Audio,
        Cat::Folder => K::Folder,
        _ => K::Other,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryPage {
    pub total: u64,
    /// 实际可翻页的条数（上限 HIT_COLLECT_MAX，避免极端关键词把结果全排进内存）
    pub reachable: u64,
    pub offset: u64,
    pub limit: u64,
    pub items: Vec<MediaItem>,
    pub elapsed_ms: f64,
}

/// 组装单条结果（USN 记录不含大小/时间，只对当前页补读元数据）
fn build_item((path, name, ext, c): (String, String, String, Cat)) -> MediaItem {
    let is_dir = c == Cat::Folder;
    let (size, modified) = std::fs::metadata(&path)
        .map(|m| {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            (if is_dir { 0 } else { m.len() }, mtime)
        })
        .unwrap_or((0, 0));
    MediaItem {
        path,
        name,
        ext,
        kind: cat_to_kind(c),
        size,
        modified,
        duration: None,
        width: None,
        height: None,
        title: None,
        artist: None,
        album: None,
    }
}

/// 分页最多收集的命中条数（避免极端关键词把几百万条都排进内存）
const HIT_COLLECT_MAX: usize = 20_000;

/// 扫描单个卷（按卷并行时每个线程跑一份）
fn scan_volume(
    vi: usize,
    v: &Volume,
    q: &CompiledQuery,
    kind: &str,
    allow_dirs: bool,
    need_cat: bool,
    media_only: bool,
) -> (u64, Vec<(usize, usize)>) {
    let ents = &v.entries;
    let pool = &v.pool[..];
    let off = &v.off[..];
    let mut hits: Vec<(usize, usize)> = Vec::new();
    let mut total: u64 = 0;
    if let Some(first) = q.inc.first() {
        // 快路径：在整块折名池上做 SIMD 子串扫描，命中后再校验该条目的其余条件
        let needle = first.as_bytes();
        let finder = memchr::memmem::Finder::new(needle);
        let mut start = 0usize;
        let mut last: usize = usize::MAX;
        while let Some(rel) = finder.find(&pool[start..]) {
            let abs = start + rel;
            start = abs + 1;
            let idx = match off.binary_search(&(abs as u32)) {
                Ok(i) => i,
                Err(0) => 0,
                Err(i) => i - 1,
            };
            if idx == last || idx + 1 >= off.len() {
                continue;
            }
            let end = off[idx + 1] as usize;
            if abs + needle.len() > end {
                continue; // 跨条目边界的假命中
            }
            last = idx;
            let e = &ents[idx];
            let is_dir = e.is_dir();
            if is_dir && !allow_dirs {
                continue;
            }
            let hay = &pool[off[idx] as usize..end];
            let mut ok = true;
            for t in &q.exc {
                if contains_bytes(hay, t.as_bytes()) {
                    ok = false;
                    break;
                }
            }
            if !ok {
                continue;
            }
            for t in q.inc.iter().skip(1) {
                if !contains_bytes(hay, t.as_bytes()) {
                    ok = false;
                    break;
                }
            }
            if !ok || !ext_ok(hay, &q.exts) {
                continue;
            }
            if need_cat || media_only {
                let c = if is_dir { Cat::Folder } else { cat(&e.name) };
                if media_only && !matches!(c, Cat::Image | Cat::Video | Cat::Audio) {
                    continue;
                }
                if need_cat {
                    if kind == "media" {
                        if !matches!(c, Cat::Image | Cat::Video | Cat::Audio) {
                            continue;
                        }
                    } else if cat_name(c) != kind {
                        continue;
                    }
                }
            }
            total += 1;
            if hits.len() < HIT_COLLECT_MAX {
                hits.push((vi, idx));
            }
        }
    } else {
        // 无关键词、只有 ext: 条件：逐条判断
        for i in 0..ents.len() {
            let e = &ents[i];
            let is_dir = e.is_dir();
            if is_dir && !allow_dirs {
                continue;
            }
            let hay = &pool[off[i] as usize..off[i + 1] as usize];
            if !ext_ok(hay, &q.exts) {
                continue;
            }
            if need_cat || media_only {
                let c = if is_dir { Cat::Folder } else { cat(&e.name) };
                if media_only && !matches!(c, Cat::Image | Cat::Video | Cat::Audio) {
                    continue;
                }
                if need_cat {
                    if kind == "media" {
                        if !matches!(c, Cat::Image | Cat::Video | Cat::Audio) {
                            continue;
                        }
                    } else if cat_name(c) != kind {
                        continue;
                    }
                }
            }
            total += 1;
            if hits.len() < HIT_COLLECT_MAX {
                hits.push((vi, i));
            }
        }
    }
    (total, hits)
}

fn run_query(
    rt: &Mutex<Runtime>,
    raw: &str,
    kind: &str,
    offset: usize,
    limit: usize,
) -> Result<QueryPage, String> {
    let t0 = std::time::Instant::now();
    let q = compile_query(raw);
    // 允许空关键词 + 类型（例如只看"文件夹"/"压缩包"）
    if q.inc.is_empty() && q.exts.is_empty() && kind == "all" {
        return Ok(QueryPage {
            total: 0,
            reachable: 0,
            offset: 0,
            limit: 0,
            items: Vec::new(),
            elapsed_ms: 0.0,
        });
    }
    let allow_dirs = kind == "all" || kind == "folder";
    let need_cat = kind != "all";

    // 匹配阶段：顺序扫描折名池（连续内存，避免逐条堆跳转）
    let (total, reachable, picked) = {
        let guard = rt.lock().map_err(|_| "索引状态锁失败".to_string())?;
        if !guard.loaded || guard.volumes.is_empty() {
            return Err("索引未就绪".into());
        }
        let media_only = guard.media_only;
        // 按卷并行扫描：一卷一线程，合并后再统一按名称排序
        let (total, mut hits): (u64, Vec<(usize, usize)>) = if guard.volumes.len() > 1 {
            std::thread::scope(|s| {
                let qref = &q;
                let handles: Vec<_> = guard
                    .volumes
                    .iter()
                    .enumerate()
                    .map(|(vi, v)| {
                        s.spawn(move || scan_volume(vi, v, qref, kind, allow_dirs, need_cat, media_only))
                    })
                    .collect();
                let mut total = 0u64;
                let mut hits: Vec<(usize, usize)> = Vec::new();
                for h in handles {
                    let (t, mut hs) = h.join().unwrap_or((0, Vec::new()));
                    total += t;
                    let room = HIT_COLLECT_MAX.saturating_sub(hits.len());
                    if hs.len() > room {
                        hs.truncate(room);
                    }
                    hits.append(&mut hs);
                }
                (total, hits)
            })
        } else {
            let mut total = 0u64;
            let mut hits: Vec<(usize, usize)> = Vec::new();
            for (vi, v) in guard.volumes.iter().enumerate() {
                let (t, mut hs) = scan_volume(vi, v, &q, kind, allow_dirs, need_cat, media_only);
                total += t;
                let room = HIT_COLLECT_MAX.saturating_sub(hits.len());
                if hs.len() > room {
                    hs.truncate(room);
                }
                hits.append(&mut hs);
            }
            (total, hits)
        };
        // 名称序，保证翻页稳定（直接比较折名池切片，零分配）
        hits.sort_unstable_by(|a, b| {
            let va = &guard.volumes[a.0];
            let vb = &guard.volumes[b.0];
            va.pool[va.off[a.1] as usize..va.off[a.1 + 1] as usize]
                .cmp(&vb.pool[vb.off[b.1] as usize..vb.off[b.1 + 1] as usize])
        });
        let start = offset.min(hits.len());
        let end = (start + limit.max(1)).min(hits.len());
        let mut picked: Vec<(String, String, String, Cat)> = Vec::with_capacity(end - start);
        for (vi, ei) in &hits[start..end] {
            let v = &guard.volumes[*vi];
            let e = &v.entries[*ei];
            let Some(path) = v.path_of(e.frn) else { continue };
            let dot = e.name.rfind('.');
            let ext = if e.is_dir() {
                String::new()
            } else {
                dot.map(|i| e.name[i + 1..].to_ascii_lowercase()).unwrap_or_default()
            };
            picked.push((
                path,
                e.name.to_string(),
                ext,
                if e.is_dir() { Cat::Folder } else { cat(&e.name) },
            ));
        }
        (total, hits.len() as u64, picked)
    };

    // 组装阶段：USN 记录不含大小/时间，只对当前页补读元数据；多条时并行 stat
    let mut items: Vec<MediaItem> = Vec::with_capacity(picked.len());
    if picked.len() < 32 {
        items.extend(picked.into_iter().map(build_item));
    } else {
        let parts = 8usize;
        let chunk = (picked.len() + parts - 1) / parts;
        std::thread::scope(|s| {
            let handles: Vec<_> = picked
                .chunks(chunk)
                .map(|part| {
                    let part: Vec<_> = part.to_vec();
                    s.spawn(move || part.into_iter().map(build_item).collect::<Vec<MediaItem>>())
                })
                .collect();
            for h in handles {
                if let Ok(v) = h.join() {
                    items.extend(v);
                }
            }
        });
    }
    let elapsed = t0.elapsed().as_secs_f64() * 1000.0;
    Ok(QueryPage {
        total,
        reachable,
        offset: offset as u64,
        limit: limit as u64,
        items,
        elapsed_ms: elapsed,
    })
}

// ═══════════════ 后台构建 ═══════════════

fn status_of(rt: &Runtime) -> SearchStatus {
    let index_bytes = std::fs::metadata(&rt.index_path).map(|m| m.len()).unwrap_or(0);
    SearchStatus {
        enabled: rt.enabled,
        elevated: rt.elevated,
        building: rt.building,
        phase: if rt.phase.is_empty() { "idle".into() } else { rt.phase.clone() },
        message: rt.message.clone(),
        total: rt.total,
        index_bytes,
        index_path: rt.index_path.to_string_lossy().into_owned(),
        last_full: rt.last_full,
        volumes: rt
            .volumes
            .iter()
            .map(|v| VolumeStatus {
                root: v.root.clone(),
                entries: v.entries.len() as u64,
                last_full: v.last_full,
                next_usn: v.next_usn,
                first_usn: v.first_usn,
            })
            .collect(),
    }
}

fn emit_status(app: &tauri::AppHandle, rt: &Arc<Mutex<Runtime>>) {
    use tauri::Emitter;
    let st = {
        let g = match rt.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        status_of(&g)
    };
    let _ = app.emit("search-index", st);
}

/// 判断是否需要全量重建
fn need_full_rebuild(vol: &Volume, journal: Option<&JournalInfo>, policy: &Policy) -> bool {
    if vol.entries.is_empty() {
        return true;
    }
    if policy.rebuild_days > 0 {
        let age_days = now_secs().saturating_sub(vol.last_full) / 86_400;
        if age_days >= policy.rebuild_days as u64 {
            return true;
        }
    }
    if let Some(j) = journal {
        if j.journal_id != 0 && vol.journal_id != 0 && j.journal_id != vol.journal_id {
            return true; // 日志被重建（格式化/卷拷贝）
        }
        if j.first_usn != 0 && vol.next_usn < j.first_usn {
            return true; // 日志已回绕，追赶不到
        }
    }
    false
}

struct JournalInfo {
    journal_id: u64,
    first_usn: i64,
    next_usn: i64,
}

fn query_journal_info(letter: char) -> Option<JournalInfo> {
    #[cfg(windows)]
    {
        let h = open_volume(letter).ok()?;
        let jd = query_journal(&h)?;
        Some(JournalInfo { journal_id: jd.journal_id, first_usn: jd.first_usn, next_usn: jd.next_usn })
    }
    #[cfg(not(windows))]
    {
        let _ = letter;
        None
    }
}

/// 后台刷新：加载快照 → 判断重建 → 枚举 / 增量 → 落盘
pub fn spawn_refresh(app: tauri::AppHandle, rt: Arc<Mutex<Runtime>>, policy: Policy, force_full: bool) {
    {
        let mut g = match rt.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if g.building {
            return; // 已有任务在跑
        }
        g.building = true;
        g.phase = "loading".into();
        g.media_only = policy.media_only;
        g.message = "加载索引…".into();
    }
    emit_status(&app, &rt);

    std::thread::spawn(move || {
        let path = {
            let g = match rt.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            g.index_path.clone()
        };

        // 1) 载入旧快照（快速路径）
        let mut vols: Vec<Volume> = load_snapshot(&path).unwrap_or_default();
        {
            let mut g = match rt.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            g.loaded = !vols.is_empty();
            g.total = vols.iter().map(|v| v.entries.len() as u64).sum();
            g.last_full = vols.iter().map(|v| v.last_full).max().unwrap_or(0);
        }
        emit_status(&app, &rt);

        let letters = fixed_volumes();
        if letters.is_empty() {
            let mut g = match rt.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            g.building = false;
            g.phase = "error".into();
            g.message = "未找到可索引的固定磁盘".into();
            drop(g);
            emit_status(&app, &rt);
            return;
        }

        let mut changed_any = false;
        for letter in letters {
            let root = format!("{}:\\", letter);
            let (serial, fs) = volume_info(letter);
            if !fs.is_empty() && !fs.eq_ignore_ascii_case("NTFS") {
                continue; // 仅 NTFS 支持 USN
            }
            let journal = query_journal_info(letter);
            let existing = vols.iter().position(|v| v.root == root);
            let full = force_full
                || match existing {
                    None => true,
                    Some(i) => {
                        let v = &vols[i];
                        serial != v.serial || need_full_rebuild(v, journal.as_ref(), &policy)
                    }
                };

            if full {
                {
                    let mut g = match rt.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    g.phase = "scanning".into();
                    g.message = format!("全量扫描 {} …", root);
                }
                emit_status(&app, &rt);
                let ents = match enumerate_volume(letter, &mut |_n| {}) {
                    Ok(v) => v,
                    Err(e) => {
                        let mut g = match rt.lock() {
                            Ok(g) => g,
                            Err(_) => return,
                        };
                        g.building = false;
                        g.phase = "error".into();
                        g.message = format!("{}", e);
                        drop(g);
                        emit_status(&app, &rt);
                        return;
                    }
                };
                let next_usn = journal.as_ref().map(|j| j.next_usn).unwrap_or(0);
                let first_usn = journal.as_ref().map(|j| j.first_usn).unwrap_or(0);
                let mut vol = Volume {
                    root: root.clone(),
                    serial,
                    journal_id: journal.as_ref().map(|j| j.journal_id).unwrap_or(0),
                    next_usn,
                    first_usn,
                    last_full: now_secs(),
                    entries: ents,
                    pool: Vec::new(),
                    off: Vec::new(),
                };
                vol.rebuild_pool();
                match vols.iter().position(|v| v.root == root) {
                    Some(i) => vols[i] = vol,
                    None => vols.push(vol),
                }
                changed_any = true;
            } else if let Some(i) = existing {
                // 增量追赶
                let (jour_id, journal_next) = journal
                    .as_ref()
                    .map(|j| (j.journal_id, j.next_usn))
                    .unwrap_or((0, 0));
                {
                    let mut g = match rt.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    g.phase = "incremental".into();
                    g.message = format!("追赶 {} 变更 …", root);
                }
                emit_status(&app, &rt);
                let start = vols[i].next_usn.max(0);
                if jour_id == 0 {
                    let mut g = match rt.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    g.message = format!("{root} 无 USN 日志，本次跳过增量");
                } else {
                    match apply_usn_changes(letter, start, jour_id, &mut vols[i]) {
                        Ok(next) => {
                            vols[i].next_usn = if next > 0 { next } else { journal_next };
                            vols[i].first_usn = journal.as_ref().map(|j| j.first_usn).unwrap_or(0);
                            vols[i].journal_id = jour_id;
                            changed_any = true;
                        }
                        Err(e) => {
                            let mut g = match rt.lock() {
                                Ok(g) => g,
                                Err(_) => return,
                            };
                            g.message = format!("增量失败: {e}");
                        }
                    }
                }
            }
            if changed_any {
                let mut g = match rt.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                g.total = vols.iter().map(|v| v.entries.len() as u64).sum();
                g.last_full = vols.iter().map(|v| v.last_full).max().unwrap_or(0);
            }
            // 每处理完一个卷就落盘一次，避免中途退出丢失进度
            let _ = save_snapshot(&path, &vols);
        }

        let mut g = match rt.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        g.volumes = vols;
        g.loaded = true;
        g.building = false;
        g.phase = "ready".into();
        g.total = g.volumes.iter().map(|v| v.entries.len() as u64).sum();
        g.last_full = g.volumes.iter().map(|v| v.last_full).max().unwrap_or(0);
        // 保留媒体过滤策略位（首字符 1=仅媒体）
        drop(g);
        emit_status(&app, &rt);
    });
}

// ═══════════════ Tauri 命令 ═══════════════

#[tauri::command]
pub fn search_index_status(state: tauri::State<'_, SearchState>) -> Result<SearchStatus, String> {
    let g = state.rt.lock().map_err(|_| "索引状态锁失败".to_string())?;
    Ok(status_of(&g))
}

#[tauri::command]
pub async fn search_query(
    state: tauri::State<'_, SearchState>,
    query: String,
    kind: Option<String>,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<QueryPage, String> {
    let rt = state.rt.clone();
    let kind = kind.unwrap_or_else(|| "all".into());
    let offset = offset.unwrap_or(0) as usize;
    let limit = (limit.unwrap_or(200) as usize).clamp(1, QUERY_PAGE_MAX);
    tauri::async_runtime::spawn_blocking(move || run_query(&rt, &query, &kind, offset, limit))
        .await
        .map_err(|e| format!("查询任务失败: {e}"))?
}

#[tauri::command]
pub fn search_index_rebuild(
    app: tauri::AppHandle,
    state: tauri::State<'_, SearchState>,
) -> Result<(), String> {
    let policy = read_policy(&app);
    let rt = state.rt.clone();
    spawn_refresh(app.clone(), rt, policy, true);
    Ok(())
}

#[tauri::command]
pub fn search_index_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, SearchState>,
) -> Result<(), String> {
    let policy = read_policy(&app);
    let rt = state.rt.clone();
    spawn_refresh(app.clone(), rt, policy, false);
    Ok(())
}

#[tauri::command]
pub fn search_index_set_enabled(
    app: tauri::AppHandle,
    state: tauri::State<'_, SearchState>,
    enabled: bool,
) -> Result<SearchStatus, String> {
    {
        let mut g = state.rt.lock().map_err(|_| "索引状态锁失败".to_string())?;
        g.enabled = enabled;
        g.elevated = is_elevated();
        if !enabled {
            // 关闭即释放内存
            g.volumes.clear();
            g.loaded = false;
            g.total = 0;
            g.phase = "disabled".into();
            g.message = "全盘索引已关闭".into();
        } else if !g.loaded && !g.building {
            g.phase = "idle".into();
            g.message = "切到「全盘」范围时自动加载索引".into();
        }
    }
    let _ = app;
    let g = state.rt.lock().map_err(|_| "索引状态锁失败".to_string())?;
    Ok(status_of(&g))
}

/// 切到「全盘」范围时调用：按需加载索引（不加载就不占内存）
#[tauri::command]
pub fn search_index_ensure(
    app: tauri::AppHandle,
    state: tauri::State<'_, SearchState>,
) -> Result<SearchStatus, String> {
    let policy = read_policy(&app);
    let need = {
        let mut g = state.rt.lock().map_err(|_| "索引状态锁失败".to_string())?;
        g.enabled = policy.enabled;
        g.elevated = is_elevated();
        g.media_only = policy.media_only;
        if !g.enabled {
            g.phase = "disabled".into();
            g.message = "全盘索引已在设置中关闭".into();
        } else if !g.loaded && !g.building {
            if !g.elevated {
                g.phase = "error".into();
                g.message = "全盘索引需要管理员权限，请以管理员身份重启 Rainver".into();
            } else {
                g.phase = "loading".into();
                g.message = "加载索引…".into();
            }
        }
        g.enabled && !g.loaded && !g.building && g.elevated
    };
    if need {
        spawn_refresh(app.clone(), state.rt.clone(), policy, false);
    }
    let g = state.rt.lock().map_err(|_| "索引状态锁失败".to_string())?;
    Ok(status_of(&g))
}

/// 退回「本目录」范围时调用：释放索引内存（只保留磁盘快照）
#[tauri::command]
pub fn search_index_unload(state: tauri::State<'_, SearchState>) -> Result<(), String> {
    let mut g = state.rt.lock().map_err(|_| "索引状态锁失败".to_string())?;
    if g.building {
        return Ok(()); // 建库中不打断，建完再按需释放
    }
    g.volumes.clear();
    g.loaded = false;
    g.total = 0;
    g.phase = if g.enabled { "idle" } else { "disabled" }.into();
    g.message = "索引已从内存释放".into();
    Ok(())
}

#[tauri::command]
pub fn search_index_clear(state: tauri::State<'_, SearchState>) -> Result<(), String> {
    let mut g = state.rt.lock().map_err(|_| "索引状态锁失败".to_string())?;
    let p = g.index_path.clone();
    g.volumes.clear();
    g.loaded = false;
    g.total = 0;
    g.phase = "idle".into();
    g.message = "索引已清空".into();
    let _ = std::fs::remove_file(&p);
    Ok(())
}

/// 按需提权：以管理员身份重启自身（读卷 MFT 需要提权）
#[tauri::command]
pub fn search_elevate_and_restart(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let exe = std::env::current_exe().map_err(|e| format!("取自身路径失败: {e}"))?;
        let mut file: Vec<u16> = exe.as_os_str().encode_wide().collect();
        file.push(0);
        let mut op: Vec<u16> = "runas".encode_utf16().collect();
        op.push(0);
        let ret = unsafe {
            win::ShellExecuteW(0, op.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), 1)
        };
        if ret <= 32 {
            return Err("提权被取消或失败".into());
        }
        app.exit(0);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("仅支持 Windows".into())
    }
}

fn read_policy(app: &tauri::AppHandle) -> Policy {
    let cfg = crate::config::read_config(app);
    Policy {
        enabled: cfg.search_enabled,
        media_only: cfg.search_media_only,
        rebuild_days: cfg.search_rebuild_days,
        refresh_min: cfg.search_refresh_min,
    }
}

/// 启动时调用：不加载索引，只记录状态；首次切到「全盘」范围才由 ensure 加载
pub fn startup(app: tauri::AppHandle, state: &SearchState, cfg: &crate::config::AppConfig) {
    let policy = Policy {
        enabled: cfg.search_enabled,
        media_only: cfg.search_media_only,
        rebuild_days: cfg.search_rebuild_days,
        refresh_min: cfg.search_refresh_min,
    };
    {
        let mut g = match state.rt.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        g.index_path = snapshot_path();
        g.enabled = cfg.search_enabled;
        g.elevated = is_elevated();
        g.phase = if cfg.search_enabled { "idle" } else { "disabled" }.into();
        g.media_only = policy.media_only;
        g.message = "切到「全盘」范围时加载索引".into();
    }
    if !cfg.search_enabled {
        return;
    }

    // 定时增量：只在「索引已加载」+ 有管理员权限 + 空闲时触发，绝不整盘重建
    if policy.refresh_min > 0 {
        let app2 = app.clone();
        let rt2 = state.rt.clone();
        let p2 = policy.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(p2.refresh_min as u64 * 60));
            let idle = rt2
                .lock()
                .map(|g| g.enabled && g.elevated && g.loaded && !g.building)
                .unwrap_or(false);
            if idle {
                spawn_refresh(app2.clone(), rt2.clone(), p2.clone(), false);
            }
        });
    }
}

// ═══════════════ 诊断测试（cargo test probe_index -- --nocapture） ═══════════════
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_index() {
        println!("elevated={}", is_elevated());
        for letter in fixed_volumes().into_iter().take(1) {
            let (serial, fs) = volume_info(letter);
            println!("== {letter}: serial={serial} fs={fs}");
            if !fs.eq_ignore_ascii_case("NTFS") {
                continue;
            }
            let j = query_journal_info(letter);
            match &j {
                Some(x) => println!("   journal id={} first={} next={}", x.journal_id, x.first_usn, x.next_usn),
                None => println!("   journal: none"),
            }
            let t = std::time::Instant::now();
            let ents = match enumerate_volume(letter, &mut |_| {}) {
                Ok(v) => v,
                Err(e) => {
                    println!("   ENUM ERROR: {e}");
                    continue;
                }
            };
            println!("   entries={} dirs={} {:?}", ents.len(), ents.iter().filter(|e| e.is_dir()).count(), t.elapsed());
            if ents.is_empty() {
                continue;
            }
            let mut vol = Volume {
                root: format!("{}:\\", letter),
                serial,
                journal_id: j.as_ref().map(|x| x.journal_id).unwrap_or(0),
                next_usn: j.as_ref().map(|x| x.next_usn).unwrap_or(0),
                first_usn: j.as_ref().map(|x| x.first_usn).unwrap_or(0),
                last_full: now_secs(),
                entries: ents,
                pool: Vec::new(),
                off: Vec::new(),
            };
            vol.rebuild_pool();
            let mut ok = 0;
            let mut fail = 0;
            for e in vol.entries.iter().take(5000) {
                if vol.path_of(e.frn).is_some() { ok += 1 } else { fail += 1 }
            }
            println!("   path_of ok={ok} fail={fail}");
            // 诊断：父 FRN 为什么查不到
            let mut shown = 0;
            for e in vol.entries.iter().filter(|e| !e.is_dir()).take(20000) {
                let direct = vol.idx_of(e.parent).is_some();
                let low48 = vol.entries.binary_search_by(|x| {
                    (x.frn & 0x0000_FFFF_FFFF_FFFF).cmp(&(e.parent & 0x0000_FFFF_FFFF_FFFF))
                }).is_ok();
                if !direct {
                    println!("   MISS frn={:#x} parent={:#x} direct={} low48={}", e.frn, e.parent, direct, low48);
                    shown += 1;
                    if shown >= 5 { break; }
                }
            }
            if shown == 0 { println!("   all parents direct-match"); }
            let sample: Vec<String> = vol.entries.iter().filter(|e| !e.is_dir()).take(5).map(|e| e.name.to_string()).collect();
            println!("   sample={sample:?}");
            let rt = Mutex::new(Runtime { volumes: vec![vol], loaded: true, media_only: false, ..Default::default() });
            // 追加一个空卷，强制走多卷并行分支（验证并行路径无 panic）
            if let Ok(mut g) = rt.lock() {
                g.volumes.push(Volume {
                    root: "Z:\\".into(),
                    serial: 0,
                    journal_id: 0,
                    next_usn: 0,
                    first_usn: 0,
                    last_full: 0,
                    entries: Vec::new(),
                    pool: Vec::new(),
                    off: Vec::new(),
                });
            }
            for q in ["mp4", "jpg", ".exe", "setup"] {
                match run_query(&rt, q, "all", 0, 20) {
                    Ok(p) => println!("   query {q:?}: total={} items={} {:.1}ms", p.total, p.items.len(), p.elapsed_ms),
                    Err(e) => println!("   query {q:?}: ERR {e}"),
                }
            }
            for off in [0usize, 200, 600, 800] {
                match run_query(&rt, "mp4", "all", off, 200) {
                    Ok(p) => println!("   page off={} total={} items={}", p.offset, p.total, p.items.len()),
                    Err(e) => println!("   page off={off} ERR {e}"),
                }
            }
            match run_query(&rt, "mp4", "media", 0, 200) {
                Ok(p) => println!("   filter media: total={} items={}", p.total, p.items.len()),
                Err(e) => println!("   filter media ERR {e}"),
            }
        }
    }
}

