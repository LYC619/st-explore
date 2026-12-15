use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_http::reqwest;

pub const CLOUD_WINDOW_PREFIX: &str = "cloud-tavern";
const SCRIPT_TEMPLATE: &str = include_str!("cloud_tavern_script.js");
/// WebView2 单条桥接消息最大 UTF-8 字节上限（覆盖 64 MiB Base64 角色卡/聊天及 JSON 信封开销）
const MAX_BRIDGE_MESSAGE_BYTES: usize = 96 * 1024 * 1024;
/// 直连云酒馆 HTTP 单次响应最大字节数（与本地文件选择器上限一致：64 MiB）
const MAX_CLOUD_HTTP_BYTES: u64 = 64 * 1024 * 1024;
const CAPSULE_MIN_INTERVAL: Duration = Duration::from_millis(600);

#[derive(Clone, Default)]
struct CompanionAutoAuth {
    basic_username: Option<String>,
    basic_password: Option<String>,
    basic_auth_used: bool,
    account_handle: Option<String>,
    account_password: Option<String>,
    st_login_used: bool,
}

impl std::fmt::Debug for CompanionAutoAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CompanionAutoAuth")
            .field("has_basic", &(self.basic_username.is_some() && self.basic_password.is_some()))
            .field("basic_auth_used", &self.basic_auth_used)
            .field("has_account", &(self.account_handle.is_some() && self.account_password.is_some()))
            .field("st_login_used", &self.st_login_used)
            .finish()
    }
}

#[derive(Clone, Debug)]
struct ActiveCompanion {
    session_id: u64,
    window_label: String,
    connection_id: String,
    base_url: String,
    base_path: String,
    allowed_origin: String,
    host_token: String,
    reply_token: String,
    auto_auth: CompanionAutoAuth,
}

#[derive(Default)]
struct HubInner {
    active: Option<ActiveCompanion>,
    pending: HashMap<u64, mpsc::Sender<Result<serde_json::Value, String>>>,
    last_capsule_at: Option<Instant>,
}

struct ScopedHttpSession {
    scope: HttpScope,
    client: reqwest::Client,
}

#[derive(Clone, Default)]
pub struct CloudTavernHub {
    inner: Arc<Mutex<HubInner>>,
    /// STE-SEC-01：每个 connection_id 绑定唯一 origin + base_path 与独立 Cookie 会话池，reset 时原子清空
    http_sessions: Arc<Mutex<HashMap<String, ScopedHttpSession>>>,
    seq: Arc<AtomicU64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CompanionWindowSummary {
    pub open: bool,
    pub connection_id: Option<String>,
    pub origin: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct CapsuleEventPayload {
    connection_id: String,
    action: String,
    avatar: Option<String>,
    character_name: Option<String>,
    chat_file: Option<String>,
    live_jsonl: Option<String>,
}

#[derive(Deserialize, Debug)]
struct BridgeIncomingMessage {
    token: String,
    kind: String,
    id: Option<u64>,
    ok: Option<bool>,
    result: Option<Box<serde_json::value::RawValue>>,
    error: Option<String>,
    action: Option<String>,
    avatar: Option<String>,
    #[serde(rename = "characterName")]
    character_name: Option<String>,
    #[serde(rename = "chatFile")]
    chat_file: Option<String>,
    #[serde(rename = "liveJsonl")]
    live_jsonl: Option<String>,
}

fn ensure_main_caller(caller: &tauri::WebviewWindow) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("拒绝非主窗口调用云酒馆桥接命令".into());
    }
    Ok(())
}

pub fn url_origin(raw: &str) -> Result<(tauri::Url, String), String> {
    let mut parsed = tauri::Url::parse(raw.trim()).map_err(|_| "云酒馆网址格式不正确".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("仅支持 http 或 https 协议的云酒馆网址".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("请勿在网址内直接包含账号密码".into());
    }
    let host = parsed.host_str().ok_or_else(|| "云酒馆网址缺少主机名".to_string())?;
    let origin = match parsed.port() {
        Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
        None => format!("{}://{host}", parsed.scheme()),
    };
    parsed.set_fragment(None);
    parsed.set_query(None);
    Ok((parsed, origin))
}

pub fn normalize_base_path(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        String::new()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

pub fn url_matches_base_scope(
    candidate_url: &str,
    expected_origin: &str,
    expected_base_path: &str,
) -> bool {
    let Ok((parsed, origin)) = url_origin(candidate_url) else {
        return false;
    };
    if origin != expected_origin {
        return false;
    }
    let clean_expected = normalize_base_path(expected_base_path);
    if clean_expected.is_empty() {
        return true;
    }
    let cand_path = parsed.path();
    cand_path == clean_expected || cand_path.starts_with(&format!("{clean_expected}/"))
}

const MAX_CLOUD_REDIRECTS: usize = 5;
/// 前端不得自带的请求头：Cookie 由后端 cookie_store 管，Origin 由后端统一写，Host/Proxy-Authorization 防伪造。
/// Authorization 在配置了 Basic Auth 时由 basic_auth 字段接管，未配 Basic Auth 时允许用户在自定义请求头里传入反代 Bearer 令牌。
const FORBIDDEN_REQUEST_HEADERS: &[&str] = &[
    "cookie",
    "cookie2",
    "host",
    "proxy-authorization",
    "origin",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpScope {
    pub origin: String,
    pub base_path: String,
}

pub fn http_scope_from_base_url(raw: &str) -> Result<HttpScope, String> {
    let (parsed, origin) = url_origin(raw)?;
    Ok(HttpScope {
        origin,
        base_path: normalize_base_path(parsed.path()),
    })
}

pub fn url_in_http_scope(url: &str, scope: &HttpScope) -> bool {
    url_matches_base_scope(url, &scope.origin, &scope.base_path)
}

/// previous_hops = reqwest 已访问过的地址数（含首个请求）
fn redirect_allowed(next_url: &str, previous_hops: usize, scope: &HttpScope) -> bool {
    previous_hops <= MAX_CLOUD_REDIRECTS && url_in_http_scope(next_url, scope)
}

fn is_forbidden_request_header(name: &str) -> bool {
    let name = name.trim();
    FORBIDDEN_REQUEST_HEADERS
        .iter()
        .any(|forbidden| name.eq_ignore_ascii_case(forbidden))
}

fn should_skip_request_header(name: &str, has_basic_auth: bool) -> bool {
    is_forbidden_request_header(name)
        || (has_basic_auth && name.trim().eq_ignore_ascii_case("authorization"))
}

fn format_cloud_send_error(detail: &str, is_redirect: bool) -> String {
    if let Some(pos) = detail.find("STE_CLOUD_REDIRECT_SCOPE:") {
        return detail[pos..].to_string();
    }
    if is_redirect {
        return format!("STE_CLOUD_REDIRECT_SCOPE:云酒馆发生了超出连接范围的重定向: {detail}");
    }
    format!("STE_CLOUD_NETWORK:连接云酒馆失败: {detail}")
}

fn is_stripped_response_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("set-cookie") || name.eq_ignore_ascii_case("set-cookie2")
}

#[cfg(windows)]
fn fill_os_random(buf: &mut [u8]) -> bool {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut core::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let status = unsafe {
        BCryptGenRandom(
            core::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    status == 0
}

#[cfg(not(windows))]
fn fill_os_random(buf: &mut [u8]) -> bool {
    use std::io::Read;
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(buf))
        .is_ok()
}

fn generate_session_token(tag: &str, counter: u64) -> String {
    let mut os_bytes = [0u8; 32];
    let has_csprng = fill_os_random(&mut os_bytes);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut hasher = Sha256::new();
    hasher.update(tag.as_bytes());
    hasher.update(os_bytes);
    hasher.update([u8::from(has_csprng)]);
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(counter.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    format!("{:x}", hasher.finalize())
}

fn build_init_script(session: &ActiveCompanion, keep_alive: bool, locale: &str) -> Result<String, String> {
    let boot = serde_json::json!({
        "connectionId": session.connection_id,
        "baseUrl": session.base_url,
        "basePath": session.base_path,
        "allowedOrigin": session.allowed_origin,
        "hostToken": session.host_token,
        "replyToken": session.reply_token,
        "keepAlive": keep_alive,
        "locale": if locale == "en" { "en" } else { "zh-CN" },
    });
    let boot_json = serde_json::to_string(&boot).map_err(|e| format!("构造伴侣窗口脚本失败: {e}"))?;
    Ok(SCRIPT_TEMPLATE.replacen("__STE_BOOT_CONFIG__", &boot_json, 1))
}

impl CloudTavernHub {
    pub fn clear_and_abort(&self, reason: &str) -> Option<String> {
        if let Ok(mut guard) = self.inner.lock() {
            let old_label = guard.active.take().map(|a| a.window_label);
            let pending = std::mem::take(&mut guard.pending);
            for (_, tx) in pending {
                let _ = tx.send(Err(reason.to_string()));
            }
            return old_label;
        }
        None
    }

    pub fn clear_and_abort_if_session(&self, session_id: u64, reason: &str) -> bool {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.active.as_ref().is_some_and(|a| a.session_id == session_id) {
                guard.active = None;
                let pending = std::mem::take(&mut guard.pending);
                for (_, tx) in pending {
                    let _ = tx.send(Err(reason.to_string()));
                }
                return true;
            }
        }
        false
    }

    fn allows_source_for_session(&self, session_id: u64, source_url: &str) -> bool {
        let Ok(guard) = self.inner.lock() else {
            return false;
        };
        let Some(active) = guard.active.as_ref() else {
            return false;
        };
        active.session_id == session_id
            && url_matches_base_scope(source_url, &active.allowed_origin, &active.base_path)
    }

    fn take_basic_auth_for_session(&self, session_id: u64, request_url: &str) -> Option<(String, String)> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        let active = guard.active.as_mut()?;
        if active.session_id != session_id
            || !url_matches_base_scope(request_url, &active.allowed_origin, &active.base_path)
            || active.auto_auth.basic_auth_used
        {
            return None;
        }
        let user = active.auto_auth.basic_username.clone()?;
        let pass = active.auto_auth.basic_password.clone()?;
        if user.trim().is_empty() || pass.is_empty() {
            return None;
        }
        active.auto_auth.basic_auth_used = true;
        Some((user, pass))
    }

    #[allow(clippy::type_complexity)]
    fn take_st_auto_login_for_session(
        &self,
        session_id: u64,
        source_url: &str,
        reply_token: &str,
    ) -> Option<(String, String, String, String, String, String)> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        let active = guard.active.as_mut()?;
        if active.session_id != session_id
            || !url_matches_base_scope(source_url, &active.allowed_origin, &active.base_path)
            || active.reply_token != reply_token
            || active.auto_auth.st_login_used
        {
            return None;
        }
        let handle = active.auto_auth.account_handle.clone()?;
        let password = active.auto_auth.account_password.clone()?;
        if handle.trim().is_empty() || password.is_empty() {
            return None;
        }
        active.auto_auth.st_login_used = true;
        Some((
            active.window_label.clone(),
            active.allowed_origin.clone(),
            active.base_path.clone(),
            active.host_token.clone(),
            handle,
            password,
        ))
    }

    fn handle_incoming(&self, app: &tauri::AppHandle, session_id: u64, source_url: &str, raw_json: &str) {
        if raw_json.len() > MAX_BRIDGE_MESSAGE_BYTES {
            return;
        }
        let Ok(msg) = serde_json::from_str::<BridgeIncomingMessage>(raw_json) else {
            return;
        };

        if msg.kind == "login-ready" {
            if let Some((window_label, expected_origin, expected_base_path, host_token, handle, password)) =
                self.take_st_auto_login_for_session(session_id, source_url, &msg.token)
            {
                if let Some(window) = app.get_webview_window(&window_label) {
                    if let Ok(envelope) = serde_json::to_string(&serde_json::json!({
                        "hostToken": host_token,
                        "id": 0,
                        "action": "auto-login",
                        "payload": {
                            "handle": handle,
                            "password": password,
                        },
                    })) {
                        let _ = post_message_to_window(&window, expected_origin, expected_base_path, envelope);
                    }
                }
            }
            return;
        }

        let (connection_id, window_meta, sender, allow_capsule) = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            let Some(active) = guard.active.as_ref() else {
                return;
            };
            if active.session_id != session_id
                || !url_matches_base_scope(source_url, &active.allowed_origin, &active.base_path)
                || active.reply_token != msg.token
            {
                return;
            }
            let conn_id = active.connection_id.clone();
            let meta = (
                active.window_label.clone(),
                active.allowed_origin.clone(),
                active.base_path.clone(),
                active.host_token.clone(),
            );
            let tx = if msg.kind == "reply" {
                msg.id.and_then(|id| guard.pending.remove(&id))
            } else {
                None
            };
            let allow_cap = if msg.kind == "capsule" {
                let now = Instant::now();
                let ok = guard
                    .last_capsule_at
                    .is_none_or(|prev| now.duration_since(prev) >= CAPSULE_MIN_INTERVAL);
                if ok {
                    guard.last_capsule_at = Some(now);
                }
                ok
            } else {
                false
            };
            (conn_id, meta, tx, allow_cap)
        };

        if msg.kind == "reply" {
            if let Some(tx) = sender {
                if msg.ok == Some(true) {
                    let parsed_val = match msg.result {
                        Some(raw) => serde_json::from_str::<serde_json::Value>(raw.get())
                            .map_err(|e| format!("解析伴侣窗口返回结果失败: {e}")),
                        None => Ok(serde_json::Value::Null),
                    };
                    let _ = tx.send(parsed_val);
                } else {
                    let _ = tx.send(Err(msg.error.unwrap_or_else(|| "伴侣窗口执行失败".into())));
                }
            }
            return;
        }

        if msg.kind == "capsule" && allow_capsule {
            let Some(action) = msg.action.filter(|a| {
                matches!(
                    a.as_str(),
                    "pull-current-chat" | "pull-current-character" | "rescue-live-chat"
                )
            }) else {
                return;
            };
            let payload = CapsuleEventPayload {
                connection_id,
                action,
                avatar: msg.avatar,
                character_name: msg.character_name,
                chat_file: msg.chat_file,
                live_jsonl: msg.live_jsonl,
            };
            if let Err(err) = app.emit_to("main", "ste-cloud-capsule-action", payload) {
                let (window_label, expected_origin, expected_base_path, host_token) = window_meta;
                if let Some(window) = app.get_webview_window(&window_label) {
                    if let Ok(envelope) = serde_json::to_string(&serde_json::json!({
                        "hostToken": host_token,
                        "id": 0,
                        "action": "notify-capsule",
                        "payload": {
                            "status": "error",
                            "message": format!("未能把收录指令送到拾忆主窗口（{err}），请确认主窗口未关闭后重试"),
                        },
                    })) {
                        let _ = post_message_to_window(&window, expected_origin, expected_base_path, envelope);
                    }
                }
            }
        }
    }

    fn scoped_http_client_for(
        &self,
        connection_id: &str,
        scope: HttpScope,
    ) -> Result<(HttpScope, reqwest::Client), String> {
        let mut guard = self
            .http_sessions
            .lock()
            .map_err(|_| "云酒馆 HTTP 会话锁异常".to_string())?;
        if let Some(existing) = guard.get(connection_id) {
            if existing.scope != scope {
                return Err("STE_CLOUD_SCOPE:该连接已绑定另一个云酒馆地址，请先重置连接会话".into());
            }
            return Ok((existing.scope.clone(), existing.client.clone()));
        }
        let redirect_scope = scope.clone();
        let policy = reqwest::redirect::Policy::custom(move |attempt| {
            let target = attempt.url().to_string();
            if redirect_allowed(&target, attempt.previous().len(), &redirect_scope) {
                attempt.follow()
            } else {
                attempt.error(format!(
                    "STE_CLOUD_REDIRECT_SCOPE:云酒馆重定向超出允许范围或次数过多: {}",
                    redact_url_for_error(&target)
                ))
            }
        });
        let client = reqwest::Client::builder()
            .cookie_store(true)
            .redirect(policy)
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| format!("初始化云酒馆网络连接失败: {e}"))?;
        guard.insert(
            connection_id.to_string(),
            ScopedHttpSession {
                scope: scope.clone(),
                client: client.clone(),
            },
        );
        Ok((scope, client))
    }

    pub fn reset_http_client(&self, connection_id: &str) {
        if let Ok(mut guard) = self.http_sessions.lock() {
            guard.remove(connection_id);
        }
    }
}

#[cfg(windows)]
fn post_message_to_window(
    window: &tauri::WebviewWindow,
    expected_origin: String,
    expected_base_path: String,
    message: String,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |webview| {
            let res = unsafe {
                match webview.controller().CoreWebView2() {
                    Ok(core) => {
                        let mut raw_src = webview2_com::pwstr_from_str("");
                        if core.Source(&mut raw_src).is_err() {
                            Err("无法核验云酒馆窗口当前页面地址".to_string())
                        } else {
                            let current_url = webview2_com::take_pwstr(raw_src);
                            if !url_matches_base_scope(&current_url, &expected_origin, &expected_base_path) {
                                Err("STE_COMPANION_ORIGIN_MISMATCH:云酒馆窗口当前停留在外部登录或验证页面，请先在窗口内完成验证进入酒馆主页后再试".to_string())
                            } else {
                                let wide = webview2_com::CoTaskMemPWSTR::from(message.as_str());
                                core.PostWebMessageAsString(*wide.as_ref().as_pcwstr())
                                    .map_err(|e| format!("向云酒馆窗口发送指令失败: {e}"))
                            }
                        }
                    }
                    Err(e) => Err(format!("向云酒馆窗口发送指令失败: {e}")),
                }
            };
            let _ = tx.send(res);
        })
        .map_err(|e| format!("访问云酒馆窗口失败: {e}"))?;
    rx.recv_timeout(Duration::from_secs(5))
        .map_err(|_| "等待云酒馆窗口响应超时".to_string())?
}

#[cfg(not(windows))]
fn post_message_to_window(
    _window: &tauri::WebviewWindow,
    _expected_origin: String,
    _expected_base_path: String,
    _message: String,
) -> Result<(), String> {
    Err("当前平台暂未接入 WebView2 伴侣桥接".into())
}

#[cfg(windows)]
fn attach_webview_bridge(
    window: &tauri::WebviewWindow,
    hub: CloudTavernHub,
    session_id: u64,
) -> Result<(), String> {
    let app = window.app_handle().clone();
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |webview| {
            let result = unsafe {
                webview
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| {
                        let msg_hub = hub.clone();
                        core.add_WebMessageReceived(
                            &webview2_com::WebMessageReceivedEventHandler::create(Box::new(
                                move |_, args| {
                                    let Some(args) = args else {
                                        return Ok(());
                                    };
                                    let mut raw_src = webview2_com::pwstr_from_str("");
                                    if args.Source(&mut raw_src).is_err() {
                                        return Ok(());
                                    }
                                    let source_url = webview2_com::take_pwstr(raw_src);
                                    // 先在 UI 线程校验真实页面来源，跨源页面绝不拷贝或解析消息体
                                    if !msg_hub.allows_source_for_session(session_id, &source_url) {
                                        return Ok(());
                                    }

                                    let mut raw_msg = webview2_com::pwstr_from_str("");
                                    if args.TryGetWebMessageAsString(&mut raw_msg).is_err() {
                                        return Ok(());
                                    }
                                    let msg_text = webview2_com::take_pwstr(raw_msg);
                                    if msg_text.len() > MAX_BRIDGE_MESSAGE_BYTES {
                                        return Ok(());
                                    }

                                    let hub_clone = msg_hub.clone();
                                    let app_clone = app.clone();
                                    tauri::async_runtime::spawn_blocking(move || {
                                        hub_clone.handle_incoming(&app_clone, session_id, &source_url, &msg_text);
                                    });
                                    Ok(())
                                },
                            )),
                            &mut 0,
                        )?;

                        // 同源 HTTP Basic Auth 自动应答（仅消费一次，密码错时自动退回原生弹窗防死循环）
                        if let Ok(core10) = windows_core::Interface::cast::<
                            webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_10,
                        >(&core)
                        {
                            let auth_hub = hub.clone();
                            let _ = core10.add_BasicAuthenticationRequested(
                                &webview2_com::BasicAuthenticationRequestedEventHandler::create(Box::new(
                                    move |_, args| {
                                        let Some(args) = args else {
                                            return Ok(());
                                        };
                                        let mut raw_uri = webview2_com::pwstr_from_str("");
                                        if args.Uri(&mut raw_uri).is_err() {
                                            return Ok(());
                                        }
                                        let uri = webview2_com::take_pwstr(raw_uri);
                                        if let Some((user, pass)) = auth_hub.take_basic_auth_for_session(session_id, &uri) {
                                            if let Ok(response) = args.Response() {
                                                let wide_user = webview2_com::CoTaskMemPWSTR::from(user.as_str());
                                                let wide_pass = webview2_com::CoTaskMemPWSTR::from(pass.as_str());
                                                let _ = response.SetUserName(*wide_user.as_ref().as_pcwstr());
                                                let _ = response.SetPassword(*wide_pass.as_ref().as_pcwstr());
                                            }
                                        }
                                        Ok(())
                                    },
                                )),
                                &mut 0,
                            );
                        }
                        Ok(())
                    })
                    .map_err(|e| format!("注册云酒馆窗口消息通道失败: {e}"))
            };
            let _ = tx.send(result);
        })
        .map_err(|e| format!("初始化云酒馆窗口失败: {e}"))?;
    rx.recv_timeout(Duration::from_secs(5))
        .map_err(|_| "初始化云酒馆窗口超时".to_string())?
}

#[cfg(not(windows))]
fn attach_webview_bridge(
    _window: &tauri::WebviewWindow,
    _hub: CloudTavernHub,
    _session_id: u64,
) -> Result<(), String> {
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenCompanionOptions {
    pub connection_id: String,
    pub title: String,
    pub base_url: String,
    pub keep_alive: bool,
    pub locale: String,
    #[serde(default)]
    pub basic_username: Option<String>,
    #[serde(default)]
    pub basic_password: Option<String>,
    #[serde(default)]
    pub account_handle: Option<String>,
    #[serde(default)]
    pub account_password: Option<String>,
}

#[tauri::command]
pub async fn cloud_tavern_open(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    hub: tauri::State<'_, CloudTavernHub>,
    options: OpenCompanionOptions,
) -> Result<CompanionWindowSummary, String> {
    let OpenCompanionOptions {
        connection_id,
        title,
        base_url,
        keep_alive,
        locale,
        basic_username,
        basic_password,
        account_handle,
        account_password,
    } = options;
    crate::diagnostics::command_async("cloud_tavern_open", None, async move {
        ensure_main_caller(&caller)?;
        let (mut parsed_url, allowed_origin) = url_origin(&base_url)?;
        let base_path = normalize_base_path(parsed_url.path());
        let clean_base = format!("{allowed_origin}{base_path}");
        // 子路径部署（如 https://example.com/st）导航时补齐尾斜杠，防止相对静态资源解析到根路径 404
        if !base_path.is_empty() && !parsed_url.path().ends_with('/') {
            parsed_url.set_path(&format!("{base_path}/"));
        }

        let existing_active = hub.inner.lock().ok().and_then(|g| g.active.clone());
        if let Some(act) = existing_active {
            if let Some(existing) = app.get_webview_window(&act.window_label) {
                if act.connection_id == connection_id && act.base_url == clean_base {
                    let _ = existing.unminimize();
                    let _ = existing.show();
                    let _ = existing.set_focus();
                    return Ok(CompanionWindowSummary {
                        open: true,
                        connection_id: Some(connection_id),
                        origin: Some(allowed_origin),
                    });
                }
                hub.clear_and_abort_if_session(act.session_id, "云酒馆窗口已切换到新的连接");
                let _ = existing.destroy();
            } else {
                hub.clear_and_abort_if_session(act.session_id, "云酒馆窗口已关闭");
            }
        }

        let session_id = hub.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let window_label = format!("{CLOUD_WINDOW_PREFIX}-{session_id}");
        let auto_auth = CompanionAutoAuth {
            basic_username: basic_username.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            basic_password: basic_password.filter(|s| !s.is_empty()),
            basic_auth_used: false,
            account_handle: account_handle.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            account_password: account_password.filter(|s| !s.is_empty()),
            st_login_used: false,
        };
        let session = ActiveCompanion {
            session_id,
            window_label: window_label.clone(),
            connection_id: connection_id.clone(),
            base_url: clean_base,
            base_path,
            allowed_origin: allowed_origin.clone(),
            host_token: generate_session_token("host", session_id),
            reply_token: generate_session_token("reply", session_id),
            auto_auth,
        };
        let script = build_init_script(&session, keep_alive, &locale)?;

        {
            let mut guard = hub.inner.lock().map_err(|_| "云酒馆会话状态锁异常".to_string())?;
            guard.active = Some(session);
        }

        let window_title = if title.trim().is_empty() {
            "ST Explorer · 云酒馆".to_string()
        } else {
            format!("ST Explorer · {}", title.trim())
        };

        let window = match tauri::WebviewWindowBuilder::new(
            &app,
            &window_label,
            tauri::WebviewUrl::External(parsed_url),
        )
        .title(window_title)
        .inner_size(1180.0, 820.0)
        .min_inner_size(680.0, 520.0)
        .resizable(true)
        .decorations(true)
        .initialization_script(&script)
        .build()
        {
            Ok(win) => win,
            Err(e) => {
                hub.clear_and_abort_if_session(session_id, "打开云酒馆窗口失败");
                return Err(format!("打开云酒馆窗口失败: {e}"));
            }
        };

        #[cfg(windows)]
        if let Err(error) = crate::detached_window::close_native_shell_with_webview(&window) {
            let _ = window.destroy();
            hub.clear_and_abort_if_session(session_id, "注册云酒馆窗口关闭事件失败");
            return Err(format!("设置云酒馆窗口失败: {error}"));
        }

        if let Err(error) = attach_webview_bridge(&window, hub.inner().clone(), session_id) {
            let _ = window.destroy();
            hub.clear_and_abort_if_session(session_id, "注册云酒馆窗口桥接失败");
            return Err(error);
        }

        let hub_for_close = hub.inner().clone();
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                hub_for_close.clear_and_abort_if_session(session_id, "云酒馆窗口已关闭");
            }
        });

        Ok(CompanionWindowSummary {
            open: true,
            connection_id: Some(connection_id),
            origin: Some(allowed_origin),
        })
    })
    .await
}

#[tauri::command]
pub fn cloud_tavern_close(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    hub: tauri::State<'_, CloudTavernHub>,
) -> Result<(), String> {
    crate::diagnostics::command("cloud_tavern_close", None, || {
        ensure_main_caller(&caller)?;
        let old_label = hub.clear_and_abort("云酒馆窗口已关闭");
        if let Some(label) = old_label {
            if let Some(win) = app.get_webview_window(&label) {
                let _ = win.destroy();
            }
        }
        for (win_label, win) in app.webview_windows() {
            if win_label == CLOUD_WINDOW_PREFIX || win_label.starts_with(&format!("{CLOUD_WINDOW_PREFIX}-")) {
                let _ = win.destroy();
            }
        }
        Ok(())
    })
}

#[tauri::command]
pub fn cloud_tavern_status(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    hub: tauri::State<'_, CloudTavernHub>,
) -> Result<CompanionWindowSummary, String> {
    crate::diagnostics::command("cloud_tavern_status", None, || {
        ensure_main_caller(&caller)?;
        let active = hub
            .inner
            .lock()
            .map_err(|_| "云酒馆会话状态锁异常".to_string())?
            .active
            .clone();
        let Some(act) = active else {
            return Ok(CompanionWindowSummary {
                open: false,
                connection_id: None,
                origin: None,
            });
        };
        if app.get_webview_window(&act.window_label).is_none() {
            hub.clear_and_abort_if_session(act.session_id, "云酒馆窗口已关闭");
            return Ok(CompanionWindowSummary {
                open: false,
                connection_id: None,
                origin: None,
            });
        }
        Ok(CompanionWindowSummary {
            open: true,
            connection_id: Some(act.connection_id),
            origin: Some(act.allowed_origin),
        })
    })
}

#[tauri::command]
pub async fn cloud_tavern_command(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    hub: tauri::State<'_, CloudTavernHub>,
    connection_id: String,
    action: String,
    payload: serde_json::Value,
    timeout_ms: Option<u64>,
) -> Result<serde_json::Value, String> {
    crate::diagnostics::command_async("cloud_tavern_command", None, async move {
        ensure_main_caller(&caller)?;
        let id = hub.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = mpsc::channel();
        let (window_label, session_id, expected_origin, expected_base_path, host_token) = {
            let mut guard = hub.inner.lock().map_err(|_| "云酒馆会话状态锁异常".to_string())?;
            let Some(active) = guard.active.as_ref() else {
                return Err("STE_COMPANION_CLOSED:云酒馆窗口未打开".into());
            };
            if active.connection_id != connection_id {
                return Err("STE_COMPANION_MISMATCH:伴侣窗口当前打开的是另一个云酒馆连接".into());
            }
            let info = (
                active.window_label.clone(),
                active.session_id,
                active.allowed_origin.clone(),
                active.base_path.clone(),
                active.host_token.clone(),
            );
            guard.pending.insert(id, tx);
            info
        };

        let Some(window) = app.get_webview_window(&window_label) else {
            hub.clear_and_abort_if_session(session_id, "云酒馆窗口未打开");
            return Err("STE_COMPANION_CLOSED:云酒馆窗口未打开".into());
        };

        let envelope = serde_json::to_string(&serde_json::json!({
            "hostToken": host_token,
            "id": id,
            "action": action,
            "payload": payload,
        }))
        .map_err(|e| format!("序列化伴侣窗口指令失败: {e}"))?;

        if let Err(error) = post_message_to_window(&window, expected_origin, expected_base_path, envelope) {
            if let Ok(mut guard) = hub.inner.lock() {
                guard.pending.remove(&id);
            }
            return Err(error);
        }

        let wait = Duration::from_millis(timeout_ms.unwrap_or(25_000).clamp(1_000, 120_000));
        let hub_cleanup = hub.inner().clone();
        tauri::async_runtime::spawn_blocking(move || match rx.recv_timeout(wait) {
            Ok(result) => result,
            Err(_) => {
                if let Ok(mut guard) = hub_cleanup.inner.lock() {
                    guard.pending.remove(&id);
                }
                Err("STE_COMPANION_TIMEOUT:等待云酒馆窗口响应超时，请确认页面已加载完成并通过了登录验证".into())
            }
        })
        .await
        .map_err(|e| format!("等待云酒馆窗口结果失败: {e}"))?
    })
    .await
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CloudHttpRequestOptions {
    pub connection_id: String,
    /// 连接配置里的酒馆地址；首次请求时绑定为该 connection_id 的允许范围
    pub base_url: Option<String>,
    /// 完整的 `Basic xxx` 值；只认这个字段，headers 里的 Authorization 一律丢弃
    pub basic_auth: Option<String>,
    pub url: String,
    pub method: String,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
    pub response_type: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CloudHttpResponsePayload {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub data: serde_json::Value,
    pub text: Option<String>,
}

#[tauri::command]
pub fn cloud_tavern_reset_http_session(
    caller: tauri::WebviewWindow,
    hub: tauri::State<'_, CloudTavernHub>,
    connection_id: String,
) -> Result<(), String> {
    crate::diagnostics::command("cloud_tavern_reset_http_session", None, || {
        ensure_main_caller(&caller)?;
        hub.reset_http_client(&connection_id);
        Ok(())
    })
}

#[tauri::command]
pub async fn cloud_tavern_http_request(
    caller: tauri::WebviewWindow,
    hub: tauri::State<'_, CloudTavernHub>,
    options: CloudHttpRequestOptions,
) -> Result<CloudHttpResponsePayload, String> {
    crate::diagnostics::command_async("cloud_tavern_http_request", None, async move {
        ensure_main_caller(&caller)?;
        let base_url = options
            .base_url
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "STE_CLOUD_SCOPE:云酒馆请求缺少连接地址".to_string())?;
        let parsed_target = reqwest::Url::parse(options.url.trim())
            .map_err(|_| "云酒馆请求地址格式不正确".to_string())?;
        if parsed_target.scheme() != "http" && parsed_target.scheme() != "https" {
            return Err("仅支持 http 或 https 协议".into());
        }
        let (scope, client) =
            hub.scoped_http_client_for(&options.connection_id, http_scope_from_base_url(base_url)?)?;
        if !url_in_http_scope(options.url.trim(), &scope) {
            return Err("STE_CLOUD_SCOPE:请求地址超出该云酒馆连接允许的范围".into());
        }
        let method = match options.method.to_ascii_uppercase().as_str() {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            other => return Err(format!("不支持的云酒馆请求方法: {other}")),
        };

        let basic_auth = options
            .basic_auth
            .as_deref()
            .filter(|v| v.starts_with("Basic "));
        let mut req = client.request(method.clone(), parsed_target);
        if let Some(hdrs) = &options.headers {
            for (k, v) in hdrs {
                if should_skip_request_header(k, basic_auth.is_some()) {
                    continue;
                }
                req = req.header(k.as_str(), v.as_str());
            }
        }
        req = req.header("Origin", scope.origin.clone());
        if let Some(auth) = basic_auth {
            req = req.header("Authorization", auth);
        }
        if method == reqwest::Method::POST {
            if let Some(body) = options.body {
                req = req.body(body);
            }
        }

        let mut res = req.send().await.map_err(|e| {
            let is_redirect = e.is_redirect();
            format_cloud_send_error(&e.without_url().to_string(), is_redirect)
        })?;

        if let Some(len) = res.content_length() {
            if len > MAX_CLOUD_HTTP_BYTES {
                return Err("STE_CLOUD_OVERSIZED:云酒馆返回的数据超过 64 MB 安全上限，请先在酒馆侧拆分后再拉取".into());
            }
        }

        let status = res.status().as_u16();
        let mut headers = HashMap::new();
        for (name, val) in res.headers() {
            if is_stripped_response_header(name.as_str()) {
                continue;
            }
            if let Ok(text) = val.to_str() {
                headers.insert(name.as_str().to_string(), text.to_string());
            }
        }

        let mut bytes = Vec::new();
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|e| format!("STE_CLOUD_NETWORK:读取云酒馆响应中断: {}", e.without_url()))?
        {
            if (bytes.len() as u64) + (chunk.len() as u64) > MAX_CLOUD_HTTP_BYTES {
                return Err("STE_CLOUD_OVERSIZED:云酒馆返回的数据超过 64 MB 安全上限，请先在酒馆侧拆分后再拉取".into());
            }
            bytes.extend_from_slice(&chunk);
        }

        let resp_type = options.response_type.as_deref().unwrap_or("json");
        if resp_type == "base64" {
            if !(200..300).contains(&status) {
                let err_text = String::from_utf8_lossy(&bytes).into_owned();
                return Ok(CloudHttpResponsePayload {
                    status,
                    headers,
                    data: serde_json::Value::String(String::new()),
                    text: Some(err_text),
                });
            }
            let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
            return Ok(CloudHttpResponsePayload {
                status,
                headers,
                data: serde_json::Value::String(encoded),
                text: None,
            });
        }

        let raw_text = String::from_utf8_lossy(&bytes).into_owned();
        if resp_type == "text" {
            return Ok(CloudHttpResponsePayload {
                status,
                headers,
                data: serde_json::Value::String(raw_text.clone()),
                text: Some(raw_text),
            });
        }

        let data = if raw_text.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_str::<serde_json::Value>(&raw_text)
                .unwrap_or_else(|_| serde_json::Value::String(raw_text.clone()))
        };
        Ok(CloudHttpResponsePayload {
            status,
            headers,
            data,
            text: Some(raw_text),
        })
    })
    .await
}

/// 错误文案用的 URL 脱敏：去掉 userinfo、query 与 fragment，避免查询参数里的 token 进入提示或日志。
fn redact_url_for_error(raw: &str) -> String {
    match reqwest::Url::parse(raw) {
        Ok(mut url) => {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        }
        Err(_) => "<无法解析的地址>".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_url_for_error_strips_query_fragment_and_userinfo() {
        assert_eq!(
            redact_url_for_error("https://user:pw@tavern.example.com:8000/api/x?token=SECRET&a=1#frag"),
            "https://tavern.example.com:8000/api/x"
        );
        assert_eq!(redact_url_for_error("http://127.0.0.1/a"), "http://127.0.0.1/a");
        assert!(!redact_url_for_error("not a url?token=SECRET").contains("SECRET"));
    }

    #[test]
    fn url_origin_and_base_scope_enforce_origin_and_subpath_boundaries() {
        let (_, origin) = url_origin("https://my-tavern.zeabur.app/sub/path/?foo=1#bar").unwrap();
        assert_eq!(origin, "https://my-tavern.zeabur.app");

        let (_, lan_origin) = url_origin("http://192.168.1.25:8000/").unwrap();
        assert_eq!(lan_origin, "http://192.168.1.25:8000");

        assert!(url_origin("javascript:alert(1)").is_err());
        assert!(url_origin("file:///C:/Windows/System32").is_err());
        assert!(url_origin("https://admin:secret@tavern.example.com").is_err());

        // 子路径隔离：/userA 不得匹配 /userB 或 /userAdmin
        assert!(url_matches_base_scope(
            "https://hub.example.com/userA/index.html",
            "https://hub.example.com",
            "/userA"
        ));
        assert!(url_matches_base_scope(
            "https://hub.example.com/userA",
            "https://hub.example.com",
            "/userA/"
        ));
        assert!(!url_matches_base_scope(
            "https://hub.example.com/userB/index.html",
            "https://hub.example.com",
            "/userA"
        ));
        assert!(!url_matches_base_scope(
            "https://hub.example.com/userAdmin",
            "https://hub.example.com",
            "/userA"
        ));
        assert!(!url_matches_base_scope(
            "https://login.cloudflareaccess.com/cdn-cgi/access/login",
            "https://hub.example.com",
            "/userA"
        ));
    }

    #[test]
    fn late_destroyed_event_from_previous_session_does_not_wipe_new_session() {
        let hub = CloudTavernHub::default();
        let (tx_b, rx_b) = mpsc::channel();
        {
            let mut guard = hub.inner.lock().unwrap();
            guard.active = Some(ActiveCompanion {
                session_id: 2,
                window_label: "cloud-tavern-2".into(),
                connection_id: "conn_b".into(),
                base_url: "https://b.example.com".into(),
                base_path: String::new(),
                allowed_origin: "https://b.example.com".into(),
                host_token: "host_b".into(),
                reply_token: "reply_b".into(),
                auto_auth: CompanionAutoAuth::default(),
            });
            guard.pending.insert(99, tx_b);
        }

        // 旧窗口（session_id = 1）异步晚到的 Destroyed 回调不得清空新连接 B
        assert!(!hub.clear_and_abort_if_session(1, "old window destroyed"));
        {
            let guard = hub.inner.lock().unwrap();
            assert_eq!(guard.active.as_ref().unwrap().connection_id, "conn_b");
            assert!(guard.pending.contains_key(&99));
        }

        // 当前窗口（session_id = 2）销毁时才真正清理并中断挂起请求
        assert!(hub.clear_and_abort_if_session(2, "current window destroyed"));
        assert!(hub.inner.lock().unwrap().active.is_none());
        assert_eq!(
            rx_b.recv_timeout(Duration::from_millis(100)).unwrap().unwrap_err(),
            "current window destroyed"
        );
    }

    #[test]
    fn incoming_bridge_rejects_mismatched_origin_or_forged_token_and_uses_csprng_tokens() {
        let t1 = generate_session_token("host", 1);
        let t2 = generate_session_token("host", 1);
        assert_eq!(t1.len(), 64);
        assert_ne!(t1, t2, "CSPRNG tokens must never repeat even with identical counter");

        let hub = CloudTavernHub::default();
        let (tx, rx) = mpsc::channel();
        {
            let mut guard = hub.inner.lock().unwrap();
            guard.active = Some(ActiveCompanion {
                session_id: 7,
                window_label: "cloud-tavern-7".into(),
                connection_id: "conn_1".into(),
                base_url: "https://tavern.example.com/st".into(),
                base_path: "/st".into(),
                allowed_origin: "https://tavern.example.com".into(),
                host_token: "host_secret".into(),
                reply_token: "reply_secret".into(),
                auto_auth: CompanionAutoAuth::default(),
            });
            guard.pending.insert(42, tx);
        }

        assert!(!hub.allows_source_for_session(7, "https://evil.example.com/st/index.html"));
        assert!(!hub.allows_source_for_session(7, "https://tavern.example.com/other/index.html"));
        assert!(!hub.allows_source_for_session(6, "https://tavern.example.com/st/index.html"));
        assert!(hub.allows_source_for_session(7, "https://tavern.example.com/st/index.html"));

        hub.clear_and_abort("closed");
        assert_eq!(rx.recv_timeout(Duration::from_millis(100)).unwrap().unwrap_err(), "closed");
    }

    #[test]
    fn http_scope_rejects_out_of_scope_targets() {
        let scope = http_scope_from_base_url("https://tavern.example.com/st/").unwrap();
        assert_eq!(scope.origin, "https://tavern.example.com");
        assert_eq!(scope.base_path, "/st");
        assert!(url_in_http_scope("https://tavern.example.com/st/api/chats/get?x=1", &scope));
        for bad in [
            "http://127.0.0.1:8000/st/api",
            "http://169.254.169.254/latest/meta-data/",
            "https://tavern.example.com/other/api",
            "https://tavern.example.com/stadmin",
            "http://tavern.example.com/st/api",
            "https://tavern.example.com:8443/st/api",
            "https://user:pw@tavern.example.com/st/api",
            "file:///C:/Windows/win.ini",
        ] {
            assert!(!url_in_http_scope(bad, &scope), "{bad}");
        }
    }

    #[test]
    fn http_scope_binding_is_sticky_until_reset() {
        let hub = CloudTavernHub::default();
        let a = http_scope_from_base_url("https://a.example.com/st").unwrap();
        let evil = http_scope_from_base_url("http://127.0.0.1:9000").unwrap();
        assert_eq!(hub.scoped_http_client_for("conn", a.clone()).unwrap().0, a);
        assert_eq!(hub.scoped_http_client_for("conn", a.clone()).unwrap().0, a);
        assert!(hub.scoped_http_client_for("conn", evil.clone()).unwrap_err().starts_with("STE_CLOUD_SCOPE:"));
        hub.reset_http_client("conn");
        assert_eq!(hub.scoped_http_client_for("conn", evil.clone()).unwrap().0, evil);
    }

    #[test]
    fn redirects_must_stay_in_scope_and_under_hop_limit() {
        let scope = http_scope_from_base_url("https://tavern.example.com/st").unwrap();
        assert!(redirect_allowed("https://tavern.example.com/st/login", 1, &scope));
        assert!(!redirect_allowed("https://evil.example.com/st/login", 1, &scope));
        assert!(!redirect_allowed("http://127.0.0.1/", 1, &scope));
        assert!(!redirect_allowed("https://tavern.example.com/other", 1, &scope));
        assert!(!redirect_allowed("https://tavern.example.com/st/loop", MAX_CLOUD_REDIRECTS + 1, &scope));
        let redirect_err = format_cloud_send_error(
            "error following redirect: STE_CLOUD_REDIRECT_SCOPE:云酒馆重定向超出允许范围或次数过多: https://sso.example.com/login",
            true,
        );
        assert!(redirect_err.starts_with("STE_CLOUD_REDIRECT_SCOPE:"));
        let net_err = format_cloud_send_error("connection refused", false);
        assert!(net_err.starts_with("STE_CLOUD_NETWORK:"));
    }

    #[test]
    fn sensitive_request_headers_filtered_and_set_cookie_stripped() {
        for name in ["cookie", "Cookie", "HOST", "origin", " Origin ", "proxy-authorization", "cookie2"] {
            assert!(is_forbidden_request_header(name), "{name}");
            assert!(should_skip_request_header(name, false), "{name}");
            assert!(should_skip_request_header(name, true), "{name}");
        }
        // 未配 Basic Auth 时放行用户自定义反代 Authorization（如 Bearer）；配了 Basic Auth 时避免冲突
        assert!(!should_skip_request_header("Authorization", false));
        assert!(should_skip_request_header("Authorization", true));
        for name in ["content-type", "accept", "x-csrf-token"] {
            assert!(!should_skip_request_header(name, false), "{name}");
            assert!(!should_skip_request_header(name, true), "{name}");
        }
        assert!(is_stripped_response_header("set-cookie"));
        assert!(is_stripped_response_header("Set-Cookie"));
        assert!(is_stripped_response_header("set-cookie2"));
        assert!(!is_stripped_response_header("content-type"));
    }

    #[test]
    fn companion_auto_auth_is_strictly_scoped_and_one_shot() {
        let hub = CloudTavernHub::default();
        {
            let mut guard = hub.inner.lock().unwrap();
            guard.active = Some(ActiveCompanion {
                session_id: 9,
                window_label: "cloud-tavern-9".into(),
                connection_id: "conn_auth".into(),
                base_url: "https://tavern.example.com/st".into(),
                base_path: "/st".into(),
                allowed_origin: "https://tavern.example.com".into(),
                host_token: "host_tok".into(),
                reply_token: "reply_tok".into(),
                auto_auth: CompanionAutoAuth {
                    basic_username: Some("alice".into()),
                    basic_password: Some("basic_pw".into()),
                    basic_auth_used: false,
                    account_handle: Some("default-user".into()),
                    account_password: Some("st_pw".into()),
                    st_login_used: false,
                },
            });
        }

        // Cross-origin or wrong path must never receive credentials.
        assert!(hub.take_basic_auth_for_session(9, "https://evil.example.com/st/").is_none());
        assert!(hub.take_basic_auth_for_session(9, "https://tavern.example.com/other/").is_none());
        assert!(hub.take_st_auto_login_for_session(9, "https://evil.example.com/st/login", "reply_tok").is_none());
        assert!(hub.take_st_auto_login_for_session(9, "https://tavern.example.com/st/login", "wrong_tok").is_none());

        // First in-scope call succeeds; second call returns None (one-shot prevents login loops).
        assert_eq!(
            hub.take_basic_auth_for_session(9, "https://tavern.example.com/st/"),
            Some(("alice".into(), "basic_pw".into()))
        );
        assert!(hub.take_basic_auth_for_session(9, "https://tavern.example.com/st/").is_none());

        let login = hub.take_st_auto_login_for_session(9, "https://tavern.example.com/st/login", "reply_tok");
        assert!(login.is_some());
        let (_, _, _, host_tok, handle, pw) = login.unwrap();
        assert_eq!(host_tok, "host_tok");
        assert_eq!(handle, "default-user");
        assert_eq!(pw, "st_pw");
        assert!(hub.take_st_auto_login_for_session(9, "https://tavern.example.com/st/login", "reply_tok").is_none());
    }
}
