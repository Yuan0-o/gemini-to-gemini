pub mod bridge_worker;
pub mod config;
pub mod crypto;
pub mod dpapi;
pub mod executor;

use crate::crypto::constant_time_eq;
use bridge_worker::{
    send_heartbeat_once, spawn_bridge_worker, sync_config_to_server, sync_pause_to_server,
    BridgeWorkerState, WorkerStatusSnapshot,
};
use config::{
    backup_corrupt_config, default_config_path, has_custom_config_dir, load_config_detailed,
    normalize_server_url, normalize_transport_mode, sanitize_workspace_dir, save_config,
    ConfigLoadReport, ConfigStatus, DesktopConfig, PermissionMode, PublicConfigDto,
    SUPPORTED_TRANSPORT_HTTP_POLL,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify};
use url::Url;
use uuid::Uuid;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const TOPBAR_HEIGHT_PX: f64 = 44.0;
const MAIN_TRAY_ID: &str = "gemini-main-tray";
const MAX_CLICK_DIAGNOSTICS: usize = 30;
const WEBVIEW_DATA_DIR_ENV_VAR: &str = "GEMINI_DESKTOP_WEBVIEW_DATA_DIR";
const TEST_MODE_ENV_VAR: &str = "GEMINI_DESKTOP_TEST_MODE";

fn is_test_mode() -> bool {
    std::env::var(TEST_MODE_ENV_VAR)
        .map(|v| v.trim() == "1" || v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayoutRectPhys {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct DualWebviewLayout {
    pub shell: LayoutRectPhys,
    pub remote: LayoutRectPhys,
    pub remote_visible: bool,
    pub top_offset_phys: u32,
    pub scale_x100: u32,
}

/// Pure pixel-aligned layout calculator for the dual-webview architecture.
/// When `has_usable_workspace && !drawer_open`, `shell` occupies ONLY the top strip (`0..top_offset_phys`)
/// and `remote` occupies `top_offset_phys..phys_h` — strictly NON-OVERLAPPING native child windows!
/// When `!has_usable_workspace || drawer_open`, `remote` is hidden and `shell` expands to the full window.
pub fn compute_layout_rects(
    phys_w: u32,
    phys_h: u32,
    scale: f64,
    topbar_logical: f64,
    banner_logical: f64,
    has_usable_workspace: bool,
    drawer_open: bool,
) -> DualWebviewLayout {
    let safe_scale = if scale.is_finite() {
        scale.clamp(0.5, 4.0)
    } else {
        1.0
    };
    let w = phys_w.max(360);
    let h = phys_h.max(260);
    let clamped_banner = if banner_logical.is_finite() {
        banner_logical.clamp(0.0, 160.0)
    } else {
        0.0
    };
    let top_logical = (topbar_logical + clamped_banner).max(topbar_logical);
    let raw_top_phys = (top_logical * safe_scale).round() as u32;
    let max_top_phys = h.saturating_sub(120).max(1);
    let top_offset_phys = raw_top_phys.clamp(1, max_top_phys);
    let remote_h = h.saturating_sub(top_offset_phys).max(1);

    if !has_usable_workspace || drawer_open {
        DualWebviewLayout {
            shell: LayoutRectPhys { x: 0, y: 0, w, h },
            remote: LayoutRectPhys {
                x: 0,
                y: top_offset_phys as i32,
                w,
                h: remote_h,
            },
            remote_visible: false,
            top_offset_phys,
            scale_x100: (safe_scale * 100.0).round() as u32,
        }
    } else {
        DualWebviewLayout {
            shell: LayoutRectPhys {
                x: 0,
                y: 0,
                w,
                h: top_offset_phys,
            },
            remote: LayoutRectPhys {
                x: 0,
                y: top_offset_phys as i32,
                w,
                h: remote_h,
            },
            remote_visible: true,
            top_offset_phys,
            scale_x100: (safe_scale * 100.0).round() as u32,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteWorkspaceStatus {
    Unconfigured,
    WindowCreated,
    Loading,
    Ready,
    LoadFailed,
}

pub fn is_valid_loaded_workspace_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

/// Probes whether the configured remote workspace web server is actually accepting HTTP connections
/// BEFORE marking the workspace usable. Does NOT require host bridge credentials or user login!
pub async fn probe_remote_workspace_reachable(server_url: &str) -> Result<u16, String> {
    let base = normalize_server_url(server_url)?;
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_millis(2500))
        .timeout(std::time::Duration::from_millis(4500))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| format!("创建连通性探测客户端失败: {e}"))?;

    let health_url = format!("{}/api/health", base.trim_end_matches('/'));
    match client.get(&health_url).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status < 500 && status != 404 {
                return Ok(status);
            }
            if status >= 500 {
                return Err(format!("服务器返回 HTTP {status}"));
            }
            // Fallback to root path when server has no /api/health endpoint
            let root_url = format!("{}/", base.trim_end_matches('/'));
            let root_resp = client
                .get(&root_url)
                .send()
                .await
                .map_err(|e| format!("无法连接服务器主页: {e}"))?;
            let root_st = root_resp.status().as_u16();
            if root_st < 500 {
                Ok(root_st)
            } else {
                Err(format!("服务器主页返回 HTTP {root_st}"))
            }
        }
        Err(err) => Err(format!("连接服务器失败: {err}")),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopAppSnapshot {
    pub version: String,
    pub config: PublicConfigDto,
    pub config_report: ConfigLoadReport,
    pub configured: bool,
    pub has_usable_workspace: bool,
    pub remote_workspace_status: RemoteWorkspaceStatus,
    pub drawer_open: bool,
    pub native_error: String,
    pub remote_error: String,
    pub pause_sync_error: String,
    pub scale_factor: f64,
    pub worker: WorkerStatusSnapshot,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveSettingsPayload {
    pub server_url: Option<String>,
    pub host_id: Option<String>,
    pub host_secret_plaintext: Option<String>,
    pub host_secret_salt: Option<String>,
    pub device_name: Option<String>,
    pub workspace_dir: Option<String>,
    pub permission_mode: Option<String>,
    pub transport_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveSettingsResult {
    pub local_ok: bool,
    pub local_message: String,
    pub origin_switched: bool,
    pub credentials_cleared: bool,
    pub transport_coerced: bool,
    pub backup_path: Option<String>,
    pub remote_attempted: bool,
    pub remote_ok: bool,
    pub remote_message: String,
    pub snapshot: DesktopAppSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupResetResult {
    pub ok: bool,
    pub backup_path: Option<String>,
    pub message: String,
    pub snapshot: DesktopAppSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClickDiagEntry {
    pub timestamp: String,
    pub source: String,
    pub action: String,
    pub before_drawer_open: bool,
    pub after_drawer_open: bool,
    pub ok: bool,
    pub error: String,
}

#[derive(Debug, Default, Clone)]
pub struct TestFaultState {
    pub fail_next_ipc: bool,
    pub fail_next_remote_hide: bool,
    pub scale_override: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigWritePolicy {
    /// Normal operational mutations (pause/resume, auto-bind): MUST refuse if config is Corrupt, Unreadable, or unconfigured FirstRun!
    RequireHealthyConfig,
    /// Explicit user save / recovery: refuses Unreadable, backs up Corrupt to `.corrupt-<ts>.bak` BEFORE replacing!
    AllowCorruptBackupRecovery,
}

/// Unified write guard shared by EVERY config persistence entrypoint (save, pause/resume, tray, auto-bind, reset).
/// Guarantees a corrupt or unreadable config file can NEVER be silently overwritten without explicit backup & recovery.
pub fn persist_config_guarded(
    path: &Path,
    current_status: &ConfigStatus,
    candidate: &DesktopConfig,
    policy: ConfigWritePolicy,
) -> Result<Option<PathBuf>, String> {
    match policy {
        ConfigWritePolicy::RequireHealthyConfig => match current_status {
            ConfigStatus::Corrupt => {
                return Err(
                    "配置文件已损坏且原文件已完整保留，已阻止写入以免覆盖损坏配置；请先在设置页执行备份并恢复。"
                        .to_string(),
                );
            }
            ConfigStatus::Unreadable => {
                return Err(
                    "配置文件不可读，已阻止写入以免覆盖原文件；请先检查文件权限后点击「重新读取配置」。"
                        .to_string(),
                );
            }
            ConfigStatus::FirstRun if !candidate.has_server_url() => {
                return Err("尚未完成首次服务器配置，请先保存有效服务器地址后再执行此操作。".to_string());
            }
            ConfigStatus::Ready | ConfigStatus::FirstRun => {
                save_config(path, candidate)?;
                Ok(None)
            }
        },
        ConfigWritePolicy::AllowCorruptBackupRecovery => match current_status {
            ConfigStatus::Unreadable => Err(
                "原配置文件当前不可读，已阻止直接覆盖；请先修复文件权限后点击「重新读取配置」。"
                    .to_string(),
            ),
            ConfigStatus::Corrupt => {
                let backup = if path.exists() {
                    Some(backup_corrupt_config(path)?)
                } else {
                    None
                };
                save_config(path, candidate)?;
                Ok(backup)
            }
            ConfigStatus::FirstRun | ConfigStatus::Ready => {
                save_config(path, candidate)?;
                Ok(None)
            }
        },
    }
}

#[derive(Debug, Clone)]
pub struct PreparedConfig {
    pub candidate: DesktopConfig,
    pub origin_switched: bool,
    pub credentials_cleared: bool,
    pub transport_coerced: bool,
}

/// Pure, transactional configuration builder.
/// Guarantees that switching `server_url` to a different origin NEVER reuses credentials bound to the old server!
pub fn prepare_candidate_config(
    current: &DesktopConfig,
    payload: &SaveSettingsPayload,
) -> Result<PreparedConfig, String> {
    let mut candidate = current.clone();

    let next_origin = match &payload.server_url {
        Some(raw) => normalize_server_url(raw)?,
        None => {
            if current.has_server_url() {
                current.server_origin()
            } else {
                return Err("服务器地址不能为空".to_string());
            }
        }
    };

    let prev_origin = current.server_origin();
    let origin_switched = !prev_origin.is_empty() && !prev_origin.eq_ignore_ascii_case(&next_origin);

    let incoming_host_id = payload
        .host_id
        .as_deref()
        .map(|s| s.trim().to_string());
    let incoming_secret = payload
        .host_secret_plaintext
        .as_deref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let incoming_salt = payload
        .host_secret_salt
        .as_deref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut credentials_cleared = false;
    candidate.server_url = next_origin.clone();

    if origin_switched {
        // NEVER carry over old host_id / DPAPI secret / salt when switching to another server origin!
        let had_old_creds = current.has_host_credentials() || !current.host_id.trim().is_empty();
        candidate.clear_host_credentials();

        let new_hid = incoming_host_id.clone().unwrap_or_default();
        if let Some(sec) = incoming_secret {
            if !new_hid.is_empty() {
                candidate.host_id = new_hid;
                candidate.set_host_secret_plaintext(&sec)?;
                if let Some(salt) = incoming_salt {
                    candidate.host_secret_salt = salt;
                }
                candidate.bound_server_origin = next_origin.clone();
            } else {
                return Err("切换服务器并填写新 Host Secret 时，必须同时填写对应的 Host ID".to_string());
            }
        } else {
            credentials_cleared = had_old_creds;
        }
    } else {
        // Same server origin (or first time configuring a server)
        if let Some(hid) = incoming_host_id {
            if hid.is_empty() {
                if candidate.has_host_credentials() || !candidate.host_id.trim().is_empty() {
                    credentials_cleared = true;
                }
                candidate.clear_host_credentials();
            } else if !current.host_id.trim().is_empty()
                && hid != current.host_id.trim()
                && incoming_secret.is_none()
            {
                // Host ID changed on same server without a matching new Host Secret: never mix old secret with new host ID!
                candidate.clear_host_credentials();
                candidate.host_id = hid;
                credentials_cleared = current.has_host_credentials();
            } else {
                candidate.host_id = hid;
            }
        }

        if let Some(sec) = incoming_secret {
            if candidate.host_id.trim().is_empty() {
                return Err("填写 Host Secret 时必须同时填写 Host ID".to_string());
            }
            candidate.set_host_secret_plaintext(&sec)?;
        }

        if let Some(salt) = incoming_salt {
            candidate.host_secret_salt = salt;
        }

        if candidate.has_host_credentials() {
            candidate.bound_server_origin = next_origin.clone();
        } else {
            candidate.bound_server_origin.clear();
        }
    }

    if let Some(dev) = &payload.device_name {
        if !dev.trim().is_empty() {
            candidate.device_name = dev.trim().to_string();
        }
    }
    if let Some(ws) = &payload.workspace_dir {
        candidate.workspace_dir = sanitize_workspace_dir(ws);
    }
    if let Some(pm) = &payload.permission_mode {
        candidate.permission_mode = PermissionMode::from_wire(pm);
    }

    let (norm_tm, transport_coerced) = match &payload.transport_mode {
        Some(tm) => normalize_transport_mode(tm),
        None => normalize_transport_mode(&candidate.transport_mode),
    };
    candidate.transport_mode = norm_tm;

    Ok(PreparedConfig {
        candidate,
        origin_switched,
        credentials_cleared,
        transport_coerced,
    })
}

pub struct AppState {
    pub config: Arc<Mutex<DesktopConfig>>,
    pub config_report: Arc<Mutex<ConfigLoadReport>>,
    pub worker: Arc<Mutex<BridgeWorkerState>>,
    pub reload_notify: Arc<Notify>,
    pub config_path: PathBuf,
    pub drawer_open: Arc<Mutex<bool>>,
    pub configured_flag: Arc<AtomicBool>,
    pub remote_ready_flag: Arc<AtomicBool>,
    pub drawer_open_flag: Arc<AtomicBool>,
    pub remote_workspace_status: Arc<Mutex<RemoteWorkspaceStatus>>,
    pub mounted_origin: Arc<Mutex<String>>,
    pub remote_mount_lock: Arc<Mutex<()>>,
    pub remote_error: Arc<Mutex<String>>,
    pub native_error: Arc<Mutex<String>>,
    pub pause_sync_error: Arc<Mutex<String>>,
    pub error_banner_height: Arc<Mutex<f64>>,
    pub last_layout: Arc<Mutex<Option<DualWebviewLayout>>>,
    pub ui_diagnostics: Arc<Mutex<Value>>,
    pub click_history: Arc<Mutex<VecDeque<ClickDiagEntry>>>,
    pub auto_bind_port: Arc<Mutex<u16>>,
    pub auto_bind_nonce: String,
    pub wake_token: String,
    pub test_faults: Arc<Mutex<TestFaultState>>,
}

impl AppState {
    pub fn has_usable_workspace_fast(&self) -> bool {
        self.configured_flag.load(Ordering::SeqCst) && self.remote_ready_flag.load(Ordering::SeqCst)
    }

    pub async fn has_usable_workspace(&self, app: &AppHandle) -> bool {
        let cfg = self.config.lock().await;
        let rep = self.config_report.lock().await;
        let rem_err = self.remote_error.lock().await;
        let rem_status = *self.remote_workspace_status.lock().await;
        let has_wv = app.get_webview("gemini").is_some();
        rep.status == ConfigStatus::Ready
            && cfg.has_server_url()
            && has_wv
            && rem_status == RemoteWorkspaceStatus::Ready
            && self.remote_ready_flag.load(Ordering::SeqCst)
            && rem_err.is_empty()
    }

    pub async fn snapshot(&self, app: &AppHandle) -> DesktopAppSnapshot {
        let cfg = self.config.lock().await.clone();
        let rep = self.config_report.lock().await.clone();
        let wk = self.worker.lock().await.snapshot(cfg.paused);
        let drawer = *self.drawer_open.lock().await;
        let native_error = self.native_error.lock().await.clone();
        let remote_error = self.remote_error.lock().await.clone();
        let pause_sync_error = self.pause_sync_error.lock().await.clone();
        let rem_status = *self.remote_workspace_status.lock().await;
        let usable = rep.status == ConfigStatus::Ready
            && cfg.has_server_url()
            && app.get_webview("gemini").is_some()
            && rem_status == RemoteWorkspaceStatus::Ready
            && self.remote_ready_flag.load(Ordering::SeqCst)
            && remote_error.is_empty();
        let scale_factor = current_effective_scale(app, self);
        DesktopAppSnapshot {
            version: APP_VERSION.to_string(),
            configured: rep.status == ConfigStatus::Ready && cfg.has_server_url(),
            has_usable_workspace: usable,
            remote_workspace_status: rem_status,
            config: PublicConfigDto::from(&cfg),
            config_report: rep,
            drawer_open: if usable { drawer } else { true },
            native_error,
            remote_error,
            pause_sync_error,
            scale_factor,
            worker: wk,
        }
    }

    pub async fn record_click(&self, entry: ClickDiagEntry) {
        let mut hist = self.click_history.lock().await;
        hist.push_front(entry);
        while hist.len() > MAX_CLICK_DIAGNOSTICS {
            hist.pop_back();
        }
    }
}

fn current_effective_scale(app: &AppHandle, state: &AppState) -> f64 {
    if is_test_mode() {
        if let Ok(tf) = state.test_faults.try_lock() {
            if let Some(forced) = tf.scale_override {
                return forced.clamp(0.5, 4.0);
            }
        }
    }
    app.get_window("main")
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or(1.0)
        .clamp(0.5, 4.0)
}

async fn emit_snapshot(app: &AppHandle, state: &AppState) {
    let snap = state.snapshot(app).await;
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let tip = if snap.config_report.status == ConfigStatus::Corrupt {
            "GTG · 配置文件已损坏（原文件已保留，点击恢复）"
        } else if snap.config_report.status == ConfigStatus::Unreadable {
            "GTG · 配置文件不可读（点击查看）"
        } else if !snap.pause_sync_error.is_empty() || snap.config.pause_sync_pending {
            if snap.config.paused {
                "GTG · 本地已暂停（远端同步失败，待重试）"
            } else {
                "GTG · 本地已恢复（远端同步失败，待重试）"
            }
        } else if snap.config.paused {
            if snap.config.pause_source == "remote" {
                "GTG · 本机桥接已由远端暂停"
            } else {
                "GTG · 本机桥接已暂停"
            }
        } else if snap.remote_workspace_status == RemoteWorkspaceStatus::LoadFailed {
            "GTG · 远程工作台离线（点击重试）"
        } else if snap.worker.connected {
            "GTG · 本机桥接在线运行中"
        } else if snap.config.credentials_bound_to_current_server {
            "GTG · 本机桥接重连中"
        } else {
            "GTG · 未绑定本机桥接"
        };
        let _ = tray.set_tooltip(Some(tip));
    }
    if let Some(shell_wv) = app.get_webview("shell") {
        let _ = shell_wv.emit("desktop:state", &snap);
    } else {
        let _ = app.emit_to("shell", "desktop:state", &snap);
    }
}

fn layout_webviews_checked(
    app: &AppHandle,
    has_usable_workspace: bool,
    drawer_open: bool,
    scale_override: Option<f64>,
) -> Result<DualWebviewLayout, String> {
    let main_win = app
        .get_window("main")
        .ok_or_else(|| "主窗口实例不可用".to_string())?;
    let phys = main_win
        .inner_size()
        .map_err(|e| format!("读取主窗口物理尺寸失败: {e}"))?;

    let st = app.state::<AppState>();
    // Group2-#6: Windows reports 0x0 inner_size while minimized; NEVER shrink child WebViews to 360x260 while minimized!
    if phys.width == 0 || phys.height == 0 {
        if let Ok(guard) = st.last_layout.try_lock() {
            if let Some(prev) = *guard {
                return Ok(prev);
            }
        }
        return Ok(compute_layout_rects(
            1280,
            840,
            1.0,
            TOPBAR_HEIGHT_PX,
            0.0,
            has_usable_workspace,
            if has_usable_workspace { drawer_open } else { true },
        ));
    }
    let banner_h = st.error_banner_height.try_lock().map(|v| *v).unwrap_or(0.0);
    let test_scale_override = if is_test_mode() {
        st.test_faults.try_lock().ok().and_then(|f| f.scale_override)
    } else {
        None
    };
    let scale = scale_override
        .or(test_scale_override)
        .or_else(|| main_win.scale_factor().ok())
        .unwrap_or(1.0)
        .clamp(0.5, 4.0);

    let effective_drawer = if has_usable_workspace { drawer_open } else { true };
    let layout = compute_layout_rects(
        phys.width,
        phys.height,
        scale,
        TOPBAR_HEIGHT_PX,
        banner_h,
        has_usable_workspace,
        effective_drawer,
    );

    let mut hide_err: Option<String> = None;

    if let Some(gem_wv) = app.get_webview("gemini") {
        if !layout.remote_visible {
            let simulate_hide_fail = if is_test_mode() {
                st.test_faults
                    .try_lock()
                    .map(|mut f| {
                        let v = f.fail_next_remote_hide;
                        f.fail_next_remote_hide = false;
                        v
                    })
                    .unwrap_or(false)
            } else {
                false
            };

            if simulate_hide_fail {
                hide_err = Some("模拟原生远程工作台 WebView 隐藏失败 (simulated_remote_hide_failure)".to_string());
            } else if let Err(e) = gem_wv.hide() {
                hide_err = Some(format!("隐藏远程工作台 WebView 失败: {e}"));
            }
        } else {
            if let Err(e) = gem_wv.set_position(PhysicalPosition::new(layout.remote.x, layout.remote.y)) {
                hide_err = Some(format!("调整远程工作台位置失败: {e}"));
            } else if let Err(e) = gem_wv.set_size(PhysicalSize::new(layout.remote.w, layout.remote.h)) {
                hide_err = Some(format!("调整远程工作台尺寸失败: {e}"));
            } else if let Err(e) = gem_wv.show() {
                hide_err = Some(format!("显示远程工作台 WebView 失败: {e}"));
            }
        }
    }

    if let Some(shell_wv) = app.get_webview("shell") {
        if let Err(e) = shell_wv.set_position(PhysicalPosition::new(layout.shell.x, layout.shell.y)) {
            if hide_err.is_none() {
                hide_err = Some(format!("调整壳层界面位置失败: {e}"));
            }
        }
        if let Err(e) = shell_wv.set_size(PhysicalSize::new(layout.shell.w, layout.shell.h)) {
            if hide_err.is_none() {
                hide_err = Some(format!("调整壳层界面尺寸失败: {e}"));
            }
        }
        let _ = shell_wv.show();
        if !layout.remote_visible && hide_err.is_none() {
            let _ = shell_wv.set_focus();
        }
    } else if hide_err.is_none() {
        hide_err = Some("本地壳层 WebView (shell) 不存在".to_string());
    }

    if let Ok(mut guard) = st.last_layout.try_lock() {
        *guard = Some(layout);
    }

    if let Some(err) = hide_err {
        if let Ok(mut ne) = st.native_error.try_lock() {
            *ne = err.clone();
        }
        return Err(err);
    }

    if let Ok(mut ne) = st.native_error.try_lock() {
        ne.clear();
    }
    Ok(layout)
}

#[cfg(windows)]
fn inspect_win32_child_windows(app: &AppHandle) -> Value {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;

    #[repr(C)]
    #[derive(Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }
    #[repr(C)]
    #[derive(Default)]
    struct Point {
        x: i32,
        y: i32,
    }
    const GW_CHILD: u32 = 5;
    const GW_HWNDNEXT: u32 = 2;

    #[link(name = "user32")]
    extern "system" {
        fn GetWindow(hwnd: isize, cmd: u32) -> isize;
        fn IsWindowVisible(hwnd: isize) -> i32;
        fn IsIconic(hwnd: isize) -> i32;
        fn GetForegroundWindow() -> isize;
        fn GetWindowRect(hwnd: isize, rect: *mut Rect) -> i32;
        fn ClientToScreen(hwnd: isize, pt: *mut Point) -> i32;
        fn GetClassNameW(hwnd: isize, buf: *mut u16, max_count: i32) -> i32;
    }

    let Some(main_win) = app.get_window("main") else {
        return json!({ "error": "main_window_missing" });
    };
    let Ok(raw_hwnd) = main_win.hwnd() else {
        return json!({ "error": "hwnd_unavailable" });
    };
    let main_hwnd = raw_hwnd.0 as isize;

    let mut client_origin = Point::default();
    let mut main_rect = Rect::default();
    unsafe {
        ClientToScreen(main_hwnd, &mut client_origin);
        GetWindowRect(main_hwnd, &mut main_rect);
    }
    let main_visible = unsafe { IsWindowVisible(main_hwnd) != 0 };
    let main_minimized = unsafe { IsIconic(main_hwnd) != 0 };
    let main_foreground = unsafe { GetForegroundWindow() == main_hwnd };

    let mut children = Vec::new();
    let mut cur = unsafe { GetWindow(main_hwnd, GW_CHILD) };
    let mut z_index = 0usize;
    while cur != 0 && z_index < 32 {
        let mut r = Rect::default();
        let mut class_buf = [0u16; 128];
        let class_len = unsafe { GetClassNameW(cur, class_buf.as_mut_ptr(), class_buf.len() as i32) };
        let class_name = if class_len > 0 {
            OsString::from_wide(&class_buf[..class_len as usize])
                .to_string_lossy()
                .to_string()
        } else {
            String::new()
        };
        let vis = unsafe { IsWindowVisible(cur) != 0 };
        unsafe { GetWindowRect(cur, &mut r) };
        children.push(json!({
            "z_order": z_index,
            "hwnd": cur,
            "class_name": class_name,
            "visible": vis,
            "rel_x": r.left - client_origin.x,
            "rel_y": r.top - client_origin.y,
            "w": (r.right - r.left).max(0),
            "h": (r.bottom - r.top).max(0),
        }));
        cur = unsafe { GetWindow(cur, GW_HWNDNEXT) };
        z_index += 1;
    }

    json!({
        "main_hwnd": main_hwnd,
        "main_visible": main_visible,
        "main_minimized": main_minimized,
        "main_foreground": main_foreground,
        "client_origin_screen": { "x": client_origin.x, "y": client_origin.y },
        "main_rect_screen": {
            "left": main_rect.left,
            "top": main_rect.top,
            "w": (main_rect.right - main_rect.left).max(0),
            "h": (main_rect.bottom - main_rect.top).max(0),
        },
        "direct_children": children,
    })
}

#[cfg(not(windows))]
fn inspect_win32_child_windows(_app: &AppHandle) -> Value {
    json!({ "unsupported": true })
}

async fn collect_full_diagnostics(app: &AppHandle, state: &AppState) -> Value {
    let snap = state.snapshot(app).await;
    let last_layout = *state.last_layout.lock().await;
    let banner_h = *state.error_banner_height.lock().await;
    let mounted_origin = state.mounted_origin.lock().await.clone();
    let ui_diag = state.ui_diagnostics.lock().await.clone();
    let clicks: Vec<ClickDiagEntry> = state.click_history.lock().await.iter().cloned().collect();
    let win32 = inspect_win32_child_windows(app);

    let shell_bounds = app.get_webview("shell").map(|w| {
        let pos = w.position().ok().map(|p| json!({"x": p.x, "y": p.y}));
        let size = w.size().ok().map(|s| json!({"w": s.width, "h": s.height}));
        json!({ "exists": true, "position": pos, "size": size })
    }).unwrap_or_else(|| json!({ "exists": false }));

    let remote_bounds = app.get_webview("gemini").map(|w| {
        let pos = w.position().ok().map(|p| json!({"x": p.x, "y": p.y}));
        let size = w.size().ok().map(|s| json!({"w": s.width, "h": s.height}));
        json!({
            "exists": true,
            "mounted_origin": mounted_origin,
            "position": pos,
            "size": size,
            "expected_visible": last_layout.map(|l| l.remote_visible).unwrap_or(false),
        })
    }).unwrap_or_else(|| json!({ "exists": false, "mounted_origin": mounted_origin, "expected_visible": false }));

    let inner_phys = app.get_window("main").and_then(|w| w.inner_size().ok()).map(|s| json!({"w": s.width, "h": s.height}));

    json!({
        "version": APP_VERSION,
        "pid": std::process::id(),
        "test_mode": is_test_mode(),
        "snapshot": snap,
        "window": {
            "inner_phys": inner_phys,
            "scale_factor": snap.scale_factor,
            "topbar_height_logical": TOPBAR_HEIGHT_PX,
            "banner_height_logical": banner_h,
            "last_layout": last_layout,
            "win32": win32,
        },
        "shell_webview": shell_bounds,
        "remote_webview": remote_bounds,
        "ui_dom": ui_diag,
        "recent_clicks": clicks,
    })
}

fn build_auto_bind_init_script(expected_origin: &str, port: u16, nonce: &str) -> String {
    let origin_json = serde_json::to_string(expected_origin).unwrap_or_else(|_| "\"\"".to_string());
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".to_string());
    let ver_json = serde_json::to_string(APP_VERSION).unwrap_or_else(|_| "\"1.5.6\"".to_string());
    format!(
        r#"(function(){{
  try {{
    var expected = {origin_json};
    if (!expected || window.location.origin !== expected) return;
    if (window.__GEMINI_DESKTOP_BRIDGE__) return;
    var base = "http://127.0.0.1:{port}";
    var nonce = {nonce_json};
    Object.defineProperty(window, "__GEMINI_DESKTOP_BRIDGE__", {{
      configurable: false,
      enumerable: false,
      value: Object.freeze({{
        version: {ver_json},
        autoBind: function(payload) {{
          return fetch(base + "/auto-bind", {{
            method: "POST",
            headers: {{
              "Content-Type": "application/json",
              "X-Desktop-Bind-Nonce": nonce
            }},
            body: JSON.stringify(payload || {{}})
          }}).then(function(resp) {{ return resp.json(); }});
        }},
        openSettings: function() {{
          return fetch(base + "/open-settings", {{
            method: "POST",
            headers: {{
              "Content-Type": "application/json",
              "X-Desktop-Bind-Nonce": nonce
            }},
            body: "{{}}"
          }}).then(function(resp) {{ return resp.json(); }});
        }}
      }})
    }});
  }} catch (_e) {{}}
}})();"#
    )
}

async fn write_loopback_http(
    socket: &mut tokio::net::TcpStream,
    status_line: &str,
    origin: &str,
    body: &str,
) {
    let cors_origin = if origin.is_empty() { "null" } else { origin };
    let resp = format!(
        "HTTP/1.1 {status_line}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Access-Control-Allow-Origin: {cors_origin}\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, X-Desktop-Bind-Nonce, X-Desktop-Wake-Token\r\n\
         Access-Control-Allow-Private-Network: true\r\n\
         Vary: Origin\r\n\
         Cache-Control: no-store\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {body}",
        body.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
    let _ = socket.shutdown().await;
}

fn spawn_auto_bind_loopback_server(app: AppHandle, std_listener: std::net::TcpListener) {
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::from_std(std_listener) else {
            return;
        };
        loop {
            let Ok((mut socket, _peer)) = listener.accept().await else {
                continue;
            };
            let ah = app.clone();
            tauri::async_runtime::spawn(async move {
                let mut buf = Vec::with_capacity(4096);
                let mut tmp = [0u8; 2048];
                let mut header_end: Option<usize> = None;
                let mut content_len: usize = 0;

                let read_ok = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                    loop {
                        let n = socket.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if buf.len() > 65_536 {
                            return false;
                        }
                        if header_end.is_none() {
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                header_end = Some(pos + 4);
                                let hdr_str = String::from_utf8_lossy(&buf[..pos]);
                                for line in hdr_str.lines().skip(1) {
                                    if let Some((k, v)) = line.split_once(':') {
                                        if k.trim().eq_ignore_ascii_case("content-length") {
                                            content_len = v.trim().parse::<usize>().unwrap_or(0).min(65_536);
                                        }
                                    }
                                }
                            }
                        }
                        if let Some(hend) = header_end {
                            if buf.len() >= hend + content_len {
                                break;
                            }
                        }
                    }
                    true
                })
                .await
                .unwrap_or(false);

                if !read_ok {
                    return;
                }
                let Some(hend) = header_end else {
                    return;
                };
                let hdr_text = String::from_utf8_lossy(&buf[..hend - 4]).to_string();
                let mut lines = hdr_text.lines();
                let req_line = lines.next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let mut origin = String::new();
                let mut req_nonce = String::new();
                let mut req_wake = String::new();
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("origin") {
                            origin = v.trim().to_string();
                        } else if k.trim().eq_ignore_ascii_case("x-desktop-bind-nonce") {
                            req_nonce = v.trim().to_string();
                        } else if k.trim().eq_ignore_ascii_case("x-desktop-wake-token") {
                            req_wake = v.trim().to_string();
                        }
                    }
                }

                let st = ah.state::<AppState>();

                // Local-only second-instance wake endpoint (dedicated wake_token, isolated from auto_bind_nonce)
                if method.eq_ignore_ascii_case("POST") && path == "/show-window" {
                    if !constant_time_eq(&req_wake, &st.wake_token) {
                        write_loopback_http(&mut socket, "403 Forbidden", "", r#"{"ok":false,"error":"unauthorized"}"#).await;
                        return;
                    }
                    bring_main_window_to_front(&ah);
                    write_loopback_http(&mut socket, "200 OK", "", r#"{"ok":true}"#).await;
                    return;
                }

                // Local-only diagnostics endpoint (strictly authenticated via wake token)
                if method.eq_ignore_ascii_case("GET") && path == "/diagnostics" {
                    if !constant_time_eq(&req_wake, &st.wake_token) {
                        write_loopback_http(&mut socket, "403 Forbidden", "", r#"{"ok":false,"error":"unauthorized"}"#).await;
                        return;
                    }
                    let diag = collect_full_diagnostics(&ah, &st).await;
                    write_loopback_http(&mut socket, "200 OK", "", &diag.to_string()).await;
                    return;
                }

                // Test-only fault injection & scale relayout endpoint (STRICTLY disabled unless GEMINI_DESKTOP_TEST_MODE=1)
                if is_test_mode() && method.eq_ignore_ascii_case("POST") && path == "/test/shell-eval" {
                    if !constant_time_eq(&req_wake, &st.wake_token) {
                        write_loopback_http(&mut socket, "403 Forbidden", "", r#"{"ok":false,"error":"unauthorized"}"#).await;
                        return;
                    }
                    let body_bytes = &buf[hend..buf.len().min(hend + content_len)];
                    let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
                    let js = parsed.get("js").and_then(|v| v.as_str()).unwrap_or("");
                    if js.is_empty() {
                        write_loopback_http(&mut socket, "400 Bad Request", "", r#"{"ok":false,"error":"missing_js"}"#).await;
                        return;
                    }
                    let Some(shell_wv) = ah.get_webview("shell") else {
                        write_loopback_http(&mut socket, "500 Internal Server Error", "", r#"{"ok":false,"error":"shell_missing"}"#).await;
                        return;
                    };
                    match shell_wv.eval(js) {
                        Ok(()) => write_loopback_http(&mut socket, "200 OK", "", r#"{"ok":true}"#).await,
                        Err(e) => {
                            let err = json!({"ok": false, "error": e.to_string()}).to_string();
                            write_loopback_http(&mut socket, "500 Internal Server Error", "", &err).await;
                        }
                    }
                    return;
                }

                if is_test_mode() && method.eq_ignore_ascii_case("POST") && path == "/test/fault" {
                    if !constant_time_eq(&req_wake, &st.wake_token) {
                        write_loopback_http(&mut socket, "403 Forbidden", "", r#"{"ok":false,"error":"unauthorized"}"#).await;
                        return;
                    }
                    let body_bytes = &buf[hend..buf.len().min(hend + content_len)];
                    let parsed: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
                    {
                        let mut tf = st.test_faults.lock().await;
                        if let Some(v) = parsed.get("fail_next_ipc").and_then(|v| v.as_bool()) {
                            tf.fail_next_ipc = v;
                        }
                        if let Some(v) = parsed.get("fail_next_remote_hide").and_then(|v| v.as_bool()) {
                            tf.fail_next_remote_hide = v;
                        }
                        if parsed.get("scale_override").is_some() {
                            tf.scale_override = parsed.get("scale_override").and_then(|v| v.as_f64());
                        }
                    }
                    let usable = st.has_usable_workspace(&ah).await;
                    let drawer = *st.drawer_open.lock().await;
                    if parsed.get("relayout").and_then(|v| v.as_bool()).unwrap_or(false) {
                        let _ = layout_webviews_checked(&ah, usable, drawer, None);
                        emit_snapshot(&ah, &st).await;
                    }
                    let diag = collect_full_diagnostics(&ah, &st).await;
                    write_loopback_http(&mut socket, "200 OK", "", &json!({"ok": true, "diagnostics": diag}).to_string()).await;
                    return;
                }

                let expected_origin = st.config.lock().await.server_origin();
                let origin_ok = !expected_origin.is_empty()
                    && origin.trim_end_matches('/').eq_ignore_ascii_case(&expected_origin);

                if method.eq_ignore_ascii_case("OPTIONS") {
                    if !origin_ok {
                        write_loopback_http(&mut socket, "403 Forbidden", "", r#"{"ok":false,"error":"origin_mismatch"}"#).await;
                        return;
                    }
                    write_loopback_http(&mut socket, "204 No Content", &origin, "").await;
                    return;
                }

                if !origin_ok || !constant_time_eq(&req_nonce, &st.auto_bind_nonce) {
                    write_loopback_http(&mut socket, "403 Forbidden", &origin, r#"{"ok":false,"error":"unauthorized"}"#).await;
                    return;
                }

                if method.eq_ignore_ascii_case("POST") && path == "/open-settings" {
                    let before = *st.drawer_open.lock().await;
                    {
                        let mut d = st.drawer_open.lock().await;
                        *d = true;
                        st.drawer_open_flag.store(true, Ordering::SeqCst);
                    }
                    let usable = st.has_usable_workspace(&ah).await;
                    let layout_res = layout_webviews_checked(&ah, usable, true, None);
                    st.record_click(ClickDiagEntry {
                        timestamp: Utc::now().format("%H:%M:%S%.3f").to_string(),
                        source: "loopback_open_settings".to_string(),
                        action: "open_settings".to_string(),
                        before_drawer_open: before,
                        after_drawer_open: true,
                        ok: layout_res.is_ok(),
                        error: layout_res.as_ref().err().cloned().unwrap_or_default(),
                    })
                    .await;
                    emit_snapshot(&ah, &st).await;
                    match layout_res {
                        Ok(_) => write_loopback_http(&mut socket, "200 OK", &origin, r#"{"ok":true}"#).await,
                        Err(err) => {
                            let body = json!({ "ok": false, "error": err }).to_string();
                            write_loopback_http(&mut socket, "500 Internal Server Error", &origin, &body).await;
                        }
                    }
                    return;
                }

                if method.eq_ignore_ascii_case("POST") && path == "/auto-bind" {
                    let body_bytes = &buf[hend..buf.len().min(hend + content_len)];
                    let parsed: Value = match serde_json::from_slice(body_bytes) {
                        Ok(v) => v,
                        Err(_) => {
                            write_loopback_http(&mut socket, "400 Bad Request", &origin, r#"{"ok":false,"error":"invalid_json"}"#).await;
                            return;
                        }
                    };
                    let host_id = parsed
                        .get("hostId")
                        .or_else(|| parsed.get("host_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let host_secret = parsed
                        .get("hostSecret")
                        .or_else(|| parsed.get("host_secret"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let host_salt = parsed
                        .get("hostSecretSalt")
                        .or_else(|| parsed.get("host_secret_salt"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let device_name = parsed
                        .get("deviceName")
                        .or_else(|| parsed.get("device_name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let workspace_dir = parsed
                        .get("workspaceDir")
                        .or_else(|| parsed.get("workspace_dir"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let perm_mode = parsed
                        .get("permissionMode")
                        .or_else(|| parsed.get("permission_mode"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();

                    if host_id.is_empty() || host_secret.is_empty() {
                        write_loopback_http(
                            &mut socket,
                            "400 Bad Request",
                            &origin,
                            r#"{"ok":false,"error":"missing_host_id_or_secret"}"#,
                        )
                        .await;
                        return;
                    }

                    // Write-first transactional commit via unified guard: NEVER overwrite corrupt/unreadable config!
                    let (mut candidate, current_status) = {
                        let c = st.config.lock().await.clone();
                        let s = st.config_report.lock().await.status.clone();
                        (c, s)
                    };
                    let cur_origin = candidate.server_origin();
                    if cur_origin.is_empty() || !cur_origin.eq_ignore_ascii_case(origin.trim_end_matches('/')) {
                        write_loopback_http(&mut socket, "403 Forbidden", &origin, r#"{"ok":false,"error":"origin_mismatch"}"#).await;
                        return;
                    }
                    candidate.host_id = host_id.clone();
                    if let Err(e) = candidate.set_host_secret_plaintext(&host_secret) {
                        let err_json = json!({ "ok": false, "error": e }).to_string();
                        write_loopback_http(&mut socket, "500 Internal Server Error", &origin, &err_json).await;
                        return;
                    }
                    candidate.bound_server_origin = cur_origin;
                    candidate.transport_mode = SUPPORTED_TRANSPORT_HTTP_POLL.to_string();
                    if !host_salt.is_empty() {
                        candidate.host_secret_salt = host_salt;
                    }
                    if !device_name.is_empty() {
                        candidate.device_name = device_name;
                    }
                    if !workspace_dir.is_empty() {
                        candidate.workspace_dir = sanitize_workspace_dir(&workspace_dir);
                    }
                    if !perm_mode.is_empty() {
                        candidate.permission_mode = PermissionMode::from_wire(&perm_mode);
                    }
                    candidate.paused = false;

                    if let Err(e) = persist_config_guarded(
                        &st.config_path,
                        &current_status,
                        &candidate,
                        ConfigWritePolicy::RequireHealthyConfig,
                    ) {
                        let err_json = json!({ "ok": false, "error": e }).to_string();
                        write_loopback_http(&mut socket, "409 Conflict", &origin, &err_json).await;
                        return;
                    }

                    // Commit runtime state strictly AFTER disk persistence succeeded
                    {
                        let mut cfg = st.config.lock().await;
                        *cfg = candidate.clone();
                    }
                    {
                        let mut rep = st.config_report.lock().await;
                        *rep = ConfigLoadReport::ready(&st.config_path);
                    }
                    st.configured_flag.store(candidate.has_server_url(), Ordering::SeqCst);

                    st.reload_notify.notify_waiters();
                    let hb_res = send_heartbeat_once(&candidate).await;
                    let online_now = hb_res.is_ok();
                    {
                        let mut w = st.worker.lock().await;
                        if online_now {
                            w.connected = true;
                            w.last_error.clear();
                            w.push_log("auto_bind", "auto_bind", "ok", "已从网页端自动加密绑定并上线", 0);
                        } else if let Err(ref e) = hb_res {
                            w.connected = false;
                            w.last_error = e.clone();
                            w.push_log("auto_bind", "auto_bind", "error", e, 0);
                        }
                    }
                    emit_snapshot(&ah, &st).await;
                    let ok_json = json!({
                        "ok": true,
                        "online": online_now,
                        "hostId": candidate.host_id,
                        "workspaceDir": candidate.workspace_dir,
                        "error": hb_res.err().unwrap_or_default(),
                    })
                    .to_string();
                    write_loopback_http(&mut socket, "200 OK", &origin, &ok_json).await;
                    return;
                }

                write_loopback_http(&mut socket, "404 Not Found", &origin, r#"{"ok":false,"error":"not_found"}"#).await;
            });
        }
    });
}

async fn ensure_remote_webview(app: &AppHandle, state: &AppState, force_nav: bool) -> Result<(), String> {
    // Serialize remote WebView creation/recreation so boot & save never race!
    let _mount_guard = state.remote_mount_lock.lock().await;

    let (cfg, cfg_status) = {
        let c = state.config.lock().await.clone();
        let r = state.config_report.lock().await.status.clone();
        (c, r)
    };
    let configured = cfg_status == ConfigStatus::Ready && cfg.has_server_url();
    state.configured_flag.store(configured, Ordering::SeqCst);

    if !configured {
        if let Some(existing) = app.get_webview("gemini") {
            let _ = existing.hide();
        }
        *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::Unconfigured;
        *state.remote_error.lock().await = String::new();
        state.remote_ready_flag.store(false, Ordering::SeqCst);
        {
            let mut d = state.drawer_open.lock().await;
            *d = true;
            state.drawer_open_flag.store(true, Ordering::SeqCst);
        }
        let _ = layout_webviews_checked(app, false, true, None);
        return Ok(());
    }

    let url = match Url::parse(&cfg.server_url) {
        Ok(u) => u,
        Err(e) => {
            let msg = format!("服务器地址无效: {e}");
            *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::LoadFailed;
            *state.remote_error.lock().await = msg.clone();
            state.remote_ready_flag.store(false, Ordering::SeqCst);
            *state.drawer_open.lock().await = true;
            state.drawer_open_flag.store(true, Ordering::SeqCst);
            let _ = layout_webviews_checked(app, false, true, None);
            return Err(msg);
        }
    };

    // Group2-#7: Probe server reachability BEFORE declaring workspace usable! Does NOT require host_secret.
    let prev_status = *state.remote_workspace_status.lock().await;
    if prev_status != RemoteWorkspaceStatus::Ready || force_nav {
        *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::Loading;
        *state.remote_error.lock().await = String::new();
        state.remote_ready_flag.store(false, Ordering::SeqCst);
        emit_snapshot(app, state).await;
    }

    if let Err(probe_err) = probe_remote_workspace_reachable(&cfg.server_url).await {
        let msg = format!("远程工作台不可达（{}）：{}", cfg.server_url, probe_err);
        if let Some(existing) = app.get_webview("gemini") {
            let _ = existing.hide();
        }
        *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::LoadFailed;
        *state.remote_error.lock().await = msg.clone();
        state.remote_ready_flag.store(false, Ordering::SeqCst);
        *state.drawer_open.lock().await = true;
        state.drawer_open_flag.store(true, Ordering::SeqCst);
        let _ = layout_webviews_checked(app, false, true, None);
        emit_snapshot(app, state).await;
        return Err(msg);
    }

    let mut prev_origin = state.mounted_origin.lock().await;
    let origin_changed = *prev_origin != cfg.server_url;

    if let Some(existing) = app.get_webview("gemini") {
        if origin_changed {
            let _ = existing.close();
            state.remote_ready_flag.store(false, Ordering::SeqCst);
            *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::Loading;
        } else {
            let already_ready = prev_status == RemoteWorkspaceStatus::Ready && !force_nav;
            if !already_ready {
                *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::Loading;
                state.remote_ready_flag.store(false, Ordering::SeqCst);
                if let Err(e) = existing.navigate(url) {
                    let msg = format!("跳转服务器失败: {e}");
                    *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::LoadFailed;
                    *state.remote_error.lock().await = msg.clone();
                    *state.drawer_open.lock().await = true;
                    state.drawer_open_flag.store(true, Ordering::SeqCst);
                    drop(prev_origin);
                    let _ = layout_webviews_checked(app, false, true, None);
                    emit_snapshot(app, state).await;
                    return Err(msg);
                }
                drop(prev_origin);
                return Ok(());
            }
            *state.remote_error.lock().await = String::new();
            *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::Ready;
            state.remote_ready_flag.store(true, Ordering::SeqCst);
            drop(prev_origin);
            let live_drawer = *state.drawer_open.lock().await;
            let _ = layout_webviews_checked(app, true, live_drawer, None);
            return Ok(());
        }
    }

    let main_win = app
        .get_window("main")
        .ok_or_else(|| "主窗口未就绪".to_string())?;
    let phys = main_win.inner_size().map_err(|e| e.to_string())?;
    let scale = current_effective_scale(app, state);
    let banner_h = *state.error_banner_height.lock().await;
    // Keep remote hidden until on_page_load(Finished) confirms an actual HTTP/HTTPS document loaded!
    let pre_layout = compute_layout_rects(
        phys.width,
        phys.height,
        scale,
        TOPBAR_HEIGHT_PX,
        banner_h,
        false,
        true,
    );

    let bind_port = *state.auto_bind_port.lock().await;
    let init_js = build_auto_bind_init_script(&cfg.server_url, bind_port, &state.auto_bind_nonce);

    let app_for_load = app.clone();
    let expected_url = cfg.server_url.clone();
    let mut builder = WebviewBuilder::new("gemini", WebviewUrl::External(url))
        .initialization_script(&init_js)
        .on_page_load(move |_wv, payload| {
            let loaded_url = payload.url().clone();
            let ev = payload.event();
            let ah = app_for_load.clone();
            let expected = expected_url.clone();
            tauri::async_runtime::spawn(async move {
                let st = ah.state::<AppState>();
                match ev {
                    PageLoadEvent::Started => {
                        let cur = *st.remote_workspace_status.lock().await;
                        if cur != RemoteWorkspaceStatus::Ready {
                            *st.remote_workspace_status.lock().await = RemoteWorkspaceStatus::Loading;
                        }
                    }
                    PageLoadEvent::Finished => {
                        if is_valid_loaded_workspace_url(&loaded_url) {
                            *st.remote_workspace_status.lock().await = RemoteWorkspaceStatus::Ready;
                            *st.remote_error.lock().await = String::new();
                            st.remote_ready_flag.store(true, Ordering::SeqCst);
                            let live_drawer = *st.drawer_open.lock().await;
                            let _ = layout_webviews_checked(&ah, true, live_drawer, None);
                        } else {
                            let msg = format!(
                                "远程工作台页面加载失败（{}，当前加载地址：{}）",
                                expected, loaded_url
                            );
                            *st.remote_workspace_status.lock().await = RemoteWorkspaceStatus::LoadFailed;
                            *st.remote_error.lock().await = msg;
                            st.remote_ready_flag.store(false, Ordering::SeqCst);
                            *st.drawer_open.lock().await = true;
                            st.drawer_open_flag.store(true, Ordering::SeqCst);
                            let _ = layout_webviews_checked(&ah, false, true, None);
                        }
                        emit_snapshot(&ah, &st).await;
                    }
                }
            });
        });
    if let Ok(data_dir) = std::env::var(WEBVIEW_DATA_DIR_ENV_VAR) {
        let trimmed = data_dir.trim();
        if !trimmed.is_empty() {
            builder = builder.data_directory(PathBuf::from(trimmed).join("remote"));
        }
    }

    match main_win.add_child(
        builder,
        PhysicalPosition::new(pre_layout.remote.x, pre_layout.remote.y),
        PhysicalSize::new(pre_layout.remote.w, pre_layout.remote.h),
    ) {
        Ok(child) => {
            // Group2-#7: Distinguish WindowCreated from Ready! Keep hidden until PageLoadEvent::Finished proves HTTP load!
            let _ = child.hide();
            *prev_origin = cfg.server_url.clone();
            *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::WindowCreated;
            *state.remote_error.lock().await = String::new();
            state.remote_ready_flag.store(false, Ordering::SeqCst);
            drop(prev_origin);
            let _ = layout_webviews_checked(app, false, true, None);
            emit_snapshot(app, state).await;
            Ok(())
        }
        Err(e) => {
            let msg = format!("创建远程工作台 WebView 失败: {e}");
            *state.remote_workspace_status.lock().await = RemoteWorkspaceStatus::LoadFailed;
            *state.remote_error.lock().await = msg.clone();
            state.remote_ready_flag.store(false, Ordering::SeqCst);
            *state.drawer_open.lock().await = true;
            state.drawer_open_flag.store(true, Ordering::SeqCst);
            drop(prev_origin);
            let _ = layout_webviews_checked(app, false, true, None);
            emit_snapshot(app, state).await;
            Err(msg)
        }
    }
}

async fn consume_ipc_fault(state: &AppState) -> Result<(), String> {
    if !is_test_mode() {
        return Ok(());
    }
    let mut tf = state.test_faults.lock().await;
    if tf.fail_next_ipc {
        tf.fail_next_ipc = false;
        return Err("模拟 IPC 调用失败 (simulated_ipc_failure)".to_string());
    }
    Ok(())
}

#[tauri::command]
async fn get_desktop_state(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopAppSnapshot, String> {
    consume_ipc_fault(&state).await?;
    Ok(state.snapshot(&app).await)
}

#[tauri::command]
async fn set_drawer_open(
    app: AppHandle,
    state: State<'_, AppState>,
    open: bool,
    source: Option<String>,
) -> Result<DesktopAppSnapshot, String> {
    let src = source.unwrap_or_else(|| "ui".to_string());
    let before = *state.drawer_open.lock().await;

    if let Err(err) = consume_ipc_fault(&state).await {
        state
            .record_click(ClickDiagEntry {
                timestamp: Utc::now().format("%H:%M:%S%.3f").to_string(),
                source: src,
                action: if open { "open_settings" } else { "close_settings" }.to_string(),
                before_drawer_open: before,
                after_drawer_open: before,
                ok: false,
                error: err.clone(),
            })
            .await;
        return Err(err);
    }

    let usable = state.has_usable_workspace(&app).await;

    // Hard guard: NEVER allow closing the sole configuration page when no usable workspace exists!
    if !open && !usable {
        {
            let mut d = state.drawer_open.lock().await;
            *d = true;
            state.drawer_open_flag.store(true, Ordering::SeqCst);
        }
        let _ = layout_webviews_checked(&app, false, true, None);
        let err = "当前没有可用的远程工作台，无法关闭唯一的配置页面；请先保存有效的服务器地址。".to_string();
        state
            .record_click(ClickDiagEntry {
                timestamp: Utc::now().format("%H:%M:%S%.3f").to_string(),
                source: src,
                action: "close_settings_blocked".to_string(),
                before_drawer_open: before,
                after_drawer_open: true,
                ok: false,
                error: err.clone(),
            })
            .await;
        emit_snapshot(&app, &state).await;
        return Err(err);
    }

    {
        let mut d = state.drawer_open.lock().await;
        *d = open;
        state.drawer_open_flag.store(open, Ordering::SeqCst);
    }

    let layout_res = layout_webviews_checked(&app, usable, open, None);
    state
        .record_click(ClickDiagEntry {
            timestamp: Utc::now().format("%H:%M:%S%.3f").to_string(),
            source: src,
            action: if open { "open_settings" } else { "close_settings" }.to_string(),
            before_drawer_open: before,
            after_drawer_open: open,
            ok: layout_res.is_ok(),
            error: layout_res.as_ref().err().cloned().unwrap_or_default(),
        })
        .await;

    emit_snapshot(&app, &state).await;
    let snap = state.snapshot(&app).await;

    if let Err(err) = layout_res {
        return Err(err);
    }
    Ok(snap)
}

#[tauri::command]
async fn set_error_banner_height(
    app: AppHandle,
    state: State<'_, AppState>,
    height_px: f64,
) -> Result<(), String> {
    let clamped = if height_px.is_finite() {
        height_px.clamp(0.0, 160.0)
    } else {
        0.0
    };
    {
        let mut guard = state.error_banner_height.lock().await;
        if (*guard - clamped).abs() < 0.5 {
            return Ok(());
        }
        *guard = clamped;
    }
    let usable = state.has_usable_workspace(&app).await;
    let drawer = *state.drawer_open.lock().await;
    let _ = layout_webviews_checked(&app, usable, drawer, None);
    Ok(())
}

#[tauri::command]
async fn save_desktop_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: SaveSettingsPayload,
) -> Result<SaveSettingsResult, String> {
    consume_ipc_fault(&state).await?;

    let (current_cfg, current_status) = {
        let c = state.config.lock().await.clone();
        let r = state.config_report.lock().await.status.clone();
        (c, r)
    };

    // 1. Validate & prepare candidate config purely without mutating runtime state!
    let prepared = match prepare_candidate_config(&current_cfg, &payload) {
        Ok(p) => p,
        Err(err) => {
            let snap = state.snapshot(&app).await;
            return Ok(SaveSettingsResult {
                local_ok: false,
                local_message: format!("配置校验未通过：{err}"),
                origin_switched: false,
                credentials_cleared: false,
                transport_coerced: false,
                backup_path: None,
                remote_attempted: false,
                remote_ok: false,
                remote_message: "配置未保存，已跳过远端同步".to_string(),
                snapshot: snap,
            });
        }
    };

    // 2-3. Unified write-first transactional commit (automatically backs up Corrupt file first; refuses Unreadable)!
    let backup_path = match persist_config_guarded(
        &state.config_path,
        &current_status,
        &prepared.candidate,
        ConfigWritePolicy::AllowCorruptBackupRecovery,
    ) {
        Ok(bp) => bp.map(|p| p.to_string_lossy().to_string()),
        Err(write_err) => {
            let snap = state.snapshot(&app).await;
            return Ok(SaveSettingsResult {
                local_ok: false,
                local_message: format!("本地配置文件写入失败（当前运行状态未改动）：{write_err}"),
                origin_switched: prepared.origin_switched,
                credentials_cleared: prepared.credentials_cleared,
                transport_coerced: prepared.transport_coerced,
                backup_path: None,
                remote_attempted: false,
                remote_ok: false,
                remote_message: "本地保存失败，已跳过远端同步".to_string(),
                snapshot: snap,
            });
        }
    };

    // 4. Disk write succeeded! NOW commit candidate into runtime state!
    {
        let mut cfg = state.config.lock().await;
        *cfg = prepared.candidate.clone();
    }
    {
        let mut rep = state.config_report.lock().await;
        *rep = ConfigLoadReport::ready(&state.config_path);
    }
    state
        .configured_flag
        .store(prepared.candidate.has_server_url(), Ordering::SeqCst);

    if prepared.origin_switched || prepared.credentials_cleared {
        let mut w = state.worker.lock().await;
        w.connected = false;
        w.last_error.clear();
        w.cache = executor::CallIdempotencyCache::new(executor::IDEMPOTENCY_CACHE_CAPACITY);
    }

    // Wake long-poll worker immediately so new config takes effect cleanly
    state.reload_notify.notify_waiters();

    // Ensure/recreate remote WebView for the committed server URL
    let webview_res = ensure_remote_webview(&app, &state, prepared.origin_switched).await;

    // 5. Build distinct local save message
    let mut local_parts = vec!["本地配置已通过 Windows DPAPI 安全写入磁盘".to_string()];
    if prepared.origin_switched && prepared.credentials_cleared {
        local_parts.push("服务器来源已切换，旧服务器主机凭据已自动清空".to_string());
    } else if prepared.origin_switched {
        local_parts.push("服务器来源已切换并绑定新服务器凭据".to_string());
    } else if prepared.credentials_cleared {
        local_parts.push("旧主机凭据已清空".to_string());
    }
    if prepared.transport_coerced {
        local_parts.push("传输通道已规范为 HTTP 长轮询（当前版本仅支持 http_poll）".to_string());
    }
    if let Some(ref bp) = backup_path {
        local_parts.push(format!("原损坏配置已备份至 {bp}"));
    }
    if let Err(ref wv_err) = webview_res {
        local_parts.push(format!("工作台初始化告警：{wv_err}"));
    }
    let local_message = local_parts.join("；");

    // 6. Separately run remote sync + heartbeat ONLY when credentials match the committed server origin!
    let (remote_attempted, remote_ok, remote_message) =
        if prepared.candidate.credentials_match_server() {
            let sync_res = sync_config_to_server(&prepared.candidate).await;
            let hb_res = send_heartbeat_once(&prepared.candidate).await;
            match (sync_res, hb_res) {
                (Ok(()), Ok(_)) => {
                    {
                        let mut w = state.worker.lock().await;
                        w.connected = true;
                        w.last_error.clear();
                        w.push_log("save_sync", "sync_config", "ok", "保存配置并同步远端成功", 0);
                    }
                    (
                        true,
                        true,
                        "远端同步成功：已将设备与工作目录同步至 Master 并通过心跳探测".to_string(),
                    )
                }
                (Err(sync_err), Ok(_)) => {
                    {
                        let mut w = state.worker.lock().await;
                        w.connected = true;
                        w.last_error = sync_err.clone();
                        w.push_log("save_sync", "sync_config", "error", &sync_err, 0);
                    }
                    (
                        true,
                        false,
                        format!("远端心跳连通，但配置同步失败：{sync_err}（本地配置已安全保存）"),
                    )
                }
                (sync_r, Err(hb_err)) => {
                    let detail = match sync_r {
                        Err(se) => format!("{se}；{hb_err}"),
                        Ok(()) => hb_err,
                    };
                    {
                        let mut w = state.worker.lock().await;
                        w.connected = false;
                        w.last_error = detail.clone();
                        w.push_log("save_sync", "heartbeat", "error", &detail, 0);
                    }
                    (
                        true,
                        false,
                        format!("远端同步/心跳失败：{detail}（本地配置已安全保存，网络恢复后将自动重连）"),
                    )
                }
            }
        } else if prepared.origin_switched {
            (
                false,
                false,
                "已切换服务器并清空旧凭据，跳过远端同步；请进入新服务器「令牌管理」绑定本机或粘贴新服务器绑定 JSON".to_string(),
            )
        } else {
            (
                false,
                false,
                "尚未绑定当前服务器的主机凭据，已跳过远端同步（进入工作台「令牌管理」绑定本机后将自动上线）".to_string(),
            )
        };

    emit_snapshot(&app, &state).await;
    let snap = state.snapshot(&app).await;
    Ok(SaveSettingsResult {
        local_ok: true,
        local_message,
        origin_switched: prepared.origin_switched,
        credentials_cleared: prepared.credentials_cleared,
        transport_coerced: prepared.transport_coerced,
        backup_path,
        remote_attempted,
        remote_ok,
        remote_message,
        snapshot: snap,
    })
}

#[tauri::command]
async fn reload_desktop_config(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopAppSnapshot, String> {
    consume_ipc_fault(&state).await?;
    let (loaded_cfg, loaded_rep) = load_config_detailed(&state.config_path);
    let ready_with_url = loaded_rep.status == ConfigStatus::Ready && loaded_cfg.has_server_url();
    {
        let mut cfg = state.config.lock().await;
        *cfg = loaded_cfg;
    }
    {
        let mut rep = state.config_report.lock().await;
        *rep = loaded_rep;
    }
    state.configured_flag.store(ready_with_url, Ordering::SeqCst);
    if !ready_with_url {
        *state.drawer_open.lock().await = true;
        state.drawer_open_flag.store(true, Ordering::SeqCst);
    }
    state.reload_notify.notify_waiters();
    let _ = ensure_remote_webview(&app, &state, true).await;
    emit_snapshot(&app, &state).await;
    Ok(state.snapshot(&app).await)
}

#[tauri::command]
async fn backup_and_reset_config(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BackupResetResult, String> {
    consume_ipc_fault(&state).await?;

    let current_status = state.config_report.lock().await.status.clone();
    let fresh = DesktopConfig::default();
    let backup_path = persist_config_guarded(
        &state.config_path,
        &current_status,
        &fresh,
        ConfigWritePolicy::AllowCorruptBackupRecovery,
    )?
    .map(|p| p.to_string_lossy().to_string());

    {
        let mut cfg = state.config.lock().await;
        *cfg = fresh;
    }
    {
        let mut rep = state.config_report.lock().await;
        *rep = ConfigLoadReport {
            status: ConfigStatus::FirstRun,
            config_path: state.config_path.to_string_lossy().to_string(),
            error: String::new(),
            preserved_corrupt_path: backup_path.clone(),
            secret_unreadable: false,
            transport_coerced: false,
        };
    }
    state.configured_flag.store(false, Ordering::SeqCst);
    state.remote_ready_flag.store(false, Ordering::SeqCst);
    *state.drawer_open.lock().await = true;
    state.drawer_open_flag.store(true, Ordering::SeqCst);
    {
        let mut w = state.worker.lock().await;
        w.connected = false;
        w.last_error.clear();
    }
    state.reload_notify.notify_waiters();
    let _ = ensure_remote_webview(&app, &state, false).await;
    emit_snapshot(&app, &state).await;
    let snap = state.snapshot(&app).await;
    let msg = match &backup_path {
        Some(bp) => format!("已将损坏配置完整备份至 {bp}，并初始化了新的默认配置"),
        None => "已初始化新的默认配置".to_string(),
    };
    Ok(BackupResetResult {
        ok: true,
        backup_path,
        message: msg,
        snapshot: snap,
    })
}

#[tauri::command]
async fn open_config_dir(state: State<'_, AppState>) -> Result<String, String> {
    let dir = state
        .config_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let _ = std::fs::create_dir_all(&dir);
    let target = dir.to_string_lossy().to_string();
    executor::open_app_target(&target)?;
    Ok(target)
}

#[tauri::command]
async fn pick_workspace_dir(app: AppHandle) -> Result<Option<String>, String> {
    let picked = tokio::task::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
        .await
        .map_err(|e| format!("打开目录选择框失败: {e}"))?;
    Ok(picked
        .and_then(|fp| fp.into_path().ok())
        .map(|p| p.to_string_lossy().to_string()))
}

async fn execute_pause_toggle_guarded(
    app: &AppHandle,
    state: &AppState,
    paused: bool,
) -> Result<DesktopAppSnapshot, String> {
    let (mut candidate, current_status) = {
        let c = state.config.lock().await.clone();
        let s = state.config_report.lock().await.status.clone();
        (c, s)
    };
    let should_sync_remote = candidate.credentials_match_server();
    candidate.paused = paused;
    candidate.pause_source = if paused {
        "local".to_string()
    } else {
        String::new()
    };
    candidate.pause_sync_pending = should_sync_remote;

    persist_config_guarded(
        &state.config_path,
        &current_status,
        &candidate,
        ConfigWritePolicy::RequireHealthyConfig,
    )?;
    {
        let mut cfg = state.config.lock().await;
        cfg.paused = candidate.paused;
        cfg.pause_source = candidate.pause_source.clone();
        cfg.pause_sync_pending = candidate.pause_sync_pending;
    }

    if should_sync_remote {
        match sync_pause_to_server(&candidate, paused).await {
            Ok(()) => {
                // Re-read the latest in-memory config so concurrent save_desktop_settings edits
                // (workspace_dir, device_name, server_url, etc.) are never clobbered by a stale clone.
                let fresh_synced = {
                    let mut cfg = state.config.lock().await;
                    if cfg.paused == paused {
                        cfg.pause_sync_pending = false;
                        Some(cfg.clone())
                    } else {
                        None
                    }
                };
                if let Some(synced) = fresh_synced {
                    let latest_status = state.config_report.lock().await.status.clone();
                    let _ = persist_config_guarded(
                        &state.config_path,
                        &latest_status,
                        &synced,
                        ConfigWritePolicy::RequireHealthyConfig,
                    );
                }
                state.pause_sync_error.lock().await.clear();
                state.worker.lock().await.push_log(
                    "pause_toggle",
                    if paused { "pause" } else { "resume" },
                    "ok",
                    if paused {
                        "已本地暂停并同步至服务器"
                    } else {
                        "已恢复接入并同步至服务器"
                    },
                    0,
                );
            }
            Err(sync_err) => {
                // Group2-#8: NEVER swallow pause sync error! Keep pause_sync_pending=true and surface visibly!
                *state.pause_sync_error.lock().await = sync_err.clone();
                state.worker.lock().await.push_log(
                    "pause_toggle",
                    if paused { "pause" } else { "resume" },
                    "error",
                    &format!("本地状态已保存，但远端同步失败（将阻止旧轮询覆盖）：{sync_err}"),
                    0,
                );
            }
        }
    } else {
        state.pause_sync_error.lock().await.clear();
    }

    state.reload_notify.notify_waiters();
    emit_snapshot(app, state).await;
    Ok(state.snapshot(app).await)
}

#[tauri::command]
async fn retry_pause_sync(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopAppSnapshot, String> {
    consume_ipc_fault(&state).await?;
    let paused = state.config.lock().await.paused;
    execute_pause_toggle_guarded(&app, &state, paused).await
}

#[tauri::command]
async fn retry_remote_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopAppSnapshot, String> {
    consume_ipc_fault(&state).await?;
    let _ = ensure_remote_webview(&app, &state, true).await;
    emit_snapshot(&app, &state).await;
    Ok(state.snapshot(&app).await)
}

#[tauri::command]
async fn toggle_bridge_pause(
    app: AppHandle,
    state: State<'_, AppState>,
    paused: bool,
) -> Result<DesktopAppSnapshot, String> {
    consume_ipc_fault(&state).await?;
    execute_pause_toggle_guarded(&app, &state, paused).await
}

#[tauri::command]
async fn test_bridge_heartbeat(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    consume_ipc_fault(&state).await?;
    let cfg = state.config.lock().await.clone();
    match send_heartbeat_once(&cfg).await {
        Ok(_) => {
            {
                let mut w = state.worker.lock().await;
                w.connected = true;
                w.last_error.clear();
                w.push_log("heartbeat", "heartbeat", "ok", "手动心跳探测成功", 0);
            }
            emit_snapshot(&app, &state).await;
            Ok("连接成功：Master 已收到本机在线心跳".to_string())
        }
        Err(err) => {
            {
                let mut w = state.worker.lock().await;
                w.connected = false;
                w.last_error = err.clone();
                w.push_log("heartbeat", "heartbeat", "error", &err, 0);
            }
            emit_snapshot(&app, &state).await;
            Err(err)
        }
    }
}

#[tauri::command]
async fn navigate_remote_path(
    app: AppHandle,
    state: State<'_, AppState>,
    hash_path: String,
) -> Result<DesktopAppSnapshot, String> {
    consume_ipc_fault(&state).await?;
    if !state.has_usable_workspace(&app).await {
        return Err("当前尚无可用的远程工作台，请先保存有效的服务器地址".to_string());
    }
    let base = state.config.lock().await.server_origin();
    if base.is_empty() {
        return Err("请先设置有效的服务器地址".to_string());
    }
    let full = format!("{}/{}", base.trim_end_matches('/'), hash_path.trim_start_matches('/'));
    let parsed = Url::parse(&full).map_err(|e| format!("目标路径无效: {e}"))?;
    {
        let mut d = state.drawer_open.lock().await;
        *d = false;
        state.drawer_open_flag.store(false, Ordering::SeqCst);
    }
    ensure_remote_webview(&app, &state, false).await?;
    if let Some(gem) = app.get_webview("gemini") {
        let _ = gem.navigate(parsed);
    }
    layout_webviews_checked(&app, true, false, None)?;
    emit_snapshot(&app, &state).await;
    Ok(state.snapshot(&app).await)
}

#[tauri::command]
async fn record_ui_diagnostics(
    state: State<'_, AppState>,
    ui_state: Value,
) -> Result<(), String> {
    *state.ui_diagnostics.lock().await = ui_state;
    Ok(())
}

#[tauri::command]
async fn get_diagnostics(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    Ok(collect_full_diagnostics(&app, &state).await)
}

fn instance_lock_info_path(config_path: &Path) -> PathBuf {
    config_path
        .parent()
        .map(|p| p.join(".instance.json"))
        .unwrap_or_else(|| PathBuf::from(".instance.json"))
}

fn single_instance_mutex_name(config_path: &Path) -> String {
    if !has_custom_config_dir() {
        return "Local\\GeminiDesktopSingleInstanceMutex_v1".to_string();
    }
    let mut hasher = Sha256::new();
    hasher.update(config_path.to_string_lossy().to_ascii_lowercase().as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("Local\\GeminiDesktopSingleInstanceMutex_{}", &digest[..12])
}

fn bring_main_window_to_front(app: &AppHandle) {
    let st = app.state::<AppState>();
    let usable = st.has_usable_workspace_fast();
    let drawer = if usable {
        st.drawer_open_flag.load(Ordering::SeqCst)
    } else {
        true
    };
    if let Some(win) = app.get_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        // Brief topmost toggle guarantees surfacing above Explorer / Browser when restored from tray or 2nd launch
        let _ = win.set_always_on_top(true);
        let _ = win.set_focus();
        let _ = win.set_always_on_top(false);
    }
    let _ = layout_webviews_checked(app, usable, drawer, None);
}

#[cfg(windows)]
fn enable_per_monitor_v2_dpi_awareness() {
    // MinGW ld.exe can drop Tauri's embedded XML manifest during .rsrc merge; explicitly invoking
    // SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2 = -4) guarantees crisp 1:1 HiDPI scaling
    // at 100% / 125% / 150% / 200% so WebView2 NEVER overflows or clips topbar buttons!
    #[link(name = "user32")]
    extern "system" {
        fn SetProcessDpiAwarenessContext(value: isize) -> i32;
        fn SetProcessDPIAware() -> i32;
    }
    unsafe {
        if SetProcessDpiAwarenessContext(-4) == 0 {
            SetProcessDPIAware();
        }
    }
}

#[cfg(windows)]
fn try_wake_running_instance(config_path: &Path) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    #[link(name = "user32")]
    extern "system" {
        fn AllowSetForegroundWindow(dw_process_id: u32) -> i32;
    }

    let info_path = instance_lock_info_path(config_path);
    let Ok(raw) = std::fs::read_to_string(&info_path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let pid = val.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let port = val.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
    let wake_token = val.get("wake_token").and_then(|v| v.as_str()).unwrap_or("");
    if port == 0 || wake_token.is_empty() {
        return false;
    }
    if pid > 0 {
        unsafe {
            AllowSetForegroundWindow(pid);
        }
    }
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(600)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let req = format!(
        "POST /show-window HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Desktop-Wake-Token: {wake_token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp_buf = [0u8; 128];
    if let Ok(n) = stream.read(&mut resp_buf) {
        let head = String::from_utf8_lossy(&resp_buf[..n]);
        return head.contains("200 OK");
    }
    false
}

#[cfg(windows)]
fn acquire_single_instance_guard(config_path: &Path) -> Option<isize> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    const SW_SHOW: i32 = 5;
    const SW_RESTORE: i32 = 9;
    const HWND_TOPMOST: isize = -1;
    const HWND_NOTOPMOST: isize = -2;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_SHOWWINDOW: u32 = 0x0040;
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(attrs: *mut std::ffi::c_void, initial_owner: i32, name: *const u16) -> isize;
        fn GetLastError() -> u32;
        fn CloseHandle(h: isize) -> i32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(class_name: *const u16, window_name: *const u16) -> isize;
        fn ShowWindow(hwnd: isize, cmd_show: i32) -> i32;
        fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        fn SetForegroundWindow(hwnd: isize) -> i32;
    }
    let mutex_str = single_instance_mutex_name(config_path);
    let mutex_name: Vec<u16> = OsStr::new(&mutex_str)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe { CreateMutexW(std::ptr::null_mut(), 0, mutex_name.as_ptr()) };
    if handle != 0 && unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        if try_wake_running_instance(config_path) {
            unsafe { CloseHandle(handle) };
            return None;
        }
        // Only fall back to FindWindowW when using the default profile (avoid waking unrelated test instances)
        if !has_custom_config_dir() {
            let title: Vec<u16> = OsStr::new("GTG")
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let hwnd = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
            if hwnd != 0 {
                unsafe {
                    ShowWindow(hwnd, SW_SHOW);
                    ShowWindow(hwnd, SW_RESTORE);
                    SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                    SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                    SetForegroundWindow(hwnd);
                    CloseHandle(handle);
                }
                return None;
            }
        }
        // If NO live window & NO responsive loopback server exists, do NOT silently exit!
    }
    Some(handle)
}

pub fn run() {
    #[cfg(windows)]
    enable_per_monitor_v2_dpi_awareness();

    let config_path = default_config_path();

    #[cfg(windows)]
    let _single_instance_handle = match acquire_single_instance_guard(&config_path) {
        Some(h) => h,
        None => return,
    };

    let (initial_cfg, initial_report) = load_config_detailed(&config_path);
    let initially_configured =
        initial_report.status == ConfigStatus::Ready && initial_cfg.has_server_url();

    let bind_nonce = Uuid::new_v4().simple().to_string();
    let wake_token = Uuid::new_v4().simple().to_string();
    let configured_flag = Arc::new(AtomicBool::new(initially_configured));
    let remote_ready_flag = Arc::new(AtomicBool::new(false));
    let drawer_open_flag = Arc::new(AtomicBool::new(!initially_configured));

    let state = AppState {
        config: Arc::new(Mutex::new(initial_cfg)),
        config_report: Arc::new(Mutex::new(initial_report)),
        worker: Arc::new(Mutex::new(BridgeWorkerState::default())),
        reload_notify: Arc::new(Notify::new()),
        config_path,
        drawer_open: Arc::new(Mutex::new(!initially_configured)),
        configured_flag: Arc::clone(&configured_flag),
        remote_ready_flag: Arc::clone(&remote_ready_flag),
        drawer_open_flag: Arc::clone(&drawer_open_flag),
        remote_workspace_status: Arc::new(Mutex::new(if initially_configured {
            RemoteWorkspaceStatus::Loading
        } else {
            RemoteWorkspaceStatus::Unconfigured
        })),
        mounted_origin: Arc::new(Mutex::new(String::new())),
        remote_mount_lock: Arc::new(Mutex::new(())),
        remote_error: Arc::new(Mutex::new(String::new())),
        native_error: Arc::new(Mutex::new(String::new())),
        pause_sync_error: Arc::new(Mutex::new(String::new())),
        error_banner_height: Arc::new(Mutex::new(0.0)),
        last_layout: Arc::new(Mutex::new(None)),
        ui_diagnostics: Arc::new(Mutex::new(json!({}))),
        click_history: Arc::new(Mutex::new(VecDeque::new())),
        auto_bind_port: Arc::new(Mutex::new(0)),
        auto_bind_nonce: bind_nonce,
        wake_token,
        test_faults: Arc::new(Mutex::new(TestFaultState::default())),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            get_desktop_state,
            set_drawer_open,
            set_error_banner_height,
            save_desktop_settings,
            reload_desktop_config,
            backup_and_reset_config,
            open_config_dir,
            toggle_bridge_pause,
            retry_pause_sync,
            retry_remote_workspace,
            test_bridge_heartbeat,
            navigate_remote_path,
            pick_workspace_dir,
            record_ui_diagnostics,
            get_diagnostics,
        ])
        .setup(move |app| {
            let main_win = tauri::window::WindowBuilder::new(app, "main")
                .title("GTG")
                .inner_size(1280.0, 840.0)
                .min_inner_size(860.0, 560.0)
                .center()
                .visible(true)
                .build()?;

            let phys = main_win.inner_size()?;

            let mut shell_builder = WebviewBuilder::new("shell", WebviewUrl::App("index.html".into()));
            if let Ok(data_dir) = std::env::var(WEBVIEW_DATA_DIR_ENV_VAR) {
                let trimmed = data_dir.trim();
                if !trimmed.is_empty() {
                    shell_builder = shell_builder.data_directory(PathBuf::from(trimmed).join("shell"));
                }
            }
            main_win.add_child(
                shell_builder,
                PhysicalPosition::new(0, 0),
                PhysicalSize::new(phys.width.max(360), phys.height.max(260)),
            )?;

            // Bind ephemeral loopback auto-bind & single-instance wake server BEFORE mounting remote WebView
            if let Ok(std_listener) = std::net::TcpListener::bind("127.0.0.1:0") {
                if let Ok(addr) = std_listener.local_addr() {
                    let _ = std_listener.set_nonblocking(true);
                    let port = addr.port();
                    let st_port = app.state::<AppState>();
                    if let Ok(mut guard) = st_port.auto_bind_port.try_lock() {
                        *guard = port;
                    }
                    let lock_path = instance_lock_info_path(&st_port.config_path);
                    if let Some(parent) = lock_path.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let info_json = json!({
                        "pid": std::process::id(),
                        "port": port,
                        "wake_token": st_port.wake_token,
                    })
                    .to_string();
                    let _ = std::fs::write(&lock_path, info_json.as_bytes());
                    spawn_auto_bind_loopback_server(app.handle().clone(), std_listener);
                }
            }

            // Build System Tray with Show / Open Settings / Pause / Resume / Quit
            let open_item = MenuItem::with_id(app, "tray_open", "打开 Gemini 主界面", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "tray_settings", "打开本机桥接设置", true, None::<&str>)?;
            let pause_item = MenuItem::with_id(app, "tray_pause", "一键暂停本地桥接", true, None::<&str>)?;
            let resume_item = MenuItem::with_id(app, "tray_resume", "恢复本地桥接接入", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "tray_quit", "完全退出", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[&open_item, &settings_item, &pause_item, &resume_item, &sep, &quit_item],
            )?;

            let mut tray_builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
                .menu(&tray_menu)
                .tooltip("GTG · 本地桥接守护运行中")
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "tray_open" => {
                        bring_main_window_to_front(app_handle);
                    }
                    "tray_settings" => {
                        let ah = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<AppState>();
                            {
                                let mut d = st.drawer_open.lock().await;
                                *d = true;
                                st.drawer_open_flag.store(true, Ordering::SeqCst);
                            }
                            bring_main_window_to_front(&ah);
                            emit_snapshot(&ah, &st).await;
                        });
                    }
                    "tray_pause" => {
                        let ah = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<AppState>();
                            if let Err(err) = execute_pause_toggle_guarded(&ah, &st, true).await {
                                *st.native_error.lock().await = err.clone();
                                st.worker.lock().await.push_log("tray_pause", "pause", "error", &err, 0);
                                emit_snapshot(&ah, &st).await;
                            }
                        });
                    }
                    "tray_resume" => {
                        let ah = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = ah.state::<AppState>();
                            if let Err(err) = execute_pause_toggle_guarded(&ah, &st, false).await {
                                *st.native_error.lock().await = err.clone();
                                st.worker.lock().await.push_log("tray_resume", "resume", "error", &err, 0);
                                emit_snapshot(&ah, &st).await;
                            }
                        });
                    }
                    "tray_quit" => {
                        let st = app_handle.state::<AppState>();
                        let _ = std::fs::remove_file(instance_lock_info_path(&st.config_path));
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        bring_main_window_to_front(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _tray = tray_builder.build(app)?;

            // Synchronously maintain non-overlapping dual-webview layout on Resize / DPI scale change & hide to tray on close
            let handle_for_win = app.handle().clone();
            let cfg_flag_win = Arc::clone(&configured_flag);
            let rem_flag_win = Arc::clone(&remote_ready_flag);
            let drw_flag_win = Arc::clone(&drawer_open_flag);
            main_win.on_window_event(move |event| match event {
                WindowEvent::Resized(_) => {
                    let usable = cfg_flag_win.load(Ordering::SeqCst) && rem_flag_win.load(Ordering::SeqCst);
                    let drawer = drw_flag_win.load(Ordering::SeqCst);
                    let _ = layout_webviews_checked(&handle_for_win, usable, drawer, None);
                }
                WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                    let usable = cfg_flag_win.load(Ordering::SeqCst) && rem_flag_win.load(Ordering::SeqCst);
                    let drawer = drw_flag_win.load(Ordering::SeqCst);
                    let _ = layout_webviews_checked(&handle_for_win, usable, drawer, Some(*scale_factor));
                }
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    if let Some(w) = handle_for_win.get_window("main") {
                        let _ = w.hide();
                    }
                }
                _ => {}
            });

            // Mount remote webview if config is Ready and has a valid server URL
            let ah_boot = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let st = ah_boot.state::<AppState>();
                let _ = ensure_remote_webview(&ah_boot, &st, false).await;
                emit_snapshot(&ah_boot, &st).await;
            });

            // Launch persistent Rust HTTP Long-Polling + Heartbeat background daemon
            let st_ref = app.state::<AppState>();
            let ah_notify = app.handle().clone();
            let notify_cb: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                let ah = ah_notify.clone();
                tauri::async_runtime::spawn(async move {
                    let st = ah.state::<AppState>();
                    emit_snapshot(&ah, &st).await;
                });
            });
            let cfg_path_worker = st_ref.config_path.clone();
            let rep_arc_worker = Arc::clone(&st_ref.config_report);
            let persist_cb: Arc<dyn Fn(&DesktopConfig) -> Result<(), String> + Send + Sync> =
                Arc::new(move |cfg_to_save: &DesktopConfig| {
                    let st_status = rep_arc_worker
                        .try_lock()
                        .map(|r| r.status.clone())
                        .unwrap_or(ConfigStatus::Ready);
                    persist_config_guarded(
                        &cfg_path_worker,
                        &st_status,
                        cfg_to_save,
                        ConfigWritePolicy::RequireHealthyConfig,
                    )
                    .map(|_| ())
                });
            spawn_bridge_worker(
                Arc::clone(&st_ref.config),
                Arc::clone(&st_ref.worker),
                Arc::clone(&st_ref.pause_sync_error),
                Arc::clone(&st_ref.reload_notify),
                notify_cb,
                persist_cb,
            );

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running GTG client");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_rects_are_strictly_non_overlapping_at_100_and_150_dpi() {
        // 100% DPI (1280x840), workspace visible, no error banner
        let l100 = compute_layout_rects(1280, 840, 1.0, 44.0, 0.0, true, false);
        assert!(l100.remote_visible);
        assert_eq!(l100.top_offset_phys, 44);
        assert_eq!(l100.shell, LayoutRectPhys { x: 0, y: 0, w: 1280, h: 44 });
        assert_eq!(l100.remote, LayoutRectPhys { x: 0, y: 44, w: 1280, h: 796 });

        // 150% DPI (1920x1260), workspace visible, with 40px error banner outside drawer
        let l150_err = compute_layout_rects(1920, 1260, 1.5, 44.0, 40.0, true, false);
        assert!(l150_err.remote_visible);
        assert_eq!(l150_err.top_offset_phys, 126); // (44 + 40) * 1.5 = 126
        assert_eq!(l150_err.shell, LayoutRectPhys { x: 0, y: 0, w: 1920, h: 126 });
        assert_eq!(l150_err.remote, LayoutRectPhys { x: 0, y: 126, w: 1920, h: 1134 });

        // Drawer open at 150% DPI => remote hidden, shell fills full window
        let l150_open = compute_layout_rects(1920, 1260, 1.5, 44.0, 0.0, true, true);
        assert!(!l150_open.remote_visible);
        assert_eq!(l150_open.shell, LayoutRectPhys { x: 0, y: 0, w: 1920, h: 1260 });

        // No usable workspace => forces drawer open even if caller asked drawer_open=false!
        let no_ws = compute_layout_rects(1280, 840, 1.0, 44.0, 0.0, false, false);
        assert!(!no_ws.remote_visible);
        assert_eq!(no_ws.shell, LayoutRectPhys { x: 0, y: 0, w: 1280, h: 840 });
    }

    #[test]
    fn switching_server_origin_clears_old_credentials_unless_new_secret_supplied() {
        let mut cur = DesktopConfig::default();
        cur.server_url = "https://server-a.example".to_string();
        cur.bound_server_origin = "https://server-a.example".to_string();
        cur.host_id = "host_server_a".to_string();
        cur.set_host_secret_plaintext("secret_from_a").unwrap();
        cur.host_secret_salt = "salt_from_a".to_string();

        // Case 1: Switch server_url to Server B WITHOUT a new host_secret -> old credentials MUST be cleared!
        let p_switch = SaveSettingsPayload {
            server_url: Some("https://server-b.example".to_string()),
            host_id: Some("host_server_a".to_string()), // stale value still in form!
            host_secret_plaintext: None,
            host_secret_salt: None,
            device_name: Some("My-PC".to_string()),
            workspace_dir: Some("D:\\work".to_string()),
            permission_mode: Some("workspace_standard".to_string()),
            transport_mode: Some("wss".to_string()),
        };
        let res1 = prepare_candidate_config(&cur, &p_switch).unwrap();
        assert!(res1.origin_switched);
        assert!(res1.credentials_cleared);
        assert!(res1.transport_coerced);
        assert_eq!(res1.candidate.server_url, "https://server-b.example");
        assert!(res1.candidate.host_id.is_empty());
        assert!(res1.candidate.host_secret_dpapi.is_empty());
        assert!(res1.candidate.host_secret_salt.is_empty());
        assert!(res1.candidate.bound_server_origin.is_empty());
        assert!(!res1.candidate.credentials_match_server());
        assert_eq!(res1.candidate.transport_mode, SUPPORTED_TRANSPORT_HTTP_POLL);

        // Case 2: Switch server_url to Server B WITH brand-new credentials -> bind cleanly to Server B!
        let p_switch_with_new = SaveSettingsPayload {
            server_url: Some("https://server-b.example".to_string()),
            host_id: Some("host_server_b".to_string()),
            host_secret_plaintext: Some("secret_from_b".to_string()),
            host_secret_salt: Some("salt_from_b".to_string()),
            device_name: Some("My-PC-B".to_string()),
            workspace_dir: Some("D:\\work-b".to_string()),
            permission_mode: Some("read_only".to_string()),
            transport_mode: Some("http_poll".to_string()),
        };
        let res2 = prepare_candidate_config(&cur, &p_switch_with_new).unwrap();
        assert!(res2.origin_switched);
        assert!(!res2.credentials_cleared);
        assert!(!res2.transport_coerced);
        assert_eq!(res2.candidate.bound_server_origin, "https://server-b.example");
        assert_eq!(res2.candidate.host_id, "host_server_b");
        assert!(res2.candidate.credentials_match_server());
        assert_eq!(res2.candidate.decrypt_host_secret().unwrap(), "secret_from_b");
    }

    #[test]
    fn group1_corrupt_or_unreadable_config_blocks_pause_and_resume_writes_while_normal_persists() {
        let dir = tempfile::tempdir().unwrap();

        // 1. Corrupt config: RequireHealthyConfig (pause/resume/tray/auto-bind) MUST refuse & keep exact original bytes + 0 backups
        let corrupt_path = dir.path().join("corrupt.json");
        let raw_corrupt = r#"{ "server_url": "http://127.0.0.1:18848", BROKEN"#;
        std::fs::write(&corrupt_path, raw_corrupt).unwrap();
        let (loaded_c, rep_c) = load_config_detailed(&corrupt_path);
        assert_eq!(rep_c.status, ConfigStatus::Corrupt);

        let mut cand_pause = loaded_c.clone();
        cand_pause.paused = true;
        let err_pause = persist_config_guarded(
            &corrupt_path,
            &rep_c.status,
            &cand_pause,
            ConfigWritePolicy::RequireHealthyConfig,
        );
        assert!(err_pause.is_err());
        assert_eq!(std::fs::read_to_string(&corrupt_path).unwrap(), raw_corrupt);

        cand_pause.paused = false;
        let err_resume = persist_config_guarded(
            &corrupt_path,
            &rep_c.status,
            &cand_pause,
            ConfigWritePolicy::RequireHealthyConfig,
        );
        assert!(err_resume.is_err());
        assert_eq!(std::fs::read_to_string(&corrupt_path).unwrap(), raw_corrupt);
        let baks_before: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
            .collect();
        assert_eq!(baks_before.len(), 0);

        // Explicit recovery (AllowCorruptBackupRecovery) creates backup with exact original bytes BEFORE writing
        let mut recovery_cfg = DesktopConfig::default();
        recovery_cfg.server_url = "http://127.0.0.1:18848".to_string();
        let bak_opt = persist_config_guarded(
            &corrupt_path,
            &rep_c.status,
            &recovery_cfg,
            ConfigWritePolicy::AllowCorruptBackupRecovery,
        )
        .unwrap();
        let bak_path = bak_opt.expect("expected corrupt backup path");
        assert_eq!(std::fs::read_to_string(&bak_path).unwrap(), raw_corrupt);

        // 2. Unreadable config (directory collision): BOTH RequireHealthyConfig and AllowCorruptBackupRecovery MUST refuse!
        let unreadable_dir = dir.path().join("unreadable.json");
        std::fs::create_dir_all(&unreadable_dir).unwrap();
        let (_u_cfg, rep_u) = load_config_detailed(&unreadable_dir);
        assert_eq!(rep_u.status, ConfigStatus::Unreadable);
        assert!(persist_config_guarded(
            &unreadable_dir,
            &rep_u.status,
            &recovery_cfg,
            ConfigWritePolicy::RequireHealthyConfig
        )
        .is_err());
        assert!(persist_config_guarded(
            &unreadable_dir,
            &rep_u.status,
            &recovery_cfg,
            ConfigWritePolicy::AllowCorruptBackupRecovery
        )
        .is_err());

        // 3. Normal Ready config: pause and resume persist cleanly to disk!
        let (ready_cfg, rep_ready) = load_config_detailed(&corrupt_path);
        assert_eq!(rep_ready.status, ConfigStatus::Ready);
        let mut ready_paused = ready_cfg.clone();
        ready_paused.paused = true;
        persist_config_guarded(
            &corrupt_path,
            &rep_ready.status,
            &ready_paused,
            ConfigWritePolicy::RequireHealthyConfig,
        )
        .unwrap();
        let (reloaded_paused, _) = load_config_detailed(&corrupt_path);
        assert!(reloaded_paused.paused);
    }

    #[test]
    fn group2_remote_workspace_probe_distinguishes_offline_online_and_recovery_without_host_secret() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            // 1. Reserve an ephemeral loopback port, then close it -> guaranteed local connection refused!
            let std_l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = std_l.local_addr().unwrap().port();
            drop(std_l);
            let url = format!("http://127.0.0.1:{port}");

            // Offline state: probe MUST fail (must NEVER report workspace usable!)
            let offline_res = probe_remote_workspace_reachable(&url).await;
            assert!(offline_res.is_err(), "offline port MUST fail workspace reachability probe");

            // Valid vs invalid loaded URL classification (e.g. chrome-error:// vs http://)
            assert!(!is_valid_loaded_workspace_url(&Url::parse("chrome-error://chromewebdata/").unwrap()));
            assert!(!is_valid_loaded_workspace_url(&Url::parse("about:blank").unwrap()));
            assert!(is_valid_loaded_workspace_url(&Url::parse(&url).unwrap()));

            // 2. Online state: spin up lightweight HTTP server requiring ZERO host secret
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
            let server_task = tokio::spawn(async move {
                for _ in 0..2 {
                    if let Ok((mut sock, _)) = listener.accept().await {
                        let mut buf = [0u8; 1024];
                        let _ = sock.read(&mut buf).await;
                        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}";
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                }
            });

            let online_res = probe_remote_workspace_reachable(&url).await;
            assert_eq!(online_res.unwrap(), 200, "online server without host secret MUST succeed reachability probe");
            server_task.abort();
            let _ = server_task.await;

            // 3. After server shuts down again -> probe fails; after restarting -> recovers cleanly!
            let after_stop = probe_remote_workspace_reachable(&url).await;
            assert!(after_stop.is_err(), "stopped server MUST fail probe");

            let listener2 = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
            let server_task2 = tokio::spawn(async move {
                if let Ok((mut sock, _)) = listener2.accept().await {
                    let mut buf = [0u8; 1024];
                    let _ = sock.read(&mut buf).await;
                    let resp = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK";
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            });
            let recovered_res = probe_remote_workspace_reachable(&url).await;
            assert_eq!(recovered_res.unwrap(), 200, "restarted server MUST recover cleanly");
            server_task2.abort();
        });
    }

    #[test]
    fn group2_local_pause_not_undone_by_stale_poll_response_when_sync_fails() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            // Fake Master server: /api/bridge/host/pause fails with 503 first, /api/bridge/poll returns stale paused:false (0 calls)
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let fail_pause = Arc::new(AtomicBool::new(true));
            let fail_pause_srv = Arc::clone(&fail_pause);

            let srv = tokio::spawn(async move {
                loop {
                    let Ok((mut sock, _)) = listener.accept().await else { break };
                    let fail_flag = Arc::clone(&fail_pause_srv);
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        let req_txt = String::from_utf8_lossy(&buf[..n]);
                        if req_txt.starts_with("POST /api/bridge/host/pause") {
                            if fail_flag.load(Ordering::SeqCst) {
                                let resp = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 19\r\nConnection: close\r\n\r\npause_sync_rejected";
                                let _ = sock.write_all(resp.as_bytes()).await;
                            } else {
                                let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}";
                                let _ = sock.write_all(resp.as_bytes()).await;
                            }
                        } else {
                            let body = r#"{"ok":true,"calls":[],"host":{"paused":false,"permissionMode":"workspace_standard"}}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = sock.write_all(resp.as_bytes()).await;
                        }
                    });
                }
            });

            let url = format!("http://127.0.0.1:{port}");
            let mut cfg = DesktopConfig::default();
            cfg.server_url = url.clone();
            cfg.bound_server_origin = url.clone();
            cfg.host_id = "host_pause_test".to_string();
            cfg.set_host_secret_plaintext("secret_pause_test_123456").unwrap();

            // User explicitly pauses locally -> mark local + pending sync
            cfg.paused = true;
            cfg.pause_source = "local".to_string();
            cfg.pause_sync_pending = true;

            // 1. Pause sync to fake server FAILS with 503 -> MUST return Err (never silently swallowed!)
            let sync_err = sync_pause_to_server(&cfg, true).await;
            assert!(sync_err.is_err(), "503 pause sync MUST return visible Err");

            // 2. Next poll returns stale host.paused=false -> MUST NOT undo local pause!
            let stale_host = json!({ "paused": false, "permissionMode": "workspace_standard" });
            let needs_resync = bridge_worker::apply_server_poll_host_state(&mut cfg, &stale_host);
            assert!(needs_resync, "mismatched stale poll while pause_sync_pending MUST request resync");
            assert!(cfg.paused, "local explicit pause MUST NEVER be silently undone by stale poll!");
            assert_eq!(cfg.pause_source, "local");
            assert!(cfg.pause_sync_pending);

            // 3. Server recovers -> retry sync succeeds -> pause_sync_pending clears cleanly
            fail_pause.store(false, Ordering::SeqCst);
            sync_pause_to_server(&cfg, true).await.unwrap();
            cfg.pause_sync_pending = false;

            // 4. After server acknowledges pause, an explicit later remote resume (paused:false) IS respected cleanly
            let remote_resume_host = json!({ "paused": false });
            let needs_resync_after = bridge_worker::apply_server_poll_host_state(&mut cfg, &remote_resume_host);
            assert!(!needs_resync_after);
            assert!(!cfg.paused, "after sync completed, remote resume should apply cleanly");

            // 5. Remote-initiated pause sets pause_source="remote"
            let remote_pause_host = json!({ "paused": true });
            bridge_worker::apply_server_poll_host_state(&mut cfg, &remote_pause_host);
            assert!(cfg.paused);
            assert_eq!(cfg.pause_source, "remote");

            srv.abort();
        });
    }
}
