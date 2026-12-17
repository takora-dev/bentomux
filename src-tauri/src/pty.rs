/* ---------------- one pty per terminal tab (client side) ----------------
The ptys themselves belong to the pty host daemon (pty_host.rs) so they
survive this process exiting. This manager is the client: it spawns the
daemon on first use, keeps the app's view of which terms exist, and turns
host messages into the same `pty:data` / `pty:exit` events and broadcast
channels the rest of the backend already consumed. */

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;
use tauri::Emitter;

use crate::lock::LockExt;
use crate::pty_host::{connect_host, HostStream, PROTOCOL_VERSION};
use crate::split_tree::{
    first_leaf_id, leaf_ids, leaf_node, remap_leaves, remove_leaf, tree_from_legacy, PaneNode,
};
use crate::state::{TabRec, WorkspaceRec};

/* a spawn that never gets answered means the daemon died mid-request */
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/* Coalesce pty:data emits: busy agents produce many small daemon lines per
frame, and each app.emit is an IPC serialize+post into the WebView. Buffer
per pane and flush at ~60 Hz so one burst costs one emit. */
const PTY_FLUSH_MS: u64 = 16;
const PTY_MAX_BUFFER: usize = 256 * 1024;

/* how long a command may wait for start()'s daemon handshake. Comfortably
above the handshake's own worst case (connect + two request timeouts) so
it never cuts a slow-but-working host off. */
const READY_TIMEOUT: Duration = Duration::from_secs(45);

/* snapshot of a term's identity for callers that don't need the handles */
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TermInfo {
    pub id: String,
    pub workspace_id: String,
    pub pid: u32,
    pub alive: bool,
}

/* what the daemon reports about itself and the panes it owns */
struct HostStatus {
    version: u64,
    terms: HashMap<String, TermInfo>,
}

/* whether the daemon we just connected to is one we want to drive */
#[derive(Debug, PartialEq)]
enum HostVerdict {
    Use,
    /* replace it, for this reason */
    Replace(&'static str),
}

fn host_verdict(version: u64, term_count: usize, just_spawned: bool) -> HostVerdict {
    if version != PROTOCOL_VERSION {
        return HostVerdict::Replace("protocol mismatch");
    }
    /* nothing to preserve, and it still carries the environment of whatever
    launch started it: panes opened now should see this launch's PATH */
    if !just_spawned && term_count == 0 {
        return HostVerdict::Replace("no live panes");
    }
    HostVerdict::Use
}

/* one live connection to the pty host: the stop flag is shared with its
reader thread, and the raw socket is the shutdown handle. Keeping both lets
disconnect() sever the connection deterministically instead of leaving a
zombie reader registered with the daemon alongside its successor. */
struct Transport {
    stop: Arc<AtomicBool>,
    socket: TcpStream,
}

/* End one transport's threads: drop the writer slot so later requests fail
fast instead of waiting out a timeout — but only while the slot still belongs
to THIS transport. A thread from a replaced connection must not take down its
successor. The reason lands in the log: a silent retirement used to leave the
app connected-to-nothing with every terminal write failing invisibly. */
fn retire_transport(
    transport: &Mutex<Option<Transport>>,
    out: &Mutex<Option<mpsc::Sender<String>>>,
    stop: &Arc<AtomicBool>,
    reason: &str,
) {
    let mut current = transport.lock_recover();
    if current.as_ref().is_some_and(|t| Arc::ptr_eq(&t.stop, stop)) {
        eprintln!("[bentomux] pty transport retired ({reason}); watchdog will reconnect");
        *current = None;
        *out.lock_recover() = None;
    }
}

/* One revivable connection to the pty host. Every field is an Arc clone of
the state the handshake and request paths need, so a Link handle and its
PtyManager see the same transport, writer slot and term map. The connection
lives in a clonable struct because a dead link must be revived from a
background thread, and `State<PtyManager>` cannot hand out an owned handle
without changing every command signature. */
#[derive(Clone)]
struct Link {
    terms: Arc<Mutex<HashMap<String, TermInfo>>>,
    /* the handle is set by start(), which runs inside Tauri's setup; the
    reader thread takes the Arc and reads it at emit time, so panes that
    produce output before that still reach the renderer */
    app: Arc<OnceLock<tauri::AppHandle>>,
    /* observers of raw pty output (agent detection feeds a headless parser) */
    data_tx: tokio::sync::broadcast::Sender<(String, String)>,
    exit_tx: tokio::sync::broadcast::Sender<(String, i32)>,
    /* observers of terminal creation (term id); the remote monitor uses it
    to push the pane list to a connected phone as soon as a terminal exists */
    created_tx: tokio::sync::broadcast::Sender<String>,
    /* observers of the grid the daemon actually applied (id, rows, cols) */
    grid_tx: tokio::sync::broadcast::Sender<(String, u16, u16)>,
    /* request/response plumbing against the daemon */
    out: Arc<Mutex<Option<mpsc::Sender<String>>>>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    /* the live transport handle (stop flag + raw socket), installed by
    attach_transport and severed by disconnect()/Drop */
    transport: Arc<Mutex<Option<Transport>>>,
    seq: Arc<AtomicU64>,
}

pub struct PtyManager {
    /* the daemon connection and the shared maps the reader thread feeds */
    link: Link,
    /* the daemon handshake is done by start(), which can take seconds when
    the host has to be spawned. Commands arrive on WebView2's threads the
    moment the window paints, so they wait on this gate instead of racing
    an empty transport. */
    ready: Mutex<bool>,
    ready_cv: Condvar,
}

/* The handshake runs once at startup, but a transport can die at any time —
daemon replaced, socket dropped, reader EOF — and a retired link used to
stay dead until relaunch, with every write, resize and replay failing fast
and invisibly. Poll the writer slot; when it is gone, re-run the handshake.
attach_transport severs any predecessor first, so a revive never doubles
readers. Runs forever at a 3 s cadence; app exit kills the thread. */
fn spawn_watchdog(link: Link) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(3));
        if link.out.lock_recover().is_none() {
            eprintln!("[bentomux] pty link down; watchdog reconnecting");
            link.connect_with_handshake();
        }
    });
}

pub fn decode_pty_bytes(carry: &mut Vec<u8>, bytes: &[u8]) -> Option<String> {
    carry.extend_from_slice(bytes);

    let emit_len = match std::str::from_utf8(carry) {
        Ok(_) => carry.len(),
        Err(err) if err.error_len().is_none() => err.valid_up_to(),
        Err(_) => carry.len(),
    };

    if emit_len == 0 {
        return None;
    }

    let chunk = String::from_utf8_lossy(&carry[..emit_len]).into_owned();
    carry.drain(..emit_len);
    Some(chunk)
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn unb64(text: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(text).ok()
}

/* Dropping the manager severs its connection before anything else can
attach: a reader thread that outlives its manager keeps the daemon-side
registration and races the next transport's replay. */
impl Drop for PtyManager {
    fn drop(&mut self) {
        self.link.disconnect();
    }
}

impl Default for PtyManager {
    fn default() -> Self {
        Self::new()
    }
}

/* The connection half of PtyManager, shared with the watchdog through the
clonable handle. Every method here was moved verbatim from the manager: the
bodies only touch Link's own fields. */
impl Link {
    /* A daemon outlives app updates and app restarts, so before trusting one
    check that it speaks this build's protocol and that there is actually
    something worth keeping in it. A daemon with no live pane is replaced
    too: it still carries the environment of whatever launch started it,
    and panes opened now should see this launch's PATH. */
    fn connect_with_handshake(&self) {
        for attempt in 0..2 {
            let (stream, just_spawned) = match connect_host() {
                Ok(pair) => pair,
                Err(error) => {
                    /* without a host there are no terminals at all; the
                    commands that need one report the failure */
                    eprintln!("[bentomux] pty host unavailable: {error}");
                    return;
                }
            };
            self.attach_transport(stream);

            let status = match self.host_status() {
                Ok(status) => status,
                Err(error) => {
                    /* A daemon whose answer threads died (e.g. one snapshot
                       panic poisoned its mutexes) still accepts connections
                       but never answers. Not restarting leaves every app
                       launch for the day hitting the same 15s timeout.
                    */
                    eprintln!("[bentomux] pty host handshake failed: {error}");
                    eprintln!("[bentomux] restarting pty host (unresponsive)");
                    self.restart_host();
                    continue;
                }
            };
            let verdict = host_verdict(status.version, status.terms.len(), just_spawned);
            match verdict {
                HostVerdict::Use => return,
                HostVerdict::Replace(why) => {
                    if attempt == 1 {
                        eprintln!(
                            "[bentomux] pty host still not current ({why}); continuing with it"
                        );
                        return;
                    }
                    eprintln!("[bentomux] restarting pty host ({why})");
                    self.restart_host();
                }
            }
        }
    }

    /* stop the daemon and wait for it to stop answering, so the next
    connect_host() starts a fresh one instead of racing the dying process.
    Called from connect_with_handshake, so it must not wait on the gate
    that start() only opens after the handshake returns. */
    fn restart_host(&self) {
        self.shutdown_host_now();
        if !crate::pty_host::wait_host_gone(Duration::from_secs(4)) {
            eprintln!("[bentomux] pty host still listening after shutdown");
        }
    }

    /* Sever the live transport: flag its reader thread, shutdown the socket
    so both threads unblock, and drop the writer sender. Idempotent. */
    fn disconnect(&self) {
        if let Some(transport) = self.transport.lock_recover().take() {
            transport.stop.store(true, Ordering::Release);
            let _ = transport.socket.shutdown(Shutdown::Both);
        }
        *self.out.lock_recover() = None;
    }

    fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed)
    }

    fn send(&self, msg: Value) -> Result<(), String> {
        let out = self.out.lock_recover();
        let Some(tx) = out.as_ref() else {
            return Err("PTY host not connected".to_string());
        };
        let mut line = msg.to_string();
        line.push('\n');
        tx.send(line)
            .map_err(|e| format!("PTY host write failed: {}", e))
    }

    /* fire-and-forget request that carries a reply id */
    fn request(&self, msg: Value) -> Result<Value, String> {
        let n = self.next_seq();
        let (tx, rx) = mpsc::channel();
        self.pending.lock_recover().insert(n, tx);
        let mut msg = msg;
        if let Some(obj) = msg.as_object_mut() {
            obj.insert("n".to_string(), json!(n));
        }
        if let Err(error) = self.send(msg) {
            self.pending.lock_recover().remove(&n);
            return Err(error);
        }
        let reply = match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(reply) => reply,
            Err(_) => {
                self.pending.lock_recover().remove(&n);
                return Err("PTY host did not answer".to_string());
            }
        };
        if reply.get("t").and_then(Value::as_str) == Some("error") {
            let message = reply
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("spawn failed");
            return Err(message.to_string());
        }
        Ok(reply)
    }

    fn host_status(&self) -> Result<HostStatus, String> {
        let reply = self.request(json!({ "t": "list" }))?;
        let mut terms = HashMap::new();
        if let Some(list) = reply.get("terms").and_then(Value::as_array) {
            for entry in list {
                if let Some(info) = term_info_from(entry) {
                    terms.insert(info.id.clone(), info);
                }
            }
        }
        Ok(HostStatus {
            /* a daemon too old to report a version is v0 by definition */
            version: reply.get("v").and_then(Value::as_u64).unwrap_or(0),
            terms,
        })
    }

    fn host_terms(&self) -> Result<HashMap<String, TermInfo>, String> {
        Ok(self.host_status()?.terms)
    }

    /* ask the daemon to start streaming a pane, replaying its screen buffer */
    fn attach(&self, id: &str) {
        let _ = self.send(json!({ "t": "attach", "id": id }));
    }

    fn shutdown_host_now(&self) {
        let _ = self.send(json!({ "t": "shutdown" }));
        self.terms.lock_recover().clear();
    }
    fn attach_transport(&self, stream: HostStream) {
        /* a re-attach (daemon restart) must sever the previous connection
        first: a surviving reader keeps its daemon-side registration alive
        and can interleave terms/attach/output with the new transport */
        self.disconnect();
        let HostStream {
            reader,
            mut writer,
            socket,
        } = stream;
        let (out_tx, out_rx) = mpsc::channel::<String>();

        let stop = Arc::new(AtomicBool::new(false));
        *self.transport.lock_recover() = Some(Transport {
            stop: stop.clone(),
            socket,
        });

        /* A write failure used to be swallowed here, and every later request
        then sat out the full timeout with nothing in the log. Drop the
        sender instead, so send() fails immediately and says why. */
        let out_slot = self.out.clone();
        let transport_slot = self.transport.clone();
        let writer_stop = stop.clone();
        std::thread::spawn(move || {
            while let Ok(line) = out_rx.recv() {
                if writer.write_all(line.as_bytes()).is_err() || writer.flush().is_err() {
                    retire_transport(&transport_slot, &out_slot, &writer_stop, "writer failure");
                    break;
                }
            }
        });

        *self.out.lock_recover() = Some(out_tx);

        let terms = self.terms.clone();
        let pending = self.pending.clone();
        let data_tx = self.data_tx.clone();
        let exit_tx = self.exit_tx.clone();
        let created_tx = self.created_tx.clone();
        let grid_tx = self.grid_tx.clone();
        /* the handle arrives with start(); read it per emit so output that
        lands before setup finishes is not dropped on the floor */
        let app = self.app.clone();
        let out_slot = self.out.clone();
        let transport_slot = self.transport.clone();
        /* per-pane coalescing buffers, flushed on a 16 ms cadence by the
        flusher thread below. data_tx (remote dirty-set, tests) still
        gets every chunk immediately — only the WebView emit batches. */
        let coalesce: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
        let flush_buffers = coalesce.clone();
        let flush_app = app.clone();
        let flush_data = data_tx.clone();
        let flush_stop = stop.clone();
        std::thread::spawn(move || loop {
            if flush_stop.load(Ordering::Acquire) {
                break;
            }
            std::thread::sleep(Duration::from_millis(PTY_FLUSH_MS));
            let batch: Vec<(String, String)> = {
                let mut guard = flush_buffers.lock_recover();
                if guard.is_empty() {
                    continue;
                }
                guard.drain().collect()
            };
            for (id, chunk) in batch {
                let _ = flush_data.send((id.clone(), chunk.clone()));
                if let Some(app) = flush_app.get() {
                    let _ = app.emit("pty:data", (id, chunk));
                }
            }
        });
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut line = String::new();
            loop {
                if stop.load(Ordering::Acquire) {
                    break;
                }
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                /* the connection was severed while we were blocked in
                read_line: drop whatever came in behind it */
                if stop.load(Ordering::Acquire) {
                    break;
                }
                let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                let kind = msg
                    .get("t")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let id = msg
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                /* Every reply carries the request id, whatever its type.
                Settle after the message arm updates local state so the caller
                cannot wake before `spawned` or `terms` is published. Replies
                without `n` are unsolicited hot ticks and settle() ignores them. */
                match kind.as_str() {
                    "data" => {
                        let Some(bytes) = msg.get("data").and_then(Value::as_str).and_then(unb64)
                        else {
                            settle(&pending, &msg);
                            continue;
                        };
                        let chunk = String::from_utf8_lossy(&bytes).into_owned();
                        /* coalesce before the WebView emit; data_tx fans out
                        from the flusher so ordering per pane is preserved.
                        The app handle arrives with start(), so read it at
                        emit time rather than capturing an Option. */
                        let mut guard = coalesce.lock_recover();
                        let entry = guard.entry(id.clone()).or_default();
                        if entry.len() + chunk.len() > PTY_MAX_BUFFER {
                            let pending = std::mem::take(entry);
                            drop(guard);
                            let _ = data_tx.send((id.clone(), pending.clone()));
                            if let Some(app) = app.get() {
                                let _ = app.emit("pty:data", (id.clone(), pending));
                            }
                            coalesce.lock_recover().insert(id, chunk);
                        } else {
                            entry.push_str(&chunk);
                        }
                    }
                    "snapshot" => {
                        let snapshot = crate::terminal::TerminalSnapshot {
                            program_status: msg
                                .get("programStatus")
                                .and_then(|value| serde_json::from_value(value.clone()).ok()),
                            text: msg
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            html: msg
                                .get("html")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            title: msg
                                .get("title")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            progress: msg
                                .get("progress")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            last_data_at: msg
                                .get("lastDataAt")
                                .and_then(Value::as_u64)
                                .unwrap_or(0),
                            cwd: msg
                                .get("cwd")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            rows: msg.get("rows").and_then(Value::as_u64).unwrap_or(0) as u16,
                            cols: msg.get("cols").and_then(Value::as_u64).unwrap_or(0) as u16,
                            alt_screen: msg
                                .get("altScreen")
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                            mouse: msg
                                .get("mouse")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                        };
                        crate::detect::screen::update_snapshot(&id, snapshot);
                    }
                    "exit" => {
                        crate::detect::screen::clear_snapshot(&id);
                        let code = msg.get("code").and_then(Value::as_i64).unwrap_or(0) as i32;
                        if let Some(term) = terms.lock_recover().get_mut(&id) {
                            term.alive = false;
                        }
                        let _ = exit_tx.send((id.clone(), code));
                        if let Some(app) = app.get() {
                            let _ = app.emit("pty:exit", (id, code));
                        }
                    }
                    /* the grid the daemon actually applied. A resize is a
                    request: the daemon clamps it to 2x2 and silently drops an
                    id it does not know. Without this echo the renderer keeps
                    drawing at a width the pty never took, and every replay it
                    asks for is reflowed at the wrong size. */
                    "grid" => {
                        let rows = msg.get("rows").and_then(Value::as_u64).unwrap_or(0) as u16;
                        let cols = msg.get("cols").and_then(Value::as_u64).unwrap_or(0) as u16;
                        if rows >= 2 && cols >= 2 {
                            let _ = grid_tx.send((id.clone(), rows, cols));
                            if let Some(app) = app.get() {
                                /* held tells the renderer whether a remote
                                viewer owns this grid — without it a hold
                                orphaned by a hard kill parks the desktop
                                pane at the phone grid forever */
                                let held = crate::remote::grid_held_by_remote(&id);
                                let _ = app.emit("pty:grid", (id, rows, cols, held));
                            }
                        }
                    }
                    /* the pane this app holds is not in the daemon (a stale tab
                    after a daemon restart): it can never be resized or
                    replayed, so say so instead of waiting on a grid that will
                    never be confirmed */
                    "grid-gone" => {
                        if let Some(app) = app.get() {
                            let _ = app.emit("pty:grid-gone", id);
                        }
                    }
                    /* the host is the source of truth for what exists */
                    "terms" => {
                        if let Some(list) = msg.get("terms").and_then(Value::as_array) {
                            let mut map = terms.lock_recover();
                            map.clear();
                            for entry in list {
                                if let Some(info) = term_info_from(entry) {
                                    map.insert(info.id.clone(), info);
                                }
                            }
                        }
                    }
                    "spawned" => {
                        if let Some(info) = term_info_from(&msg) {
                            terms.lock_recover().insert(info.id.clone(), info);
                            let _ = created_tx.send(id.clone());
                        }
                    }
                    _ => {}
                }
                settle(&pending, &msg);
            }
            /* the daemon is gone: fail fast from here on instead of waiting
            out a timeout on every request */
            retire_transport(&transport_slot, &out_slot, &stop, "reader end");
        });
    }
}

impl PtyManager {
    /* Cheap and I/O-free on purpose: this runs on the Tauri Builder, before
    the window exists, so `pty` is managed before WebView2 can fire its
    first IPC call. The daemon handshake happens in start(), inside setup. */
    pub fn new() -> Self {
        let (data_tx, _) = tokio::sync::broadcast::channel(1024);
        let (exit_tx, _) = tokio::sync::broadcast::channel(256);
        let (created_tx, _) = tokio::sync::broadcast::channel(64);
        let (grid_tx, _) = tokio::sync::broadcast::channel(64);
        PtyManager {
            link: Link {
                terms: Arc::new(Mutex::new(HashMap::new())),
                app: Arc::new(OnceLock::new()),
                data_tx,
                exit_tx,
                created_tx,
                grid_tx,
                out: Arc::new(Mutex::new(None)),
                pending: Arc::new(Mutex::new(HashMap::new())),
                transport: Arc::new(Mutex::new(None)),
                seq: Arc::new(AtomicU64::new(1)),
            },
            ready: Mutex::new(false),
            ready_cv: Condvar::new(),
        }
    }

    /* Connect to (or spawn) the pty host daemon and publish the app handle.
    Runs inside Tauri's setup; a command that arrives while this is still
    working waits on the ready gate rather than seeing an empty manager. */
    pub fn start(&self, app: tauri::AppHandle) {
        let _ = self.link.app.set(app);
        self.link.connect_with_handshake();
        spawn_watchdog(self.link.clone());
        self.open_gate();
    }

    fn open_gate(&self) {
        let mut ready = self.ready.lock_recover();
        *ready = true;
        self.ready_cv.notify_all();
    }

    /* Block until start() has finished. The gate opens even when the
    handshake failed, so commands then report "PTY host not connected"
    instead of hanging forever.

    The timeout is insurance, not a normal path: the handshake is already
    bounded (connect 6s + request 15s, at most twice), so this can only
    fire if start() was never called at all. A command that reports a
    missing host beats a window that never answers. */
    fn wait_ready(&self) {
        let mut ready = self.ready.lock_recover();
        let deadline = std::time::Instant::now() + READY_TIMEOUT;
        while !*ready {
            let now = std::time::Instant::now();
            if now >= deadline {
                eprintln!("[bentomux] pty manager never became ready; commands report no host");
                return;
            }
            let (guard, _) = self.ready_cv.wait_timeout(ready, deadline - now).unwrap();
            ready = guard;
        }
    }

    /* subscribe to raw pty output (id, chunk) */
    pub fn on_term_data(&self) -> tokio::sync::broadcast::Receiver<(String, String)> {
        self.link.data_tx.subscribe()
    }

    /* subscribe to term exits (id, exit code) */
    pub fn on_term_exit(&self) -> tokio::sync::broadcast::Receiver<(String, i32)> {
        self.link.exit_tx.subscribe()
    }

    /* subscribe to terminal creation (term id) */
    pub fn on_term_created(&self) -> tokio::sync::broadcast::Receiver<String> {
        self.link.created_tx.subscribe()
    }

    /* subscribe to the grid the daemon actually applied (id, rows, cols) */
    pub fn on_term_grid(&self) -> tokio::sync::broadcast::Receiver<(String, u16, u16)> {
        self.link.grid_tx.subscribe()
    }

    /* on-demand full snapshot (text+html) for a pane, bypassing the cache.
    Used by the remote mirror on watch: the 500 ms hot tick is text-only,
    so a fresh watcher renders html once via the daemon directly. */
    pub fn snapshot_html(&self, id: &str) -> Option<crate::terminal::TerminalSnapshot> {
        let reply = self
            .link
            .request(json!({ "t": "snapshot-html", "id": id }))
            .ok()?;
        if reply.get("t").and_then(Value::as_str) != Some("snapshot") {
            return None;
        }
        Some(crate::terminal::TerminalSnapshot {
            program_status: reply
                .get("programStatus")
                .and_then(|value| serde_json::from_value(value.clone()).ok()),
            text: reply
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            html: reply
                .get("html")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            title: reply
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            progress: reply
                .get("progress")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            last_data_at: reply.get("lastDataAt").and_then(Value::as_u64).unwrap_or(0),
            cwd: reply
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            rows: reply.get("rows").and_then(Value::as_u64).unwrap_or(0) as u16,
            cols: reply.get("cols").and_then(Value::as_u64).unwrap_or(0) as u16,
            alt_screen: reply
                .get("altScreen")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            mouse: reply
                .get("mouse")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        })
    }

    /* Re-ask for a pane's replay without disturbing the live stream. The
    renderer drops buffered output it can no longer trust (see
    `bufferPending`), so it needs the daemon's authoritative screen instead of
    the bytes it lost. Attach is exactly that request: it resets the grid from
    `state_formatted()` and leaves `attached` set. */
    pub fn resync_term(&self, id: &str) -> Result<(), String> {
        self.wait_ready();
        if !self.link.terms.lock_recover().contains_key(id) {
            return Ok(());
        }
        self.link.attach(id);
        Ok(())
    }

    pub fn create_term(
        &self,
        workspace_id: &str,
        workspace_path: &str,
        shell_pref: Option<&str>,
    ) -> Result<String, String> {
        self.wait_ready();
        let reply = self.link.request(json!({
            "t": "spawn",
            "workspaceId": workspace_id,
            "path": workspace_path,
            "shell": shell_pref,
        }))?;
        let id = reply
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "PTY host returned no term id".to_string())?
            .to_string();
        self.link.attach(&id);
        Ok(id)
    }

    /* openTabs were persisted with their old ids. A pane whose shell is still
    running in the daemon is reattached as-is (that is the whole point of
    the daemon); anything else gets a fresh shell under a new id. */
    pub fn restore_terms(&self, workspaces: &[WorkspaceRec], open_tabs: &[TabRec]) -> Vec<TabRec> {
        /* Without this the restore can run before the transport exists:
        host_terms() would fail, the live list would read empty, and every
        persisted tab would be replaced with a fresh shell — orphaning the
        panes still running in the daemon. */
        self.wait_ready();
        let live = match self.link.host_terms() {
            Ok(live) => live,
            Err(error) => {
                eprintln!("[bentomux] pty host list failed: {error}");
                HashMap::new()
            }
        };
        let mut claimed: HashSet<String> = HashSet::new();
        let mut created = Vec::new();
        for tab in open_tabs {
            let Some(ws) = workspaces.iter().find(|w| w.id == tab.workspace_id) else {
                continue;
            };
            let tree: PaneNode = tab.split_tree.clone().unwrap_or_else(|| leaf_node(&tab.id));
            let mut map = HashMap::new();
            for old in leaf_ids(&tree) {
                let reusable = live
                    .get(&old)
                    .map(|info| info.alive && info.workspace_id == ws.id)
                    .unwrap_or(false);
                if reusable {
                    self.link.attach(&old);
                    claimed.insert(old.clone());
                    map.insert(old.clone(), old);
                    continue;
                }
                match self.create_term(&ws.id, &ws.path, None) {
                    Ok(fresh) => {
                        claimed.insert(fresh.clone());
                        map.insert(old, fresh);
                    }
                    Err(e) => eprintln!("[bentomux] pane restore failed for {} {}", ws.path, e),
                }
            }
            if map.is_empty() {
                continue;
            }
            /* prune leaves whose shell could not be spawned */
            let mut fresh: Option<PaneNode> = Some(remap_leaves(tree.clone(), &map));
            for old in leaf_ids(&tree) {
                if map.contains_key(&old) {
                    continue;
                }
                match fresh.and_then(|f| remove_leaf(f, &old)) {
                    Some(f) => fresh = Some(f),
                    None => {
                        fresh = None;
                        break;
                    }
                }
            }
            let Some(fresh) = fresh else { continue };
            created.push(match fresh {
                PaneNode::Leaf { id } => TabRec {
                    id,
                    workspace_id: ws.id.clone(),
                    split_tree: None,
                    title: tab.title.clone(),
                },
                split @ PaneNode::Split { .. } => TabRec {
                    id: first_leaf_id(&split).to_string(),
                    workspace_id: ws.id.clone(),
                    split_tree: Some(split),
                    title: tab.title.clone(),
                },
            });
        }
        /* panes nothing claimed are leftovers from a tab the user closed in a
        previous run; leaving them would be a shell leak with no way to see
        it, so they go now */
        for id in live.keys() {
            if !claimed.contains(id) {
                self.kill_term(id);
            }
        }
        created
    }

    pub fn get_term(&self, id: &str) -> Option<TermInfo> {
        self.wait_ready();
        self.link.terms.lock_recover().get(id).cloned()
    }

    pub fn write_term(&self, id: &str, data: &str) -> Result<(), String> {
        self.wait_ready();
        if !self.link.terms.lock_recover().contains_key(id) {
            return Err(format!("Terminal not found: {}", id));
        }
        crate::runtime::note_user_input(id);
        self.link
            .send(json!({ "t": "write", "id": id, "data": b64(data.as_bytes()) }))
    }

    pub fn resize_term(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        self.wait_ready();
        /* unknown terms resize as a no-op, like the pre-daemon version */
        if !self.link.terms.lock_recover().contains_key(id) {
            return Ok(());
        }
        self.link
            .send(json!({ "t": "resize", "id": id, "cols": cols, "rows": rows }))
    }

    pub fn kill_term(&self, id: &str) -> bool {
        self.wait_ready();
        let known = self.link.terms.lock_recover().remove(id).is_some();
        if known {
            crate::detect::screen::clear_snapshot(id);
            let _ = self.link.send(json!({ "t": "kill", "id": id }));
        }
        known
    }

    pub fn kill_terms_for_workspace(&self, workspace_id: &str) {
        self.wait_ready();
        let ids: Vec<String> = {
            let map = self.link.terms.lock_recover();
            map.values()
                .filter(|t| t.workspace_id == workspace_id)
                .map(|t| t.id.clone())
                .collect()
        };
        for id in ids {
            self.kill_term(&id);
        }
    }

    pub fn kill_all_terms(&self) {
        self.wait_ready();
        let ids: Vec<String> = self.link.terms.lock_recover().keys().cloned().collect();
        for id in ids {
            self.kill_term(&id);
        }
    }

    pub fn live_terms(&self) -> Vec<TermInfo> {
        self.wait_ready();
        self.link
            .terms
            .lock_recover()
            .values()
            .filter(|t| t.alive)
            .cloned()
            .collect()
    }

    /* the daemon outlives the app, but it cannot outlive the binary being
    replaced on disk: used right before an update installs */
    pub fn shutdown_host(&self) {
        self.wait_ready();
        self.link.shutdown_host_now();
    }
}

fn term_info_from(value: &Value) -> Option<TermInfo> {
    Some(TermInfo {
        id: value.get("id")?.as_str()?.to_string(),
        workspace_id: value
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        pid: value.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32,
        alive: value.get("alive").and_then(Value::as_bool).unwrap_or(true),
    })
}

/* hand a reply to whoever is blocked on its request id */
fn settle(pending: &Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>, msg: &Value) {
    let Some(n) = msg.get("n").and_then(Value::as_u64) else {
        return;
    };
    let tx = pending.lock_recover().remove(&n);
    if let Some(tx) = tx {
        let _ = tx.send(msg.clone());
    }
}

/* 't-' + millis in base36 + a per-process counter, padded to the same 4 chars
the TS version's random suffix had. The counter replaced 4 random base36
chars because those collide by the birthday problem: 100 ids out of 36^4
fail ~0.3% of the time, and a collision means two panes share one id. The
daemon is the only caller, so a counter is unique for as long as ids live. */
pub fn new_term_id() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let millis = (chrono::Utc::now().timestamp_millis().max(0)) as u64;
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!(
        "t-{}{:0>4}",
        crate::split_tree::to_base36(millis),
        crate::split_tree::to_base36(seq)
    )
}

/* legacy tabs whose tree is absent still resolve through treeFromLegacy in
state.rs; this helper is kept for callers that need the same shape */
pub fn legacy_tree(ids: &[String], stacked: bool) -> Option<PaneNode> {
    tree_from_legacy(
        ids,
        Some(if stacked {
            crate::split_tree::Dir::H
        } else {
            crate::split_tree::Dir::V
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty_host;

    /* a private daemon per test: bind first so the test knows the real port,
    then hand the listener to the server. No fixed port, no bind race. */
    struct TestHost {
        addr: std::net::SocketAddr,
        token: String,
    }

    fn test_manager(tag: &str) -> (TestHost, PtyManager) {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind test host");
        let addr = listener.local_addr().expect("test host addr");
        let token = format!("test-token-{}-{}", tag, std::process::id());
        let token_for_server = token.clone();
        std::thread::spawn(move || {
            pty_host::serve(listener, token_for_server, false);
        });
        let host = TestHost { addr, token };
        /* the accept loop is already listening; retry only guards the first
        moment of the server thread starting up */
        let mut last = String::new();
        for _ in 0..300 {
            match pty_host::connect_at(host.addr, &host.token) {
                Ok(stream) => return (host, manager_with(stream)),
                Err(error) => {
                    last = error;
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
        panic!("test host never came up at {}: {last}", host.addr);
    }

    fn connect_test_manager(host: &TestHost) -> PtyManager {
        let stream = pty_host::connect_at(host.addr, &host.token).expect("test host connect");
        manager_with(stream)
    }

    fn manager_with(stream: crate::pty_host::HostStream) -> PtyManager {
        let manager = PtyManager::new();
        manager.link.attach_transport(stream);
        /* The host pushes its term list right after the hello, and the reader
        thread fills the local map from it asynchronously (with a clear()
        first). A `list` request cannot be answered before that push has been
        read, so this is the ordering barrier connect_with_handshake() gets
        for free from its handshake. Without it a test can reach get_term() or
        write_term() before the push lands and read an empty map — which is
        what made the reconnect test fail under full-suite load. */
        let _ = manager.link.host_status();
        /* tests hand the transport over directly, so the manager is ready
        without the start() handshake */
        manager.open_gate();
        manager
    }

    fn temp_dir(tag: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "bentomux-pty-{}-{}-{}",
            tag,
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.to_string_lossy().into_owned()
    }

    fn ws(id: &str) -> WorkspaceRec {
        WorkspaceRec {
            id: id.into(),
            path: temp_dir(id),
            name: id.into(),
        }
    }

    /* the executable of an installed agent, if this machine has it. Only the
    Windows fixture uses it: ConPTY drops the mouse switches, so that probe has
    to read the agent's raw stream instead of trusting what xterm saw. */
    #[cfg(windows)]
    fn which_agent(name: &str) -> Option<std::path::PathBuf> {
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path)
            .map(|dir| dir.join(format!("{name}.exe")))
            .find(|candidate| candidate.is_file())
            .or_else(|| {
                std::env::split_paths(&path)
                    .map(|dir| dir.join(name))
                    .find(|candidate| candidate.is_file())
            })
    }

    /* Start a fixture under cmd and hand back the pane, its stream and what it
    printed up to `marker`.

    The handshake is the flaky half, not the measurement: the pane runs a real
    shell on a runner that is spawning several of them at once, so a spawn can
    outlast the wait, and a bounded broadcast drops the oldest chunks when the
    reader falls behind — a gap that used to read as "the fixture never
    started". Both look identical to the test, so the pane is retried from
    scratch and lag is not allowed to end the read. */
    #[cfg(windows)]
    fn start_fixture(
        manager: &PtyManager,
        workspace: &WorkspaceRec,
        node: &std::path::Path,
        fixture: &std::path::Path,
        marker: &str,
    ) -> (
        String,
        tokio::sync::broadcast::Receiver<(String, String)>,
        String,
    ) {
        use tokio::sync::broadcast::error::TryRecvError;
        let command = format!("\"{}\" \"{}\"\r\n", node.display(), fixture.display());
        let mut last = String::new();
        for attempt in 1..=3 {
            let id = manager
                .create_term(&workspace.id, &workspace.path, Some("cmd"))
                .expect("spawn");
            let mut rx = manager.on_term_data();
            manager.attach(&id);
            manager.write_term(&id, &command).expect("start fixture");
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let mut raw = String::new();
            while std::time::Instant::now() < deadline {
                match rx.try_recv() {
                    Ok((_, chunk)) => raw.push_str(&chunk),
                    Err(TryRecvError::Empty) => std::thread::sleep(Duration::from_millis(50)),
                    Err(TryRecvError::Lagged(_)) => {}
                    Err(TryRecvError::Closed) => break,
                }
                if raw.contains(marker) {
                    return (id, rx, raw);
                }
            }
            manager.kill_term(&id);
            println!("attempt {attempt}: {marker} did not arrive");
            last = raw;
        }
        let tail: String = last
            .chars()
            .rev()
            .take(400)
            .collect::<Vec<char>>()
            .into_iter()
            .rev()
            .collect();
        panic!("fixture did not start after 3 attempts; tail: {tail:?}");
    }

    #[test]
    fn test_decode_pty_bytes_preserves_split_utf8() {
        let mut carry = Vec::new();
        assert_eq!(decode_pty_bytes(&mut carry, &[0xE2, 0x94]), None);
        assert_eq!(decode_pty_bytes(&mut carry, &[0x80]), Some("─".to_string()));
    }

    /* a color sequence split on a multi-byte glyph used to arrive as literal
    `[38;5;145m`: from_utf8_lossy replaced the unfinished bytes with U+FFFD
    and threw the tail away, so the ESC that opened the next sequence was
    never the first byte of anything. The carry keeps those bytes for the
    next message. */
    #[test]
    fn test_decode_pty_bytes_keeps_an_escape_split_off_a_partial_glyph() {
        let mut carry = Vec::new();
        let first = decode_pty_bytes(&mut carry, b"\x1b[38;5;145m\xe2");
        assert_eq!(first.as_deref(), Some("\x1b[38;5;145m"));
        assert_eq!(carry, b"\xe2");
        let second = decode_pty_bytes(&mut carry, b"\x94\x80ok");
        assert_eq!(second.as_deref(), Some("─ok"));
        assert!(carry.is_empty());
    }

    #[test]
    fn test_spawn_write_read_exit() {
        let (_host, mgr) = test_manager("spawn");
        let mut data_rx = mgr.on_term_data();
        let mut exit_rx = mgr.on_term_exit();

        let workspace = ws("spawn");
        /* windows: cmd starts instantly and skips user pwsh profiles; unix:
        the detected default (bash) as before */
        let shell_pref = if cfg!(windows) { Some("cmd") } else { None };
        let id = mgr
            .create_term(&workspace.id, &workspace.path, shell_pref)
            .expect("spawn");

        let info = mgr.get_term(&id).expect("term registered");
        assert!(info.alive);
        assert!(info.pid > 0);

        /* echo a marker and expect it back through the pty. Reading
        accumulates every chunk because one echoed line arrives split. */
        let command = "echo BENTOMUX_TEST_MARKER\r\n";
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let mut seen = String::new();
        let mut last_write: Option<std::time::Instant> = None;
        while !seen.contains("BENTOMUX_TEST_MARKER") {
            if std::time::Instant::now() >= deadline {
                panic!("marker never appeared in pty output; saw {seen:?}");
            }
            match data_rx.try_recv() {
                Ok((tid, chunk)) => {
                    assert_eq!(tid, id);
                    seen.push_str(&chunk);
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    let due = last_write
                        .map(|at: std::time::Instant| at.elapsed() >= Duration::from_secs(2))
                        .unwrap_or(true);
                    if due {
                        mgr.write_term(&id, command).expect("write");
                        last_write = Some(std::time::Instant::now());
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => break,
            }
        }
        assert!(seen.contains("BENTOMUX_TEST_MARKER"));

        mgr.kill_term(&id);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut exited = false;
        while std::time::Instant::now() < deadline {
            if let Ok((tid, _)) = exit_rx.try_recv() {
                assert_eq!(tid, id);
                exited = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(exited, "no exit event after kill");
        assert_eq!(mgr.get_term(&id), None, "term removed from map on kill");
    }

    /* Regression: the flusher used to exit as soon as output flushed while
    receiver_count() == 0 and no AppHandle was attached, silencing every later
    on_term_data() subscriber on the same manager (e.g. sequential panes in
    test_windows_conpty_records_whether_a_mouse_report_arrives). */
    #[test]
    fn test_flusher_survives_observer_gap() {
        let (_host, mgr) = test_manager("flusher-gap");
        let workspace = ws("flusher-gap");
        let shell_pref = if cfg!(windows) { Some("cmd") } else { None };
        let id = mgr
            .create_term(&workspace.id, &workspace.path, shell_pref)
            .expect("spawn");

        /* produce output while no on_term_data() receiver is subscribed so the
        flusher drains a non-empty batch with receiver_count() == 0 */
        mgr.write_term(&id, "echo BENTOMUX_UNOBSERVED\r\n")
            .expect("write unobserved");
        std::thread::sleep(Duration::from_millis(300));

        /* a subsequent subscriber must still receive live output */
        let mut rx = mgr.on_term_data();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        let mut seen = String::new();
        let mut last_write: Option<std::time::Instant> = None;
        while !seen.contains("BENTOMUX_AFTER_GAP") {
            if std::time::Instant::now() >= deadline {
                panic!("output stopped after observer gap; saw {seen:?}");
            }
            match rx.try_recv() {
                Ok((_, chunk)) => seen.push_str(&chunk),
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    let due = last_write
                        .map(|at: std::time::Instant| at.elapsed() >= Duration::from_secs(2))
                        .unwrap_or(true);
                    if due {
                        mgr.write_term(&id, "echo BENTOMUX_AFTER_GAP\r\n")
                            .expect("write after gap");
                        last_write = Some(std::time::Instant::now());
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => break,
            }
        }
        mgr.kill_term(&id);
    }

    /* the feature this daemon exists for: quitting the app must not take the
    agent CLIs with it, and the next launch must find them again */
    #[test]
    fn test_terms_survive_client_restart() {
        let (host, mgr) = test_manager("survive");
        let workspace = ws("survive");
        let shell_pref = if cfg!(windows) { Some("cmd") } else { None };
        let id = mgr
            .create_term(&workspace.id, &workspace.path, shell_pref)
            .expect("spawn");
        let pid = mgr.get_term(&id).expect("registered").pid;

        /* leave a marker on the pane's screen, then let it settle */
        let marker = "BENTOMUX_SURVIVOR\r\n";
        mgr.write_term(&id, &format!("echo {marker}"))
            .expect("write");
        std::thread::sleep(Duration::from_millis(1500));

        /* the app "quits": drop the whole manager, socket and all */
        drop(mgr);

        /* a fresh app instance reconnects and restores the same tab */
        let second = connect_test_manager(&host);
        let tabs = vec![TabRec {
            id: id.clone(),
            workspace_id: workspace.id.clone(),
            split_tree: None,
            title: Some("restored".into()),
        }];
        let restored = second.restore_terms(std::slice::from_ref(&workspace), &tabs);
        assert_eq!(restored.len(), 1);
        assert_eq!(
            restored[0].id, id,
            "reattached to the live pane, not a fresh shell"
        );

        let info = second.get_term(&id).expect("term still known");
        assert!(info.alive, "pane must still be running");
        assert_eq!(info.pid, pid, "same process, not a respawn");

        /* the daemon sends a formatted terminal-state snapshot on attach */
        let mut data_rx = second.on_term_data();
        second.resize_term(&id, 100, 30).expect("resize");
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut seen = String::new();
        while !seen.contains("BENTOMUX_SURVIVOR") && std::time::Instant::now() < deadline {
            match data_rx.try_recv() {
                Ok((_, chunk)) => seen.push_str(&chunk),
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(_) => break,
            }
        }
        assert!(
            seen.contains("BENTOMUX_SURVIVOR"),
            "replay missing; saw {seen:?}"
        );

        second.kill_term(&id);
    }

    #[test]
    fn test_two_panes_survive_ten_reconnect_cycles() {
        let (host, first) = test_manager("reconnect-10x");
        let workspace = ws("reconnect-10x");
        /* The test only needs a pane that stays alive and echoes, so it takes
        the detected default like every other test here. Naming "pi" made the
        suite depend on whether that agent happened to be installed: on CI it
        silently fell back to a shell, on a dev machine it spawned a real
        agent, and neither run tested the same thing. */
        let shell_pref: Option<&str> = None;
        let left = first
            .create_term(&workspace.id, &workspace.path, shell_pref)
            .expect("left shell spawn");
        let right = first
            .create_term(&workspace.id, &workspace.path, shell_pref)
            .expect("right shell spawn");
        let left_pid = first.get_term(&left).expect("left registered").pid;
        let right_pid = first.get_term(&right).expect("right registered").pid;
        let tree = crate::split_tree::split_leaf(
            leaf_node(&left),
            &left,
            crate::split_tree::Dir::V,
            &right,
            "reconnect-10x",
        );
        let tab = TabRec {
            id: left.clone(),
            workspace_id: workspace.id.clone(),
            split_tree: Some(tree),
            title: Some("two pane reconnect".into()),
        };

        let mut current = Some(first);
        for cycle in 0..10 {
            if let Some(previous) = current.take() {
                previous.link.disconnect();
                drop(previous);
            }
            let next = connect_test_manager(&host);
            let restored =
                next.restore_terms(std::slice::from_ref(&workspace), std::slice::from_ref(&tab));
            assert_eq!(restored.len(), 1, "restore failed on cycle {cycle}");
            let restored_tree = restored[0].split_tree.as_ref().expect("split preserved");
            let leaves = crate::split_tree::leaf_ids(restored_tree);
            assert_eq!(leaves.len(), 2, "pane count changed on cycle {cycle}");
            assert!(
                leaves.contains(&left) && leaves.contains(&right),
                "pane ids changed on cycle {cycle}: {leaves:?}"
            );
            assert_eq!(
                next.get_term(&left).expect("left after restore").pid,
                left_pid
            );
            assert_eq!(
                next.get_term(&right).expect("right after restore").pid,
                right_pid
            );

            let mut data_rx = next.on_term_data();
            let left_marker = format!("BENTOMUX_RECONNECT_LEFT_{cycle}");
            let right_marker = format!("BENTOMUX_RECONNECT_RIGHT_{cycle}");
            next.write_term(&left, &format!("echo {left_marker}\r\n"))
                .expect("left write");
            next.write_term(&right, &format!("echo {right_marker}\r\n"))
                .expect("right write");
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let mut left_seen = false;
            let mut right_seen = false;
            while !(left_seen && right_seen) && std::time::Instant::now() < deadline {
                match data_rx.try_recv() {
                    Ok((id, chunk)) => {
                        if id == left && chunk.contains(&left_marker) {
                            left_seen = true;
                        }
                        if id == right && chunk.contains(&right_marker) {
                            right_seen = true;
                        }
                    }
                    Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
            assert!(
                left_seen && right_seen,
                "markers missing on cycle {cycle}: left={left_seen}, right={right_seen}"
            );
            current = Some(next);
        }

        if let Some(last) = current {
            assert!(last.kill_term(&left));
            assert!(last.kill_term(&right));
        }
    }

    #[test]
    fn test_host_verdict_picks_between_use_and_replace() {
        use HostVerdict::{Replace, Use};
        /* a daemon this build can drive, holding panes worth keeping */
        assert_eq!(host_verdict(PROTOCOL_VERSION, 3, false), Use);
        /* a daemon we just started is current by definition */
        assert_eq!(host_verdict(PROTOCOL_VERSION, 0, true), Use);
        /* a leftover daemon with nothing to preserve: refresh it so new panes
        get this launch's environment */
        assert_eq!(
            host_verdict(PROTOCOL_VERSION, 0, false),
            Replace("no live panes")
        );
        /* any other protocol is refused, panes or not */
        assert_eq!(
            host_verdict(PROTOCOL_VERSION + 1, 3, false),
            Replace("protocol mismatch")
        );
        assert_eq!(host_verdict(0, 3, false), Replace("protocol mismatch"));
        assert_eq!(host_verdict(0, 0, true), Replace("protocol mismatch"));
    }

    /* The manager is managed on the Tauri Builder, before the window exists,
    so a command can arrive while start() is still doing the daemon
    handshake. Those commands must wait for the transport, not run against
    an empty manager. */
    #[test]
    fn test_commands_wait_for_the_ready_gate() {
        let (host, mgr) = test_manager("ready-gate");
        /* a fresh manager that has not been started: the gate is closed */
        let pending = Arc::new(PtyManager::new());
        assert!(!*pending.ready.lock().unwrap());

        let waiter = pending.clone();
        let joined = std::thread::spawn(move || {
            /* this would return an empty vec immediately if the gate were
            missing; with it, the call parks until the gate opens */
            waiter.live_terms()
        });
        std::thread::sleep(Duration::from_millis(150));
        assert!(
            !joined.is_finished(),
            "live_terms must block while the gate is closed"
        );
        pending.open_gate();
        let terms = joined.join().expect("waiter thread");
        assert!(terms.is_empty(), "no terms are known before the handshake");

        /* once started, the same call sees the live pane without delay */
        let workspace = ws("ready-gate");
        let shell_pref = if cfg!(windows) { Some("cmd") } else { None };
        let id = mgr
            .create_term(&workspace.id, &workspace.path, shell_pref)
            .expect("spawn");
        assert!(mgr.live_terms().iter().any(|t| t.id == id));
        mgr.kill_term(&id);
        drop(host);
    }

    /* a reconnecting app must not be streamed panes it has not asked for: the
    chunks would reach the renderer before the replay `attach` sends */
    #[test]
    fn test_reconnected_client_is_not_streamed_before_attach() {
        let (host, first) = test_manager("attach-reset");
        let workspace = ws("attach-reset");
        let shell_pref = if cfg!(windows) { Some("cmd") } else { None };
        let id = first
            .create_term(&workspace.id, &workspace.path, shell_pref)
            .expect("spawn");
        let mut first_rx = first.on_term_data();
        first.write_term(&id, "echo FIRST\r\n").expect("write");
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut seen = String::new();
        while !seen.contains("FIRST") && std::time::Instant::now() < deadline {
            match first_rx.try_recv() {
                Ok((_, chunk)) => seen.push_str(&chunk),
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(_) => break,
            }
        }
        assert!(
            seen.contains("FIRST"),
            "pane never produced output; saw {seen:?}"
        );

        /* the app "quits" and a new one connects and lists, but does not
        attach yet */
        drop(first);
        let second = connect_test_manager(&host);
        let live = second.link.host_terms().expect("list");
        assert!(live.contains_key(&id), "pane should still be listed");
        let mut second_rx = second.on_term_data();
        second.write_term(&id, "echo SECOND\r\n").expect("write");
        std::thread::sleep(Duration::from_millis(1500));
        let leaked: Vec<String> = std::iter::from_fn(|| second_rx.try_recv().ok())
            .map(|(_, chunk)| chunk)
            .collect();
        assert!(leaked.is_empty(), "streamed before attach: {leaked:?}");

        /* after attach the formatted terminal state arrives */
        second.link.attach(&id);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut replay = String::new();
        while !replay.contains("FIRST") && std::time::Instant::now() < deadline {
            match second_rx.try_recv() {
                Ok((_, chunk)) => replay.push_str(&chunk),
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(_) => break,
            }
        }
        assert!(replay.contains("FIRST"), "replay missing; saw {replay:?}");

        second.kill_term(&id);
    }

    /* A clickable label in a fullscreen program (Pi's "jump to latest
    message") is a mouse region: the program needs the click as an SGR
    mouse report. ConPTY eats the mouse mode switches on the output
    path, so xterm.js never learns that the program wants reports and
    never sends a click.

    This pins the output side: the raw bytes the daemon forwards. The
    renderer sees exactly these, so a switch that is not here is a switch
    xterm.js never acted on. */
    #[cfg(windows)]
    #[test]
    fn test_windows_conpty_strips_the_mouse_mode_switches() {
        let (_host, manager) = test_manager("windows-mouse-out");
        let workspace = ws("windows-mouse-out");
        let fixture = std::path::Path::new(&workspace.path).join("mouse-out-fixture.js");
        std::fs::write(
            &fixture,
            r#"
process.stdout.write('FIXTURE_STARTED\r\n');
process.stdout.write('\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h\x1b[?1049h');
process.stdout.write('AFTER_MARKER\r\n');
setTimeout(() => process.exit(0), 15000);
"#,
        )
        .unwrap();
        let node = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .map(|path| path.join("node.exe"))
            .find(|path| path.is_file())
            .expect("node.exe required for the Windows PTY fixture");
        /* the marker comes last, so everything the fixture printed is captured */
        let (id, _rx, raw) = start_fixture(&manager, &workspace, &node, &fixture, "AFTER_MARKER");
        manager.kill_term(&id);
        /* focus reporting survives, and it is what tells the renderer that a
        fullscreen program owns the viewport */
        assert!(
            raw.contains("\x1b[?1004h"),
            "focus reporting should survive: {raw:?}"
        );
        for seq in ["\x1b[?1000h", "\x1b[?1002h", "\x1b[?1003h", "\x1b[?1006h"] {
            assert!(
                !raw.contains(seq),
                "ConPTY now forwards {seq:?}; the renderer can use real mouse reports"
            );
        }
        /* The alternate screen is the one switch whose fate differs between
        Windows builds: conhost on Windows 10/11 strips it, the newer conhost
        on the Windows Server runner forwards it. Recorded, not asserted — the
        renderer decides nothing from it (a fullscreen program scrolls the same
        either way, and the wheel guard reads the modes below). */
        println!(
            "alternate screen forwarded: {}",
            raw.contains("\x1b[?1049h")
        );
    }

    /* Whether a mouse report reaches the child is a property of the Windows
    build, not of the app: the conhost this was first measured on drops the
    report, and the newer conhost on the Windows Server runner delivers it.
    Neither answer moves the renderer, because xterm only sends a report for a
    program whose mouse-mode switch reached it, and the test above asserts that
    switch never does. This probe records which way a build behaves and fails
    only when the pipe itself is broken.

    The measurement matters here, twice over. The daemon's screen
    snapshot shows only the visible rows, so an echo that scrolled out of
    view reads as "never arrived". And a mouse report is consumed by the
    parser rather than displayed, so searching the screen for the report
    finds nothing even when it arrived. The raw output stream is the only
    faithful record: the child echoes the bytes it read, and the daemon
    forwards every byte the child wrote.

    A plain letter is sent first as the control, so a "no" is a statement
    about the report and not about the pipe. */
    #[cfg(windows)]
    #[test]
    fn test_windows_conpty_records_whether_a_mouse_report_arrives() {
        let (_host, manager) = test_manager("windows-mouse-in");
        let workspace = ws("windows-mouse-in");
        let node = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .map(|path| path.join("node.exe"))
            .find(|path| path.is_file())
            .expect("node.exe required for the Windows PTY fixture");
        /* the report as the child would echo it, in hex */
        let sgr = "\u{1b}[<0;10;5M";
        let sgr_hex: String = sgr.bytes().map(|b| format!("{:02x}", b)).collect();
        /* X10: ESC [ M, then button+32, column+32, row+32 */
        let x10 = "\u{1b}[M\u{20}\u{2a}\u{25}";
        let x10_hex: String = x10.bytes().map(|b| format!("{:02x}", b)).collect();
        /* the child enables mouse tracking in the "mode" variant, because a
        program that wants reports says so */
        for (tag, modes) in [("nomode", false), ("mode", true)] {
            let fixture = std::path::Path::new(&workspace.path).join(format!("{tag}-fixture.js"));
            let mut script = String::new();
            script.push_str("process.stdin.setRawMode(true);\n");
            script.push_str("process.stdin.resume();\n");
            script.push_str("process.stdin.on('data', data => {\n");
            script.push_str("  process.stdout.write('E:' + data.toString('hex') + '\\r\\n');\n");
            script.push_str("});\n");
            script.push_str("process.stdout.write('FIXTURE_STARTED\\r\\n');\n");
            if modes {
                script.push_str(
                    "process.stdout.write('\\x1b[?1000h\\x1b[?1002h\\x1b[?1003h\\x1b[?1004h\\x1b[?1006h');\n",
                );
            }
            script.push_str("setTimeout(() => process.exit(0), 20000);\n");
            std::fs::write(&fixture, script).unwrap();
            let (id, mut rx, mut raw) =
                start_fixture(&manager, &workspace, &node, &fixture, "FIXTURE_STARTED");
            std::thread::sleep(Duration::from_millis(1000));
            /* the control, then both report formats */
            manager.write_term(&id, "Q").expect("write control");
            for seq in [sgr, x10] {
                for _ in 0..5 {
                    manager.write_term(&id, seq).expect("write report");
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
            std::thread::sleep(Duration::from_secs(2));
            while let Ok((_, chunk)) = rx.try_recv() {
                raw.push_str(&chunk);
            }
            manager.kill_term(&id);
            assert!(
                raw.contains("E:51"),
                "{tag}: the control letter did not arrive, so the pipe is broken"
            );
            println!(
                "{tag}: report reached the child: sgr={} x10={}",
                raw.contains(&sgr_hex),
                raw.contains(&x10_hex)
            );
        }
    }

    /* Which agent is installed here is not something a test can assume, so
    this probe runs the ones that are and reports what they send. The
    renderer keys the wheel fallback off focus reporting, so the question
    is which agents enable it.

    The capture is the raw output stream: an agent that enables the
    alternate screen or a mouse mode has its switch taken away by
    ConPTY, and a switch the renderer never sees is a switch it cannot
    act on. */
    #[cfg(windows)]
    #[test]
    fn test_windows_agents_report_their_terminal_modes() {
        let (_host, manager) = test_manager("windows-agent-modes");
        let workspace = ws("windows-agent-modes");
        /* the agents that may be on this machine */
        let candidates = ["codex", "hermes", "pi"];
        for agent in candidates {
            let Some(path) = which_agent(agent) else {
                println!("{agent}: not installed");
                continue;
            };
            let id = manager
                .create_term(&workspace.id, &workspace.path, Some("powershell"))
                .expect("spawn");
            let mut rx = manager.on_term_data();
            manager.attach(&id);
            /* start the agent and let it settle into its TUI. The stream has
            to be drained while it runs: it is a bounded broadcast, so a
            long sleep would overflow it and lose exactly the frames
            this probe is looking for. */
            manager
                .write_term(&id, &format!("& \"{}\"\r\n", path.display()))
                .expect("start agent");
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            let mut raw = String::new();
            while std::time::Instant::now() < deadline {
                match rx.try_recv() {
                    Ok((_, chunk)) => raw.push_str(&chunk),
                    Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                        std::thread::sleep(Duration::from_millis(50))
                    }
                    Err(_) => break,
                }
            }
            manager.kill_term(&id);
            println!("{agent}: raw length = {}", raw.len());
            let tail: String = raw
                .chars()
                .rev()
                .take(400)
                .collect::<Vec<char>>()
                .into_iter()
                .rev()
                .collect();
            println!("{agent}: raw tail = {tail:?}");
            let modes: Vec<&str> = [
                "\x1b[?1049h",
                "\x1b[?1000h",
                "\x1b[?1002h",
                "\x1b[?1003h",
                "\x1b[?1004h",
                "\x1b[?1006h",
                "\x1b[?1007h",
            ]
            .into_iter()
            .filter(|m| raw.contains(*m))
            .collect();
            println!("{agent}: modes seen = {modes:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn test_windows_conpty_program_status_reports() {
        let (_host, manager) = test_manager("windows-status");
        let workspace = ws("windows-status");
        let fixture = std::path::Path::new(&workspace.path).join("status-fixture.js");
        std::fs::write(
            &fixture,
            r#"
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', data => {
  if (data.includes(Buffer.from('\x1b[5~'))) process.stdout.write('PAGE_RECEIVED\r\n');
});
process.stdout.write('FIXTURE_STARTED\r\n');
if (process.env.PI_PROGRAM_STATUS === '1') {
  process.stdout.write('\x1b]7501;state=working:app=pi\x1b\\');
}
setTimeout(() => process.exit(0), 20000);
"#,
        )
        .unwrap();
        let node = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .map(|path| path.join("node.exe"))
            .find(|path| path.is_file())
            .expect("node.exe required for the Windows PTY fixture");
        /* the fixture prints its report right after the marker, so a pane that
        started is a pane that reported */
        let (id, _rx, _raw) =
            start_fixture(&manager, &workspace, &node, &fixture, "FIXTURE_STARTED");
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        let mut found = false;
        while std::time::Instant::now() < deadline {
            if let Some(status) = manager.snapshot_html(&id).and_then(|s| s.program_status) {
                found = status.state == crate::program_status::ProgramState::Working;
                if found {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        manager.write_term(&id, "\x1b[5~").expect("send page up");
        let page_deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut page_received = false;
        while std::time::Instant::now() < page_deadline {
            if manager
                .snapshot_html(&id)
                .is_some_and(|s| s.text.contains("PAGE_RECEIVED"))
            {
                page_received = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        manager.kill_term(&id);
        assert!(
            page_received,
            "ConPTY did not deliver Page Up input, so the wheel fallback has nothing to send"
        );
        assert!(
            found,
            "Windows ConPTY did not receive forced OSC 7501 working status"
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_program_status_negotiates_and_survives_reconnect() {
        let (host, first) = test_manager("program-status");
        let workspace = ws("program-status");
        let id = first
            .create_term(&workspace.id, &workspace.path, Some("bash"))
            .expect("spawn");
        let reply_len = crate::program_status::CAPABILITIES.len();
        let command = format!(
            r#"stty -echo -icanon min 1 time 0; printf '\033]7501;?\033\\'; reply=$(dd bs=1 count={reply_len} 2>/dev/null); stty echo icanon; if [ "$reply" = "$(printf '\033]7501;?:states=idle,working,done,blocked,error\033\\')" ]; then printf '\033]7501;state=working:app=custom-agent\033\\'; fi; sleep 30
"#
        );
        // Only the daemon can answer: no renderer is connected in this test.
        first.write_term(&id, &command).expect("write query");
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let status = loop {
            if let Some(status) = first.snapshot_html(&id).and_then(|s| s.program_status) {
                break status;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "no negotiated status report: {:?}",
                first.snapshot_html(&id).map(|s| s.text)
            );
            std::thread::sleep(Duration::from_millis(50));
        };
        assert_eq!(status.app.as_deref(), Some("custom-agent"));
        drop(first);
        let second = connect_test_manager(&host);
        let restored = second.snapshot_html(&id).expect("restored snapshot");
        assert_eq!(restored.program_status, Some(status));
        second.kill_term(&id);
    }

    /* the daemon must speak the version this build expects */
    #[test]
    fn test_host_reports_the_protocol_version() {
        let (_host, mgr) = test_manager("protocol");
        let status = mgr.link.host_status().expect("status");
        assert_eq!(status.version, PROTOCOL_VERSION);
    }

    #[test]
    fn test_resize_and_unknown_term_errors() {
        let (_host, mgr) = test_manager("resize");
        let workspace = ws("resize");
        let id = mgr
            .create_term(&workspace.id, &workspace.path, None)
            .expect("spawn");

        mgr.resize_term(&id, 100, 30).expect("resize");
        /* unknown terms resize as a no-op, write as an error (like TS) */
        mgr.resize_term("t-nope", 80, 24).unwrap();
        assert!(mgr.write_term("t-nope", "hi").is_err());
        assert!(!mgr.kill_term("t-nope"));
        mgr.kill_term(&id);
    }

    /* The renderer drops buffered output it can no longer replay (see
    terminal.ts bufferPending) and asks for the daemon's screen instead. That
    request must replay the pane even though it is already attached — attach is
    what carries `state_formatted()` — and must stay a silent no-op for a pane
    that is gone, because the renderer can outlive a kill. */
    #[test]
    fn test_resync_replays_an_attached_pane_and_ignores_an_unknown_one() {
        let (_host, mgr) = test_manager("resync");
        let workspace = ws("resync");
        let shell_pref = if cfg!(windows) { Some("cmd") } else { None };
        let id = mgr
            .create_term(&workspace.id, &workspace.path, shell_pref)
            .expect("spawn");
        let mut data_rx = mgr.on_term_data();

        /* put a marker on the screen, then let the output settle so the
        replay below cannot be mistaken for the echo itself */
        mgr.write_term(&id, "echo RESYNC_MARKER\r\n")
            .expect("write");
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let mut seen = String::new();
        while !seen.contains("RESYNC_MARKER") && std::time::Instant::now() < deadline {
            match data_rx.try_recv() {
                Ok((_, chunk)) => seen.push_str(&chunk),
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(_) => break,
            }
        }
        assert!(
            seen.contains("RESYNC_MARKER"),
            "marker never echoed: {seen:?}"
        );
        std::thread::sleep(Duration::from_millis(300));
        while data_rx.try_recv().is_ok() {}

        mgr.resync_term(&id).expect("resync");
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut replay = String::new();
        while !replay.contains("RESYNC_MARKER") && std::time::Instant::now() < deadline {
            match data_rx.try_recv() {
                Ok((tid, chunk)) => {
                    assert_eq!(tid, id);
                    replay.push_str(&chunk);
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(_) => break,
            }
        }
        assert!(
            replay.contains("RESYNC_MARKER"),
            "resync did not replay the screen; saw {replay:?}"
        );

        mgr.kill_term(&id);
        /* a pane the renderer still holds a reference to must not error */
        mgr.resync_term("t-gone").expect("unknown pane is a no-op");
    }

    #[test]
    fn test_restore_terms_remaps_and_prunes() {
        let (_host, mgr) = test_manager("restore");
        let workspace = ws("restore");

        /* a persisted tab with a two-pane split tree under old ids */
        let old_tree = crate::split_tree::split_leaf(
            leaf_node("old-a"),
            "old-a",
            crate::split_tree::Dir::V,
            "old-b",
            "k1",
        );
        let open_tabs = vec![TabRec {
            id: "old-a".into(),
            workspace_id: workspace.id.clone(),
            split_tree: Some(old_tree),
            title: Some("restored".into()),
        }];

        let restored = mgr.restore_terms(std::slice::from_ref(&workspace), &open_tabs);
        assert_eq!(restored.len(), 1);
        let tab = &restored[0];
        assert_eq!(tab.title.as_deref(), Some("restored"));
        let tree = tab.split_tree.as_ref().expect("split preserved");
        let leaves = leaf_ids(tree);
        assert_eq!(leaves.len(), 2);
        assert!(
            leaves.iter().all(|l| mgr.get_term(l).is_some()),
            "fresh panes registered"
        );
        assert!(!leaves.contains(&"old-a".to_string()));
        assert_eq!(tab.id, first_leaf_id(tree));

        /* single-pane legacy tab (no tree) restores as a plain tab */
        let legacy: Vec<String> = vec!["x1".into()];
        let single = TabRec {
            id: "x1".into(),
            workspace_id: workspace.id.clone(),
            split_tree: tree_from_legacy(&legacy, None),
            title: None,
        };
        let restored = mgr.restore_terms(
            std::slice::from_ref(&workspace),
            std::slice::from_ref(&single),
        );
        assert_eq!(restored.len(), 1);
        assert!(restored[0].split_tree.is_none());
        assert!(mgr.get_term(&restored[0].id).is_some());

        /* unknown workspace tabs are skipped, and their panes are not left
        running in the daemon */
        let orphan = TabRec {
            id: "z1".into(),
            workspace_id: "ws-gone".into(),
            split_tree: None,
            title: None,
        };
        assert!(mgr.restore_terms(&[workspace], &[orphan]).is_empty());

        mgr.kill_all_terms();
        assert!(mgr.live_terms().is_empty());
    }

    #[test]
    fn test_kill_terms_for_workspace() {
        let (_host, mgr) = test_manager("ws-kill");
        let a = ws("ws-a");
        let b = ws("ws-b");
        let ta = mgr.create_term(&a.id, &a.path, None).unwrap();
        let tb = mgr.create_term(&b.id, &b.path, None).unwrap();

        mgr.kill_terms_for_workspace(&a.id);
        assert_eq!(mgr.get_term(&ta), None);
        assert!(mgr.get_term(&tb).is_some());

        mgr.kill_all_terms();
        assert_eq!(mgr.get_term(&tb), None);
    }

    #[test]
    fn test_term_id_shape_and_uniqueness() {
        let ids: Vec<String> = (0..100).map(|_| new_term_id()).collect();
        assert!(ids.iter().all(|id| id.starts_with("t-")));
        let uniq: std::collections::HashSet<&String> = ids.iter().collect();
        assert_eq!(uniq.len(), 100);
    }

    /* Every reply carries the request id, whatever its type. Settling only
    the arms that used to ask for something left the snapshot reply out,
    and the caller sat out the full REQUEST_TIMEOUT — the first watch
    frame on a phone took 15s and then fell back to a blank render. */
    #[test]
    fn a_reply_of_any_type_settles_the_waiter() {
        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = mpsc::channel();
        pending.lock().unwrap().insert(7, tx);

        settle(
            &pending,
            &serde_json::json!({"t": "snapshot", "n": 7, "html": "<b>"}),
        );
        let reply = rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the snapshot reply must reach the caller, not time out");
        assert_eq!(reply["html"], "<b>");
        assert!(
            pending.lock().unwrap().is_empty(),
            "the waiter stays behind"
        );

        /* the hot tick sends snapshots with no id at all: that is a broadcast,
        not an answer, and it must not disturb the waiters */
        let (tx2, _rx2) = mpsc::channel();
        pending.lock().unwrap().insert(8, tx2);
        settle(
            &pending,
            &serde_json::json!({"t": "snapshot", "id": "t-1", "text": "hi"}),
        );
        assert_eq!(pending.lock().unwrap().len(), 1);
    }

    /* The grid echo leaves the daemon as {rows, cols} and the broadcast
    follows that order: (id, rows, cols). remote.rs's desktop-grid memory
    destructures this tuple; a swap silently transposes every remembered
    grid, and release_watch then restores a short wide pane as a tall narrow
    one — the "remote control stuck at the phone's size" bug, caught live.
    Distinctive asymmetric numbers so the assertion cannot pass transposed. */
    #[test]
    fn grid_echo_broadcast_is_rows_first() {
        use tokio::sync::broadcast::error::TryRecvError;
        let (_host, manager) = test_manager("grid-order");
        let workspace = ws("grid-order-ws");
        let id = manager
            .create_term(&workspace.id, &workspace.path, None)
            .expect("spawn");
        let mut rx = manager.on_term_grid();
        manager.resize_term(&id, 91, 37).expect("resize");
        let mut saw_applied = false;
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            match rx.try_recv() {
                Ok((tid, rows, cols)) => {
                    assert_eq!(tid, id);
                    assert_ne!(
                        (rows, cols),
                        (91, 37),
                        "broadcast must be (id, rows, cols), rows first — got the transpose"
                    );
                    if (rows, cols) == (37, 91) {
                        saw_applied = true;
                        break;
                    }
                }
                Err(TryRecvError::Empty) => std::thread::sleep(Duration::from_millis(20)),
                Err(TryRecvError::Lagged(_)) => {}
                Err(TryRecvError::Closed) => panic!("grid channel closed before the echo"),
            }
        }
        assert!(
            saw_applied,
            "no grid echo for the requested resize within 10s"
        );
    }
}
