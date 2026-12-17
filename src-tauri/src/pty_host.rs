/* ---------------- persistent pty host ----------------
A PTY dies with whoever owns its master fd: when the UI process exited the
fd closed, the kernel hung up the slave, and every agent CLI in a pane got
SIGHUP. So the master fds live in a separate daemon instead — the app runs
`bentomux --pty-host` on first use and talks to it over a loopback socket.
Quitting, crashing, or force-quitting the app now leaves the agent CLIs
running; the next launch lists the live terms and reattaches to them.

The transport is deliberately the same code on every platform. A per-OS one
(unix socket / windows named pipe) cannot be exercised on the machine you
are not on, and a transport bug there shows up as every request timing out
with nothing in the log — the loopback socket plus the token in the 0600
address file gives the same protection as a 0600 unix socket, and is
testable anywhere.

Protocol: newline-delimited JSON, one line per message, base64 for the two
byte-carrying fields. Requests carry an `n` id the reply echoes back.
(ponytail: JSON+base64 costs ~33% on the pty hot path; a binary framing is
the upgrade path if a benchmark ever says the encode matters.) */

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::bridge_config::{bridge_env_for, instance_suffix};
use crate::lock::recover;
use crate::lock::LockExt;
use crate::pty::{decode_pty_bytes, new_term_id};
use crate::shell::resolve_shell;
use crate::terminal::TerminalModel;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};

/* argv flag that turns this binary into the daemon instead of the app */
pub const HOST_FLAG: &str = "--pty-host";

/* bumped whenever the message shapes below change. The app refuses to drive a
daemon that answers with a different number: a daemon outlives app updates,
so a silent mismatch would surface as confusing misbehaviour in the field
with nothing to diagnose it. */
pub const PROTOCOL_VERSION: u64 = 11;

/* how long to wait for the freshly spawned daemon to accept a connection */
const CONNECT_TIMEOUT: Duration = Duration::from_secs(6);

/* idle ticks (1s each) before a daemon with no live pane and no client exits */
const IDLE_TICKS: u32 = 10;
/* Full text+HTML snapshots are expensive: runtime detection polls at 1 Hz,
while the terminal data stream remains realtime. */
const SNAPSHOT_INTERVAL_MS: u64 = 500;

/* ---------------- address ----------------

The daemon publishes where it listens plus a shared secret. The file is
owner-only (0600) on unix, which is what keeps another local process from
reading the token and driving the user's shells. */

fn address_path() -> PathBuf {
    std::env::temp_dir().join(format!("bentomux-pty{}.json", instance_suffix()))
}

struct Address {
    port: u16,
    token: String,
}

fn read_address() -> Option<Address> {
    let raw = std::fs::read_to_string(address_path()).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    Some(Address {
        port: value.get("port")?.as_u64()? as u16,
        token: value.get("token")?.as_str()?.to_string(),
    })
}

fn write_address(port: u16, token: &str) -> std::io::Result<()> {
    let path = address_path();
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    /* created owner-only rather than chmod-ed after, so the token is never
    briefly world-readable */
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&path)?;
    file.write_all(
        json!({ "port": port, "token": token })
            .to_string()
            .as_bytes(),
    )?;
    file.flush()
}

fn clear_address() {
    let _ = std::fs::remove_file(address_path());
}

fn new_token() -> String {
    use base64::Engine;
    let bytes: [u8; 32] = rand::random();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn log_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("bentomux-pty{}.log", instance_suffix()))
}

/* ---------------- client transport ---------------- */

pub struct HostStream {
    pub reader: Box<dyn BufRead + Send>,
    pub writer: Box<dyn Write + Send>,
    /* clone of the underlying socket kept as a shutdown handle: dropping a
    client must sever the connection immediately (unblocking the reader
    thread) instead of waiting for the daemon to notice EOF */
    pub socket: TcpStream,
}

fn open_stream(addr: &Address) -> std::io::Result<HostStream> {
    let stream = TcpStream::connect(("127.0.0.1", addr.port))?;
    let _ = stream.set_nodelay(true);
    let mut writer = stream.try_clone()?;
    let socket = stream.try_clone()?;
    /* the daemon ignores anything that does not open with the token */
    writeln!(writer, "{}", json!({ "t": "hello", "token": addr.token }))?;
    writer.flush()?;
    Ok(HostStream {
        reader: Box::new(BufReader::new(stream)),
        writer: Box::new(writer),
        socket,
    })
}

/* connect to a specific daemon (tests run a private one) */
pub fn connect_at(addr: SocketAddr, token: &str) -> Result<HostStream, String> {
    open_stream(&Address {
        port: addr.port(),
        token: token.to_string(),
    })
    .map_err(|e| format!("pty host unreachable at {addr}: {e}"))
}

/* connect to the daemon, starting it if nothing is listening yet. The flag is
true when this call started the daemon, which tells the caller the daemon is
already current and must not be restarted. */
pub fn connect_host() -> Result<(HostStream, bool), String> {
    if let Some(addr) = read_address() {
        if let Ok(stream) = open_stream(&addr) {
            return Ok((stream, false));
        }
    }
    spawn_host_process()?;
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    loop {
        if let Some(addr) = read_address() {
            if let Ok(stream) = open_stream(&addr) {
                return Ok((stream, true));
            }
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "pty host unreachable: no daemon published {}",
                address_path().display()
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/* wait until the published address stops answering, so the next connect_host()
starts a fresh daemon instead of racing the dying process */
pub fn wait_host_gone(timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        let alive = read_address()
            .map(|addr| open_stream(&addr).is_ok())
            .unwrap_or(false);
        if !alive {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/* The daemon outlives the app, and in a dev build it would otherwise keep
`target/debug/bentomux.exe` mapped: cargo cannot replace a file a running
process has open, so the next `npm run dev:lite` failed with "Access is
denied". Running a copy leaves the build output free to be rewritten.

The copy is named after a digest of the executable, so a new build gets a
new file: the copy of a daemon that is still running stays locked (which
Windows allows) instead of being replaced under it. */
fn daemon_executable() -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    let exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {}", e))?;
    let bytes = std::fs::read(&exe).map_err(|e| format!("daemon copy read failed: {e}"))?;
    let digest = Sha256::digest(&bytes);
    let fingerprint = digest[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let extension = exe
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let prefix = format!("bentomux-daemon{}-", instance_suffix());
    let copy = std::env::temp_dir().join(format!("{prefix}{fingerprint}{extension}"));
    if !copy.exists() {
        std::fs::copy(&exe, &copy).map_err(|e| format!("daemon copy failed: {e}"))?;
    }
    /* copies of earlier builds are dead weight; the running one cannot be
    removed on Windows and that is fine */
    if let Ok(dir) = std::env::temp_dir().read_dir() {
        for entry in dir.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with(&prefix)
                && name
                    != copy
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default()
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Ok(copy)
}

fn spawn_host_process() -> Result<(), String> {
    let exe = daemon_executable()?;
    let mut cmd = std::process::Command::new(exe);
    cmd.arg(HOST_FLAG);
    cmd.stdin(std::process::Stdio::null());
    /* the daemon outlives the app, so it cannot keep the app's stdio: give it
    its own log file to keep startup failures diagnosable */
    let log = log_path();
    match std::fs::File::create(&log) {
        Ok(file) => match file.try_clone() {
            Ok(second) => {
                cmd.stdout(file);
                cmd.stderr(second);
            }
            Err(_) => {
                cmd.stdout(std::process::Stdio::null());
                cmd.stderr(std::process::Stdio::null());
            }
        },
        Err(_) => {
            cmd.stdout(std::process::Stdio::null());
            cmd.stderr(std::process::Stdio::null());
        }
    }
    /* its own process group: a Ctrl+C or terminal hangup aimed at the app's
    group must not take the agent CLIs down with it */
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
    }
    cmd.spawn()
        .map_err(|e| format!("pty host spawn failed: {}", e))?;
    Ok(())
}

/* ---------------- daemon state ---------------- */

/* the hot path (pty reader thread) only ever touches this, never the term map */
struct TermShared {
    id: String,
    workspace_id: String,
    pid: u32,
    alive: AtomicBool,
    attached: AtomicBool,
    last_snapshot_at: AtomicU64,
    /* a chunk arrived but its snapshot was skipped by the 500 ms throttle.
    The sweeper (see serve()) flushes one trailing snapshot once output
    goes quiet, so the runtime cache always converges to the latest
    screen. Without this the final frame of a burst — e.g. an agent's
    turn-end redraw clearing its working footer — is lost whenever it
    lands inside the throttle window and nothing follows it, pinning
    the pane's status forever. */
    snapshot_pending: AtomicBool,
    stream_gate: Mutex<()>,
    terminal: Mutex<TerminalModel>,
}

struct HostTerm {
    shared: Arc<TermShared>,
    /* held open for resize, and to keep the slave from hanging up: dropping
    the master kills the child, which is why it lives in the daemon */
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

fn term_lock(shared: &TermShared) -> std::sync::MutexGuard<'_, TerminalModel> {
    recover(shared.terminal.lock())
}

/* The model must parse exactly the bytes the pane was sent. `decode_pty_bytes`
holds a multi-byte glyph's leading bytes back until the rest arrive; feeding
it the raw read instead gave vte bare continuation bytes, which it renders as
one replacement cell per byte. The line grew a column, every later cell moved
right, and a resync replayed that shifted screen into a TUI that repaints only
what its own model says changed — the stale glyph users report. */
fn feed_model(shared: &TermShared, chunk: Option<&str>) {
    if let Some(text) = chunk {
        term_lock(shared).process(text.as_bytes());
    }
}

fn forward_pty_chunk(
    host: &Host,
    shared: &TermShared,
    writer: &Mutex<Box<dyn Write + Send>>,
    chunk: Option<&str>,
) -> bool {
    let encoded_chunk = chunk.map(|text| encoded_data_line(&shared.id, text.as_bytes()));
    let _gate = gate_lock(shared);
    feed_model(shared, chunk);
    // The DA reply from xterm must not overtake the daemon's status reply.
    let response = term_lock(shared).take_status_response();
    if let Some(response) = response {
        let mut writer = writer.lock_recover();
        if let Err(error) = writer.write_all(response).and_then(|_| writer.flush()) {
            eprintln!("[bentomux] terminal status reply failed: {error}");
        }
    }
    if shared.attached.load(Ordering::SeqCst) {
        if let Some(line) = encoded_chunk {
            send_line(host, line);
        }
        true
    } else {
        false
    }
}

fn gate_lock(shared: &TermShared) -> std::sync::MutexGuard<'_, ()> {
    recover(shared.stream_gate.lock())
}

/* resize the pty and the parser together, then hand back a fresh render: the
resize reflows the grid, so a text-only frame would leave a watcher looking
at a stale screen until the next output happened to arrive */
fn apply_size(term: &HostTerm, rows: u16, cols: u16) -> crate::terminal::TerminalSnapshot {
    /* the parser refuses grids below 2x2 (vt100 panics on their edges); give
    the pty the same floor or the app draws into rows the model does not have */
    let rows = rows.max(crate::terminal::MIN_ROWS);
    let cols = cols.max(crate::terminal::MIN_COLS);
    {
        let _gate = gate_lock(&term.shared);
        term_lock(&term.shared).set_size(rows, cols);
        let _ = term.master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        });
    }
    let snapshot = term_lock(&term.shared).snapshot_html();
    term.shared
        .last_snapshot_at
        .store(now_ms(), Ordering::Relaxed);
    snapshot
}

/* the app is the only real client, but a connection is served on its own
thread so a second one can take over immediately instead of queueing behind
a client that never closed cleanly. The newest connection wins; the older
one keeps its socket but receives nothing. */
struct ClientSlot {
    generation: u64,
    tx: Option<mpsc::Sender<String>>,
}

struct Host {
    terms: Mutex<HashMap<String, HostTerm>>,
    client: Mutex<ClientSlot>,
}

impl Host {
    fn new() -> Self {
        Host {
            terms: Mutex::new(HashMap::new()),
            client: Mutex::new(ClientSlot {
                generation: 0,
                tx: None,
            }),
        }
    }

    /* become the active client; returns the generation to clear later */
    fn set_client(&self, tx: mpsc::Sender<String>) -> u64 {
        /* Stop every stream before publishing new client sender. Otherwise a
        reader can enqueue live bytes into the new client between its
        handshake and attach snapshot, corrupting restore ordering. */
        for term in self.terms.lock_recover().values() {
            let _gate = gate_lock(&term.shared);
            term.shared.attached.store(false, Ordering::SeqCst);
        }
        let mut slot = self.client.lock_recover();
        slot.generation += 1;
        slot.tx = Some(tx);
        slot.generation
    }

    /* only the active client clears the slot: a superseded one must not */
    fn clear_client(&self, generation: u64) {
        let mut slot = self.client.lock_recover();
        if slot.generation == generation {
            slot.tx = None;
        }
    }

    fn client_connected(&self) -> bool {
        self.client.lock_recover().tx.is_some()
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn unb64(text: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(text).ok()
}

fn send_line(host: &Host, line: String) {
    let tx = host.client.lock_recover().tx.clone();
    if let Some(tx) = tx {
        let _ = tx.send(line); /* a dead client is noticed by the reader loop */
    }
}

fn send_json(host: &Host, value: Value) {
    let mut line = value.to_string();
    line.push('\n');
    send_line(host, line);
}

fn reply(host: &Host, n: u64, mut value: Value) {
    if let Some(obj) = value.as_object_mut() {
        obj.insert("n".to_string(), json!(n));
    }
    send_json(host, value);
}

fn encoded_data_line(id: &str, bytes: &[u8]) -> String {
    let mut line = json!({ "t": "data", "id": id, "data": b64(bytes) }).to_string();
    line.push('\n');
    line
}

/* The grid this pane is actually running at. A resize is a request, not a
command: it is dropped silently for an id this daemon does not know, and the
app cannot tell that apart from a resize that landed. Reporting the applied
grid lets the renderer notice the divergence and ask again, instead of drawing
its own grid into a pty that reflows at another width. */
fn send_grid(host: &Host, id: &str, rows: u16, cols: u16) {
    send_json(
        host,
        json!({ "t": "grid", "id": id, "rows": rows, "cols": cols }),
    );
}

fn send_snapshot(host: &Host, id: &str, snapshot: &crate::terminal::TerminalSnapshot) {
    /* html goes over the wire only when rendered (watched panes / attach /
    resize). The 500 ms hot tick sends text+meta so runtime detection stays
    live without the per-cell style walk or the extra IPC bytes. */
    let mut obj = json!({
        "t": "snapshot",
        "id": id,
        "text": snapshot.text,
        "title": snapshot.title,
        "progress": snapshot.progress,
        "programStatus": snapshot.program_status,
        "lastDataAt": snapshot.last_data_at,
        "cwd": snapshot.cwd,
        /* the grid this snapshot was rendered at, so a watcher never has to
        guess the pty's width from its own layout */
        "rows": snapshot.rows,
        "cols": snapshot.cols,
        "altScreen": snapshot.alt_screen,
        "mouse": snapshot.mouse,
    });
    if !snapshot.html.is_empty() {
        obj["html"] = snapshot.html.clone().into();
    }
    send_json(host, obj);
}

fn term_list(host: &Host) -> Value {
    let terms = host.terms.lock_recover();
    Value::Array(
        terms
            .values()
            .map(|t| {
                json!({
                    "id": t.shared.id,
                    "workspaceId": t.shared.workspace_id,
                    "pid": t.shared.pid,
                    "alive": t.shared.alive.load(Ordering::SeqCst),
                })
            })
            .collect(),
    )
}

/* ---------------- request handling ---------------- */

fn handle_line(host: &Arc<Host>, line: &str) {
    let Ok(msg) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let kind = msg.get("t").and_then(Value::as_str).unwrap_or("");
    let id = msg
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let n = msg.get("n").and_then(Value::as_u64).unwrap_or(0);

    match kind {
        "list" => {
            let terms = term_list(host);
            reply(
                host,
                n,
                json!({ "t": "terms", "v": PROTOCOL_VERSION, "terms": terms }),
            );
        }
        "spawn" => {
            let workspace_id = msg
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let path = msg
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let shell = msg.get("shell").and_then(Value::as_str).map(str::to_string);
            match spawn_term(host, &workspace_id, &path, shell.as_deref()) {
                Ok((term_id, pid)) => reply(
                    host,
                    n,
                    json!({
                        "t": "spawned",
                        "id": term_id,
                        "pid": pid,
                        "workspaceId": workspace_id,
                        "alive": true,
                    }),
                ),
                Err(error) => reply(host, n, json!({ "t": "error", "id": id, "message": error })),
            }
        }
        "attach" => {
            let shared = host.terms.lock_recover().get(&id).map(|t| t.shared.clone());
            if let Some(shared) = shared {
                /* Serialize state replay with live output. Without this gate,
                two sender threads can enqueue live bytes before the state
                snapshot, corrupting xterm styles after reconnect. */
                /* Replay and the attached transition are one critical
                section. This prevents a reader from updating the parser
                after the replay snapshot but before `attached=true`, which
                would otherwise leave the renderer one chunk behind. */
                {
                    let _gate = gate_lock(&shared);
                    let state = term_lock(&shared).state_formatted();
                    if !state.is_empty() {
                        /* The line is prebuilt before enqueue; no socket write
                        or blocking I/O happens while the gate is held. */
                        send_line(host, encoded_data_line(&shared.id, &state));
                    }
                    shared.attached.store(true, Ordering::SeqCst);
                }
                /* Detection snapshot is independent of xterm replay ordering;
                render it after releasing the hot stream gate. Attach needs
                full html (remote may already watch this pane); the hot
                tick afterwards sends text-only. */
                let snapshot = term_lock(&shared).snapshot_html();
                shared.last_snapshot_at.store(now_ms(), Ordering::Relaxed);
                send_snapshot(host, &shared.id, &snapshot);
                /* the replay carries the grid it was rendered at, so a pane
                that reconnects to an older daemon resyncs its own dimensions
                instead of drawing at a width the pty does not have */
                send_grid(host, &shared.id, snapshot.rows, snapshot.cols);
            }
        }
        "snapshot-html" => {
            /* on-demand full render for the remote mirror's watch path.
            The 500 ms hot tick is text-only; a fresh watcher pays for
            the per-cell style walk exactly once here. */
            if let Some(shared) = host.terms.lock_recover().get(&id).map(|t| t.shared.clone()) {
                let snapshot = term_lock(&shared).snapshot_html();
                let mut obj = json!({
                    "t": "snapshot",
                    "id": id,
                    "text": snapshot.text,
                    "html": snapshot.html,
                    "title": snapshot.title,
                    "progress": snapshot.progress,
                    "programStatus": snapshot.program_status,
                    "lastDataAt": snapshot.last_data_at,
                    "cwd": snapshot.cwd,
                    "rows": snapshot.rows,
                    "cols": snapshot.cols,
                    "altScreen": snapshot.alt_screen,
                    "mouse": snapshot.mouse,
                });
                if n != 0 {
                    if let Some(o) = obj.as_object_mut() {
                        o.insert("n".to_string(), json!(n));
                    }
                }
                send_json(host, obj);
            } else if n != 0 {
                reply(
                    host,
                    n,
                    json!({ "t": "error", "id": id, "message": "unknown pane" }),
                );
            }
        }
        "write" => {
            let Some(bytes) = msg.get("data").and_then(Value::as_str).and_then(unb64) else {
                return;
            };
            let terms = host.terms.lock_recover();
            if let Some(term) = terms.get(&id) {
                let mut writer = term.writer.lock_recover();
                let _ = writer.write_all(&bytes);
                let _ = writer.flush();
            }
        }
        "resize" => {
            let cols = msg.get("cols").and_then(Value::as_u64).unwrap_or(80) as u16;
            let rows = msg.get("rows").and_then(Value::as_u64).unwrap_or(24) as u16;
            let terms = host.terms.lock_recover();
            if let Some(term) = terms.get(&id) {
                let snapshot = apply_size(term, rows, cols);
                send_snapshot(host, &term.shared.id, &snapshot);
                /* echo the grid that actually landed: the clamp above (and a
                pane the daemon no longer has) can make it differ from the
                request, and the renderer has to know */
                send_grid(host, &term.shared.id, snapshot.rows, snapshot.cols);
            } else {
                /* unknown id: the app may be holding a pane this daemon never
                spawned (a stale tab after a daemon restart). Say so instead of
                staying silent, or the renderer keeps a grid nobody runs. */
                send_json(host, json!({ "t": "grid-gone", "id": id }));
            }
        }
        "kill" => {
            let removed = host.terms.lock_recover().remove(&id);
            if let Some(term) = removed {
                if term.shared.alive.load(Ordering::SeqCst) {
                    let _ = term.killer.lock_recover().kill();
                }
            }
        }
        /* the app is about to replace the binary on disk (windows installer
        cannot overwrite a running exe): drop everything and get out */
        "shutdown" => {
            let terms: Vec<HostTerm> = host.terms.lock_recover().drain().map(|(_, t)| t).collect();
            for term in terms {
                if term.shared.alive.load(Ordering::SeqCst) {
                    let _ = term.killer.lock_recover().kill();
                }
            }
            clear_address();
            std::process::exit(0);
        }
        _ => {}
    }
}

/* ---------------- pty lifecycle ---------------- */

/* A GUI launch (Finder/Dock) gives the app no locale, so panes ran zsh under
the C locale: multibyte glyphs get the wrong cell width and zle erases short
by a cell (ghost chars after autosuggest/menu completion). Only fill in a
UTF-8 locale when the inherited one is missing or C/POSIX. */
fn utf8_locale_overrides(
    get: impl Fn(&str) -> Option<String>,
) -> Vec<(&'static str, &'static str)> {
    let is_c = |v: Option<String>| match v.as_deref() {
        None | Some("") | Some("C") | Some("POSIX") => true,
        Some(_) => false,
    };
    let mut out = Vec::new();
    if is_c(get("LANG")) {
        out.push(("LANG", "en_US.UTF-8"));
    }
    if is_c(get("LC_CTYPE")) {
        out.push(("LC_CTYPE", "en_US.UTF-8"));
    }
    out
}

/* AppImage's loader paths are for Bentomux itself, not host commands.
Login scripts may invoke flatpak, whose system libcurl cannot use the bundled
libnghttp2. Only strip paths inside APPDIR; keep user-provided library paths
and leave the app/daemon environment untouched. */
#[cfg(target_os = "linux")]
fn clean_appimage_library_path(cmd: &mut CommandBuilder) -> Result<(), String> {
    let Some(appdir) = cmd.get_env("APPDIR").filter(|v| !v.is_empty()) else {
        return Ok(());
    };
    let appdir = std::path::PathBuf::from(appdir);
    if !appdir.is_absolute() {
        return Ok(());
    }
    let Some(value) = cmd.get_env("LD_LIBRARY_PATH") else {
        return Ok(());
    };
    let paths: Vec<_> = std::env::split_paths(value)
        .filter(|path| !path.starts_with(&appdir))
        .collect();
    if paths.is_empty() {
        cmd.env_remove("LD_LIBRARY_PATH");
    } else {
        let value =
            std::env::join_paths(paths).map_err(|e| format!("Invalid shell library path: {e}"))?;
        cmd.env("LD_LIBRARY_PATH", value);
    }
    Ok(())
}

fn spawn_term(
    host: &Arc<Host>,
    workspace_id: &str,
    path: &str,
    shell_pref: Option<&str>,
) -> Result<(String, u32), String> {
    let shell = resolve_shell(shell_pref);
    let id = new_term_id();

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("PTY creation failed: {}", e))?;

    let mut cmd = CommandBuilder::new(&shell.file);
    #[cfg(target_os = "linux")]
    clean_appimage_library_path(&mut cmd)?;
    for arg in &shell.args {
        cmd.arg(arg);
    }
    cmd.cwd(path);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "bentomux");
    #[cfg(windows)]
    {
        cmd.env("WT_SESSION", "1");
        // ConPTY drops OSC 7501 capability queries, though it forwards reports.
        if std::env::var_os("PI_PROGRAM_STATUS").is_none() {
            cmd.env("PI_PROGRAM_STATUS", "1");
        }
    }
    for (k, v) in utf8_locale_overrides(|k| std::env::var(k).ok()) {
        cmd.env(k, v);
    }
    for (k, v) in bridge_env_for(&id) {
        cmd.env(k, v);
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Shell spawn failed: {}", e))?;

    let pid = child.process_id().unwrap_or(0);
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("writer failed: {}", e))?;
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("reader failed: {}", e))?;
    let killer = child.clone_killer();
    let writer = Arc::new(Mutex::new(writer));

    let shared = Arc::new(TermShared {
        id: id.clone(),
        workspace_id: workspace_id.to_string(),
        pid,
        alive: AtomicBool::new(true),
        attached: AtomicBool::new(false),
        last_snapshot_at: AtomicU64::new(0),
        snapshot_pending: AtomicBool::new(false),
        stream_gate: Mutex::new(()),
        terminal: Mutex::new(TerminalModel::default()),
    });

    host.terms.lock_recover().insert(
        id.clone(),
        HostTerm {
            shared: shared.clone(),
            master: pair.master,
            writer: writer.clone(),
            killer: Mutex::new(killer),
        },
    );

    /* reader: ring every byte, forward decoded chunks to the client when the
    pane is attached. Decoding runs even while detached so a multi-byte
    character split across chunks still lines up after an attach. */
    let host_r = host.clone();
    let shared_r = shared.clone();
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut buf = [0u8; 8192];
        let mut carry = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break, /* EOF: master closed */
                Ok(n) => {
                    /* The parser is the only thing here that can panic, and a
                    panic escaping this loop silently ends the pane: the
                    child keeps writing, nothing is read again, and the pane
                    freezes until the app restarts. Lose one chunk instead. */
                    let processed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        let chunk = decode_pty_bytes(&mut carry, &buf[..n]);
                        /* Base64/JSON work happens before the gate. Inside it we
                        only process the parser and enqueue an already-built
                        line, keeping the hot critical section bounded. */
                        let attached =
                            forward_pty_chunk(&host_r, &shared_r, &writer, chunk.as_deref());
                        if attached {
                            let now = now_ms();
                            let previous = shared_r.last_snapshot_at.load(Ordering::Relaxed);
                            if now.saturating_sub(previous) >= SNAPSHOT_INTERVAL_MS
                                && shared_r
                                    .last_snapshot_at
                                    .compare_exchange(
                                        previous,
                                        now,
                                        Ordering::Relaxed,
                                        Ordering::Relaxed,
                                    )
                                    .is_ok()
                            {
                                /* Full text+HTML rendering is intentionally
                                coalesced. Raw bytes remain realtime; runtime
                                and remote already tick at 250 ms. */
                                let snapshot = term_lock(&shared_r).snapshot();
                                send_snapshot(&host_r, &shared_r.id, &snapshot);
                                shared_r.snapshot_pending.store(false, Ordering::Relaxed);
                            } else {
                                /* throttled away: the sweeper flushes one
                                trailing snapshot once output goes quiet */
                                shared_r.snapshot_pending.store(true, Ordering::Relaxed);
                            }
                        }
                    }));
                    if processed.is_err() {
                        eprintln!("[bentomux] pty reader skipped a chunk after a parser panic");
                    }
                }
                Err(_) => break,
            }
        }
    });

    /* waiter: reap the child and report the real exit code. The term stays in
    the map so the pane keeps showing its dead screen until the app closes
    it, exactly like the pre-daemon behaviour. */
    let host_w = host.clone();
    let shared_w = shared.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code() as i32).unwrap_or(0);
        shared_w.alive.store(false, Ordering::SeqCst);
        send_json(
            &host_w,
            json!({ "t": "exit", "id": shared_w.id, "code": code }),
        );
    });

    Ok((id, pid))
}

/* ---------------- server ---------------- */

fn idle_watch(host: Arc<Host>) {
    let mut idle = 0u32;
    loop {
        std::thread::sleep(Duration::from_secs(1));
        let live = host
            .terms
            .lock_recover()
            .values()
            .any(|t| t.shared.alive.load(Ordering::SeqCst));
        let connected = host.client_connected();
        if live || connected {
            idle = 0;
            continue;
        }
        idle += 1;
        /* nothing to preserve and nobody listening: do not linger as a stray
        daemon on the user's machine */
        if idle >= IDLE_TICKS {
            clear_address();
            std::process::exit(0);
        }
    }
}

/* Flush throttled-away trailing snapshots once a pane's output goes
quiet (see TermShared::snapshot_pending). Runs on the same cadence as
the reader throttle, so the worst case lag behind the live screen is
one extra interval and the runtime cache always converges — including
the final frame of a burst that would otherwise be lost. Lock order is
terms-then-terminal, same as the attach/resize paths. */
fn sweep_term(host: &Host, shared: &Arc<TermShared>) -> bool {
    if !shared.attached.load(Ordering::SeqCst) {
        return false;
    }
    if !shared.snapshot_pending.swap(false, Ordering::SeqCst) {
        return false;
    }
    let now = now_ms();
    let previous = shared.last_snapshot_at.load(Ordering::Relaxed);
    if now.saturating_sub(previous) < SNAPSHOT_INTERVAL_MS
        || shared
            .last_snapshot_at
            .compare_exchange(previous, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        /* a fresh snapshot went out after this flag was set; re-arm
        and let the next sweep decide */
        shared.snapshot_pending.store(true, Ordering::SeqCst);
        return false;
    }
    let snapshot = term_lock(shared).snapshot();
    send_snapshot(host, &shared.id, &snapshot);
    true
}

fn snapshot_sweep(host: Arc<Host>) {
    loop {
        std::thread::sleep(Duration::from_millis(SNAPSHOT_INTERVAL_MS));
        let terms: Vec<Arc<TermShared>> = host
            .terms
            .lock_recover()
            .values()
            .map(|t| t.shared.clone())
            .collect();
        for shared in terms {
            /* A pathological vt100 state (seen: subtract-with-overflow in
            grid.rs during a resize burst) panics mid-sweep; letting it
            escape poisons the host's mutexes and kills the whole daemon
            one unwrap at a time. Swallow this one panic: the next output
            tick snapshots again from a fresh screen state. */
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                sweep_term(&host, &shared);
            }));
            if result.is_err() {
                eprintln!("[bentomux] pty host snapshot panicked; skipping this tick");
            }
        }
    }
}

/* Serve until the process is killed. `idle_exit` is off for in-process test
servers, which must not take the test harness down with them. */
pub fn serve(listener: TcpListener, token: String, idle_exit: bool) -> i32 {
    let host = Arc::new(Host::new());
    if idle_exit {
        let watcher = host.clone();
        std::thread::spawn(move || idle_watch(watcher));
    }
    let sweeper = host.clone();
    std::thread::spawn(move || snapshot_sweep(sweeper));
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let host = host.clone();
        let token = token.clone();
        std::thread::spawn(move || serve_client(stream, &host, &token));
    }
    0
}

fn serve_client(stream: TcpStream, host: &Arc<Host>, token: &str) {
    let Ok(write_half) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(stream);
    let mut line = String::new();

    /* first line must carry the token; anything else is dropped without a
    reply so a stray local process cannot even probe the daemon */
    if reader.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    let allowed = serde_json::from_str::<Value>(line.trim())
        .map(|hello| {
            hello.get("t").and_then(Value::as_str) == Some("hello")
                && hello.get("token").and_then(Value::as_str) == Some(token)
        })
        .unwrap_or(false);
    if !allowed {
        return;
    }

    let (tx, rx) = mpsc::channel::<String>();
    let generation = host.set_client(tx);
    let writer = std::thread::spawn(move || {
        let mut out = write_half;
        while let Ok(line) = rx.recv() {
            if out.write_all(line.as_bytes()).is_err() {
                break;
            }
            let _ = out.flush();
        }
        let _ = out.shutdown(std::net::Shutdown::Both);
    });

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        handle_line(host, line.trim());
    }

    /* dropping the sender ends the writer thread's loop */
    host.clear_client(generation);
    let _ = writer.join();
}

/* entry point for `bentomux --pty-host` */
pub fn run_host() -> i32 {
    /* already serving? this instance is redundant */
    if let Some(addr) = read_address() {
        if open_stream(&addr).is_ok() {
            return 0;
        }
    }
    /* port 0 lets the OS pick a free one; the address file is how the app
    finds it, so the daemon never occupies a fixed port */
    let listener = match TcpListener::bind(("127.0.0.1", 0)) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("[bentomux] pty host bind failed: {error}");
            return 1;
        }
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(error) => {
            eprintln!("[bentomux] pty host address failed: {error}");
            return 1;
        }
    };
    let token = new_token();
    if let Err(error) = write_address(port, &token) {
        eprintln!("[bentomux] pty host could not publish its address: {error}");
        return 1;
    }
    /* (ponytail: two daemons starting at the same instant can both pass the
    liveness check above and the loser's port is overwritten in the file.
    The app only spawns after a failed connect, and the loser exits on idle
    with no panes, so this needs two launches in the same millisecond.) */
    serve(listener, token, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn appimage_library_paths_do_not_leak_into_shells() {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.env("APPDIR", "/tmp/.mount_bentomux");
        cmd.env(
            "LD_LIBRARY_PATH",
            "/tmp/.mount_bentomux/usr/lib:/opt/custom/lib:/tmp/.mount_bentomux/lib:/tmp/.mount_bentomux-other/lib",
        );
        clean_appimage_library_path(&mut cmd).unwrap();
        assert_eq!(
            cmd.get_env("LD_LIBRARY_PATH"),
            Some(std::ffi::OsStr::new(
                "/opt/custom/lib:/tmp/.mount_bentomux-other/lib"
            ))
        );

        cmd.env("LD_LIBRARY_PATH", "/tmp/.mount_bentomux/usr/lib");
        clean_appimage_library_path(&mut cmd).unwrap();
        assert_eq!(cmd.get_env("LD_LIBRARY_PATH"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn non_appimage_library_paths_are_unchanged() {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.env("LD_LIBRARY_PATH", "/opt/custom/lib");
        for appdir in [None, Some(""), Some("relative/path")] {
            cmd.env_remove("APPDIR");
            if let Some(appdir) = appdir {
                cmd.env("APPDIR", appdir);
            }
            clean_appimage_library_path(&mut cmd).unwrap();
            assert_eq!(
                cmd.get_env("LD_LIBRARY_PATH"),
                Some(std::ffi::OsStr::new("/opt/custom/lib"))
            );
        }
    }

    fn test_shared(id: &str) -> Arc<TermShared> {
        Arc::new(TermShared {
            id: id.to_string(),
            workspace_id: "ws".to_string(),
            pid: 1,
            alive: AtomicBool::new(true),
            attached: AtomicBool::new(true),
            last_snapshot_at: AtomicU64::new(0),
            snapshot_pending: AtomicBool::new(false),
            stream_gate: Mutex::new(()),
            terminal: Mutex::new(TerminalModel::default()),
        })
    }

    /* The daemon must not run from the build output: cargo cannot replace a
    file a running process has open, and a dev build holds its own binary
    for the whole session. */
    #[test]
    fn the_daemon_runs_from_a_copy_outside_the_build_output() {
        let copy = daemon_executable().expect("daemon copy");
        let exe = std::env::current_exe().expect("current exe");
        assert_ne!(copy, exe, "the daemon must not run from the build output");
        assert!(
            copy.is_file(),
            "the daemon copy is missing: {}",
            copy.display()
        );
        assert_eq!(
            std::fs::read(&copy).unwrap().len(),
            std::fs::read(&exe).unwrap().len()
        );
    }

    #[test]
    fn status_reply_precedes_forwarded_device_attributes_query() {
        struct ProbeWriter {
            forwarded: mpsc::Receiver<String>,
            reply: Arc<Mutex<Vec<u8>>>,
        }
        impl Write for ProbeWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                assert!(
                    self.forwarded.try_recv().is_err(),
                    "DA reached xterm before the status reply"
                );
                self.reply.lock_recover().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let host = Host::new();
        let shared = test_shared("query-order");
        let (tx, rx) = mpsc::channel();
        host.set_client(tx);
        let reply = Arc::new(Mutex::new(Vec::new()));
        let writer: Mutex<Box<dyn Write + Send>> = Mutex::new(Box::new(ProbeWriter {
            forwarded: rx,
            reply: reply.clone(),
        }));
        // set_client detaches panes it owns; this independent fixture is attached.
        assert!(forward_pty_chunk(
            &host,
            &shared,
            &writer,
            Some("\x1b]7501;?\x1b\\\x1b[c")
        ));
        assert_eq!(*reply.lock_recover(), crate::program_status::CAPABILITIES);
    }

    /* A glyph split across two reads must reach the model whole. The reader
    used to hand the parser the raw read, so vte saw the continuation bytes
    without their lead: one replacement cell each, the line grew a column and
    every later cell moved right — which a resync then replayed. */
    #[test]
    fn a_glyph_split_across_reads_reaches_the_model_whole() {
        let shared = test_shared("split-glyph");
        let mut carry = Vec::new();
        let first = decode_pty_bytes(&mut carry, b"A\xe2\x94");
        let second = decode_pty_bytes(&mut carry, b"\x80B");
        feed_model(&shared, first.as_deref());
        feed_model(&shared, second.as_deref());
        let text = shared.terminal.lock().unwrap().text();
        assert!(
            text.starts_with("A\u{2500}B"),
            "shifted model screen: {text:?}"
        );
    }

    /* the dropped-final-frame race: a burst's last chunk arrives inside
    the 500 ms throttle window, so the reader marks the term pending
    instead of sending. The sweep must flush exactly one trailing
    snapshot and clear the flag. */
    #[test]
    fn sweep_flushes_a_throttled_trailing_snapshot() {
        let host = Host::new();
        let shared = test_shared("sweep-flush");
        shared.terminal.lock().unwrap().process(b"hello");
        shared.snapshot_pending.store(true, Ordering::SeqCst);
        assert!(sweep_term(&host, &shared));
        assert!(!shared.snapshot_pending.load(Ordering::SeqCst));
        assert!(shared.last_snapshot_at.load(Ordering::Relaxed) > 0);
    }

    #[test]
    fn sweep_rearms_when_the_interval_has_not_elapsed() {
        let host = Host::new();
        let shared = test_shared("sweep-rearm");
        shared.last_snapshot_at.store(now_ms(), Ordering::Relaxed);
        shared.snapshot_pending.store(true, Ordering::SeqCst);
        assert!(!sweep_term(&host, &shared));
        assert!(shared.snapshot_pending.load(Ordering::SeqCst));
    }

    #[test]
    fn sweep_skips_detached_and_clean_terms() {
        let host = Host::new();
        let clean = test_shared("sweep-clean");
        assert!(!sweep_term(&host, &clean));
        let detached = test_shared("sweep-detached");
        detached.attached.store(false, Ordering::SeqCst);
        detached.snapshot_pending.store(true, Ordering::SeqCst);
        assert!(!sweep_term(&host, &detached));
    }

    #[test]
    fn utf8_locale_fills_missing_and_c_only() {
        let none = utf8_locale_overrides(|_| None);
        assert_eq!(
            none,
            vec![("LANG", "en_US.UTF-8"), ("LC_CTYPE", "en_US.UTF-8")]
        );

        let c = utf8_locale_overrides(|_| Some("C".to_string()));
        assert_eq!(c.len(), 2);

        let user = utf8_locale_overrides(|k| match k {
            "LANG" => Some("ja_JP.UTF-8".to_string()),
            "LC_CTYPE" => Some("POSIX".to_string()),
            _ => None,
        });
        assert_eq!(user, vec![("LC_CTYPE", "en_US.UTF-8")]);

        let kept = utf8_locale_overrides(|_| Some("en_GB.UTF-8".to_string()));
        assert!(kept.is_empty());
    }

    #[test]
    fn address_file_is_per_instance() {
        std::env::remove_var("BENTOMUX_SMOKE");
        std::env::remove_var("BENTOMUX_USER_DATA_SUFFIX");
        let path = address_path();
        assert!(
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .contains("bentomux-pty"),
            "path: {}",
            path.display()
        );
    }

    /* the token is the only thing keeping another local process out of the
    user's shells, so a wrong one must not be served */
    #[test]
    fn wrong_token_is_refused() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let addr = listener.local_addr().expect("addr");
        std::thread::spawn(move || {
            serve(listener, "right-token".to_string(), false);
        });
        std::thread::sleep(Duration::from_millis(100));

        assert!(
            connect_at(addr, "wrong-token").is_ok(),
            "socket connect still succeeds"
        );
        let mut bad = connect_at(addr, "wrong-token").expect("connect");
        /* the daemon drops it, so the request never gets an answer */
        bad.writer
            .write_all(b"{\"t\":\"list\",\"n\":1}\n")
            .expect("write");
        bad.writer.flush().expect("flush");
        let mut reply = String::new();
        assert_eq!(
            bad.reader.read_line(&mut reply).unwrap_or(0),
            0,
            "got: {reply:?}"
        );

        let mut good = connect_at(addr, "right-token").expect("connect");
        good.writer
            .write_all(b"{\"t\":\"list\",\"n\":2}\n")
            .expect("write");
        good.writer.flush().expect("flush");
        let mut line = String::new();
        assert!(
            good.reader.read_line(&mut line).unwrap_or(0) > 0,
            "token should be accepted"
        );
        assert_eq!(serde_json::from_str::<Value>(line.trim()).unwrap()["n"], 2);
    }

    #[test]
    fn base64_roundtrip() {
        let raw = b"\x1b[31mred\x1b[0m \xe2\x94\x80";
        assert_eq!(unb64(&b64(raw)).as_deref(), Some(raw.as_slice()));
        assert_eq!(unb64("not base64!!"), None);
    }
}
