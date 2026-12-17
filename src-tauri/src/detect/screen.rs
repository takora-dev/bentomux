/* ---------------- cached PTY screen snapshots ----------------
The authoritative vt100 parser lives in terminal.rs inside the persistent
PTY host. This module is deliberately a cache only: runtime detection and
remote rendering consume snapshots produced by that single parser. */

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::lock::LockExt;
use crate::terminal::TerminalSnapshot;

fn screens() -> &'static Mutex<HashMap<String, TerminalSnapshot>> {
    static SCREENS: OnceLock<Mutex<HashMap<String, TerminalSnapshot>>> = OnceLock::new();
    SCREENS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn update_snapshot(id: &str, mut snapshot: TerminalSnapshot) {
    let mut guard = screens().lock_recover();
    /* an empty cwd means "this message did not carry one", never "the pane
    moved to /" — OSC 7 arrives rarely next to the 500 ms hot tick, so the
    last known value has to outlive a tick that omits it */
    if snapshot.cwd.is_empty() {
        if let Some(cur) = guard.get(id) {
            snapshot.cwd = cur.cwd.clone();
        }
    }
    match guard.get_mut(id) {
        /* hot tick carries text+meta only (see terminal.rs snapshot()): keep
        the cached html from the last explicit render so the remote mirror
        does not go blank between watched renders */
        Some(cur) if snapshot.html.is_empty() => {
            cur.text = snapshot.text;
            cur.title = snapshot.title;
            cur.progress = snapshot.progress;
            cur.program_status = snapshot.program_status;
            cur.last_data_at = snapshot.last_data_at;
            cur.cwd = snapshot.cwd;
            /* a hot tick carries the grid too; 0 means the sender had none to
            report, so keep the last known size rather than dropping to 0 */
            if snapshot.rows >= 2 && snapshot.cols >= 2 {
                cur.rows = snapshot.rows;
                cur.cols = snapshot.cols;
            }
        }
        _ => {
            guard.insert(id.to_string(), snapshot);
        }
    }
}

pub fn clear_snapshot(id: &str) {
    screens().lock_recover().remove(id);
}

pub fn screen_dump(id: &str) -> String {
    screens()
        .lock_recover()
        .get(id)
        .map(|s| s.text.clone())
        .unwrap_or_default()
}

pub fn screen_lines(id: &str) -> Vec<String> {
    screen_dump(id)
        .lines()
        .map(|line| line.trim_end().to_string())
        .filter(|line| !line.trim().is_empty())
        .collect()
}

pub fn program_status(id: &str) -> Option<crate::program_status::ProgramStatus> {
    screens()
        .lock_recover()
        .get(id)
        .and_then(|s| s.program_status.clone())
}

pub fn screen_meta(id: &str) -> (String, String, u64) {
    screens()
        .lock_recover()
        .get(id)
        .map(|s| (s.title.clone(), s.progress.clone(), s.last_data_at))
        .unwrap_or_default()
}

pub fn screen_dump_html(id: &str) -> String {
    screens()
        .lock_recover()
        .get(id)
        .map(|s| s.html.clone())
        .unwrap_or_default()
}

/* the grid the last cached snapshot was rendered at, or (0, 0) when the
pane has no snapshot yet */
pub fn snapshot_grid(id: &str) -> (u16, u16) {
    screens()
        .lock_recover()
        .get(id)
        .map(|s| (s.rows, s.cols))
        .unwrap_or((0, 0))
}

/* the pane's working directory, or "" when no shell has reported one */
pub fn screen_cwd(id: &str) -> String {
    screens()
        .lock_recover()
        .get(id)
        .map(|s| s.cwd.clone())
        .unwrap_or_default()
}

/* true while the pane runs on the alternate screen (agent TUI, pager): the
phone scrolls such panes by sending arrow keys, not by moving its own view */
pub fn screen_alt(id: &str) -> bool {
    screens()
        .lock_recover()
        .get(id)
        .map(|s| s.alt_screen)
        .unwrap_or(false)
}

/* the wheel encoding a mouse-reporting TUI expects, empty when none; a TUI
that reports mouse events must get wheel events, not arrow keys */
pub fn screen_mouse(id: &str) -> String {
    screens()
        .lock_recover()
        .get(id)
        .map(|s| s.mouse.clone())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hot_snapshots_update_and_clear_program_status() {
        let pane = "program-cache-test";
        let mut model = crate::terminal::TerminalModel::default();
        model.process(b"\x1b]7501;state=working:app=custom-agent\x07");
        update_snapshot(pane, model.snapshot_html());
        let expected = program_status(pane);
        let encoded = serde_json::to_vec(&model.snapshot()).unwrap();
        let restored: TerminalSnapshot = serde_json::from_slice(&encoded).unwrap();
        update_snapshot(pane, restored);
        assert_eq!(program_status(pane), expected);
        assert!(expected.is_some());
        model.process(b"\x1b]7501;state=clear\x07");
        update_snapshot(pane, model.snapshot());
        assert!(program_status(pane).is_none());
        clear_snapshot(pane);
    }

    #[test]
    fn cache_exposes_runtime_lines_and_metadata() {
        update_snapshot(
            "cache-test",
            TerminalSnapshot {
                program_status: None,
                text: "  ready  \n\n".into(),
                html: "<span>ready</span>".into(),
                title: "Pi".into(),
                progress: "3;50".into(),
                last_data_at: 42,
                cwd: "/tmp/a b".into(),
                rows: 24,
                cols: 80,
                alt_screen: false,
                mouse: String::new(),
            },
        );
        assert_eq!(screen_lines("cache-test"), vec!["  ready"]);
        assert_eq!(screen_meta("cache-test"), ("Pi".into(), "3;50".into(), 42));
        assert_eq!(screen_dump_html("cache-test"), "<span>ready</span>");
        assert_eq!(screen_cwd("cache-test"), "/tmp/a b");
        clear_snapshot("cache-test");
        assert!(screen_lines("cache-test").is_empty());
    }

    /* the hot tick omits html and may omit cwd; neither may erase what the
    last full snapshot knew */
    #[test]
    fn a_hot_tick_keeps_the_last_known_cwd() {
        update_snapshot(
            "cwd-test",
            TerminalSnapshot {
                program_status: None,
                text: "a".into(),
                html: "<b>a</b>".into(),
                title: String::new(),
                progress: String::new(),
                last_data_at: 1,
                cwd: "/work".into(),
                rows: 40,
                cols: 120,
                alt_screen: false,
                mouse: String::new(),
            },
        );
        update_snapshot(
            "cwd-test",
            TerminalSnapshot {
                program_status: None,
                text: "ab".into(),
                html: String::new(),
                title: String::new(),
                progress: String::new(),
                last_data_at: 2,
                cwd: String::new(),
                rows: 0,
                cols: 0,
                alt_screen: false,
                mouse: String::new(),
            },
        );
        assert_eq!(screen_cwd("cwd-test"), "/work");
        assert_eq!(screen_dump_html("cwd-test"), "<b>a</b>");
        /* a tick that carries no grid must not shrink the pane to 0x0 */
        let kept = screens().lock().unwrap().get("cwd-test").cloned().unwrap();
        assert_eq!((kept.rows, kept.cols), (40, 120));
        clear_snapshot("cwd-test");
    }
}
