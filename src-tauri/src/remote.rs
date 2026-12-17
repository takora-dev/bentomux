/* ---------------- remote control (phone browser) ----------------
Rust port of src/main/remote.ts. HTTPS-only: the local server binds
loopback and is reachable solely through the bundled cloudflared
quick tunnel, whose public https://trycloudflare.com URL (token-
embedded) is the pairing QR shown in Settings. Every route (page and
WS) requires the pairing token from prefs.remote.token — the token
now grants FULL CONTROL (watch, switch panes, type into the watched
pane, approve/deny), so treat a leaked URL as shell access. Screen
text comes from the headless render in detect/screen.rs (plain text,
escape sequences consumed); watched panes are re-serialized on a
fixed tick while their output is moving. Remote decisions go through
the same resolve_approval() the local overlay uses, so every surface
closes via agent:approvalClosed. */

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State as AxState;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use base64::Engine;
use futures_util::stream::SplitSink;
use futures_util::SinkExt;
use serde::Serialize;
use serde_json::json;
use tauri::{path::BaseDirectory, Manager};

use crate::lock::LockExt;
use crate::state::{AppStateManager, RemotePrefs};

pub const DEFAULT_REMOTE_PORT: u16 = 8765;

/* watched panes re-serialize at most this often, and only while output
is actually moving */
const WATCH_TICK_MS: u64 = 250;

/* The pairing token in the QR is exchanged once for an HttpOnly cookie and
never used as a session: it stays out of browser history, Referer headers,
and any proxy log that records query strings. */
const SESSION_COOKIE: &str = "bentomux_session";
const SESSION_TTL: Duration = Duration::from_secs(12 * 60 * 60);
const MAX_SESSIONS: usize = 32;

/* the bounds a single socket may send, and how fast */
const MAX_WS_MESSAGE: usize = 64 * 1024;
const MAX_WRITE_BYTES: usize = 8 * 1024;
const MAX_INBOUND_PER_SEC: u32 = 200;

/* pairing-token guesses allowed per minute across all connections */
const MAX_AUTH_PER_MIN: u32 = 30;

/* ---------------- renderer-facing types (shared/types) ---------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RemotePaneInfo {
    pub id: String,
    pub tab_id: String,
    pub title: String,
    pub workspace: String,
    pub state: Option<crate::runtime::AgentRunState>,
    pub runtime: Option<String>,
    /* no desktop tab claims this pane: the phone created it (or a tab was
    closed while the shell kept running), so the phone may close it */
    pub unclaimed: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RemotePairing {
    pub enabled: bool,
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub urls: Vec<String>,
    pub qr: Option<String>,
    pub error: Option<String>,
    pub tunnel_url: Option<String>,
    pub tunnel_qr: Option<String>,
    pub tunnel_error: Option<String>,
    /* named-tunnel mode: the hostname the user configured and whether it is
    in charge (false = trycloudflare quick tunnel). The dashboard token is a
    secret and is deliberately never echoed back to the renderer. */
    pub named: bool,
    pub tunnel_host: Option<String>,
}

/* ---------------- outbound message to phone clients ---------------- */

#[derive(Clone)]
enum RemoteMsg {
    /* already-serialized JSON: hello / panes / status / approval / approvalClosed */
    Json(String),
    View {
        pane_id: String,
        text: String,
        html: String,
        /* scrollback lines above the screen, dumped by the desktop renderer
        from its own xterm buffer (the daemon's vt100 cannot read them).
        Empty when the renderer has not pushed a backlog for this pane. */
        before: String,
        /* the grid the pty actually ran when this frame was rendered; the
        phone compares it with the grid it asserted to detect a hold change */
        rows: u16,
        cols: u16,
        /* the pane is on the alternate screen (TUI/pager): the phone scrolls
        it with arrow keys instead of moving its own view */
        alt: bool,
        /* the wheel encoding a mouse-reporting TUI expects ("" = none); it
        outranks the alternate screen, like on the desktop */
        mouse: String,
    },
    Gone {
        pane_id: String,
    },
}

fn js(v: &impl Serialize) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "{}".to_string())
}

/* live server handle; None while stopped. LAST_ERROR remembers the most
recent bind failure so the Settings surface can show it. */
struct ServerState {
    kill_tx: tokio::sync::watch::Sender<bool>,
    running: Arc<AtomicBool>,
}

static SERVER: std::sync::OnceLock<Mutex<Option<ServerState>>> = std::sync::OnceLock::new();
fn server() -> &'static Mutex<Option<ServerState>> {
    SERVER.get_or_init(|| Mutex::new(None))
}

static LAST_ERROR: std::sync::OnceLock<Mutex<Option<String>>> = std::sync::OnceLock::new();
fn last_error() -> &'static Mutex<Option<String>> {
    LAST_ERROR.get_or_init(|| Mutex::new(None))
}

/* feed callbacks registered once reuse the CURRENT_OUT channel each start,
so a restart never double-registers or writes into a dead channel. */
static CURRENT_OUT: std::sync::OnceLock<Mutex<Option<tokio::sync::broadcast::Sender<RemoteMsg>>>> =
    std::sync::OnceLock::new();
fn current_out() -> &'static Mutex<Option<tokio::sync::broadcast::Sender<RemoteMsg>>> {
    CURRENT_OUT.get_or_init(|| Mutex::new(None))
}

static FEEDS_ONCE: std::sync::Once = std::sync::Once::new();

pub fn remote_running() -> bool {
    server().lock_recover().is_some()
}

fn remote_port(prefs: &crate::state::Prefs) -> u16 {
    prefs
        .remote
        .as_ref()
        .and_then(|r| r.port)
        .unwrap_or(DEFAULT_REMOTE_PORT)
}

fn remote_enabled(prefs: &crate::state::Prefs) -> bool {
    prefs
        .remote
        .as_ref()
        .and_then(|r| r.enabled)
        .unwrap_or(false)
}

/* generated on first use so paired devices survive restarts */
fn ensure_token(state: &AppStateManager) -> String {
    let now = state.get_state().prefs;
    if let Some(tok) = now.remote.as_ref().and_then(|r| r.token.clone()) {
        return tok;
    }
    let token = random_token();
    let tok = token.clone();
    state.patch_prefs(|p| {
        let r = p.remote.get_or_insert(RemotePrefs {
            enabled: None,
            port: None,
            token: None,
            tunnel_token: None,
            tunnel_host: None,
        });
        r.token = Some(tok);
    });
    token
}

fn random_token() -> String {
    let bytes: [u8; 24] = rand::random();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/* ---------------- pane + status snapshots ---------------- */

/* One entry per live terminal, in a layout-independent order: tabs in saved
order first, each tab's panes in leaf order, then any live terminal no
desktop tab claims (a session the phone itself created). The phone renders
this as flat pills; nothing in it depends on how the desktop is laid out. */
fn build_pane_list(
    open_tabs: &[crate::state::TabRec],
    live: &[crate::pty::TermInfo],
    workspaces: &[crate::state::WorkspaceRec],
    statuses: &std::collections::BTreeMap<String, crate::runtime::RuntimeStatus>,
) -> Vec<RemotePaneInfo> {
    use crate::split_tree::{leaf_ids, leaf_node};
    let mut claimed: HashSet<&str> = HashSet::new();
    let mut out = Vec::new();
    for rec in open_tabs {
        let tree = rec.split_tree.clone().unwrap_or_else(|| leaf_node(&rec.id));
        for leaf in leaf_ids(&tree) {
            let Some(t) = live.iter().find(|t| t.id == leaf) else {
                continue;
            };
            if !claimed.insert(t.id.as_str()) {
                continue;
            }
            let ws = workspaces.iter().find(|w| w.id == rec.workspace_id);
            let status = statuses.get(&t.id);
            out.push(RemotePaneInfo {
                id: t.id.clone(),
                tab_id: rec.id.clone(),
                title: rec
                    .title
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| ws.map(|w| w.name.clone()))
                    .unwrap_or_else(|| "Terminal".to_string()),
                workspace: ws.map(|w| w.name.clone()).unwrap_or_default(),
                state: status.and_then(|s| s.state.clone()),
                runtime: status.and_then(|s| s.runtime.clone()),
                unclaimed: false,
            });
        }
    }
    let mut orphans: Vec<&crate::pty::TermInfo> = live
        .iter()
        .filter(|t| !claimed.contains(t.id.as_str()))
        .collect();
    orphans.sort_by(|a, b| a.id.cmp(&b.id));
    for t in orphans {
        let ws = workspaces.iter().find(|w| w.id == t.workspace_id);
        let status = statuses.get(&t.id);
        out.push(RemotePaneInfo {
            id: t.id.clone(),
            tab_id: String::new(),
            title: ws
                .map(|w| w.name.clone())
                .unwrap_or_else(|| "Terminal".to_string()),
            workspace: ws.map(|w| w.name.clone()).unwrap_or_default(),
            state: status.and_then(|s| s.state.clone()),
            runtime: status.and_then(|s| s.runtime.clone()),
            unclaimed: true,
        });
    }
    out
}

fn pane_list(app: &tauri::AppHandle) -> Vec<RemotePaneInfo> {
    let state = app.state::<AppStateManager>().get_state();
    let statuses = crate::runtime::latest_runtime_statuses();
    let live = app.state::<crate::pty::PtyManager>().live_terms();
    build_pane_list(&state.open_tabs, &live, &state.workspaces, &statuses)
}

/* workspaces the phone may target when it creates its own session */
fn workspace_list(app: &tauri::AppHandle) -> Vec<serde_json::Value> {
    let state = app.state::<AppStateManager>().get_state();
    state
        .workspaces
        .iter()
        .map(|w| json!({"id": w.id, "name": w.name}))
        .collect()
}

/* the pane list and the workspace list travel together: both feed the
phone's session list and its create-session sheet */
fn panes_msg(app: &tauri::AppHandle) -> String {
    js(&json!({
        "t": "panes",
        "panes": pane_list(app),
        "workspaces": workspace_list(app),
    }))
}

/* ---------------- remote page asset ---------------- */

const PAGE_FALLBACK: &str = "<!doctype html><meta charset=utf-8><title>Bentomux remote</title>\
<h1>Bentomux remote</h1><p>Pairing page not found (remote-page.html resource missing).</p>";

fn remote_page_html(app: &tauri::AppHandle) -> String {
    /* `tauri dev` copies resources/ into target/<profile>/_up_/resources/ at
    build time and the copy is what the phone gets, so an edit to the page
    would sit invisible until a cargo rebuild. The source file wins when the
    debug build can still see it; a release bundle only has the copy. */
    if cfg!(debug_assertions) {
        if let Ok(cwd) = std::env::current_dir() {
            if let Ok(html) = std::fs::read_to_string(cwd.join("../resources/remote-page.html")) {
                return html;
            }
        }
    }
    app.path()
        .resolve("../resources/remote-page.html", BaseDirectory::Resource)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_else(|| PAGE_FALLBACK.to_string())
}

/* ---------------- http + ws handlers (axum) ---------------- */

#[derive(Clone)]
struct WsCtx {
    token: Arc<String>,
    sessions: Arc<Sessions>,
    out: tokio::sync::broadcast::Sender<RemoteMsg>,
    app: tauri::AppHandle,
}

/* ---------------- auth: cookie sessions + rate limits ---------------- */

/* byte-wise compare; the token length is fixed and public, the bytes are what
must not be guessable one byte at a time */
fn ct_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

/* fixed-window counter: no dependency, and enough to stop a leaked URL from
hammering the socket or grinding the pairing token */
struct RateLimit {
    start: Instant,
    count: u32,
    max: u32,
    window: Duration,
}

impl RateLimit {
    fn new(max: u32, window: Duration) -> Self {
        Self {
            start: Instant::now(),
            count: 0,
            max,
            window,
        }
    }

    fn allow(&mut self) -> bool {
        let now = Instant::now();
        if now.duration_since(self.start) >= self.window {
            self.start = now;
            self.count = 0;
        }
        self.count += 1;
        self.count <= self.max
    }
}

static AUTH_LIMIT: std::sync::OnceLock<Mutex<RateLimit>> = std::sync::OnceLock::new();

fn auth_allowed() -> bool {
    AUTH_LIMIT
        .get_or_init(|| Mutex::new(RateLimit::new(MAX_AUTH_PER_MIN, Duration::from_secs(60))))
        .lock_recover()
        .allow()
}

/* live browser sessions. Capped and expired so a long-running app cannot
accumulate them; every use slides the expiry forward. */
#[derive(Default)]
struct Sessions {
    map: Mutex<HashMap<String, Instant>>,
}

/* expiry predicate, split out so tests can exercise it with synthetic
instants: Instant - Duration overflows on machines whose uptime is shorter
than the TTL (the Windows monotonic clock starts at boot), so a test cannot
fake an old session by subtraction. */
fn session_live(seen: Instant, now: Instant) -> bool {
    now.duration_since(seen) < SESSION_TTL
}

impl Sessions {
    fn create(&self) -> String {
        let mut map = self.map.lock_recover();
        let now = Instant::now();
        map.retain(|_, seen| session_live(*seen, now));
        while map.len() >= MAX_SESSIONS {
            let Some(oldest) = map
                .iter()
                .min_by_key(|(_, seen)| **seen)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            map.remove(&oldest);
        }
        let id = random_token();
        map.insert(id.clone(), now);
        id
    }

    fn valid(&self, id: &str) -> bool {
        let mut map = self.map.lock_recover();
        let now = Instant::now();
        map.retain(|_, seen| session_live(*seen, now));
        let Some(seen) = map.get_mut(id) else {
            return false;
        };
        *seen = now;
        true
    }
}

fn session_from_cookie(headers: &axum::http::HeaderMap) -> Option<String> {
    let raw = headers.get(axum::http::header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        if let Some((key, value)) = part.split_once('=') {
            if key.trim() == SESSION_COOKIE {
                return Some(value.trim().to_string());
            }
        }
    }
    None
}

fn session_cookie(id: &str, secure: bool) -> String {
    let mut c = format!(
        "{SESSION_COOKIE}={id}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        SESSION_TTL.as_secs()
    );
    if secure {
        c.push_str("; Secure");
    }
    c
}

/* one response for every auth failure: no oracle telling a guesser whether
the token existed, only whether it was right */
fn auth_failed() -> axum::response::Response {
    (
        axum::http::StatusCode::UNAUTHORIZED,
        "Bentomux remote: open the pairing URL shown in Settings \u{2192} Remote.",
    )
        .into_response()
}

#[cfg(test)]
mod ws_auth_regression {
    use super::*;

    #[test]
    fn ct_eq_rejects_missing_and_wrong_tokens() {
        assert!(!ct_eq("", "secret-tok"));
        assert!(!ct_eq("wrong", "secret-tok"));
        assert!(!ct_eq("secret-tol", "secret-tok"));
    }

    #[test]
    fn ct_eq_accepts_exact_token() {
        assert!(ct_eq("secret-tok", "secret-tok"));
    }

    #[test]
    fn cookie_round_trips_and_ignores_other_cookies() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            "theme=dark; bentomux_session=sid-1; other=1"
                .parse()
                .unwrap(),
        );
        assert_eq!(session_from_cookie(&headers).as_deref(), Some("sid-1"));
        assert_eq!(session_from_cookie(&axum::http::HeaderMap::new()), None);
    }

    #[test]
    fn session_expires_and_is_required() {
        let sessions = Sessions::default();
        assert!(!sessions.valid("nope"));
        let id = sessions.create();
        assert!(sessions.valid(&id));
        /* fake a 12-hour-old session. Subtracting from `now` overflows the
        Windows monotonic clock (anchored at boot) on machines with less
        uptime than the TTL — it panicked there — so when the old instant is
        not representable, assert the extracted predicate with synthetic
        instants instead (adding to `now` never underflows). */
        match Instant::now().checked_sub(SESSION_TTL + Duration::from_secs(1)) {
            Some(stale) => {
                sessions.map.lock().unwrap().insert(id.clone(), stale);
                assert!(!sessions.valid(&id));
            }
            None => {
                let now = Instant::now();
                assert!(session_live(now, now));
                assert!(!session_live(
                    now,
                    now + SESSION_TTL + Duration::from_secs(1)
                ));
            }
        }
    }

    #[test]
    fn sessions_are_capped() {
        let sessions = Sessions::default();
        for _ in 0..MAX_SESSIONS + 5 {
            sessions.create();
        }
        assert_eq!(sessions.map.lock().unwrap().len(), MAX_SESSIONS);
    }

    #[test]
    fn rate_limit_closes_the_window() {
        let mut rl = RateLimit::new(2, Duration::from_secs(60));
        assert!(rl.allow());
        assert!(rl.allow());
        assert!(!rl.allow());
    }
}

/* The pairing URL carries the token exactly once. It is traded here for an
HttpOnly session cookie and the browser is redirected to the bare path, so
the token leaves the address bar before the page even renders. */
async fn handle_page(
    AxState(st): AxState<WsCtx>,
    headers: axum::http::HeaderMap,
    axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
) -> impl IntoResponse {
    if let Some(token) = params.get("t") {
        if !auth_allowed() || !ct_eq(token, st.token.as_str()) {
            return auth_failed();
        }
        /* cloudflared terminates TLS and says so; a direct loopback hit is
        plain HTTP, where a Secure cookie would simply be dropped */
        let secure = headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            == Some("https");
        let mut res = axum::http::HeaderMap::new();
        res.insert(axum::http::header::LOCATION, "/".parse().unwrap());
        res.insert(
            axum::http::header::SET_COOKIE,
            session_cookie(&st.sessions.create(), secure)
                .parse()
                .unwrap(),
        );
        return (axum::http::StatusCode::SEE_OTHER, res).into_response();
    }
    if !st
        .sessions
        .valid(&session_from_cookie(&headers).unwrap_or_default())
    {
        return auth_failed();
    }
    (
        axum::http::StatusCode::OK,
        [
            (axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8"),
            /* the page is the app: a phone holding a cached copy after an
            update shows a UI that no longer matches the server */
            (
                axum::http::header::CACHE_CONTROL,
                "no-store, must-revalidate",
            ),
        ],
        remote_page_html(&st.app),
    )
        .into_response()
}

/* the pairing token is never accepted here: a socket has to present the
session cookie the page exchange issued */
async fn handle_ws(
    ws: WebSocketUpgrade,
    AxState(st): AxState<WsCtx>,
    headers: axum::http::HeaderMap,
) -> impl IntoResponse {
    if !st
        .sessions
        .valid(&session_from_cookie(&headers).unwrap_or_default())
    {
        return auth_failed();
    }
    ws.max_message_size(MAX_WS_MESSAGE)
        .max_frame_size(MAX_WS_MESSAGE)
        .on_upgrade(move |socket| client_loop(socket, st))
        .into_response()
}

async fn send_json(sender: &mut SplitSink<WebSocket, Message>, body: String) -> bool {
    sender.send(Message::Text(body)).await.is_ok()
}

async fn client_loop(ws: WebSocket, st: WsCtx) {
    use futures_util::StreamExt;
    let (mut sender, mut receiver) = ws.split();
    /* the panes this phone has open. One socket can hold more than one: a
    desktop with two panes split shows both on the phone, and the set is
    what keeps the counts, the per-pane filters and the writes aligned. */
    let watching: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let mut out_rx = st.out.subscribe();
    /* a phone types in bursts, not floods: anything past this is dropped with
    the connection rather than forwarded into a shell */
    let mut inbound_limit = RateLimit::new(MAX_INBOUND_PER_SEC, Duration::from_secs(1));
    /* cloudflared reaps a connection that carries no bytes for ~100 s, and
    the pane list sits quiet for minutes at a time: ping on our own clock
    so an idle phone screen does not wake up to a dead socket */
    let mut keepalive = tokio::time::interval(Duration::from_secs(25));
    keepalive.tick().await;

    /* everything a fresh client needs: identity, current state */
    send_json(&mut sender, js(&json!({"t": "hello"}))).await;
    send_json(&mut sender, panes_msg(&st.app)).await;
    send_json(
        &mut sender,
        js(&json!({"t": "status", "statuses": crate::runtime::latest_runtime_statuses()})),
    )
    .await;
    for req in crate::bridge::pending_approvals() {
        send_json(&mut sender, js(&json!({"t": "approval", "req": req}))).await;
    }

    loop {
        tokio::select! {
            inbound = receiver.next() => {
                let Some(incoming) = inbound else { break };
                let msg = match incoming { Ok(m) => m, Err(_) => break };
                match msg {
                    Message::Text(text) => {
                        if !inbound_limit.allow() {
                            break;
                        }
                        handle_incoming(text, &watching, &mut sender, &st.app).await
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            out = out_rx.recv() => {
                match out {
                    Ok(RemoteMsg::View { pane_id: p, text, html, before, rows, cols, alt, mouse }) => {
                        if watching.lock_recover().contains(&p) {
                            let msg = json!({
                                "t": "view", "paneId": p, "text": text, "html": html,
                                "before": before, "rows": rows, "cols": cols, "alt": alt,
                                "mouse": mouse,
                            });
                            if !send_json(&mut sender, js(&msg)).await {
                                break;
                            }
                        }
                    }
                    Ok(RemoteMsg::Gone { pane_id: p }) => {
                        if watching.lock_recover().remove(&p) {
                            unwatch(&p);
                            emit_watched(&st.app);
                            forget_grid(&p);
                            if !send_json(&mut sender, js(&json!({"t": "gone", "paneId": p}))).await { break; }
                        }
                    }
                    Ok(RemoteMsg::Json(body)) => {
                        if !send_json(&mut sender, body).await { break; }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = keepalive.tick() => {
                if sender.send(Message::Ping(Vec::new())).await.is_err() { break; }
            }
        }
    }
    /* a dropped socket must not leave its watches behind, or the tick keeps
    re-serializing panes nobody is looking at — and its grid holds die with
    it, so the desktop panes get their own size back */
    let still: Vec<String> = watching.lock_recover().iter().cloned().collect();
    for p in &still {
        unwatch(p);
        release_watch(&st.app, p);
    }
    if !still.is_empty() {
        emit_watched(&st.app);
    }
}

/* ids of panes that currently exist and are alive; a remote client may only
watch or type into one of these */
fn live_panes(app: &tauri::AppHandle) -> Vec<String> {
    app.state::<crate::pty::PtyManager>()
        .live_terms()
        .into_iter()
        .map(|t| t.id)
        .collect()
}

/* one fresh full render pushed to this socket: the on-demand path both for
a fresh watch and after a phone resize (the tick only renders panes whose
output is moving, and a resized idle pane would otherwise show stale
geometry until its next byte). snapshot_html waits on the daemon for up to
REQUEST_TIMEOUT, so it runs on the blocking pool: a stalled daemon must not
tie up a runtime worker. An empty cache (stale daemon, raced attach) falls
back to a direct daemon read instead of sending a blank view. */
async fn push_view(
    app: &tauri::AppHandle,
    pane_id: &str,
    sender: &mut SplitSink<WebSocket, Message>,
) {
    let app_owned = app.clone();
    let pid_owned = pane_id.to_string();
    let snap = tauri::async_runtime::spawn_blocking(move || {
        app_owned
            .state::<crate::pty::PtyManager>()
            .snapshot_html(&pid_owned)
    })
    .await
    .ok()
    .flatten();
    let (text, html, grid, alt, mouse) = match snap {
        /* fresh full render wins: cache can hold a text-only tick snapshot
        whose html is still empty */
        Some(s) if !s.html.is_empty() => {
            crate::detect::screen::update_snapshot(pane_id, s.clone());
            (s.text, s.html, (s.rows, s.cols), s.alt_screen, s.mouse)
        }
        _ => (
            crate::detect::screen::screen_dump(pane_id),
            crate::detect::screen::screen_dump_html(pane_id),
            crate::detect::screen::snapshot_grid(pane_id),
            crate::detect::screen::screen_alt(pane_id),
            crate::detect::screen::screen_mouse(pane_id),
        ),
    };
    let before = backlog_text(pane_id);
    let body = js(&json!({
        "t": "view", "paneId": pane_id, "text": text, "html": html,
        "before": before, "rows": grid.0, "cols": grid.1, "alt": alt,
        "mouse": mouse,
    }));
    let _ = sender.send(Message::Text(body)).await;
}

/* strict wire messages from the phone; anything malformed is ignored.
"write" is full control — it types into the pane this connection is
currently watching. */
async fn handle_incoming(
    text: String,
    watching: &Arc<Mutex<HashSet<String>>>,
    sender: &mut SplitSink<WebSocket, Message>,
    app: &tauri::AppHandle,
) {
    let parsed: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return,
    };
    let Some(m) = parsed.as_object() else { return };
    match m.get("t").and_then(|v| v.as_str()) {
        Some("watch") => {
            if let Some(pid) = m.get("paneId").and_then(|v| v.as_str()) {
                if !live_panes(app).iter().any(|id| id == pid) {
                    return;
                }
                /* one viewer pane per connection: switching pills releases
                the previous pane's watch and its grid hold in the same
                step, so a phone that forgets to unwatch still cannot pin a
                desktop pane's size forever */
                let released: Vec<String> = watching
                    .lock_recover()
                    .iter()
                    .filter(|p| p.as_str() != pid)
                    .cloned()
                    .collect();
                for p in released {
                    if watching.lock_recover().remove(&p) {
                        unwatch(&p);
                        release_watch(app, &p);
                    }
                }
                /* re-watching the same pane must not double its count */
                if watching.lock_recover().insert(pid.to_string()) {
                    watch(pid);
                }
                emit_watched(app);
                push_view(app, pid, sender).await;
            }
        }
        Some("unwatch") => {
            /* with a paneId it releases just that one; without one it
            releases everything this socket holds */
            let wanted = m.get("paneId").and_then(|v| v.as_str());
            let released: Vec<String> = watching
                .lock_recover()
                .iter()
                .filter(|p| wanted.is_none_or(|w| w == p.as_str()))
                .cloned()
                .collect();
            for p in released {
                if watching.lock_recover().remove(&p) {
                    unwatch(&p);
                    release_watch(app, &p);
                }
            }
            emit_watched(app);
        }
        Some("write") => {
            let pid = m.get("paneId").and_then(|v| v.as_str());
            let data = m.get("data").and_then(|v| v.as_str());
            let live = live_panes(app);
            if let Some((pid, data)) = valid_write(&watching.lock_recover(), pid, data, &live) {
                let _ = app.state::<crate::pty::PtyManager>().write_term(pid, data);
            }
        }
        Some("resize") => {
            /* the phone asserts its viewport grid on a pane it watches; the
            desktop's own resizes are held off until the viewer leaves */
            let pid = m.get("paneId").and_then(|v| v.as_str());
            let cols = m.get("cols").and_then(|v| v.as_u64()).unwrap_or(0);
            let rows = m.get("rows").and_then(|v| v.as_u64()).unwrap_or(0);
            let live = live_panes(app);
            /* bind first: the guard must drop before the await below */
            let target = valid_grid_target(&watching.lock_recover(), pid, cols, rows, &live);
            if let Some(pid) = target {
                phone_grids()
                    .lock_recover()
                    .insert(pid.to_string(), (cols as u16, rows as u16));
                let _ = app.state::<crate::pty::PtyManager>().resize_term(
                    pid,
                    cols as u16,
                    rows as u16,
                );
                push_view(app, pid, sender).await;
            }
        }
        Some("create") => {
            /* a session the desktop does not know about: spawned by the
            phone, in a workspace it picked, at the phone's grid. It shows
            up in the pill list as an unclaimed session. */
            let wsid = m.get("workspaceId").and_then(|v| v.as_str());
            let cols = m.get("cols").and_then(|v| v.as_u64()).unwrap_or(0);
            let rows = m.get("rows").and_then(|v| v.as_u64()).unwrap_or(0);
            let ws = app
                .state::<AppStateManager>()
                .get_state()
                .workspaces
                .into_iter()
                .find(|w| Some(w.id.as_str()) == wsid);
            let Some(ws) = ws else { return };
            if !valid_grid(cols, rows) {
                return;
            }
            /* create_term waits on the daemon for the new id: blocking pool */
            let app_owned = app.clone();
            let ws_id = ws.id.clone();
            let ws_path = ws.path.clone();
            let created = tauri::async_runtime::spawn_blocking(move || {
                app_owned
                    .state::<crate::pty::PtyManager>()
                    .create_term(&ws_id, &ws_path, None)
            })
            .await
            .ok();
            match created {
                Some(Ok(id)) => {
                    phone_grids()
                        .lock_recover()
                        .insert(id.clone(), (cols as u16, rows as u16));
                    let _ = app.state::<crate::pty::PtyManager>().resize_term(
                        &id,
                        cols as u16,
                        rows as u16,
                    );
                }
                other => {
                    let message = other
                        .and_then(|r| r.err())
                        .unwrap_or_else(|| "session could not be created".to_string());
                    let body = js(&json!({"t": "error", "code": "create", "message": message}));
                    let _ = sender.send(Message::Text(body)).await;
                }
            }
        }
        Some("close") => {
            /* only sessions the desktop does not claim may be closed from
            the phone: a desktop pane's lifecycle belongs to the desktop */
            let Some(pid) = m.get("paneId").and_then(|v| v.as_str()) else {
                return;
            };
            if !live_panes(app).iter().any(|id| id == pid) {
                return;
            }
            if pane_is_claimed(app, pid) {
                return;
            }
            forget_grid(pid);
            let _ = app.state::<crate::pty::PtyManager>().kill_term(pid);
            /* the exit broadcast refreshes the phone's pill list */
        }
        Some("approve") => {
            let rid = m
                .get("requestId")
                .and_then(|v| v.as_str())
                .map(String::from);
            let decision = m.get("decision").and_then(|v| v.as_str());
            if let (Some(rid), Some(dec @ ("allow" | "deny"))) = (rid, decision) {
                crate::bridge::resolve_approval(&rid, dec == "allow");
            }
        }
        _ => {}
    }
}

/* true when a desktop tab's split tree contains this pane: such a pane's
lifecycle (create, close, layout) belongs to the desktop */
fn pane_is_claimed(app: &tauri::AppHandle, pane_id: &str) -> bool {
    use crate::split_tree::{leaf_node, tree_has_leaf};
    let state = app.state::<AppStateManager>().get_state();
    state.open_tabs.iter().any(|r| {
        let tree = r.split_tree.clone().unwrap_or_else(|| leaf_node(&r.id));
        tree_has_leaf(&tree, pane_id)
    })
}

/* a write is only delivered when it targets a pane this connection may type
into, that pane is still live, and the payload is bounded. `prompt` passes
the pane twice so it can name its own target: the session tab is not a
watch, and the pty it types into is the same one either way. */
fn valid_write<'a>(
    watching: &HashSet<String>,
    pane_id: Option<&'a str>,
    data: Option<&'a str>,
    live: &[String],
) -> Option<(&'a str, &'a str)> {
    let pid = pane_id?;
    let data = data?;
    /* the token is shell authority, so a write is only ever accepted for a
    pane this same socket already asked to watch */
    if !watching.contains(pid) || data.is_empty() || data.len() > MAX_WRITE_BYTES {
        return None;
    }
    if !live.iter().any(|id| id == pid) {
        return None;
    }
    Some((pid, data))
}

/* a phone-asserted grid follows the same rules as a write: the pane must be
one this connection watches, still live, and the numbers sane */
fn valid_grid_target<'a>(
    watching: &HashSet<String>,
    pane_id: Option<&'a str>,
    cols: u64,
    rows: u64,
    live: &[String],
) -> Option<&'a str> {
    let pid = pane_id?;
    if !watching.contains(pid) || !valid_grid(cols, rows) {
        return None;
    }
    if !live.iter().any(|id| id == pid) {
        return None;
    }
    Some(pid)
}

#[cfg(test)]
mod watch_registry {
    use super::*;

    /* global state, so each case uses its own pane ids */
    #[test]
    fn counts_per_connection_and_drops_at_zero() {
        watch("w-1");
        watch("w-1");
        assert!(is_watched("w-1"));
        unwatch("w-1");
        assert!(is_watched("w-1"), "a second phone is still watching");
        unwatch("w-1");
        assert!(!is_watched("w-1"));
        /* an unbalanced release must not resurrect or wrap the count */
        unwatch("w-1");
        assert!(!is_watched("w-1"));
        assert!(!is_watched("w-unknown"));
    }
}

#[cfg(test)]
mod write_validation {
    use super::*;

    fn live() -> Vec<String> {
        vec!["t-1".to_string(), "t-2".to_string()]
    }

    fn w(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn rejects_missing_or_empty_write() {
        let l = live();
        assert!(valid_write(&w(&["t-1"]), None, Some("ls"), &l).is_none());
        assert!(valid_write(&w(&["t-1"]), Some("t-1"), None, &l).is_none());
        assert!(valid_write(&w(&["t-1"]), Some("t-1"), Some(""), &l).is_none());
    }

    #[test]
    fn rejects_a_pane_this_connection_is_not_watching() {
        let l = live();
        assert!(valid_write(&w(&[]), Some("t-1"), Some("ls"), &l).is_none());
        assert!(valid_write(&w(&["t-1"]), Some("t-2"), Some("ls"), &l).is_none());
    }

    #[test]
    fn rejects_a_pane_that_is_not_live() {
        assert!(valid_write(&w(&["t-9"]), Some("t-9"), Some("ls"), &live()).is_none());
    }

    #[test]
    fn rejects_an_oversized_payload() {
        let big = "a".repeat(MAX_WRITE_BYTES + 1);
        assert!(valid_write(&w(&["t-1"]), Some("t-1"), Some(&big), &live()).is_none());
    }

    #[test]
    fn accepts_the_watched_live_pane() {
        let (pid, data) =
            valid_write(&w(&["t-1"]), Some("t-1"), Some("ls -la\r"), &live()).expect("valid");
        /* the second pane of a split desktop is watched too, so it takes
        input the same way the first one does */
        valid_write(&w(&["t-1", "t-2"]), Some("t-2"), Some("ls\r"), &live()).expect("valid");
        assert_eq!(pid, "t-1");
        assert_eq!(data, "ls -la\r");
    }
}

/* ---------------- feeds (pty ticks, approvals, runtime status) ---------------- */

fn broadcast(msg: RemoteMsg) {
    if let Some(tx) = current_out().lock_recover().as_ref() {
        let _ = tx.send(msg);
    }
}

/* ---------------- grid arbitration ----------------
One pty runs one grid, but the phone and the desktop want different sizes.
While a phone watches a pane it asserts its viewport grid; the desktop's
resize requests for that pane are then held off and its pane letterboxes at
the pty grid (the desktop half lives in shared/remote-grid.ts). The
desktop's desired grid is remembered on every resize request, and the last
viewer leaving restores it. */

static PHONE_GRIDS: std::sync::OnceLock<Mutex<HashMap<String, (u16, u16)>>> =
    std::sync::OnceLock::new();
fn phone_grids() -> &'static Mutex<HashMap<String, (u16, u16)>> {
    PHONE_GRIDS.get_or_init(|| Mutex::new(HashMap::new()))
}

static DESK_GRIDS: std::sync::OnceLock<Mutex<HashMap<String, (u16, u16)>>> =
    std::sync::OnceLock::new();
fn desk_grids() -> &'static Mutex<HashMap<String, (u16, u16)>> {
    DESK_GRIDS.get_or_init(|| Mutex::new(HashMap::new()))
}

/* ---------------- scrollback backlog ---------------------------------
The daemon's vt100 screen parser only holds the visible screen, so the
wire alone gives the phone nothing to scroll back through. The desktop
renderer owns the full history in its xterm buffer, so it periodically
pushes the lines above the live screen (see src/src/views/
remote-backlog.ts) through push_remote_backlog; push_dirty attaches the
stored text to every View frame as `before`. */

static BACKLOGS: std::sync::OnceLock<Mutex<HashMap<String, String>>> = std::sync::OnceLock::new();
fn backlogs() -> &'static Mutex<HashMap<String, String>> {
    BACKLOGS.get_or_init(|| Mutex::new(HashMap::new()))
}

/* keep the tail of the history: the lines nearest the screen are the ones
the phone reads first, and the cap bounds a pane's wire cost */
const BACKLOG_MAX_BYTES: usize = 64 * 1024;

pub fn store_backlog(pane_id: &str, text: &str) {
    let mut map = backlogs().lock_recover();
    if text.is_empty() {
        map.remove(pane_id);
        return;
    }
    let stored = if text.len() > BACKLOG_MAX_BYTES {
        /* cut from the front, then drop the partial first line the slice
        may have landed in the middle of */
        let mut cut = &text[text.len() - BACKLOG_MAX_BYTES..];
        if let Some(pos) = cut.find('\n') {
            cut = &cut[pos + 1..];
        }
        cut.to_string()
    } else {
        text.to_string()
    };
    map.insert(pane_id.to_string(), stored);
}

fn backlog_text(pane_id: &str) -> String {
    backlogs()
        .lock_recover()
        .get(pane_id)
        .cloned()
        .unwrap_or_default()
}

/* bounds for a phone-asserted grid; the daemon clamps to 2x2 anyway, but
the wire format is checked before it leaves this module */
const MIN_GRID: u64 = 2;
const MAX_GRID: u64 = 500;

fn valid_grid(cols: u64, rows: u64) -> bool {
    (MIN_GRID..=MAX_GRID).contains(&cols) && (MIN_GRID..=MAX_GRID).contains(&rows)
}

/* the desktop asked for this grid; remembered even while a viewer holds the
pane, so release restores what the desktop last wanted, not something stale */
pub fn remember_desktop_grid(pane_id: &str, cols: u16, rows: u16) {
    if cols as u64 >= MIN_GRID && rows as u64 >= MIN_GRID {
        desk_grids()
            .lock_recover()
            .insert(pane_id.to_string(), (cols, rows));
    }
}

/* a remote viewer currently owns this pane's grid: desktop resizes wait */
pub fn grid_held_by_remote(pane_id: &str) -> bool {
    phone_grids().lock_recover().contains_key(pane_id)
}

/* the last viewer left: drop the hold and hand back the desktop's grid */
fn release_grid(pane_id: &str) -> Option<(u16, u16)> {
    let held = phone_grids().lock_recover().remove(pane_id).is_some();
    if held {
        desk_grids().lock_recover().get(pane_id).copied()
    } else {
        None
    }
}

/* called on every path that stops a connection watching a pane; restores
the desktop grid only when no other connection still watches it */
fn release_watch(app: &tauri::AppHandle, pane_id: &str) {
    if is_watched(pane_id) {
        return;
    }
    if let Some((cols, rows)) = release_grid(pane_id) {
        let _ = app
            .state::<crate::pty::PtyManager>()
            .resize_term(pane_id, cols, rows);
    }
}

/* the pane is gone: nothing to restore, drop both memories */
fn forget_grid(pane_id: &str) {
    phone_grids().lock_recover().remove(pane_id);
    desk_grids().lock_recover().remove(pane_id);
}

/* ---------------- watched-pane registry ----------------
The mirror only renders what somebody is actually looking at. Counted per
connection (two phones may watch one pane) and released on unwatch, on
socket close and on stop_remote — a leaked count would keep a pane
re-serializing for the rest of the session. */
fn watched() -> &'static Mutex<HashMap<String, u32>> {
    static WATCHED: std::sync::OnceLock<Mutex<HashMap<String, u32>>> = std::sync::OnceLock::new();
    WATCHED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn watch(pane_id: &str) {
    *watched()
        .lock_recover()
        .entry(pane_id.to_string())
        .or_insert(0) += 1;
}

fn unwatch(pane_id: &str) {
    let mut map = watched().lock_recover();
    if let Some(n) = map.get_mut(pane_id) {
        *n = n.saturating_sub(1);
        if *n == 0 {
            map.remove(pane_id);
        }
    }
}

/* the desktop needs to know which panes a phone is holding: it blurs those
panes and overlays "open on your phone". Full id set every time — idempotent,
no drift. Call after every watch-set mutation (watch/unwatch batch, socket
close, stop_remote). */
fn emit_watched(app: &tauri::AppHandle) {
    let ids: Vec<String> = watched().lock_recover().keys().cloned().collect();
    let _ = tauri::Emitter::emit(app, "remote:watching", ids);
}

fn is_watched(pane_id: &str) -> bool {
    watched().lock_recover().contains_key(pane_id)
}

/* serialize each dirty pane once per tick, and only for panes a phone is
watching: the old path re-serialized every busy pane and pushed it to every
socket four times a second, which is where the phone-side lag came from.
HashSet dedups so a busy pane fires once, not once per on_term_data.
The frame is a fresh full render — the daemon's hot tick is text-only and
the cache would hand back a stale, mis-colored one. Identical frames are
dropped, so an idle pane costs nothing on the wire or in the DOM. */
fn push_dirty(
    app: &tauri::AppHandle,
    dirty: &Arc<Mutex<std::collections::HashSet<String>>>,
    last: &Mutex<HashMap<String, (usize, String)>>,
) {
    let pending: Vec<String> = dirty
        .lock_recover()
        .drain()
        .filter(|id| is_watched(id))
        .collect();
    if pending.is_empty() {
        return;
    }
    let pty = app.state::<crate::pty::PtyManager>();
    let mut last = last.lock_recover();
    for pane_id in pending {
        /* ponytail: one blocking daemon round trip per watched pane per tick,
        on a dedicated thread — a stalled daemon delays the mirror only */
        let (text, html, grid) = match pty.snapshot_html(&pane_id) {
            Some(s) => {
                crate::detect::screen::update_snapshot(&pane_id, s.clone());
                (s.text, s.html, (s.rows, s.cols))
            }
            /* pane gone or daemon unreachable: plain text beats a stale
            colored frame — right content without color beats wrong */
            None => (
                crate::detect::screen::screen_dump(&pane_id),
                String::new(),
                crate::detect::screen::snapshot_grid(&pane_id),
            ),
        };
        /* the backlog rides along in the diff: it changes (scrollback scrolls
        off) exactly when new lines land, but a reflow can move it alone */
        let before = backlog_text(&pane_id);
        let key = (before.len(), text.clone());
        if last.get(&pane_id).map(|prev| prev == &key).unwrap_or(false) {
            continue;
        }
        last.insert(pane_id.clone(), key);
        let alt = crate::detect::screen::screen_alt(&pane_id);
        let mouse = crate::detect::screen::screen_mouse(&pane_id);
        broadcast(RemoteMsg::View {
            pane_id,
            text,
            html,
            before,
            rows: grid.0,
            cols: grid.1,
            alt,
            mouse,
        });
    }
}

/* bridge + runtime deliver via push callbacks; wire them once. Each reads
CURRENT_OUT so a restart reuses the live channel without re-subscribing. */
fn ensure_feeds() {
    FEEDS_ONCE.call_once(|| {
        crate::bridge::on_approval_created(move |req| {
            broadcast(RemoteMsg::Json(js(&json!({"t": "approval", "req": req}))));
        });
        crate::bridge::on_approval_closed(move |request_id| {
            broadcast(RemoteMsg::Json(js(
                &json!({"t": "approvalClosed", "requestId": request_id}),
            )));
        });
        crate::runtime::on_runtime_update(move |_| {
            broadcast(RemoteMsg::Json(js(
                &json!({"t": "status", "statuses": crate::runtime::latest_runtime_statuses()}),
            )));
        });
    });
}

/* ---------------- start / stop ---------------- */

pub fn start_remote(app: &tauri::AppHandle, state: &AppStateManager) {
    if remote_running() {
        return;
    }
    ensure_feeds();
    let token = ensure_token(state);
    let port = remote_port(&state.get_state().prefs);

    /* bind synchronously so EADDRINUSE surfaces immediately (like the TS
    listen callback that records lastError before resolving). Loopback
    only: the phone path is the cloudflared tunnel, so plain-HTTP LAN
    access is unreachable by construction. */
    let listener = match std::net::TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
            *last_error().lock_recover() = Some(format!("Port {port} is already in use"));
            return;
        }
        Err(e) => {
            *last_error().lock_recover() = Some(e.to_string());
            return;
        }
    };
    /* tokio::net::TcpListener::from_std needs an entered Tokio reactor
    (tokio-rs/tokio#7172) and a live one to register with — this runs
    synchronously on the Tauri command thread, outside the async
    runtime, so enter Tauri's managed runtime handle first. */
    let _guard = tauri::async_runtime::handle().inner().enter();
    if let Err(e) = listener.set_nonblocking(true) {
        *last_error().lock_recover() = Some(e.to_string());
        return;
    }
    let tokio_listener = match tokio::net::TcpListener::from_std(listener) {
        Ok(l) => l,
        Err(e) => {
            *last_error().lock_recover() = Some(e.to_string());
            return;
        }
    };
    *last_error().lock_recover() = None;

    let (out_tx, _) = tokio::sync::broadcast::channel::<RemoteMsg>(256);
    let dirty: Arc<Mutex<std::collections::HashSet<String>>> =
        Arc::new(Mutex::new(std::collections::HashSet::new()));
    let running = Arc::new(AtomicBool::new(true));
    let (kill_tx, kill_rx) = tokio::sync::watch::channel(false);
    *current_out().lock_recover() = Some(out_tx.clone());

    let ctx = WsCtx {
        token: Arc::new(token),
        sessions: Arc::new(Sessions::default()),
        out: out_tx.clone(),
        app: app.clone(),
    };
    let router = Router::new()
        .route("/", get(handle_page))
        .route("/ws", get(handle_ws))
        .with_state(ctx);

    /* subscribe to pty output/exit now (synchronously), move receivers in */
    let app1 = app.clone();
    let d1 = dirty.clone();
    tauri::async_runtime::spawn(async move {
        let mut rx = app1.state::<crate::pty::PtyManager>().on_term_data();
        loop {
            match rx.recv().await {
                Ok((id, _)) => {
                    d1.lock_recover().insert(id);
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => return,
            }
        }
    });
    let d2 = dirty.clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut rx = app2.state::<crate::pty::PtyManager>().on_term_exit();
        loop {
            match rx.recv().await {
                Ok((id, _)) => {
                    d2.lock_recover().remove(&id);
                    /* drop any phone-asserted grid first so the panes push
                    below reports the session as plain unclaimed if the
                    desktop never claimed it */
                    forget_grid(&id);
                    broadcast(RemoteMsg::Json(panes_msg(&app2)));
                    broadcast(RemoteMsg::Gone { pane_id: id });
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => return,
            }
        }
    });
    /* a session created anywhere (phone or desktop) refreshes the phone's
    pill list the moment the daemon confirms its id — the phone never
    polls for new sessions */
    let app4 = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut rx = app4.state::<crate::pty::PtyManager>().on_term_created();
        loop {
            match rx.recv().await {
                Ok(_) => {
                    broadcast(RemoteMsg::Json(panes_msg(&app4)));
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => return,
            }
        }
    });
    /* every daemon-applied resize is a desktop resize candidate; remember
    it unless a remote viewer currently holds the pane's grid */
    let app5 = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut rx = app5.state::<crate::pty::PtyManager>().on_term_grid();
        loop {
            match rx.recv().await {
                /* pty.rs broadcasts (id, rows, cols) — the daemon echoes
                rows first; remember_desktop_grid takes (cols, rows) */
                Ok((id, rows, cols)) => {
                    if !grid_held_by_remote(&id) {
                        remember_desktop_grid(&id, cols, rows);
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => return,
            }
        }
    });

    /* fixed tick while the server runs; exits on stop */
    let d3 = dirty.clone();
    let run3 = running.clone();
    let app3 = app.clone();
    std::thread::spawn(move || {
        let last: Mutex<HashMap<String, (usize, String)>> = Mutex::new(HashMap::new());
        while run3.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(WATCH_TICK_MS));
            push_dirty(&app3, &d3, &last);
        }
    });

    let run_serve = running.clone();
    tauri::async_runtime::spawn(async move {
        let _ = axum::serve(tokio_listener, router)
            .with_graceful_shutdown(async move {
                let mut rx = kill_rx;
                while rx.changed().await.is_ok() && !*rx.borrow() {}
            })
            .await;
        run_serve.store(false, Ordering::SeqCst);
    });

    *server().lock_recover() = Some(ServerState { kill_tx, running });
}

pub fn stop_remote(app: &tauri::AppHandle) {
    /* every socket dies with the server, so release_watch will never run
    for them again: hand each held pane its desktop grid back BEFORE the
    memories are dropped, or the pane letterboxes at the phone grid until
    the daemon itself restarts */
    let held: Vec<String> = phone_grids().lock_recover().keys().cloned().collect();
    for pane_id in held {
        if let Some((cols, rows)) = release_grid(&pane_id) {
            let _ = app
                .state::<crate::pty::PtyManager>()
                .resize_term(&pane_id, cols, rows);
        }
    }
    let Some(st) = server().lock_recover().take() else {
        return;
    };
    let _ = st.kill_tx.send(true);
    st.running.store(false, Ordering::SeqCst);
    *current_out().lock_recover() = None;
    watched().lock_recover().clear();
    *connect_mode().lock_recover() = None;
    emit_watched(app); // the desktop un-blurs every pane it was holding
    phone_grids().lock_recover().clear();
    desk_grids().lock_recover().clear();
    backlogs().lock_recover().clear();
}

// ---------------- cloudflare quick tunnel (public HTTPS) ----------------
// Spawns `cloudflared tunnel --url http://127.0.0.1:<port>` and scrapes
// the assigned https:// trycloudflare.com URL from its stderr. Gives
// phones a real CA-signed cert with zero local trust setup, at the cost
// of routing traffic through Cloudflare's edge instead of staying on
// LAN — the pairing token is still required on every request, so a
// leaked tunnel URL alone can't reach anything.

struct TunnelState {
    child: std::process::Child,
    url: Arc<Mutex<Option<String>>>,
}

static TUNNEL: std::sync::OnceLock<Mutex<Option<TunnelState>>> = std::sync::OnceLock::new();
fn tunnel() -> &'static Mutex<Option<TunnelState>> {
    TUNNEL.get_or_init(|| Mutex::new(None))
}

static TUNNEL_ERROR: std::sync::OnceLock<Mutex<Option<String>>> = std::sync::OnceLock::new();
fn tunnel_error() -> &'static Mutex<Option<String>> {
    TUNNEL_ERROR.get_or_init(|| Mutex::new(None))
}

/* A quick-tunnel hostname stops resolving the moment its cloudflared exits,
so a tunnel that died must not keep handing out a URL — and must not keep
`start_tunnel`'s guard closed either, or the app can never replace it. Poll
the child: alive keeps everything, exited drops the state. A poll error
counts as alive so a tunnel we cannot inspect is never dropped — a wrongly
reaped one would leave a running cloudflared behind that nobody holds.
Split out from `tunnel_running` so the rule is testable. */
fn reap_and_alive(g: &mut Option<TunnelState>) -> bool {
    let alive = g
        .as_mut()
        .is_some_and(|t| t.child.try_wait().ok().flatten().is_none());
    if !alive {
        *g = None;
    }
    alive
}

pub fn tunnel_url() -> Option<String> {
    let mut g = tunnel().lock_recover();
    if !reap_and_alive(&mut g) {
        return None;
    }
    g.as_ref().and_then(|t| t.url.lock_recover().clone())
}

pub fn tunnel_running() -> bool {
    reap_and_alive(&mut tunnel().lock_recover())
}

/* scrapes a `https://...trycloudflare.com` URL out of a cloudflared log line */
fn parse_tunnel_url(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let rest = &line[start..];
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '|')
        .unwrap_or(rest.len());
    let url = &rest[..end];
    url.contains(".trycloudflare.com").then(|| url.to_string())
}

fn cloudflared_target() -> Option<&'static str> {
    if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Some("darwin-x86_64")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("darwin-aarch64")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("linux-x86_64")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some("linux-aarch64")
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("windows-x86_64")
    } else {
        None
    }
}

fn cloudflared_resource_path(
    resource_dir: &Path,
    target: &str,
    windows: bool,
) -> std::path::PathBuf {
    resource_dir
        .join("cloudflared")
        .join(target)
        .join(if windows {
            "cloudflared.exe"
        } else {
            "cloudflared"
        })
}

/* the gzipped form of the same path: what the bundler actually ships (39.8 MB
raw -> 20.3 MB gzipped on darwin-x86_64, 37.1 -> 18.5 on darwin-aarch64) */
fn cloudflared_gz_resource_path(
    resource_dir: &Path,
    target: &str,
    windows: bool,
) -> std::path::PathBuf {
    let mut p = cloudflared_resource_path(resource_dir, target, windows).into_os_string();
    p.push(".gz");
    PathBuf::from(p)
}

/* the bundler declares this resource as `../resources/cloudflared/...` and stores
`..` components as `_up_`, so the packaged lookup has to go through
`PathResolver::resolve` (which applies the same rewrite). Joining
`resource_dir()` directly lands on `Resources/cloudflared/...` — a path that
never exists in an installed build — and the tunnel then reports
"cloudflared is not bundled for this platform". */
fn cloudflared_resource_rel(target: &str, windows: bool) -> String {
    format!(
        "../resources/cloudflared/{target}/{}",
        if windows {
            "cloudflared.exe"
        } else {
            "cloudflared"
        }
    )
}

fn cloudflared_resource_rel_gz(target: &str, windows: bool) -> String {
    format!("{}.gz", cloudflared_resource_rel(target, windows))
}

/* identifies the exact source file a cached binary was inflated from, so an
app update that ships a new cloudflared re-inflates instead of reusing the
stale binary. Length + mtime is enough: this is a build artifact inside the
signed bundle, not untrusted input. */
fn source_stamp(gz: &Path) -> Option<String> {
    let meta = std::fs::metadata(gz).ok()?;
    let nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!("{}:{nanos}", meta.len()))
}

/* inflate `gz` to `bin`, chmod +x, and record the source stamp. Writes to a
process-unique temp file and renames, so a concurrent inflate or a crash
never leaves a truncated executable behind. */
fn inflate_to(gz: &Path, bin: &Path, stamp: &Path) -> std::io::Result<()> {
    let name = bin
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "cloudflared".to_string());
    let tmp = bin.with_file_name(format!("{name}.{}.tmp", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut input = flate2::read::GzDecoder::new(std::fs::File::open(gz)?);
        let mut out = std::fs::File::create(&tmp)?;
        std::io::copy(&mut input, &mut out)?;
        out.sync_all()?;
        drop(out);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        }
        std::fs::rename(&tmp, bin)?;
        std::fs::write(stamp, source_stamp(gz).unwrap_or_default())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/* return an executable path for the bundled cloudflared, inflating the shipped
.gz into the app cache once (and again whenever the bundled copy changes).
ponytail: dev and installed builds share this cache dir, so alternating
between them re-inflates each time; give it its own subdir if that ever
matters. Windows also fails the rename if the installed app is running. */
fn unpack_cloudflared(
    app: &tauri::AppHandle,
    target: &str,
    is_win: bool,
    gz: &Path,
) -> Option<String> {
    let name = if is_win {
        "cloudflared.exe"
    } else {
        "cloudflared"
    };
    let dir = app
        .path()
        .app_cache_dir()
        .ok()?
        .join("cloudflared")
        .join(target);
    let bin = dir.join(name);
    let stamp = dir.join("source.meta");
    let source = source_stamp(gz)?;
    if bin.is_file() && std::fs::read_to_string(&stamp).is_ok_and(|s| s == source) {
        return Some(bin.to_string_lossy().into_owned());
    }
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[bentomux] cloudflared cache dir {}: {e}", dir.display());
        return None;
    }
    if let Err(e) = inflate_to(gz, &bin, &stamp) {
        eprintln!("[bentomux] failed to inflate bundled {}: {e}", gz.display());
        return None;
    }
    Some(bin.to_string_lossy().into_owned())
}

fn bundled_cloudflared(app: &tauri::AppHandle) -> Option<String> {
    let target = cloudflared_target()?;
    let is_win = cfg!(target_os = "windows");
    /* resolve() applies the bundler's `..` -> `_up_` rewrite, so the packaged
    dir has to come from a resolved path rather than resource_dir() */
    let mut packed: Vec<PathBuf> = Vec::new();
    if let Ok(p) = app.path().resolve(
        cloudflared_resource_rel_gz(target, is_win),
        BaseDirectory::Resource,
    ) {
        packed.push(p);
    }
    /* dev fallback: during `tauri dev` resourceDir is the temp bundle dir, so
    also try the repo layout relative to the executable / cwd. The repo
    holds the same .gz the bundle does (prepare:cloudflared removes the raw
    binary), so dev exercises the inflate path in production too. */
    for base in [
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources"),
        std::env::current_dir()
            .unwrap_or_default()
            .join("resources"),
    ] {
        packed.push(cloudflared_gz_resource_path(&base, target, is_win));
    }
    packed
        .into_iter()
        .filter(|p| p.is_file())
        .find_map(|gz| unpack_cloudflared(app, target, is_win, &gz))
}

/* A normal quit already calls stop_tunnel (see lib.rs RunEvent::ExitRequested).
An abnormal one cannot: a crash, a force quit or a logout kills the app
without running any of that, and its cloudflared goes on serving a public
URL for a port nothing listens on — the old pairing QR answers 502 forever
and the next launch finds the port taken. No portable API ties a child to
its parent's death, so the next launch reclaims its own instead: a
cloudflared aimed at our port whose parent is init is an orphan by
construction, and a tunnel a live app is still using has a real parent. */
fn reap_orphaned_tunnels(port: u16, token: Option<&str>) {
    #[cfg(windows)]
    let _ = (port, token); // no `ps` on Windows; the tunnel dies with its console there
    #[cfg(not(windows))]
    {
        let target = format!("http://127.0.0.1:{port}");
        let Ok(list) = std::process::Command::new("ps")
            .args(["-eo", "pid=,ppid=,args="])
            .output()
        else {
            return;
        };
        for line in String::from_utf8_lossy(&list.stdout).lines() {
            if let Some(pid) = orphan_tunnel_pid(line, &target, token) {
                let _ = std::process::Command::new("kill")
                    .arg(pid.to_string())
                    .status();
            }
        }
    }
}

/* the pid of a cloudflared serving `target` (quick tunnel) or running with
`token` (named tunnel) that has no parent left to kill it. Split out from the
process list so the rule is testable. Windows has no `ps`, so the reaper and
this rule only exist on the unix side. */
#[cfg(not(windows))]
fn orphan_tunnel_pid(line: &str, target: &str, token: Option<&str>) -> Option<u32> {
    let mut field = line.split_whitespace();
    let pid: u32 = field.next()?.parse().ok()?;
    let ppid: u32 = field.next()?.parse().ok()?;
    if ppid != 1 {
        return None; // still owned by a running app
    }
    let args = field.collect::<Vec<_>>().join(" ");
    if !args.contains("cloudflared") {
        return None;
    }
    let quick = args.contains(target);
    let named = token.is_some_and(|t| !t.is_empty() && args.contains(t));
    (quick || named).then_some(pid)
}

/* the cloudflared argument list for the two modes: quick tunnel (port URL,
hostname assigned by Cloudflare on stderr) vs named tunnel (dashboard token,
stable hostname the user routed). Split out so both shapes stay testable. */
fn tunnel_args(port: u16, named: Option<(&str, &str)>) -> Vec<String> {
    match named {
        Some((token, _host)) => vec![
            "tunnel".into(),
            "run".into(),
            "--token".into(),
            token.into(),
        ],
        None => vec![
            "tunnel".into(),
            "--url".into(),
            format!("http://127.0.0.1:{port}"),
        ],
    }
}

/* what the panel should say when a named-tunnel cloudflared exits. Named mode
presets the URL, so the quick-tunnel "no URL printed" rule can't fire there;
a named child that never registered (bad token, unreachable edge) would
otherwise leave the panel stuck on "Starting..." forever. Success is decided
by cloudflared's own log lines, not by absence of error lines. */
fn named_exit_error(registered: bool, last_error_line: Option<&str>) -> Option<String> {
    if registered {
        return None;
    }
    Some(match last_error_line {
        Some(line) => format!("cloudflared exited: {line}"),
        None => "cloudflared exited before registering the named tunnel — check the token and the tunnel's public hostname in the Cloudflare dashboard.".to_string(),
    })
}

pub fn start_tunnel(app: &tauri::AppHandle, state: &AppStateManager) {
    if tunnel_running() {
        return;
    }
    let prefs = state.get_state().prefs;
    let port = remote_port(&prefs);
    let stored = prefs
        .remote
        .as_ref()
        .and_then(|r| Some((r.tunnel_token.as_deref()?, r.tunnel_host.as_deref()?)));
    /* the panel's explicit choice wins over what is stored (Quick with a
    saved named config must stay quick); the watchdog's respawns fall back
    to the stored config */
    let named = match *connect_mode().lock_recover() {
        Some(true) => match stored {
            Some(pair) => Some(pair),
            None => {
                *tunnel_error().lock_recover() = Some("Named tunnel is selected but no token + hostname are saved. Fill both fields and press Save, then Connect.".to_string());
                return;
            }
        },
        Some(false) => None,
        None => stored,
    };
    reap_orphaned_tunnels(port, named.map(|(t, _)| t));
    let bin = bundled_cloudflared(app).or_else(|| crate::shell::find_on_path("cloudflared"));
    let Some(bin) = bin else {
        *tunnel_error().lock_recover() = Some("cloudflared is not bundled for this platform and was not found on PATH. Install it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ to enable public HTTPS.".to_string());
        return;
    };
    let mut cmd = std::process::Command::new(&bin);
    cmd.args(tunnel_args(port, named))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            *tunnel_error().lock_recover() = Some(format!("failed to start cloudflared: {e}"));
            return;
        }
    };
    *tunnel_error().lock_recover() = None;
    /* named mode knows its hostname up front — the URL is the user's own,
    stable across restarts. Quick mode starts empty and waits for stderr. */
    let url: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(
        named.map(|(_t, host)| format!("https://{host}")),
    ));
    let stderr = child.stderr.take();
    let stdout = child.stdout.take();
    let url2 = url.clone();
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::BufRead;
        // watch both streams; cloudflared prints the URL to stderr on most
        // builds but some wrappers use stdout — check both
        let mut readers: Vec<Box<dyn BufRead + Send>> = Vec::new();
        if let Some(s) = stderr {
            readers.push(Box::new(std::io::BufReader::new(s)));
        }
        if let Some(s) = stdout {
            readers.push(Box::new(std::io::BufReader::new(s)));
        }
        // "Registered tunnel connection" is the one line that proves the
        // named tunnel actually serves; ERR lines are candidates for the
        // panel if the child dies without ever registering.
        let mut registered = false;
        let mut last_error_line: Option<String> = None;
        for mut r in readers {
            // drain in a nested loop so the first stream doesn't block forever
            // on a dead child; each reader runs to EOF independently
            for line in (&mut r).lines().map_while(Result::ok) {
                if line.contains("Registered tunnel connection") {
                    registered = true;
                }
                if line.contains("ERR ") {
                    last_error_line = Some(line.clone());
                }
                if let Some(u) = parse_tunnel_url(&line) {
                    let mut cur = url2.lock_recover();
                    if cur.is_none() {
                        *cur = Some(u);
                    }
                }
            }
        }
        // if the child exited before it is usable, surface an error so the
        // panel doesn't stay stuck on "Starting..."
        let pending = url2.lock_recover().is_none();
        let message = if pending {
            Some("cloudflared exited without printing a tunnel URL — check network access or try again.".to_string())
        } else {
            named_exit_error(registered, last_error_line.as_deref())
        };
        if let Some(message) = message {
            let mut err = tunnel_error().lock_recover();
            if err.is_none() {
                *err = Some(message);
            }
        }
    });
    *tunnel().lock_recover() = Some(TunnelState { child, url });
}

pub fn stop_tunnel() {
    let st = tunnel().lock_recover().take();
    let Some(mut st) = st else { return };
    let _ = st.child.kill();
    let _ = st.child.wait();
}

/* ---------------- settings surface ---------------- */

/* the single pairing URL: the tunnel URL with the token attached; None
while cloudflared hasn't printed its URL yet (or isn't running) */
fn pairing_url(tunnel: Option<String>, token: &str) -> Vec<String> {
    tunnel
        .map(|u| vec![format!("{u}/?t={token}")])
        .unwrap_or_default()
}

#[cfg(test)]
mod pairing_url_tests {
    use super::*;

    #[test]
    fn embeds_token_on_tunnel_url() {
        let urls = pairing_url(
            Some("https://logan-section-yorkshire-petite.trycloudflare.com".into()),
            "tok",
        );
        assert_eq!(
            urls,
            vec!["https://logan-section-yorkshire-petite.trycloudflare.com/?t=tok".to_string()]
        );
    }

    #[test]
    fn empty_while_tunnel_pending() {
        assert!(pairing_url(None, "tok").is_empty());
    }
}

fn qr_svg(url: &str) -> Option<String> {
    let code = qrcode::QrCode::new(url.as_bytes()).ok()?;
    let svg = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(240, 240)
        .build();
    let b64 = base64::engine::general_purpose::STANDARD.encode(svg.as_bytes());
    Some(format!("data:image/svg+xml;base64,{b64}"))
}

pub fn pairing_info(state: &AppStateManager) -> RemotePairing {
    let prefs = state.get_state().prefs;
    let port = remote_port(&prefs);
    let remote = prefs.remote.as_ref();
    let token = remote.and_then(|r| r.token.clone()).unwrap_or_default();
    let named = remote.and_then(|r| {
        r.tunnel_token
            .as_deref()
            .filter(|t| !t.is_empty())
            .zip(r.tunnel_host.as_deref().filter(|h| !h.is_empty()))
    });
    let base = tunnel_url();
    let paired = base.clone().map(|u| format!("{u}/?t={token}"));
    let urls = pairing_url(base, &token);
    let qr = urls.first().and_then(|u| qr_svg(u));
    RemotePairing {
        enabled: remote_enabled(&prefs),
        running: remote_running(),
        port,
        token,
        urls,
        qr,
        error: last_error().lock_recover().clone(),
        tunnel_url: paired.clone(),
        tunnel_qr: paired.as_deref().and_then(qr_svg),
        tunnel_error: tunnel_error().lock_recover().clone(),
        named: named.is_some(),
        tunnel_host: named.map(|(_t, h)| h.to_string()),
    }
}

pub fn set_remote_enabled(
    app: &tauri::AppHandle,
    state: &AppStateManager,
    on: bool,
) -> RemotePairing {
    state.patch_prefs(|p| {
        let r = p.remote.get_or_insert(RemotePrefs {
            enabled: None,
            port: None,
            token: None,
            tunnel_token: None,
            tunnel_host: None,
        });
        r.enabled = Some(on);
    });
    if on {
        start_remote(app, state);
        /* HTTPS is the only access path — the tunnel always follows the
        local server */
        if remote_running() {
            start_tunnel(app, state);
        }
    } else {
        stop_tunnel();
        stop_remote(app);
    }
    pairing_info(state)
}

/* the tunnel mode the panel asked for this connection: Some(true) = named,
Some(false) = quick, None = derive from stored prefs (watchdog respawns).
Lets the user pick Quick while a named config stays saved, and vice versa,
without the choice deleting anything. Cleared when remote stops. */
fn connect_mode() -> &'static Mutex<Option<bool>> {
    static MODE: std::sync::OnceLock<Mutex<Option<bool>>> = std::sync::OnceLock::new();
    MODE.get_or_init(|| Mutex::new(None))
}

/* the panel's Connect button: one explicit start with the chosen tunnel mode
(see connect_mode). `set_remote_enabled` remains the plain on/off path. */
pub fn connect_remote(
    app: &tauri::AppHandle,
    state: &AppStateManager,
    named: bool,
) -> RemotePairing {
    *connect_mode().lock_recover() = Some(named);
    let pairing = set_remote_enabled(app, state, true);
    if !remote_running() {
        *connect_mode().lock_recover() = None; // the start failed; nothing will consume it
    }
    pairing
}

/* Remote stays OFF on every launch, whatever the stored toggle said: the
server (and its public tunnel) must never come up uninvited — pairing is an
explicit Connect in the panel. Pairing tokens and tunnel config persist, so
an already-paired phone needs no re-scan; only the switch is flipped off. */
pub fn restore_on_startup(app: &tauri::AppHandle, state: &AppStateManager) {
    force_enabled_off(state);
    emit_watched(app);
}

fn force_enabled_off(state: &AppStateManager) {
    state.patch_prefs(|p| {
        if let Some(r) = p.remote.as_mut() {
            r.enabled = Some(false);
        }
    });
}

/* Nothing replaces a tunnel that dies on its own: cloudflared gives up when
the network changes, when the laptop sleeps, and on its own crashes, while
`prefs.remote.enabled` stays true — so the app keeps advertising a hostname
that no longer resolves and the phone cannot even load the page to be told
so. Poll and put a fresh one up. ponytail: one fixed 15s tick, no backoff,
so a tunnel that cannot be established at all is respawned every 15s; add a
failure counter if that ever shows up in practice. */
pub fn spawn_tunnel_watchdog(app: &tauri::AppHandle) {
    const TUNNEL_WATCH_SECS: u64 = 15;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(TUNNEL_WATCH_SECS));
        loop {
            tick.tick().await;
            let state = app.state::<AppStateManager>();
            // the local server is the tunnel's upstream: restarting the
            // tunnel while it is down just churns hostnames for nothing
            if !remote_enabled(&state.get_state().prefs) || !remote_running() {
                continue;
            }
            if !tunnel_running() {
                start_tunnel(&app, &state);
            }
        }
    });
}

pub fn set_remote_port(
    app: &tauri::AppHandle,
    state: &AppStateManager,
    port: u16,
) -> RemotePairing {
    state.patch_prefs(|p| {
        let r = p.remote.get_or_insert(RemotePrefs {
            enabled: None,
            port: None,
            token: None,
            tunnel_token: None,
            tunnel_host: None,
        });
        r.port = Some(port);
    });
    if remote_running() {
        let had_tunnel = tunnel_running();
        stop_remote(app);
        start_remote(app, state);
        if had_tunnel && remote_running() {
            start_tunnel(app, state);
        }
    }
    pairing_info(state)
}

/* persists the named-tunnel settings and recycles the tunnel so a change
takes effect without a full remote off/on cycle. None keeps the stored
value (the renderer omits whatever the user left alone — editing just the
hostname must not wipe a saved token); an empty string clears the field
(the panel's "use quick tunnel" action sends those for both fields). */
pub fn set_remote_tunnel(
    app: &tauri::AppHandle,
    state: &AppStateManager,
    token: Option<String>,
    host: Option<String>,
) -> RemotePairing {
    state.patch_prefs(|p| {
        let r = p.remote.get_or_insert(RemotePrefs {
            enabled: None,
            port: None,
            token: None,
            tunnel_token: None,
            tunnel_host: None,
        });
        merge_tunnel_field(&mut r.tunnel_token, token);
        merge_tunnel_field(&mut r.tunnel_host, host);
    });
    if remote_running() {
        let had_tunnel = tunnel_running();
        stop_tunnel();
        if had_tunnel {
            start_tunnel(app, state);
        }
    }
    pairing_info(state)
}

/* None keeps whatever is stored, empty-after-trim clears, anything else
replaces. Split out so the keep-vs-clear contract is testable. */
fn merge_tunnel_field(dst: &mut Option<String>, incoming: Option<String>) {
    if let Some(v) = incoming {
        let v = v.trim().to_string();
        *dst = (!v.is_empty()).then_some(v);
    }
}

/* ---------------- tests ---------------- */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_token_is_unique_and_url_safe() {
        let a = random_token();
        let b = random_token();
        assert_ne!(a, b);
        assert_eq!(a.len(), 32); // 24 bytes base64url → 32 chars
        assert!(a
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }

    #[test]
    fn merge_tunnel_field_none_keeps_empty_clears_otherwise_replaces() {
        let mut stored = Some("old".to_string());
        merge_tunnel_field(&mut stored, None); // untouched field keeps the saved value
        assert_eq!(stored.as_deref(), Some("old"));
        merge_tunnel_field(&mut stored, Some("  ".into())); // blank clears
        assert_eq!(stored, None);
        merge_tunnel_field(&mut stored, Some("  new host  ".into())); // trimmed replace
        assert_eq!(stored.as_deref(), Some("new host"));
    }

    #[test]
    fn boot_forces_remote_off_and_keeps_pairing_config() {
        let dir = std::env::temp_dir().join(format!(
            "bentomux-remote-boot-{}-{}",
            "off",
            std::process::id()
        ));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppStateManager::new(dir.join("bentomux.json"));
        state.patch_prefs(|p| {
            let r = p.remote.get_or_insert(RemotePrefs {
                enabled: None,
                port: None,
                token: None,
                tunnel_token: None,
                tunnel_host: None,
            });
            r.enabled = Some(true);
            r.tunnel_host = Some("remote.example.com".into());
        });
        force_enabled_off(&state);
        let r = state.get_state().prefs.remote.expect("remote prefs kept");
        assert_eq!(r.enabled, Some(false)); // switch off...
        assert_eq!(r.tunnel_host.as_deref(), Some("remote.example.com")); // ...config kept
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn remote_pane_info_serializes_camel_case() {
        let p = RemotePaneInfo {
            id: "t-1".into(),
            tab_id: "tab-1".into(),
            title: "Main".into(),
            workspace: "proj".into(),
            state: Some(crate::runtime::AgentRunState::Working),
            runtime: Some("claude".into()),
            unclaimed: false,
        };
        let s = js(&p);
        assert!(s.contains("\"id\":\"t-1\""));
        assert!(s.contains("\"state\":\"working\""));
        assert!(s.contains("\"unclaimed\":false"));
        assert!(!s.contains('_'));
    }

    /* ---- pane list: session identity must not depend on desktop layout ---- */

    use std::collections::BTreeMap;

    use crate::split_tree::PaneNode;

    fn ws_rec(id: &str, name: &str) -> crate::state::WorkspaceRec {
        crate::state::WorkspaceRec {
            id: id.into(),
            path: format!("/tmp/{id}"),
            name: name.into(),
        }
    }
    fn tab_rec(
        id: &str,
        ws: &str,
        tree: Option<PaneNode>,
        title: Option<&str>,
    ) -> crate::state::TabRec {
        crate::state::TabRec {
            id: id.into(),
            workspace_id: ws.into(),
            split_tree: tree,
            title: title.map(Into::into),
        }
    }
    fn term_rec(id: &str) -> crate::pty::TermInfo {
        crate::pty::TermInfo {
            id: id.into(),
            workspace_id: "ws-1".into(),
            pid: 1,
            alive: true,
        }
    }
    fn leaf(id: &str) -> PaneNode {
        PaneNode::Leaf { id: id.into() }
    }

    /* tabs in saved order, each tab's panes in leaf order — a split tab
    contributes one entry per leaf, not one entry per tab */
    #[test]
    fn panes_follow_saved_tab_order_and_split_tree_leaf_order() {
        let tree = PaneNode::Split {
            key: "k".into(),
            dir: crate::split_tree::Dir::V,
            first: Box::new(leaf("t-b")),
            second: Box::new(leaf("t-c")),
        };
        let tabs = vec![
            tab_rec("tab-1", "ws-1", Some(leaf("t-a")), Some("Main")),
            tab_rec("tab-2", "ws-1", Some(tree), None),
        ];
        let live = vec![term_rec("t-c"), term_rec("t-a"), term_rec("t-b")];
        let out = build_pane_list(&tabs, &live, &[ws_rec("ws-1", "Proj")], &BTreeMap::new());
        let ids: Vec<&str> = out.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["t-a", "t-b", "t-c"]);
        assert!(out.iter().all(|p| !p.unclaimed));
        assert_eq!(out[0].tab_id, "tab-1");
        assert_eq!(out[0].title, "Main");
        /* no tab title: the workspace name fills in, not a pane position */
        assert_eq!(out[1].title, "Proj");
        assert_eq!(out[1].workspace, "Proj");
    }

    /* a live terminal no desktop tab claims (a phone-created session) is
    still addressable: listed after the claimed panes, flagged unclaimed */
    #[test]
    fn orphan_sessions_are_listed_after_claimed_panes() {
        let tabs = vec![tab_rec("tab-1", "ws-1", Some(leaf("t-a")), None)];
        let live = vec![term_rec("t-z"), term_rec("t-a")];
        let out = build_pane_list(&tabs, &live, &[ws_rec("ws-1", "Proj")], &BTreeMap::new());
        let ids: Vec<&str> = out.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["t-a", "t-z"]);
        assert!(!out[0].unclaimed);
        assert!(out[1].unclaimed);
        assert_eq!(out[1].tab_id, "", "an orphan has no desktop tab");
        assert_eq!(out[1].title, "Proj");
    }

    /* a tab whose pane is not live contributes nothing, and a claimed pane
    is never duplicated — reordering the saved tabs must not reorder the
    session ids the phone sees relative to the tree leaves */
    #[test]
    fn dead_tabs_contribute_nothing_and_live_leaves_are_not_duplicated() {
        let tabs = vec![
            tab_rec("tab-dead", "ws-1", Some(leaf("t-gone")), None),
            tab_rec("tab-1", "ws-1", Some(leaf("t-a")), None),
        ];
        let live = vec![term_rec("t-a")];
        let out = build_pane_list(&tabs, &live, &[ws_rec("ws-1", "Proj")], &BTreeMap::new());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "t-a");
        assert_eq!(out[0].title, "Proj");
    }

    /* ---- phone-asserted grids ---- */

    #[test]
    fn grid_bounds_reject_zero_tiny_and_huge() {
        assert!(valid_grid(80, 24));
        assert!(!valid_grid(0, 24));
        assert!(!valid_grid(80, 0));
        assert!(!valid_grid(1, 1));
        assert!(!valid_grid(501, 24));
        assert!(!valid_grid(80, 501));
    }

    /* a resize is only valid for a pane this connection watches, still
    live, with sane numbers — anything else is ignored */
    #[test]
    fn grid_target_requires_watched_live_and_sane() {
        use std::collections::HashSet;
        let mut watching: HashSet<String> = HashSet::new();
        watching.insert("t-1".into());
        let live = vec!["t-1".to_string()];
        assert_eq!(
            valid_grid_target(&watching, Some("t-1"), 80, 24, &live),
            Some("t-1")
        );
        /* not watched by this connection */
        assert_eq!(
            valid_grid_target(&watching, Some("t-2"), 80, 24, &live),
            None
        );
        /* dead pane */
        assert_eq!(valid_grid_target(&watching, Some("t-1"), 80, 24, &[]), None);
        /* insane grid */
        assert_eq!(
            valid_grid_target(&watching, Some("t-1"), 0, 24, &live),
            None
        );
        /* no pane named */
        assert_eq!(valid_grid_target(&watching, None, 80, 24, &live), None);
    }

    /* the hold/release state machine: a phone grid pins the pane, and the
    release hands back what the desktop last asked for — even if that ask
    arrived while the phone still held it */
    #[test]
    fn phone_grid_hold_and_release_restores_desktop_grid() {
        let pane = format!("hold-{}-{}", line!(), std::process::id());
        remember_desktop_grid(&pane, 120, 40);
        assert!(!grid_held_by_remote(&pane));
        phone_grids().lock_recover().insert(pane.clone(), (60, 20));
        assert!(grid_held_by_remote(&pane));
        /* desktop refits while held: remembered, applied later */
        remember_desktop_grid(&pane, 100, 30);
        assert_eq!(release_grid(&pane), Some((100, 30)));
        assert!(!grid_held_by_remote(&pane));
        assert_eq!(release_grid(&pane), None, "second release is a no-op");
        /* tiny desktop grids are never remembered: nothing to restore */
        let pane2 = format!("hold-{}-{}", line!(), std::process::id());
        remember_desktop_grid(&pane2, 1, 1);
        phone_grids().lock_recover().insert(pane2.clone(), (60, 20));
        assert_eq!(release_grid(&pane2), None);
        forget_grid(&pane2);
    }

    #[test]
    fn forget_grid_drops_both_memories() {
        let pane = format!("forget-{}-{}", line!(), std::process::id());
        remember_desktop_grid(&pane, 120, 40);
        phone_grids().lock_recover().insert(pane.clone(), (60, 20));
        forget_grid(&pane);
        assert!(!grid_held_by_remote(&pane));
        assert_eq!(release_grid(&pane), None);
    }
    #[cfg(not(windows))]
    #[test]
    fn a_tunnel_left_behind_by_a_dead_app_is_reclaimed() {
        let target = "http://127.0.0.1:8765";
        /* an app killed with SIGKILL leaves this: no parent left to kill it */
        let orphan = "  45925     1 /Users/x/cloudflared tunnel --url http://127.0.0.1:8765";
        assert_eq!(orphan_tunnel_pid(orphan, target, None), Some(45925));
        /* a tunnel a live app is still using has a real parent: hands off */
        let live = "  45925 12345 /Users/x/cloudflared tunnel --url http://127.0.0.1:8765";
        assert_eq!(orphan_tunnel_pid(live, target, None), None);
        /* another app's tunnel, a different port, or no tunnel at all */
        assert_eq!(
            orphan_tunnel_pid(orphan, "http://127.0.0.1:9999", None),
            None
        );
        assert_eq!(
            orphan_tunnel_pid("  45925     1 /usr/bin/ssh -p 8765 elsewhere", target, None),
            None
        );
        assert_eq!(orphan_tunnel_pid("garbage", target, None), None);
        assert_eq!(orphan_tunnel_pid("", target, None), None);
    }

    #[cfg(not(windows))]
    #[test]
    fn a_named_tunnel_orphan_is_reclaimed_by_its_token() {
        /* named mode carries no --url: the token in the args is the marker */
        let orphan = "  45930     1 /Users/x/cloudflared tunnel run --token eyJabc123";
        assert_eq!(
            orphan_tunnel_pid(orphan, "http://127.0.0.1:8765", Some("eyJabc123")),
            Some(45930)
        );
        /* a live named tunnel has a real parent: hands off */
        let live = "  45930 999 /Users/x/cloudflared tunnel run --token eyJabc123";
        assert_eq!(
            orphan_tunnel_pid(live, "http://127.0.0.1:8765", Some("eyJabc123")),
            None
        );
        /* a different token or no token does not match a named orphan */
        assert_eq!(
            orphan_tunnel_pid(orphan, "http://127.0.0.1:8765", Some("eyJother")),
            None
        );
        assert_eq!(
            orphan_tunnel_pid(orphan, "http://127.0.0.1:8765", None),
            None
        );
        /* an empty token never claims everything */
        assert_eq!(
            orphan_tunnel_pid(orphan, "http://127.0.0.1:8765", Some("")),
            None
        );
    }

    #[test]
    fn tunnel_args_come_in_two_shapes() {
        assert_eq!(
            tunnel_args(8765, None),
            vec![
                "tunnel".to_string(),
                "--url".to_string(),
                "http://127.0.0.1:8765".to_string()
            ]
        );
        assert_eq!(
            tunnel_args(8765, Some(("eyJtok", "remote.example.com"))),
            vec![
                "tunnel".to_string(),
                "run".to_string(),
                "--token".to_string(),
                "eyJtok".to_string()
            ]
        );
    }

    #[test]
    fn named_tunnel_exit_error_reflects_registration() {
        assert!(named_exit_error(true, Some("ERR x")).is_none());
        assert_eq!(
            named_exit_error(false, Some("ERR invalid token")),
            Some("cloudflared exited: ERR invalid token".to_string())
        );
        assert_eq!(
            named_exit_error(false, None),
            Some("cloudflared exited before registering the named tunnel — check the token and the tunnel's public hostname in the Cloudflare dashboard.".to_string())
        );
    }

    /* a child that exits right away, so its polls report it as gone */
    fn exited_child() -> std::process::Child {
        #[cfg(windows)]
        let mut c = std::process::Command::new("cmd");
        #[cfg(not(windows))]
        let mut c = std::process::Command::new("sh");
        #[cfg(windows)]
        c.args(["/C", "exit"]);
        #[cfg(not(windows))]
        c.args(["-c", "exit 0"]);
        c.stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap()
    }

    #[test]
    fn a_tunnel_whose_process_died_is_forgotten_so_the_next_start_can_replace_it() {
        let mut child = exited_child();
        child.wait().unwrap(); // polled before it exits, this would race
        let mut g = Some(TunnelState {
            child,
            url: Arc::new(Mutex::new(Some(
                "https://logan-section-yorkshire-petite.trycloudflare.com".to_string(),
            ))),
        });
        assert!(!reap_and_alive(&mut g), "a dead cloudflared is not running");
        assert!(
            g.is_none(),
            "a dead child must not keep start_tunnel's guard closed"
        );
    }

    #[test]
    fn bundled_resource_path_uses_platform_binary_name() {
        let root = Path::new("/resources");
        assert_eq!(
            cloudflared_resource_path(root, "darwin-x86_64", false),
            Path::new("/resources/cloudflared/darwin-x86_64/cloudflared")
        );
        assert_eq!(
            cloudflared_resource_path(root, "windows-x86_64", true),
            Path::new("/resources/cloudflared/windows-x86_64/cloudflared.exe")
        );
    }

    /* the packaged lookup must stay `../`-relative: the bundler rewrites the
    leading `..` to `_up_` (tauri_utils::resources::resource_relpath)
    because tauri.conf.json points at the repo-level resources/ dir */
    #[test]
    fn bundled_resource_rel_requires_up_prefix_rewrite() {
        assert_eq!(
            cloudflared_resource_rel("darwin-x86_64", false),
            "../resources/cloudflared/darwin-x86_64/cloudflared"
        );
        assert_eq!(
            cloudflared_resource_rel("windows-x86_64", true),
            "../resources/cloudflared/windows-x86_64/cloudflared.exe"
        );
    }

    /* the bundler ships only the .gz (tauri.conf.json bundles the
    resources/cloudflared directory, which prepare:cloudflared leaves holding
    nothing but the archive), so the packaged lookup has to name the
    compressed file */
    #[test]
    fn bundled_gz_paths_mirror_the_binary_paths() {
        let root = Path::new("/resources");
        assert_eq!(
            cloudflared_gz_resource_path(root, "darwin-x86_64", false),
            Path::new("/resources/cloudflared/darwin-x86_64/cloudflared.gz")
        );
        assert_eq!(
            cloudflared_gz_resource_path(root, "windows-x86_64", true),
            Path::new("/resources/cloudflared/windows-x86_64/cloudflared.exe.gz")
        );
        assert_eq!(
            cloudflared_resource_rel_gz("linux-aarch64", false),
            "../resources/cloudflared/linux-aarch64/cloudflared.gz"
        );
    }

    /* the inflate step is what makes the gzipped bundle usable: bytes must
    round-trip, the binary must come out executable, the *.tmp staging file
    must not survive, and the stamp must record this exact source */
    #[test]
    fn inflates_gz_and_stamps_the_source() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("bentomux-inflate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let gz = dir.join("cloudflared.gz");
        let payload = b"#!/bin/sh\necho cloudflared\n";
        let mut enc = flate2::write::GzEncoder::new(
            std::fs::File::create(&gz).unwrap(),
            flate2::Compression::default(),
        );
        enc.write_all(payload).unwrap();
        enc.finish().unwrap();

        let bin = dir.join("cloudflared");
        let stamp = dir.join("source.meta");
        inflate_to(&gz, &bin, &stamp).unwrap();

        assert_eq!(std::fs::read(&bin).unwrap(), payload);
        assert_eq!(
            std::fs::read_to_string(&stamp).unwrap(),
            source_stamp(&gz).unwrap()
        );
        assert!(!dir
            .join(format!("cloudflared.{}.tmp", std::process::id()))
            .exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&bin).unwrap().permissions().mode() & 0o777,
                0o755
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /* a corrupt bundle must fail the inflate instead of leaving a truncated
    executable for spawn to trip over */
    #[test]
    fn failed_inflate_leaves_no_staged_or_target_file() {
        let dir = std::env::temp_dir().join(format!("bentomux-inflate-bad-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let gz = dir.join("cloudflared.gz");
        std::fs::write(&gz, b"not a gzip stream").unwrap();

        let bin = dir.join("cloudflared");
        assert!(inflate_to(&gz, &bin, &dir.join("source.meta")).is_err());
        assert!(!bin.exists());
        assert!(!dir
            .join(format!("cloudflared.{}.tmp", std::process::id()))
            .exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /* the archive the bundler actually ships has to inflate into something
    `start_tunnel` can spawn: this is the only check that runs the real 37-40 MB
    artifact instead of a synthetic payload, and gets skipped (not silently
    passed) when prepare:cloudflared has not run in this checkout */
    #[test]
    fn real_bundled_archive_inflates_to_a_runnable_cloudflared() {
        let Some(target) = cloudflared_target() else {
            return;
        };
        let is_win = cfg!(target_os = "windows");
        let gz = cloudflared_gz_resource_path(
            &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources"),
            target,
            is_win,
        );
        if !gz.is_file() {
            eprintln!(
                "skipping: {} not prepared (run `npm run prepare:cloudflared`)",
                gz.display()
            );
            return;
        }
        let dir = std::env::temp_dir().join(format!("bentomux-real-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join(if is_win {
            "cloudflared.exe"
        } else {
            "cloudflared"
        });
        inflate_to(&gz, &bin, &dir.join("source.meta")).unwrap();

        // a truncated decode would still return Ok, so size and execution both count
        assert!(
            std::fs::metadata(&bin).unwrap().len() > 30 * 1024 * 1024,
            "inflated cloudflared is too small"
        );
        let out = std::process::Command::new(&bin)
            .arg("--version")
            .output()
            .unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(out.status.success(), "cloudflared --version failed: {text}");
        assert!(
            text.contains("cloudflared version"),
            "unexpected cloudflared output: {text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod smoke_socket_conversion {
    /* regression for the fix above: reproduces the exact bind ->
    set_nonblocking -> from_std sequence start_remote runs, outside
    any tokio::main/#[tokio::test] context (mirrors running on the
    Tauri sync-command thread). Panics pre-fix with either
    "Registering a blocking socket..." or "there is no reactor
    running...". */
    #[test]
    fn tcp_listener_converts_without_reactor_panic() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let _guard = tauri::async_runtime::handle().inner().enter();
        listener.set_nonblocking(true).unwrap();
        let _tokio_listener = tokio::net::TcpListener::from_std(listener).unwrap();
    }
}

#[cfg(test)]
mod smoke_backlog {
    use super::*;

    /* the renderer-pushed history: keeps the tail near the screen, drops
    partial lines at the cap, and empties when the pane closes */
    #[test]
    fn stores_and_clears_backlog() {
        store_backlog("p-b1", "line one\nline two\n");
        assert_eq!(backlog_text("p-b1"), "line one\nline two\n");
        store_backlog("p-b1", "");
        assert_eq!(backlog_text("p-b1"), "");
    }

    #[test]
    fn backlog_cap_keeps_tail_at_line_boundary() {
        /* one long line + a marker line at the end; the marker must survive,
        the long line must be cut at a \n, not mid-line */
        let long = "x".repeat(BACKLOG_MAX_BYTES + 32);
        let text = format!("{long}\nlast line\n");
        store_backlog("p-b2", &text);
        let stored = backlog_text("p-b2");
        assert!(stored.len() <= BACKLOG_MAX_BYTES);
        assert!(stored.ends_with("last line\n"));
        assert!(
            !stored.starts_with("xxx"),
            "cut must land on a line boundary"
        );
        store_backlog("p-b2", "");
    }
}

#[cfg(test)]
mod smoke_tunnel {
    use super::*;

    /* end-to-end proof of the parsing + URL-building logic without
    actually spawning cloudflared: a fixed cloudflared log line goes
    in, the exact URL start_tunnel would capture comes out. */
    #[test]
    fn parses_trycloudflare_url_from_log_line() {
        let line = "2026-09-11T02:30:21Z INF |  https://logan-section-yorkshire-petite.trycloudflare.com                                  |";
        let url = parse_tunnel_url(line).expect("should find url");
        assert_eq!(
            url,
            "https://logan-section-yorkshire-petite.trycloudflare.com"
        );
    }

    #[test]
    fn ignores_non_tunnel_urls_in_log_lines() {
        let line = "2026-09-11T02:30:03Z INF Requesting new quick Tunnel on trycloudflare.com...";
        assert!(parse_tunnel_url(line).is_none());
        let line2 = "See https://developers.cloudflare.com/cloudflare-one/ for docs";
        assert!(parse_tunnel_url(line2).is_none());
    }
}
