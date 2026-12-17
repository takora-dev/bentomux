/* ---------------- IPC command surface (the only bridge into the backend) ----------------
Rust port of src/main/ipc.ts + workspaces.ts. Commands keep the camelCase
names the Electron preload used (get_state, workspace_add, tab_create,
...) so the renderer's invoke() calls map 1:1 without a rename layer.
Phases 5-9 bodies (git/agents/bridge/remote) are wired in their own
phases; git + agent shims compile in already. */

use tauri::Emitter;
use tauri::Manager;
use tauri::State;

use crate::pty::PtyManager;
use crate::split_tree::{
    first_leaf_id, leaf_ids, leaf_node, move_leaf, new_node_key, remove_leaf, set_split_dir,
    split_leaf_at, tree_has_key, tree_has_leaf, Dir, PaneNode,
};
use crate::state::{
    AppState, AppStateManager, AppearanceEffects, Backgrounds, CustomPalette, OverlaySize, Prefs,
    RemotePrefs, TabRec, WorkspaceRec,
};
use std::collections::HashMap;

/* the renderer can address any tab by any of its pane ids */
const MAX_PANES: usize = 8;

fn tree_of(r: &TabRec) -> PaneNode {
    r.split_tree.clone().unwrap_or_else(|| leaf_node(&r.id))
}

fn rec_with_tree(r: &TabRec, tree: Option<PaneNode>) -> TabRec {
    match tree {
        None | Some(PaneNode::Leaf { .. }) => TabRec {
            id: match tree {
                Some(PaneNode::Leaf { id }) => id,
                _ => r.id.clone(),
            },
            workspace_id: r.workspace_id.clone(),
            split_tree: None,
            title: r.title.clone(),
        },
        Some(split @ PaneNode::Split { .. }) => TabRec {
            id: first_leaf_id(&split).to_string(),
            workspace_id: r.workspace_id.clone(),
            split_tree: Some(split),
            title: r.title.clone(),
        },
    }
}

fn find_rec_by_pane<'a>(state: &'a AppState, pane_id: &str) -> Option<&'a TabRec> {
    state
        .open_tabs
        .iter()
        .find(|r| tree_has_leaf(&tree_of(r), pane_id))
}

fn normalized_path(path: &str) -> String {
    path.trim_end_matches(['/', '\\']).to_string()
}

/* every mutation through the manager persists automatically */

#[tauri::command]
pub fn get_state(state: State<'_, AppStateManager>) -> AppState {
    state.get_state()
}

/* merge a partial Prefs over the current one; omitted fields keep their value */
#[tauri::command]
pub fn prefs_update(partial: serde_json::Value, state: State<'_, AppStateManager>) -> AppState {
    state.patch_prefs(|cur| merge_prefs(cur, &partial))
}

/* Settings > Notifications: prove the OS notification path without waiting
for an agent transition. Ignores the prefs gates on purpose. */
#[tauri::command]
pub fn notify_test(app: tauri::AppHandle) -> Result<(), String> {
    crate::notify::send(&app, "Bentomux", "Notifications are working.")
}

/* ---------------- notification permission ----------------
The OS verdict on whether Bentomux may show notifications:
"granted" | "denied" | "prompt" (macOS has not asked yet) | "unknown"
(macOS dev, where the bare binary has no bundle to ask about). */

#[cfg(target_os = "macos")]
fn notify_permission_impl(_app: &tauri::AppHandle, prompt: bool) -> String {
    use objc2::runtime::Bool;
    use objc2_foundation::{NSBundle, NSError};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNAuthorizationStatus, UNNotificationSettings,
        UNUserNotificationCenter,
    };
    use std::ptr::NonNull;
    use std::sync::mpsc;
    use std::time::Duration;

    /* UNUserNotificationCenter raises an ObjC exception (which kills the
       process) when the app is not a registered .app bundle. Tauri dev runs
       the bare target/debug binary; it can still carry an identifier, so
       also require the bundle path to end in .app. Report "unknown".
    */
    let bundle = NSBundle::mainBundle();
    let bundled = bundle.bundlePath().to_string().ends_with(".app");
    if !bundled || bundle.bundleIdentifier().is_none() {
        return "unknown".to_string();
    }
    /* the guard above should keep this off the throwing path, but the throw is
    an ObjC exception that unwinds into Rust as a hard crash, so fence the
    whole modern sequence and report "unknown" instead of dying */
    let probed = objc2::exception::catch(std::panic::AssertUnwindSafe(|| {
        let center = UNUserNotificationCenter::currentNotificationCenter();

        if prompt {
            let (tx, rx) = mpsc::channel::<()>();
            let block: block2::RcBlock<dyn Fn(Bool, *mut NSError)> =
                block2::RcBlock::new(move |_granted, _error| {
                    let _ = tx.send(());
                });
            center.requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
                &block,
            );
            /* the user can sit on the system prompt; never block the command */
            let _ = rx.recv_timeout(Duration::from_secs(30));
        }

        let (tx, rx) = mpsc::channel::<UNAuthorizationStatus>();
        let block: block2::RcBlock<dyn Fn(NonNull<UNNotificationSettings>)> =
            block2::RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
                let status = unsafe { settings.as_ref() }.authorizationStatus();
                let _ = tx.send(status);
            });
        center.getNotificationSettingsWithCompletionHandler(&block);
        rx.recv_timeout(Duration::from_secs(10))
    }));
    match probed {
        Ok(Ok(status)) if status == UNAuthorizationStatus::Denied => "denied".to_string(),
        Ok(Ok(status)) if status == UNAuthorizationStatus::NotDetermined => "prompt".to_string(),
        Ok(Ok(_)) => "granted".to_string(),
        _ => "unknown".to_string(),
    }
}

#[cfg(target_os = "windows")]
fn notify_permission_impl(app: &tauri::AppHandle, _prompt: bool) -> String {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};

    fn dword(subkey: &str, name: &str) -> Option<u32> {
        let sub: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
        let val: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let mut data: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(sub.as_ptr()),
                PCWSTR(val.as_ptr()),
                RRF_RT_REG_DWORD,
                None,
                Some(&mut data as *mut u32 as *mut core::ffi::c_void),
                Some(&mut size),
            )
        };
        if status.0 == 0 {
            Some(data)
        } else {
            None
        }
    }

    /* toasts are allowed unless switched off globally, or for this app's
    AUMID (the bundle identifier, the value the installer puts on the
    Start Menu shortcut) */
    let global = dword(
        r"Software\Microsoft\Windows\CurrentVersion\PushNotifications",
        "ToastEnabled",
    );
    if global == Some(0) {
        return "denied".to_string();
    }
    let key = format!(
        r"Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\{}",
        app.config().identifier
    );
    if dword(&key, "Enabled") == Some(0) {
        return "denied".to_string();
    }
    "granted".to_string()
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn notify_permission_impl(_app: &tauri::AppHandle, _prompt: bool) -> String {
    /* D-Bus has no per-app notification grant: the desktop either runs a
    notification daemon or the send is dropped. */
    "granted".to_string()
}

/* prompt = true asks macOS for permission when it never has, and waits for
the answer; elsewhere it is a no-op. Returns the state after that. The
macOS query can wait on the user reading a system prompt, so it runs on
the blocking pool instead of a runtime worker. */
#[tauri::command]
pub async fn notify_permission(app: tauri::AppHandle, prompt: bool) -> String {
    tauri::async_runtime::spawn_blocking(move || notify_permission_impl(&app, prompt))
        .await
        .unwrap_or_else(|_| "unknown".to_string())
}

/* Deep-link to the OS notification settings, for a user whose OS is
blocking us. Linux has no standard cross-desktop pane. */
#[tauri::command]
pub fn notify_open_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.Notifications-Settings.extension")
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:notifications"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let status = std::process::Command::new("sh")
            .args([
                "-c",
                "command -v gnome-control-center >/dev/null && exec gnome-control-center notifications; command -v systemsettings >/dev/null && exec systemsettings kcm_notifications; exit 1",
            ])
            .status()
            .map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("no desktop notification settings panel found".to_string())
        }
    }
}

fn merge_prefs(cur: &mut Prefs, p: &serde_json::Value) {
    let obj = p.as_object();
    if obj.is_none() {
        return;
    }
    let obj = obj.unwrap();

    // Handle font specially: explicit null clears it
    if let Some(font_val) = obj.get("font") {
        cur.font = if font_val.is_null() {
            None
        } else {
            font_val.as_str().map(|s| s.to_string())
        };
    }

    // Other fields: only update if present and non-null
    if let Some(v) = obj.get("theme").and_then(|v| v.as_str()) {
        cur.theme = Some(v.to_string());
    }
    if let Some(v) = obj.get("palette").and_then(|v| v.as_str()) {
        cur.palette = Some(v.to_string());
    }
    if let Some(v) = obj.get("appearanceEffects") {
        if v.is_null() {
            cur.appearance_effects = None;
        } else {
            match serde_json::from_value::<AppearanceEffects>(v.clone()) {
                Ok(effects)
                    if effects.opacity.is_finite()
                        && (0.0..=100.0).contains(&effects.opacity)
                        && effects.blur.is_finite()
                        && (0.0..=40.0).contains(&effects.blur) =>
                {
                    cur.appearance_effects = Some(effects);
                }
                Ok(_) => eprintln!("[bentomux] rejected appearanceEffects patch: out of range"),
                Err(e) => eprintln!("[bentomux] rejected appearanceEffects patch: {}", e),
            }
        }
    }
    if let Some(v) = obj.get("fontSize").and_then(|v| v.as_f64()) {
        cur.font_size = Some(v);
    }
    if let Some(v) = obj.get("shell").and_then(|v| v.as_str()) {
        cur.shell = Some(v.to_string());
    }
    if let Some(v) = obj.get("paneHidden").and_then(|v| v.as_bool()) {
        cur.pane_hidden = Some(v);
    }
    if let Some(v) = obj.get("sidebarWidth").and_then(|v| v.as_f64()) {
        cur.sidebar_width = Some(v);
    }
    if let Some(v) = obj.get("showTabGroupNames").and_then(|v| v.as_bool()) {
        cur.show_tab_group_names = Some(v);
    }
    if let Some(v) = obj.get("hideTabStrip").and_then(|v| v.as_bool()) {
        cur.hide_tab_strip = Some(v);
    }
    if let Some(v) = obj.get("motion").and_then(|v| v.as_bool()) {
        cur.motion = Some(v);
    }
    /* per-axis terminal divider positions, keyed by split-node key; written
    by the renderer when a divider is dragged */
    if let Some(v) = obj.get("paneRatios") {
        if let Ok(m) = serde_json::from_value::<HashMap<String, f64>>(v.clone()) {
            cur.pane_ratios = Some(m);
        }
    }
    if let Some(v) = obj.get("notifEnabled").and_then(|v| v.as_bool()) {
        cur.notif_enabled = Some(v);
    }
    if let Some(v) = obj.get("notifSound").and_then(|v| v.as_bool()) {
        cur.notif_sound = Some(v);
    }
    if let Some(v) = obj.get("notifAgentState").and_then(|v| v.as_bool()) {
        cur.notif_agent_state = Some(v);
    }

    // Complex fields
    if let Some(v) = obj.get("shortcuts") {
        if let Ok(m) = serde_json::from_value::<HashMap<String, String>>(v.clone()) {
            cur.shortcuts = Some(m);
        }
    }
    if let Some(v) = obj.get("keyPreset").and_then(|v| v.as_str()) {
        cur.key_preset = Some(v.to_string());
    }
    if let Some(v) = obj.get("expanded") {
        if let Ok(m) = serde_json::from_value::<HashMap<String, bool>>(v.clone()) {
            cur.expanded = Some(m);
        }
    }
    if let Some(v) = obj.get("tabTitles") {
        if let Ok(m) = serde_json::from_value::<HashMap<String, String>>(v.clone()) {
            cur.tab_titles = Some(m);
        }
    }
    if let Some(v) = obj.get("recentFolders") {
        if let Ok(l) = serde_json::from_value::<Vec<String>>(v.clone()) {
            cur.recent_folders = Some(l);
        }
    }
    if let Some(v) = obj.get("approvalOverlay") {
        if let Ok(s) = serde_json::from_value::<OverlaySize>(v.clone()) {
            cur.approval_overlay = Some(s);
        }
    }
    if let Some(v) = obj.get("remote") {
        if let Ok(r) = serde_json::from_value::<RemotePrefs>(v.clone()) {
            cur.remote = Some(r);
        }
    }
    if let Some(v) = obj.get("customPalette") {
        if let Ok(c) = serde_json::from_value::<CustomPalette>(v.clone()) {
            cur.custom_palette = Some(c);
        }
    }
    /* whole-object replace with validation: every field is range-checked and
    the image name is confined to backgrounds_dir, so a bad patch can never
    point the webview at an arbitrary file. Rejections are logged — silently
    dropping the patch would make the setting look broken. */
    if let Some(v) = obj.get("backgrounds") {
        if v.is_null() {
            cur.backgrounds = None;
        } else {
            match serde_json::from_value::<Backgrounds>(v.clone()) {
                Ok(b) => match validate_backgrounds(&b) {
                    Ok(()) => cur.backgrounds = Some(b),
                    Err(e) => eprintln!("[bentomux] rejected backgrounds patch: {}", e),
                },
                Err(e) => eprintln!("[bentomux] rejected backgrounds patch: {}", e),
            }
        }
    }
}

/* ---------------- workspaces ---------------- */

/* the "Recent Folder" submenu is capped so the list stays scannable */
const MAX_RECENT_FOLDERS: usize = 8;

/* newest first, no case-insensitive duplicates, folders that vanished from
disk pruned. Called from workspace_add so every path that opens a folder
(sidebar menu, compact button, welcome CTA, plugin facade) is recorded. */
fn remember_recent(prefs: &mut Prefs, path: &str) {
    let norm = normalized_path(path);
    let mut list: Vec<String> = prefs
        .recent_folders
        .take()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| normalized_path(p).to_lowercase() != norm.to_lowercase())
        .filter(|p| std::path::Path::new(p).is_dir())
        .collect();
    list.insert(0, norm);
    list.truncate(MAX_RECENT_FOLDERS);
    prefs.recent_folders = Some(list);
}

/* native folder picker; returns the absolute path of the chosen folder or
null when the user cancels. rfd opens its own OS dialog (no Tauri
plugin/capability required). Blocking here is fine — the renderer awaits
the response the same way it awaited Electron's dialog.showOpenDialog. */
#[tauri::command]
pub fn workspace_choose() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("Add workspace folder")
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn workspace_add(path: String, state: State<'_, AppStateManager>) -> AppState {
    let norm = normalized_path(&path);
    let existing = state
        .get_state()
        .workspaces
        .iter()
        .find(|w| w.path.to_lowercase() == norm.to_lowercase())
        .cloned();
    if let Some(ws) = existing {
        let ws_id = ws.id;
        return state.patch_state(|s| {
            remember_recent(&mut s.prefs, &norm);
            s.active_workspace_id = Some(ws_id.clone());
            if let Some(prof_id) = s.active_profile_id.clone() {
                if let Some(prof) = s.profiles.iter_mut().find(|p| p.id == prof_id) {
                    if !prof.workspace_ids.contains(&ws_id) {
                        prof.workspace_ids.push(ws_id);
                    }
                }
            }
        });
    }
    let id = format!(
        "ws-{}{:0>3}",
        crate::split_tree::to_base36(chrono::Utc::now().timestamp_millis().max(0) as u64),
        crate::split_tree::to_base36(rand::random::<u32>() as u64 % 36u64.pow(3))
    );
    let name = std::path::Path::new(&norm)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Workspace")
        .to_string();
    let ws_id = id.clone();
    // git watcher + branch hook wired in Phase 5 (git.rs).
    crate::git::watch_workspace(&id, &norm);
    state.patch_state(|s| {
        s.workspaces.push(WorkspaceRec {
            id: id.clone(),
            path: norm.clone(),
            name,
        });
        s.active_workspace_id = Some(ws_id);
        remember_recent(&mut s.prefs, &norm);
        if let Some(prof_id) = s.active_profile_id.clone() {
            if let Some(prof) = s.profiles.iter_mut().find(|p| p.id == prof_id) {
                if !prof.workspace_ids.contains(&id) {
                    prof.workspace_ids.push(id);
                }
            }
        } else if let Some(prof) = s.profiles.first_mut() {
            if !prof.workspace_ids.contains(&id) {
                prof.workspace_ids.push(id);
            }
        }
    })
}

#[tauri::command]
pub fn workspace_remove(
    id: String,
    state: State<'_, AppStateManager>,
    pty: State<'_, PtyManager>,
) -> AppState {
    let mut still_referenced = false;

    let res = state.patch_state(|s| {
        if let Some(prof_id) = s.active_profile_id.clone() {
            if let Some(prof) = s.profiles.iter_mut().find(|p| p.id == prof_id) {
                prof.workspace_ids.retain(|w_id| w_id != &id);
            }
        } else {
            for prof in &mut s.profiles {
                prof.workspace_ids.retain(|w_id| w_id != &id);
            }
        }

        still_referenced = s
            .profiles
            .iter()
            .any(|p| p.workspace_ids.iter().any(|w_id| w_id == &id));

        if !still_referenced {
            s.workspaces.retain(|w| w.id != id);
            s.open_tabs.retain(|t| t.workspace_id != id);
        }

        if s.active_workspace_id.as_deref() == Some(id.as_str()) {
            let cur_active = s
                .active_profile_id
                .as_ref()
                .and_then(|prof_id| s.profiles.iter().find(|p| &p.id == prof_id));
            s.active_workspace_id = cur_active.and_then(|p| p.workspace_ids.first().cloned());
        }
    });

    if !still_referenced {
        pty.kill_terms_for_workspace(&id);
        crate::git::unwatch_workspace(&id);
    }

    res
}

/* ---------------- workspace profiles (isolated environments) ---------------- */

#[tauri::command]
pub fn profile_create(name: String, state: State<'_, AppStateManager>) -> AppState {
    let clean_name = name.trim().to_string();
    let display_name = if clean_name.is_empty() {
        "New Workspace".to_string()
    } else {
        clean_name
    };
    let id = format!(
        "prof-{}{:0>3}",
        crate::split_tree::to_base36(chrono::Utc::now().timestamp_millis().max(0) as u64),
        crate::split_tree::to_base36(rand::random::<u32>() as u64 % 36u64.pow(3))
    );
    let prof_id = id.clone();
    state.patch_state(|s| {
        s.profiles.push(crate::state::WorkspaceProfile {
            id,
            name: display_name,
            workspace_ids: vec![],
        });
        s.active_profile_id = Some(prof_id);
        s.active_workspace_id = None;
    })
}

#[tauri::command]
pub fn profile_switch(id: String, state: State<'_, AppStateManager>) -> AppState {
    state.patch_state(|s| {
        if s.profiles.iter().any(|p| p.id == id) {
            s.active_profile_id = Some(id.clone());
            if let Some(prof) = s.profiles.iter().find(|p| p.id == id) {
                if let Some(first_ws) = prof.workspace_ids.first() {
                    s.active_workspace_id = Some(first_ws.clone());
                } else {
                    s.active_workspace_id = None;
                }
            }
        }
    })
}

#[tauri::command]
pub fn profile_rename(id: String, name: String, state: State<'_, AppStateManager>) -> AppState {
    let clean_name = name.trim().to_string();
    if clean_name.is_empty() {
        return state.get_state();
    }
    state.patch_state(|s| {
        if let Some(prof) = s.profiles.iter_mut().find(|p| p.id == id) {
            prof.name = clean_name;
        }
    })
}

#[tauri::command]
pub fn profile_delete(id: String, state: State<'_, AppStateManager>) -> AppState {
    let cur = state.get_state();
    if cur.profiles.len() <= 1 {
        return cur;
    }
    state.patch_state(|s| {
        s.profiles.retain(|p| p.id != id);
        if s.active_profile_id.as_deref() == Some(&id) {
            s.active_profile_id = s.profiles.first().map(|p| p.id.clone());
            if let Some(prof) = s.profiles.first() {
                s.active_workspace_id = prof.workspace_ids.first().cloned();
            } else {
                s.active_workspace_id = None;
            }
        }
    })
}

#[tauri::command]
pub fn profile_move_workspace(
    workspace_id: String,
    target_profile_id: String,
    state: State<'_, AppStateManager>,
) -> AppState {
    state.patch_state(|s| {
        // Remove workspace_id from any other profile
        for prof in &mut s.profiles {
            if prof.id != target_profile_id {
                prof.workspace_ids.retain(|w_id| w_id != &workspace_id);
            }
        }
        // Add workspace_id to target profile
        if let Some(target_prof) = s.profiles.iter_mut().find(|p| p.id == target_profile_id) {
            if !target_prof.workspace_ids.contains(&workspace_id) {
                target_prof.workspace_ids.push(workspace_id.clone());
            }
        }
        // Switch active profile to target profile and make moved workspace active
        s.active_profile_id = Some(target_profile_id.clone());
        s.active_workspace_id = Some(workspace_id.clone());
    })
}

/* the renderer sends the full workspace-id order after a drag & drop;
anything but an exact permutation of the current ids is rejected */
#[tauri::command]
pub fn workspace_reorder(ids: Vec<String>, state: State<'_, AppStateManager>) -> AppState {
    let cur = state.get_state();
    if ids.len() != cur.workspaces.len() {
        return cur;
    }
    let by_id: std::collections::HashMap<_, _> = cur
        .workspaces
        .iter()
        .map(|w| (w.id.clone(), w.clone()))
        .collect();
    let mut ordered = Vec::with_capacity(ids.len());
    for id in &ids {
        match by_id.get(id) {
            Some(ws) => ordered.push(ws.clone()),
            None => return cur, /* not a permutation: reject the whole move */
        }
    }
    state.patch_state(|s| s.workspaces = ordered)
}

#[tauri::command]
pub fn tab_reorder(ids: Vec<String>, state: State<'_, AppStateManager>) -> AppState {
    let cur = state.get_state();
    if ids.len() != cur.open_tabs.len() {
        return cur;
    }
    let by_id: HashMap<_, _> = cur
        .open_tabs
        .iter()
        .map(|t| (t.id.clone(), t.clone()))
        .collect();
    let mut seen = std::collections::HashSet::with_capacity(ids.len());
    let mut ordered = Vec::with_capacity(ids.len());
    for id in &ids {
        if !seen.insert(id) {
            return cur;
        }
        match by_id.get(id) {
            Some(tab) => ordered.push(tab.clone()),
            None => return cur,
        }
    }
    state.patch_state(|s| s.open_tabs = ordered)
}

#[tauri::command]
pub fn workspace_active(id: Option<String>, state: State<'_, AppStateManager>) -> AppState {
    if state.get_state().active_workspace_id != id {
        state.patch_state(|s| s.active_workspace_id = id);
    }
    state.get_state()
}

/* ---------------- terminal tabs ---------------- */

fn create_tab(
    workspace_id: &str,
    state: &State<'_, AppStateManager>,
    pty: &State<'_, PtyManager>,
) -> Result<TabRec, String> {
    let ws = state
        .get_state()
        .workspaces
        .iter()
        .find(|w| w.id == workspace_id)
        .cloned()
        .ok_or_else(|| "Unknown workspace".to_string())?;
    crate::git::watch_workspace(&ws.id, &ws.path); /* idempotent */
    /* resolve the shell from live prefs so a settings change applies to the next pane */
    let pref = state.get_state().prefs.shell.clone();
    let term_id = pty.create_term(&ws.id, &ws.path, pref.as_deref())?;
    /* inherit the workspace's last custom title so a closed tab's name survives */
    let inherited = state
        .get_state()
        .prefs
        .tab_titles
        .as_ref()
        .and_then(|m| m.get(workspace_id))
        .cloned();
    state.patch_state(|s| {
        s.open_tabs.push(TabRec {
            id: term_id.clone(),
            workspace_id: workspace_id.to_string(),
            split_tree: None,
            title: inherited.clone(),
        });
    });
    Ok(TabRec {
        id: term_id,
        workspace_id: workspace_id.to_string(),
        split_tree: None,
        title: inherited,
    })
}

#[tauri::command]
pub fn tab_restore(state: State<'_, AppStateManager>, pty: State<'_, PtyManager>) -> Vec<TabRec> {
    let (workspaces, open_tabs) = {
        let s = state.get_state();
        (s.workspaces, s.open_tabs)
    };
    /* start git HEAD watchers for every persisted workspace; without this
    a restored session never receives branch-change events because
    watch_workspace is only called on workspace_add / tab_create / tab_split */
    for ws in &workspaces {
        crate::git::watch_workspace(&ws.id, &ws.path);
    }
    let created = pty.restore_terms(&workspaces, &open_tabs);
    state.patch_state(|s| s.open_tabs = created.clone());
    created
}

#[tauri::command]
pub fn tab_create(
    workspace_id: String,
    state: State<'_, AppStateManager>,
    pty: State<'_, PtyManager>,
) -> Result<TabRec, String> {
    create_tab(&workspace_id, &state, &pty)
}

#[tauri::command]
pub fn tab_split(
    pane_id: String,
    dir: Option<String>,
    key: Option<String>,
    before: Option<bool>,
    state: State<'_, AppStateManager>,
    pty: State<'_, PtyManager>,
) -> Result<TabRec, String> {
    let (rec, ws) = {
        let s = state.get_state();
        let rec = find_rec_by_pane(&s, &pane_id)
            .cloned()
            .ok_or_else(|| "Unknown tab".to_string())?;
        if leaf_ids(&tree_of(&rec)).len() >= MAX_PANES {
            return Err("Pane limit reached".to_string());
        }
        let ws = s
            .workspaces
            .iter()
            .find(|w| w.id == rec.workspace_id)
            .cloned()
            .ok_or_else(|| "Unknown workspace".to_string())?;
        (rec, ws)
    };
    crate::git::watch_workspace(&ws.id, &ws.path); /* idempotent */
    let pref = state.get_state().prefs.shell.clone();
    let term_id = pty.create_term(&ws.id, &ws.path, pref.as_deref())?;
    let tree = split_leaf_at(
        tree_of(&rec),
        &pane_id,
        if dir.as_deref() == Some("h") {
            Dir::H
        } else {
            Dir::V
        },
        &term_id,
        &key.unwrap_or_else(new_node_key),
        before.unwrap_or(false),
    );
    state.patch_state(|s| {
        s.open_tabs = s
            .open_tabs
            .iter()
            .map(|r| {
                if r == &rec {
                    rec_with_tree(r, Some(tree.clone()))
                } else {
                    r.clone()
                }
            })
            .collect();
    });
    Ok(TabRec {
        id: term_id,
        workspace_id: rec.workspace_id,
        split_tree: None,
        title: rec.title,
    })
}

#[tauri::command]
pub fn tab_move_pane(
    pane_id: String,
    target_id: String,
    dir: String,
    before: bool,
    state: State<'_, AppStateManager>,
) -> Result<TabRec, String> {
    let direction = match dir.as_str() {
        "h" => Dir::H,
        "v" => Dir::V,
        _ => return Err("Invalid split direction".to_string()),
    };
    let mut result = Err("Unknown pane".to_string());
    state.patch_state(|s| {
        let Some(rec) = s
            .open_tabs
            .iter_mut()
            .find(|r| tree_has_leaf(&tree_of(r), &pane_id))
        else {
            return;
        };
        match move_leaf(
            tree_of(rec),
            &pane_id,
            &target_id,
            direction,
            &new_node_key(),
            before,
        ) {
            Ok(tree) => {
                *rec = rec_with_tree(rec, Some(tree));
                result = Ok(rec.clone());
            }
            Err(error) => result = Err(error),
        }
    });
    result
}

#[tauri::command]
pub fn tab_rename(pane_id: String, raw_title: String, state: State<'_, AppStateManager>) {
    let rec = find_rec_by_pane(&state.get_state(), &pane_id).cloned();
    let Some(rec) = rec else { return };
    let title = raw_title.trim().to_string();
    let workspace_id = rec.workspace_id.clone();
    let tab_id = rec.id.clone();
    state.patch_state(|s| {
        s.open_tabs = s
            .open_tabs
            .iter()
            .map(|r| {
                if r.id != tab_id {
                    return r.clone();
                }
                let mut out = r.clone();
                out.title = if title.is_empty() {
                    None
                } else {
                    Some(title.clone())
                };
                out
            })
            .collect();
        let titles = s
            .prefs
            .tab_titles
            .get_or_insert_with(std::collections::HashMap::new);
        if title.is_empty() {
            titles.remove(&workspace_id);
        } else {
            titles.insert(workspace_id, title);
        }
    });
}

#[tauri::command]
pub fn tab_set_dir(node_key: String, dir: String, state: State<'_, AppStateManager>) {
    let d = if dir == "h" { Dir::H } else { Dir::V };
    let rec = state
        .get_state()
        .open_tabs
        .iter()
        .find(|r| {
            r.split_tree
                .as_ref()
                .is_some_and(|t| tree_has_key(t, &node_key))
        })
        .cloned();
    let Some(rec) = rec else { return };
    let tab_id = rec.id.clone();
    let Some(tree) = rec.split_tree.clone() else {
        return;
    };
    let new_tree = set_split_dir(tree, &node_key, d);
    state.patch_state(|s| {
        s.open_tabs = s
            .open_tabs
            .iter()
            .map(|r| {
                if r.id == tab_id {
                    TabRec {
                        split_tree: Some(new_tree.clone()),
                        ..r.clone()
                    }
                } else {
                    r.clone()
                }
            })
            .collect();
    });
}

#[tauri::command]
pub fn tab_close_pane(
    pane_id: String,
    state: State<'_, AppStateManager>,
    pty: State<'_, PtyManager>,
) -> AppState {
    let cur = state.get_state();
    pty.kill_term(&pane_id);
    let rec = find_rec_by_pane(&cur, &pane_id).cloned();
    match rec {
        Some(rec) => {
            let tab_id = rec.id.clone();
            let mut open_tabs = cur.open_tabs.clone();
            let mut dropped_tab = false;
            for r in open_tabs.iter_mut() {
                if r.id != tab_id {
                    continue;
                }
                let tree = remove_leaf(tree_of(r), &pane_id);
                match tree {
                    Some(t) => {
                        let updated = rec_with_tree(r, Some(t));
                        *r = updated;
                    }
                    None => dropped_tab = true, /* last pane gone: drop the tab */
                }
                break;
            }
            if dropped_tab {
                open_tabs.retain(|r| r.id != tab_id);
            }
            state.patch_state(|s| s.open_tabs = open_tabs);
            state.get_state()
        }
        None => {
            /* not a tab: wipe any leftover record matching the pane id directly */
            state.patch_state(|s| {
                s.open_tabs
                    .retain(|t| t.id != pane_id && t.workspace_id != pane_id)
            });
            state.get_state()
        }
    }
}

#[tauri::command]
pub fn tab_close(
    id: String,
    state: State<'_, AppStateManager>,
    pty: State<'_, PtyManager>,
) -> AppState {
    let cur = state.get_state();
    let rec = find_rec_by_pane(&cur, &id).cloned();
    match rec {
        Some(rec) => {
            let tab_id = rec.id.clone();
            for leaf in leaf_ids(&tree_of(&rec)) {
                pty.kill_term(&leaf);
            }
            state.patch_state(|s| s.open_tabs.retain(|t| t.id != tab_id));
            state.get_state()
        }
        None => {
            pty.kill_term(&id);
            state.patch_state(|s| s.open_tabs.retain(|t| t.id != id));
            state.get_state()
        }
    }
}

#[tauri::command]
pub fn pty_write(id: String, data: String, pty: State<'_, PtyManager>) -> Result<(), String> {
    pty.write_term(&id, &data)
}

#[tauri::command]
pub fn pty_resize(
    id: String,
    cols: u16,
    rows: u16,
    pty: State<'_, PtyManager>,
) -> Result<(), String> {
    /* a desktop refit remembers the grid the pane settled at, then skips
    applying it while a remote viewer holds the pane's grid — the desktop
    re-applies it itself when the viewer leaves (see remote.rs) */
    crate::remote::remember_desktop_grid(&id, cols, rows);
    if crate::remote::grid_held_by_remote(&id) {
        return Ok(());
    }
    pty.resize_term(&id, cols, rows)
}

/* the renderer lost buffered output for a pane and needs the daemon's
authoritative screen replayed (see terminal.ts bufferPending) */
#[tauri::command]
pub fn pty_attach(id: String, pty: State<'_, PtyManager>) -> Result<(), String> {
    pty.resync_term(&id)
}

/* ---------------- git ---------------- */

/* every git op shells out and blocks (`status -uall` walks the whole worktree,
`push` waits on the network for up to 120s). A non-async #[tauri::command]
runs on the app main thread, so the WebView froze until git returned; these
hop to the blocking pool instead and the renderer paints its loading state
while the invoke is in flight. */
async fn git_off_main<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("git task failed: {}", e))
}

#[tauri::command]
pub async fn git_status(
    workspace_id: String,
    state: State<'_, AppStateManager>,
) -> Result<crate::git::GitStatusResult, String> {
    let path = workspace_path(&workspace_id, &state)?;
    git_off_main(move || crate::git::status(&path)).await
}

#[tauri::command]
pub async fn git_diff(
    workspace_id: String,
    path: Option<String>,
    staged: Option<bool>,
    state: State<'_, AppStateManager>,
) -> Result<crate::git::GitDiffResult, String> {
    let ws_path = workspace_path(&workspace_id, &state)?;
    git_off_main(move || crate::git::diff(&ws_path, path.as_deref(), staged.unwrap_or(false))).await
}

#[tauri::command]
pub async fn git_diff_stat(
    workspace_id: String,
    state: State<'_, AppStateManager>,
) -> Result<crate::git::GitDiffStatResult, String> {
    let path = workspace_path(&workspace_id, &state)?;
    git_off_main(move || crate::git::diff_stat(&path)).await
}

#[tauri::command]
pub async fn git_push(
    workspace_id: String,
    set_upstream: bool,
    state: State<'_, AppStateManager>,
) -> Result<crate::git::GitCommandResult, String> {
    let path = workspace_path(&workspace_id, &state)?;
    git_off_main(move || crate::git::push(&path, set_upstream)).await
}

#[tauri::command]
pub async fn git_manage(
    workspace_id: String,
    action: String,
    value: String,
    state: State<'_, AppStateManager>,
) -> Result<(), String> {
    let path = workspace_path(&workspace_id, &state)?;
    git_off_main(move || crate::git::manage(&path, &action, &value)).await?
}

#[tauri::command]
pub async fn git_remote_info(
    workspace_id: String,
    state: State<'_, AppStateManager>,
) -> Result<crate::git::GitRemoteInfo, String> {
    let path = workspace_path(&workspace_id, &state)?;
    git_off_main(move || crate::git::remote_info(&path)).await
}

#[tauri::command]
pub async fn git_history(
    workspace_id: String,
    state: State<'_, AppStateManager>,
) -> Result<crate::git::GitHistoryResult, String> {
    let path = workspace_path(&workspace_id, &state)?;
    git_off_main(move || crate::git::history(&path)).await
}

#[tauri::command]
pub async fn git_show(
    workspace_id: String,
    oid: String,
    state: State<'_, AppStateManager>,
) -> Result<crate::git::GitCommitDetail, String> {
    let path = workspace_path(&workspace_id, &state)?;
    /* `detail` is the one git reader that returns a Result, so the two layers of
    error are flattened here rather than swallowed */
    git_off_main(move || crate::git::detail(&path, &oid)).await?
}

#[tauri::command]
pub fn git_branch_for(path: String) -> Result<Option<String>, String> {
    crate::git::branch_for(&path)
}

fn workspace_path(
    workspace_id: &str,
    state: &State<'_, AppStateManager>,
) -> Result<String, String> {
    state
        .get_state()
        .workspaces
        .iter()
        .find(|w| w.id == workspace_id)
        .map(|w| w.path.clone())
        .ok_or_else(|| format!("Unknown workspace: {}", workspace_id))
}

/* ---------------- agents (bodies land in Phase 6) ---------------- */

use crate::state::AgentInfo;

#[tauri::command]
pub fn agents_list(state: State<'_, AppStateManager>) -> Vec<AgentInfo> {
    let list = crate::runtime::agents_info(&state.get_state().workspaces);
    state.patch_state(|s| s.agents = list.clone());
    list
}

#[tauri::command]
pub fn agents_config(
    agent_id: String,
    state: State<'_, AppStateManager>,
) -> crate::runtime::AgentConfigView {
    crate::runtime::agent_config_view(&state.get_state().workspaces, &agent_id).unwrap_or_default()
}

#[tauri::command]
pub fn agents_set_model_settings(
    agent_id: String,
    patch: crate::runtime::ModelSettingsPatch,
    state: State<'_, AppStateManager>,
) -> crate::runtime::AgentConfigView {
    let workspaces = state.get_state().workspaces.clone();
    let view = crate::runtime::set_agent_model_settings(&workspaces, &agent_id, patch)
        .unwrap_or_else(|_| crate::runtime::AgentConfigView::default());
    let list = crate::runtime::agents_info(&state.get_state().workspaces);
    state.patch_state(|s| s.agents = list);
    view
}

#[tauri::command]
pub fn agent_hooks_status() -> crate::runtime::AgentHooksStatus {
    crate::runtime::agent_hooks_status()
}

/* the hook CLI is unpacked next to the binary as a Tauri resource; Node
itself is guaranteed on the machine because Claude Code requires it */
#[tauri::command]
pub fn agent_hooks_install(app: tauri::AppHandle) -> crate::runtime::AgentHooksStatus {
    crate::runtime::agent_hooks_install(&crate::bridge::hook_script_path(&app))
}

#[tauri::command]
pub fn agent_hooks_uninstall() -> crate::runtime::AgentHooksStatus {
    crate::runtime::agent_hooks_uninstall()
}

/* ---------- agent approval decisions ---------- */

#[tauri::command]
pub fn agent_approval_resolve(request_id: String, decision: String) -> bool {
    if request_id.is_empty() {
        return false;
    }
    match decision.as_str() {
        "allow" => crate::bridge::resolve_approval(&request_id, true),
        "deny" => crate::bridge::resolve_approval(&request_id, false),
        _ => false,
    }
}

#[tauri::command]
pub fn agent_approval_pending() -> Option<crate::bridge::AgentApprovalRequest> {
    crate::bridge::pending_approval()
}

/* overlay Jump: hide the approval window first, then explicitly foreground
Bentomux so the click cannot leave the always-on-top overlay in front. */
#[tauri::command]
pub fn agent_approval_jump(app: tauri::AppHandle, pane_id: Option<String>, cwd: Option<String>) {
    crate::overlay::hide_active_overlay(&app);
    if let Some(w) = app.get_webview_window("main") {
        if w.is_minimized().unwrap_or(false) {
            let _ = w.unminimize();
        }
        let _ = w.show();
        let _ = w.set_always_on_top(true);
        let _ = w.set_focus();
        let _ = w.set_always_on_top(false);
    }
    let notice = crate::bridge::AgentEventNotice {
        kind: "jump".into(),
        pane_id,
        agent: "claude".into(),
        message: String::new(),
        cwd,
        session_id: None,
    };
    let retry_app = app.clone();
    let retry_notice = notice.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(120));
        if let Some(w) = retry_app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.set_focus();
        }
        let _ = retry_app.emit_to("main", "agent:event", &retry_notice);
    });
    let _ = app.emit_to("main", "agent:event", &notice);
}

#[tauri::command]
pub fn agent_approval_hide(app: tauri::AppHandle) {
    crate::overlay::hide_active_overlay(&app);
}

/* the overlay page's own dismiss: window.close() is a no-op for windows not
opened by script (WebView2 refuses it), so the page asks Rust to destroy */
#[tauri::command]
pub fn agent_approval_dismiss(app: tauri::AppHandle) {
    crate::overlay::dismiss_active_overlay(&app);
}

/* report the active terminal tab so the approval overlay stays quiet while
that tab (with the requesting pane) is on screen */
#[tauri::command]
pub fn agent_set_active_tab(tab_id: Option<String>) {
    crate::bridge::set_active_tab_anchor(tab_id);
}

/* ---------------- resources (memory / skills / MCP) ---------------- */

#[tauri::command]
pub fn res_list(
    kind: crate::state::ResourceKind,
    state: State<'_, AppStateManager>,
) -> Vec<crate::agents::resources::ResourceItem> {
    let workspaces = state.get_state().workspaces.clone();
    crate::agents::resources::list_resources(&workspaces, kind, &state)
}

#[tauri::command]
pub fn res_save(
    payload: crate::agents::resources::ResourceSavePayload,
    state: State<'_, AppStateManager>,
) -> Result<Vec<crate::agents::resources::ResourceItem>, String> {
    let workspaces = state.get_state().workspaces.clone();
    crate::agents::resources::save_resource(&workspaces, payload, &state)
}

#[tauri::command]
pub fn res_delete(
    kind: crate::state::ResourceKind,
    id: String,
    state: State<'_, AppStateManager>,
) -> Vec<crate::agents::resources::ResourceItem> {
    let workspaces = state.get_state().workspaces.clone();
    crate::agents::resources::delete_resource(&workspaces, kind, id, &state)
}

#[tauri::command]
pub fn res_toggle(
    kind: crate::state::ResourceKind,
    id: String,
    on: bool,
    state: State<'_, AppStateManager>,
) -> Vec<crate::agents::resources::ResourceItem> {
    let workspaces = state.get_state().workspaces.clone();
    crate::agents::resources::toggle_resource(&workspaces, kind, id, on, &state)
}

/* ---------------- remote monitor (phone browser) ---------------- */

#[tauri::command]
pub fn remote_info(
    _app: tauri::AppHandle,
    state: State<'_, AppStateManager>,
) -> crate::remote::RemotePairing {
    crate::remote::pairing_info(&state)
}

#[tauri::command]
pub fn remote_set_enabled(
    app: tauri::AppHandle,
    on: bool,
    state: State<'_, AppStateManager>,
) -> crate::remote::RemotePairing {
    crate::remote::set_remote_enabled(&app, &state, on)
}

#[tauri::command]
pub fn remote_connect(
    app: tauri::AppHandle,
    named: bool,
    state: State<'_, AppStateManager>,
) -> crate::remote::RemotePairing {
    crate::remote::connect_remote(&app, &state, named)
}

#[tauri::command]
pub fn remote_set_port(
    app: tauri::AppHandle,
    port: u16,
    state: State<'_, AppStateManager>,
) -> crate::remote::RemotePairing {
    crate::remote::set_remote_port(&app, &state, port)
}
#[tauri::command]
pub fn remote_set_tunnel(
    app: tauri::AppHandle,
    state: State<'_, AppStateManager>,
    token: Option<String>,
    host: Option<String>,
) -> crate::remote::RemotePairing {
    crate::remote::set_remote_tunnel(&app, &state, token, host)
}

/* the desktop renderer pushes the scrollback above each pane's live screen
(its xterm buffer is the only place it exists) for the phone to render */
#[tauri::command]
pub fn push_remote_backlog(pane_id: String, text: String) {
    crate::remote::store_backlog(&pane_id, &text);
    /* debug-only diagnostic: appends whether renderer pushes actually arrive
    (tmp dir, one short line per call). Release builds compile this out. */
    #[cfg(debug_assertions)]
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::temp_dir().join("bentomux-backlog-debug.log"))
    {
        use std::io::Write as _;
        let _ = writeln!(f, "{} pane={} len={}", chrono_now(), pane_id, text.len());
    }
}

/* wall-clock seconds since the unix epoch, no chrono dependency */
#[cfg(debug_assertions)]
fn chrono_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/* ---------------- window chrome ---------------- */

#[tauri::command]
pub fn win_minimize(window: tauri::Window) {
    let _ = window.minimize();
}

#[tauri::command]
pub fn win_toggle_maximize(window: tauri::Window, app: tauri::AppHandle) {
    let now_max = !window.is_maximized().unwrap_or(false);
    let _ = if now_max {
        window.maximize()
    } else {
        window.unmaximize()
    };
    /* keep the shared maximize-state guard in sync so the OS-driven
    Resized handler does not double-emit on the same transition; emit
    directly so programmatic toggles (e.g. the titlebar maxBtn) also
    notify the renderer, mirroring Electron's win.on('maximize'). */
    if let Some(state) = app.try_state::<crate::WindowMaxState>() {
        state.0.store(now_max, std::sync::atomic::Ordering::SeqCst);
    }
    let _ = app.emit("win:maximized", now_max);
}

#[tauri::command]
pub fn win_toggle_fullscreen(window: tauri::Window, app: tauri::AppHandle) {
    let now_full = !window.is_fullscreen().unwrap_or(false);
    let _ = window.set_fullscreen(now_full);
    /* same double-emit guard as win_toggle_maximize: sync the shared
    fullscreen-state guard, then emit so programmatic toggles (Cmd+Ctrl+F)
    notify the renderer immediately. */
    if let Some(state) = app.try_state::<crate::WindowFullState>() {
        state.0.store(now_full, std::sync::atomic::Ordering::SeqCst);
    }
    let _ = app.emit("win:fullscreen", now_full);
}

#[tauri::command]
pub fn win_close(window: tauri::Window) {
    let _ = window.close();
}

/* Quit for real. The default quit deliberately leaves the pty host daemon and
its panes running, so this is the escape hatch for "I want nothing left
behind": stop every pane, stop the daemon, then exit the app. */
#[tauri::command]
pub fn app_quit(stop_panes: bool, pty: State<'_, PtyManager>, app: tauri::AppHandle) {
    if stop_panes {
        pty.shutdown_host();
    }
    app.exit(0);
}

/* Kill cloudflared and the remote HTTP server before the NSIS/MSI installer
overwrites cloudflared.exe, and stop the pty host: on Windows the installer
cannot replace a running exe, and the host is that exe. Called by the
renderer immediately before tauri-plugin-updater's install().

Only Windows needs any of it: the lock is on a file the installer rewrites.
macOS/Linux unlink the old bundle and leave running processes alone, so the
daemon — and every live pane in it — is left running. */
#[tauri::command]
pub fn shutdown_for_update(pty: State<'_, PtyManager>, app: tauri::AppHandle) {
    if !cfg!(target_os = "windows") {
        return;
    }
    pty.shutdown_host();
    crate::remote::stop_tunnel();
    crate::remote::stop_remote(&app);
}

/* Stage pasted clipboard bytes as a temp file and return the absolute path.
A WebView hands the renderer clipboard files without any filesystem path,
so copying the bytes out is the only way a pasted screenshot or file
becomes something the shell/agent can actually open. The renderer sends
the clipboard's own filename so the extension survives. */
const CLIPBOARD_TEMP_PREFIX: &str = "bentomux-clipboard-";
const CLIPBOARD_TEMP_MAX_AGE: std::time::Duration =
    std::time::Duration::from_secs(7 * 24 * 60 * 60);

pub fn cleanup_clipboard_temp_files() {
    let temp_dir = std::env::temp_dir();
    let cutoff = std::time::SystemTime::now().checked_sub(CLIPBOARD_TEMP_MAX_AGE);
    let Ok(entries) = std::fs::read_dir(temp_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_clipboard_file = path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.starts_with(CLIPBOARD_TEMP_PREFIX))
            .unwrap_or(false);
        if !is_clipboard_file {
            continue;
        }
        let old_enough = cutoff
            .zip(entry.metadata().ok().and_then(|meta| meta.modified().ok()))
            .map(|(cutoff, modified)| modified < cutoff)
            .unwrap_or(false);
        if old_enough {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[tauri::command]
pub fn temp_write_file(name: String, data: String) -> Result<String, String> {
    use std::io::Write;
    let bytes = base64_decode(&data).map_err(|e| e.to_string())?;
    let path = std::env::temp_dir().join(format!(
        "{}{}-{}",
        CLIPBOARD_TEMP_PREFIX,
        rand::random::<u32>(),
        safe_temp_name(&name)
    ));
    std::fs::File::create(&path)
        .and_then(|mut f| f.write_all(&bytes))
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/* the name comes from the OS clipboard, i.e. from outside the app: collapse
path separators so the result can never climb out of the temp dir, and fall
back to a fixed suffix when nothing name-like is left. `create()` may still
reject a Windows-reserved name (CON, NUL, a stray ':'), which surfaces as an
error and makes the renderer paste the bare name instead of a path. */
pub(crate) fn safe_temp_name(name: &str) -> String {
    let flat: String = name
        .chars()
        .map(|c| {
            if std::path::is_separator(c) || c == '\0' {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = flat.trim();
    if trimmed.is_empty() || trimmed.chars().all(|c| c == '.') {
        return "paste.bin".to_string();
    }
    trimmed.chars().take(120).collect()
}

fn base64_decode(s: &str) -> Result<Vec<u8>, base64::DecodeError> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s)
}

/* ---------------- read-only filesystem + pane cwd (plugin allowlist) ----------------
`backend.invoke` reaches the backend only through the curated allowlist in
src/src/plugin/types.ts. This trio is what a file viewer needs: where the
focused pane is sitting, what is in a directory, and what a file holds.
All three only read — nothing here creates, moves, or deletes, and every
response is capped so a stray `cd /` cannot flood a renderer. */

/// A directory listing entry. `is_dir` comes from the entry's own type, so a
/// symlink is reported as the link it is rather than followed.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsDirEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
}

/// A file's contents, in whichever of the two forms fits it. Text arrives as
/// text; anything binary arrives base64 with a mime the caller can put in a
/// data URL. `truncated` says the file was longer than the cap.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsFileContents {
    pub text: Option<String>,
    pub base64: Option<String>,
    pub mime: String,
    pub size: u64,
    pub truncated: bool,
}

/// More entries than this and the caller is not looking at a directory, it is
/// looking at a build output folder.
const FS_MAX_DIR_ENTRIES: usize = 2000;
/// Text past this is not something a reader will scroll to.
const FS_MAX_TEXT_BYTES: usize = 1024 * 1024;
/// Images get more room because they are not scrolled through, they are shown.
const FS_MAX_BINARY_BYTES: usize = 8 * 1024 * 1024;

/// The pane's working directory as last reported over OSC 7, or `None` when
/// the shell has not reported one.
#[tauri::command]
pub fn pane_cwd(pane_id: String) -> Option<String> {
    let cwd = crate::detect::screen::screen_cwd(&pane_id);
    if cwd.is_empty() {
        None
    } else {
        Some(cwd)
    }
}

#[tauri::command]
pub fn fs_list_dir(path: String) -> Result<Vec<FsDirEntry>, String> {
    let dir = std::path::Path::new(&path);
    let read = std::fs::read_dir(dir).map_err(|e| format!("cannot read {}: {}", path, e))?;
    let mut out: Vec<FsDirEntry> = Vec::new();
    for entry in read {
        let Ok(entry) = entry else { continue };
        if out.len() >= FS_MAX_DIR_ENTRIES {
            break;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        /* file_type() does not follow the link, which is what we want: a
        symlink loop must not turn a listing into a walk */
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        out.push(FsDirEntry {
            name,
            is_dir: kind.is_dir(),
            size,
        });
    }
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

fn mime_for(path: &str, binary: bool) -> String {
    let ext = path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !binary {
        return match ext.as_str() {
            "json" => "application/json",
            "html" | "htm" => "text/html",
            "css" => "text/css",
            "md" => "text/markdown",
            "csv" => "text/csv",
            "svg" => "image/svg+xml",
            _ => "text/plain",
        }
        .to_string();
    }
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        _ => "application/octet-stream",
    }
    .to_string()
}

/// A NUL byte in the first block is the same test git and file(1) use; a
/// file that decodes as UTF-8 from there on is text.
fn looks_binary(head: &[u8]) -> bool {
    head.contains(&0) || std::str::from_utf8(head).is_err()
}

#[tauri::command]
pub fn fs_read_file(path: String) -> Result<FsFileContents, String> {
    let file = std::path::Path::new(&path);
    let meta = std::fs::metadata(file).map_err(|e| format!("cannot stat {}: {}", path, e))?;
    if meta.is_dir() {
        return Err(format!("{} is a directory", path));
    }
    let bytes = std::fs::read(file).map_err(|e| format!("cannot read {}: {}", path, e))?;
    let size = bytes.len() as u64;
    let head = &bytes[..bytes.len().min(8192)];
    /* SVG is text with an image extension: sending it as text lets the viewer
    show the source, and a caller that wants the picture can still wrap it in
    a data URL from the same string. */
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    let binary = looks_binary(head) && ext.as_deref() != Some("svg");

    if !binary {
        let limit = FS_MAX_TEXT_BYTES.min(bytes.len());
        let truncated = bytes.len() > FS_MAX_TEXT_BYTES;
        return Ok(FsFileContents {
            text: Some(String::from_utf8_lossy(&bytes[..limit]).into_owned()),
            base64: None,
            mime: mime_for(&path, false),
            size,
            truncated,
        });
    }

    let limit = FS_MAX_BINARY_BYTES.min(bytes.len());
    use base64::Engine;
    Ok(FsFileContents {
        text: None,
        base64: Some(base64::engine::general_purpose::STANDARD.encode(&bytes[..limit])),
        mime: mime_for(&path, true),
        size,
        truncated: bytes.len() > FS_MAX_BINARY_BYTES,
    })
}

/* ---------------- zone background images ----------------
Wallpaper files live under app_data_dir/backgrounds/ and are named by
their content hash, so re-picking the same image never duplicates
storage and prefs stay valid across restarts. The renderer only ever
handles the bare file name; read/delete resolve it strictly inside that
directory after the same name check merge_prefs applies to patches. */

const BACKGROUND_EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "webp", "gif"];
const BACKGROUND_MAX_BYTES: usize = 25 * 1024 * 1024;

fn backgrounds_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("backgrounds");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/* one name, no separators, no dotfile, known image extension: joining this
to backgrounds_dir can never escape it */
fn is_background_name(name: &str) -> bool {
    let ext = name.rsplit('.').next().unwrap_or_default();
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && BACKGROUND_EXTENSIONS.contains(&ext)
}

fn validate_backgrounds(b: &Backgrounds) -> Result<(), String> {
    let zones = [
        ("sidebar", &b.sidebar),
        ("topbar", &b.topbar),
        ("content", &b.content),
        ("terminal", &b.terminal),
    ];
    for (zone, spec) in zones {
        let Some(spec) = spec else { continue };
        if let Some(image) = &spec.image {
            if !is_background_name(image) {
                return Err(format!("{}.image is not a background file name", zone));
            }
        }
        if let Some(fit) = &spec.fit {
            if !matches!(fit.as_str(), "cover" | "contain" | "tile") {
                return Err(format!("{}.fit is not a known fit", zone));
            }
        }
        if let Some(pos) = &spec.position {
            if !(0.0..=100.0).contains(&pos.x) || !(0.0..=100.0).contains(&pos.y) {
                return Err(format!("{}.position is out of range", zone));
            }
        }
        for (field, value) in [("opacity", spec.opacity), ("dim", spec.dim)] {
            if let Some(v) = value {
                if !(0.0..=1.0).contains(&v) {
                    return Err(format!("{}.{} is out of range", zone, field));
                }
            }
        }
        if let Some(v) = spec.blur {
            if !(0.0..=60.0).contains(&v) {
                return Err(format!("{}.blur is out of range", zone));
            }
        }
        if let Some(v) = spec.scale {
            if !(10.0..=500.0).contains(&v) {
                return Err(format!("{}.scale is out of range", zone));
            }
        }
    }
    Ok(())
}

/* native image picker; copies the chosen file into backgrounds/ under its
content-hash name and returns that name (None when the user cancels).
Blocking is fine — same contract as workspace_choose. */
#[tauri::command]
pub fn background_pick(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(path) = rfd::FileDialog::new()
        .set_title("Choose background image")
        .add_filter("Images", &BACKGROUND_EXTENSIONS)
        .pick_file()
    else {
        return Ok(None);
    };
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !BACKGROUND_EXTENSIONS.contains(&ext.as_str()) {
        return Err("Unsupported image type (use png, jpg, webp or gif).".to_string());
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("could not read the image: {}", e))?;
    if bytes.len() > BACKGROUND_MAX_BYTES {
        return Err("Image is too large (max 25 MB).".to_string());
    }
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(&bytes);
    let name = format!("{}-{:x}.{}", bytes.len(), hasher.finalize(), ext);
    let dest = backgrounds_dir(&app)?.join(&name);
    if !dest.exists() {
        std::fs::write(&dest, &bytes).map_err(|e| format!("could not save the image: {}", e))?;
    }
    Ok(Some(name))
}

/* base64 bytes + mime for one background image, addressed by bare name */
#[derive(serde::Serialize)]
pub struct BackgroundImageData {
    pub mime: String,
    pub data: String,
}

#[tauri::command]
pub fn background_read(app: tauri::AppHandle, name: String) -> Result<BackgroundImageData, String> {
    if !is_background_name(&name) {
        return Err("invalid background file name".to_string());
    }
    let bytes = std::fs::read(backgrounds_dir(&app)?.join(&name)).map_err(|e| e.to_string())?;
    let mime = match name.rsplit('.').next().unwrap_or_default() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return Err("unsupported image type".to_string()),
    };
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(BackgroundImageData {
        mime: mime.to_string(),
        data,
    })
}

/* removal of a file no zone references anymore (best effort) */
#[tauri::command]
pub fn background_delete(app: tauri::AppHandle, name: String) -> Result<(), String> {
    if !is_background_name(&name) {
        return Err("invalid background file name".to_string());
    }
    let path = backgrounds_dir(&app)?.join(&name);
    if path.is_file() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        base64_decode, fs_list_dir, fs_read_file, is_background_name, merge_prefs, pane_cwd,
        remember_recent, safe_temp_name, validate_backgrounds, FS_MAX_TEXT_BYTES,
        MAX_RECENT_FOLDERS,
    };
    use crate::state::{BackgroundPosition, BackgroundSpec, Backgrounds, Prefs};

    #[test]
    fn appearance_effects_patches_preserve_omitted_fields_and_validate_ranges() {
        let mut prefs = Prefs::default();
        assert!(prefs.appearance_effects.is_none());
        merge_prefs(
            &mut prefs,
            &serde_json::json!({"appearanceEffects": {"enabled": true, "opacity": 65, "blur": 12}}),
        );
        let saved = prefs.appearance_effects.clone().unwrap();
        assert!(saved.enabled);
        assert_eq!(saved.opacity, 65.0);
        assert_eq!(saved.blur, 12.0);
        merge_prefs(&mut prefs, &serde_json::json!({"fontSize": 14}));
        assert_eq!(prefs.appearance_effects.as_ref(), Some(&saved));
        for invalid in [
            serde_json::json!({"enabled": true, "opacity": -1, "blur": 12}),
            serde_json::json!({"enabled": true, "opacity": 101, "blur": 12}),
            serde_json::json!({"enabled": true, "opacity": 65, "blur": -1}),
            serde_json::json!({"enabled": true, "opacity": 65, "blur": 41}),
            serde_json::json!({"enabled": "yes", "opacity": 65, "blur": 12}),
        ] {
            merge_prefs(
                &mut prefs,
                &serde_json::json!({"appearanceEffects": invalid}),
            );
            assert_eq!(prefs.appearance_effects.as_ref(), Some(&saved));
        }
        merge_prefs(
            &mut prefs,
            &serde_json::json!({"appearanceEffects": {"enabled": false, "opacity": 0, "blur": 0}}),
        );
        assert!(!prefs.appearance_effects.as_ref().unwrap().enabled);
        merge_prefs(&mut prefs, &serde_json::json!({"appearanceEffects": null}));
        assert!(prefs.appearance_effects.is_none());
    }

    #[test]
    fn the_motion_preference_round_trips_and_defaults_to_on() {
        let mut prefs = Prefs::default();
        /* absent means motion is on — an existing bentomux.json must not
        read as "motion off" just because it predates the preference */
        assert!(prefs.motion.is_none());
        merge_prefs(&mut prefs, &serde_json::json!({"motion": false}));
        assert_eq!(prefs.motion, Some(false));
        merge_prefs(&mut prefs, &serde_json::json!({"motion": true}));
        assert_eq!(prefs.motion, Some(true));
        /* an unrelated patch must not clear it */
        merge_prefs(&mut prefs, &serde_json::json!({"fontSize": 14}));
        assert_eq!(prefs.motion, Some(true));
        /* a non-boolean value is ignored rather than stored */
        merge_prefs(&mut prefs, &serde_json::json!({"motion": "off"}));
        assert_eq!(prefs.motion, Some(true));
    }

    #[test]
    fn background_names_cannot_leave_the_backgrounds_dir() {
        assert!(is_background_name("abc123.png"));
        assert!(is_background_name("12-9f2c.webp"));
        /* traversal, separators, dotfiles and unknown extensions are refused */
        assert!(!is_background_name("../secret.png"));
        assert!(!is_background_name("a/b.png"));
        assert!(!is_background_name("a\\b.png"));
        assert!(!is_background_name(".hidden.png"));
        assert!(!is_background_name("image.svg"));
        assert!(!is_background_name(""));
    }

    #[test]
    fn background_specs_are_range_checked() {
        let ok = Backgrounds {
            sidebar: Some(BackgroundSpec {
                image: Some("a.png".into()),
                position: Some(BackgroundPosition { x: 50.0, y: 100.0 }),
                scale: Some(300.0),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(validate_backgrounds(&ok).is_ok());

        let bad_scale = Backgrounds {
            content: Some(BackgroundSpec {
                scale: Some(600.0),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(validate_backgrounds(&bad_scale).is_err());

        let bad_fit: Backgrounds = serde_json::from_value(serde_json::json!({
            "content": { "image": "a.png", "fit": "stretch" }
        }))
        .unwrap();
        assert!(validate_backgrounds(&bad_fit).is_err());

        let bad_opacity = Backgrounds {
            content: Some(BackgroundSpec {
                opacity: Some(1.5),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(validate_backgrounds(&bad_opacity).is_err());

        let bad_position = Backgrounds {
            topbar: Some(BackgroundSpec {
                position: Some(BackgroundPosition { x: 120.0, y: 0.0 }),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(validate_backgrounds(&bad_position).is_err());

        let traversal = Backgrounds {
            content: Some(BackgroundSpec {
                image: Some("../x.png".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(validate_backgrounds(&traversal).is_err());
    }

    #[test]
    fn keeps_extension_and_flattens_traversal() {
        assert_eq!(safe_temp_name("image.png"), "image.png");
        assert_eq!(
            safe_temp_name("Screenshot 2026-09-15 at 12.49.20.png"),
            "Screenshot 2026-09-15 at 12.49.20.png"
        );
        /* separators cannot survive, so the result can never leave temp_dir */
        assert_eq!(safe_temp_name("../../etc/passwd"), ".._.._etc_passwd");
        assert_eq!(safe_temp_name("/etc/passwd"), "_etc_passwd");
        assert!(!safe_temp_name("../../etc/passwd").contains('/'));
    }

    #[test]
    fn falls_back_and_caps_length() {
        assert_eq!(safe_temp_name(""), "paste.bin");
        assert_eq!(safe_temp_name("..."), "paste.bin");
        assert_eq!(safe_temp_name("report.pdf").len(), 10);
        assert_eq!(safe_temp_name(&"a".repeat(500)).chars().count(), 120);
    }

    /* remember_recent only keeps paths that still exist on disk, so the test
    works against real (temporary) directories. */
    fn temp_dirs(tag: &str, count: usize) -> (std::path::PathBuf, Vec<String>) {
        let root = std::env::temp_dir().join(format!(
            "bentomux-recent-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let dirs = (0..count)
            .map(|i| {
                let dir = root.join(format!("ws{i}"));
                std::fs::create_dir_all(&dir).unwrap();
                dir.to_string_lossy().to_string()
            })
            .collect();
        (root, dirs)
    }

    #[test]
    fn recent_folders_are_newest_first_without_duplicates() {
        let (root, dirs) = temp_dirs("order", 2);
        let mut prefs = Prefs::default();

        remember_recent(&mut prefs, &dirs[0]);
        remember_recent(&mut prefs, &dirs[1]);
        /* re-adding the first folder moves it to the front instead of duplicating */
        remember_recent(&mut prefs, &dirs[0]);

        let list = prefs.recent_folders.clone().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0], dirs[0]);
        assert_eq!(list[1], dirs[1]);
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn recent_folders_cap_and_prune_missing_dirs() {
        let (root, dirs) = temp_dirs("cap", MAX_RECENT_FOLDERS + 2);
        let mut prefs = Prefs::default();
        for dir in &dirs {
            remember_recent(&mut prefs, dir);
        }
        let list = prefs.recent_folders.clone().unwrap();
        assert_eq!(list.len(), MAX_RECENT_FOLDERS);
        assert_eq!(list[0], dirs[MAX_RECENT_FOLDERS + 1]);

        /* a folder deleted from disk drops out on the next update */
        std::fs::remove_dir_all(&dirs[MAX_RECENT_FOLDERS + 1]).ok();
        remember_recent(&mut prefs, &dirs[0]);
        let list = prefs.recent_folders.clone().unwrap();
        assert!(!list.iter().any(|p| p == &dirs[MAX_RECENT_FOLDERS + 1]));
        assert_eq!(list[0], dirs[0]);
        std::fs::remove_dir_all(root).ok();
    }

    /* ---------------- read-only fs trio ---------------- */

    fn fs_fixture(name: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("bentomux-fs-{}", name));
        std::fs::remove_dir_all(&root).ok();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("notes.md"), b"# title\nbody\n").unwrap();
        std::fs::write(root.join("blob.bin"), [0xff, 0x00, 0x01, 0x02]).unwrap();
        std::fs::write(root.join("pic.png"), [0x89, b'P', b'N', b'G', 0x0d]).unwrap();
        std::fs::write(
            root.join("vec.svg"),
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
        )
        .unwrap();
        root
    }

    #[test]
    fn list_dir_sorts_dirs_first_and_keeps_sizes() {
        let root = fs_fixture("list");
        let out = fs_list_dir(root.to_string_lossy().into_owned()).unwrap();
        let names: Vec<&str> = out.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["sub", "blob.bin", "notes.md", "pic.png", "vec.svg"]
        );
        assert!(out[0].is_dir);
        assert!(!out[1].is_dir);
        assert_eq!(out[1].size, 4);
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn list_dir_errors_on_a_file_and_on_nothing() {
        let root = fs_fixture("list-err");
        let file = root.join("notes.md").to_string_lossy().into_owned();
        assert!(fs_list_dir(file).is_err());
        assert!(fs_list_dir(root.join("missing").to_string_lossy().into_owned()).is_err());
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn read_file_returns_text_for_text_and_svg() {
        let root = fs_fixture("read-text");
        let md = fs_read_file(root.join("notes.md").to_string_lossy().into_owned()).unwrap();
        assert_eq!(md.text.as_deref(), Some("# title\nbody\n"));
        assert_eq!(md.mime, "text/markdown");
        assert!(md.base64.is_none() && !md.truncated);

        /* an image extension does not make it binary: SVG reads as source */
        let svg = fs_read_file(root.join("vec.svg").to_string_lossy().into_owned()).unwrap();
        assert!(svg.text.as_deref().unwrap().starts_with("<svg"));
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn read_file_returns_base64_for_binary_with_its_mime() {
        let root = fs_fixture("read-bin");
        let png = fs_read_file(root.join("pic.png").to_string_lossy().into_owned()).unwrap();
        assert_eq!(png.mime, "image/png");
        assert!(png.text.is_none());
        /* the PNG signature survives the round trip */
        let bytes = base64_decode(png.base64.as_deref().unwrap()).unwrap();
        assert_eq!(&bytes[..4], &[0x89, b'P', b'N', b'G']);

        let blob = fs_read_file(root.join("blob.bin").to_string_lossy().into_owned()).unwrap();
        assert_eq!(blob.mime, "application/octet-stream");
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn read_file_refuses_a_directory_and_truncates_a_huge_file() {
        let root = fs_fixture("read-big");
        assert!(fs_read_file(root.to_string_lossy().into_owned()).is_err());

        let big = root.join("big.txt");
        std::fs::write(&big, vec![b'a'; FS_MAX_TEXT_BYTES + 32]).unwrap();
        let out = fs_read_file(big.to_string_lossy().into_owned()).unwrap();
        assert!(out.truncated);
        assert_eq!(out.text.unwrap().len(), FS_MAX_TEXT_BYTES);
        assert_eq!(out.size, FS_MAX_TEXT_BYTES as u64 + 32);
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn pane_cwd_is_none_until_the_shell_reports_one() {
        assert_eq!(pane_cwd("no-such-pane".into()), None);
        crate::detect::screen::update_snapshot(
            "cwd-cmd-test",
            crate::terminal::TerminalSnapshot {
                program_status: None,
                text: String::new(),
                html: String::new(),
                title: String::new(),
                progress: String::new(),
                last_data_at: 0,
                cwd: "/work/here".into(),
                rows: 24,
                cols: 80,
                alt_screen: false,
                mouse: String::new(),
            },
        );
        assert_eq!(pane_cwd("cwd-cmd-test".into()), Some("/work/here".into()));
        crate::detect::screen::clear_snapshot("cwd-cmd-test");
    }

    #[test]
    fn test_profile_move_workspace_switches_profile_and_active_workspace() {
        let dir = std::env::temp_dir().join(format!("prof-move-test-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).ok();
        let path = dir.join("bentomux.json");
        let mgr = crate::state::AppStateManager::new(path);

        mgr.patch_state(|s| {
            s.profiles = vec![
                crate::state::WorkspaceProfile {
                    id: "prof-a".into(),
                    name: "Profile A".into(),
                    workspace_ids: vec!["ws-1".into(), "ws-2".into()],
                },
                crate::state::WorkspaceProfile {
                    id: "prof-b".into(),
                    name: "Profile B".into(),
                    workspace_ids: vec![],
                },
            ];
            s.active_profile_id = Some("prof-a".into());
            s.active_workspace_id = Some("ws-1".into());
        });

        // Simulate moving ws-1 from prof-a to prof-b
        mgr.patch_state(|s| {
            let workspace_id = "ws-1".to_string();
            let target_profile_id = "prof-b".to_string();
            for prof in &mut s.profiles {
                if prof.id != target_profile_id {
                    prof.workspace_ids.retain(|w_id| w_id != &workspace_id);
                }
            }
            if let Some(target_prof) = s.profiles.iter_mut().find(|p| p.id == target_profile_id) {
                if !target_prof.workspace_ids.contains(&workspace_id) {
                    target_prof.workspace_ids.push(workspace_id.clone());
                }
            }
            s.active_profile_id = Some(target_profile_id);
            s.active_workspace_id = Some(workspace_id);
        });

        let st = mgr.get_state();
        assert_eq!(st.active_profile_id.as_deref(), Some("prof-b"));
        assert_eq!(st.active_workspace_id.as_deref(), Some("ws-1"));
        let prof_a = st.profiles.iter().find(|p| p.id == "prof-a").unwrap();
        let prof_b = st.profiles.iter().find(|p| p.id == "prof-b").unwrap();
        assert_eq!(prof_a.workspace_ids, vec!["ws-2".to_string()]);
        assert_eq!(prof_b.workspace_ids, vec!["ws-1".to_string()]);

        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn test_workspace_remove_multi_profile_isolation() {
        let dir = std::env::temp_dir().join(format!("prof-remove-test-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).ok();
        let path = dir.join("bentomux.json");
        let mgr = crate::state::AppStateManager::new(path);

        mgr.patch_state(|s| {
            s.workspaces = vec![
                crate::state::WorkspaceRec {
                    id: "ws-1".into(),
                    path: "/test/ws1".into(),
                    name: "ws1".into(),
                },
                crate::state::WorkspaceRec {
                    id: "ws-2".into(),
                    path: "/test/ws2".into(),
                    name: "ws2".into(),
                },
            ];
            s.profiles = vec![
                crate::state::WorkspaceProfile {
                    id: "prof-a".into(),
                    name: "Profile A".into(),
                    workspace_ids: vec!["ws-1".into(), "ws-2".into()],
                },
                crate::state::WorkspaceProfile {
                    id: "prof-b".into(),
                    name: "Profile B".into(),
                    workspace_ids: vec!["ws-1".into()],
                },
            ];
            s.active_profile_id = Some("prof-b".into());
            s.active_workspace_id = Some("ws-1".into());
        });

        // Remove ws-1 from prof-b
        let mut still_referenced = false;
        mgr.patch_state(|s| {
            let id = "ws-1".to_string();
            if let Some(prof_id) = s.active_profile_id.clone() {
                if let Some(prof) = s.profiles.iter_mut().find(|p| p.id == prof_id) {
                    prof.workspace_ids.retain(|w_id| w_id != &id);
                }
            }

            still_referenced = s
                .profiles
                .iter()
                .any(|p| p.workspace_ids.iter().any(|w_id| w_id == &id));
            if !still_referenced {
                s.workspaces.retain(|w| w.id != id);
            }
            if s.active_workspace_id.as_deref() == Some(id.as_str()) {
                let cur_active = s
                    .active_profile_id
                    .as_ref()
                    .and_then(|prof_id| s.profiles.iter().find(|p| &p.id == prof_id));
                s.active_workspace_id = cur_active.and_then(|p| p.workspace_ids.first().cloned());
            }
        });

        assert!(still_referenced);
        let st = mgr.get_state();
        // prof-b no longer has ws-1
        let prof_b = st.profiles.iter().find(|p| p.id == "prof-b").unwrap();
        assert!(prof_b.workspace_ids.is_empty());
        // prof-a STILL has ws-1 and ws-2!
        let prof_a = st.profiles.iter().find(|p| p.id == "prof-a").unwrap();
        assert_eq!(
            prof_a.workspace_ids,
            vec!["ws-1".to_string(), "ws-2".to_string()]
        );
        // workspaces still contains ws-1 because prof-a references it
        assert!(st.workspaces.iter().any(|w| w.id == "ws-1"));
        assert_eq!(st.active_workspace_id, None);

        // Now remove ws-1 from prof-a as well
        mgr.patch_state(|s| {
            s.active_profile_id = Some("prof-a".into());
            s.active_workspace_id = Some("ws-1".into());
        });

        mgr.patch_state(|s| {
            let id = "ws-1".to_string();
            if let Some(prof_id) = s.active_profile_id.clone() {
                if let Some(prof) = s.profiles.iter_mut().find(|p| p.id == prof_id) {
                    prof.workspace_ids.retain(|w_id| w_id != &id);
                }
            }

            still_referenced = s
                .profiles
                .iter()
                .any(|p| p.workspace_ids.iter().any(|w_id| w_id == &id));
            if !still_referenced {
                s.workspaces.retain(|w| w.id != id);
            }
            if s.active_workspace_id.as_deref() == Some(id.as_str()) {
                let cur_active = s
                    .active_profile_id
                    .as_ref()
                    .and_then(|prof_id| s.profiles.iter().find(|p| &p.id == prof_id));
                s.active_workspace_id = cur_active.and_then(|p| p.workspace_ids.first().cloned());
            }
        });

        assert!(!still_referenced);
        let st2 = mgr.get_state();
        // ws-1 completely gone from workspaces because no profile references it
        assert!(!st2.workspaces.iter().any(|w| w.id == "ws-1"));
        assert_eq!(st2.active_workspace_id.as_deref(), Some("ws-2"));

        std::fs::remove_dir_all(dir).ok();
    }
}
