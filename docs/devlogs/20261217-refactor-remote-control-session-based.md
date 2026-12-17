# Refactor Remote Control: session-based, UI-independent

**Branch:** `refactor/remote-control-session-based`
**Tanggal:** 2026-12-17
**Command:** `prompt`
**Tiket:** —

---

## Ringkasan

Mengubah Remote Control dari "cermin UI desktop" menjadi remote access berbasis **terminal session**: ponsel punya UI state sendiri (selalu single-pane + session picker), tidak lagi mengikuti split/panel desktop. Terminal identity dipisah dari posisi panel (pane id), grid pty di-hold saat ponsel menonton dan dipulihkan saat lepas, serta link app↔daemon kini di-watchdog agar mati link tidak lagi membekukan semua terminal secara diam-diam.

## Konteks

- **Requirement:** Remote Control mengakses terminal session secara independen dari layout desktop; ponsel single-terminal dengan pill selector; perubahan split/panel desktop tidak memengaruhi ponsel; berpindah session tidak membuat/reset session; bukan screen sharing.
- **Acceptance Criteria:** desktop dan mobile berbagi akses ke session, bukan layout; selector di mobile tidak mengubah desktop; I/O mengalir ke session yang benar; tidak ada regresi split-screen desktop.

## Perubahan

| File | Status | Keterangan |
|------|--------|-----------|
| `resources/remote-page.html` | UPDATE | Remote page ditulis ulang: session list + single-pane view, pill selector per session, UI state milik klien (desktop layout tidak dikirim/direplikasi), grid assertion saat watch, control bar (input, Esc/Ctrl+C/Enter/Tab/panah, Jump to latest) |
| `src-tauri/src/remote.rs` | UPDATE | Protokol ws berbasis pane id (`watch`/`unwatch`/`resize`), pairing + token tetap, grid hold/restore saat viewer masuk/keluar, validasi grid target, push daftar session. Tambahan: mode **named Cloudflare tunnel** (`tunnel run --token` + hostname stabil) di samping quick tunnel, `tunnel_args`/`named_exit_error` pure + test, orphan reaper mengenali named tunnel via token. Lalu: event `remote:watching` (set lengkap pane id yang ditonton ponsel, emit saat watch/unwatch/socket close/stop) untuk blur pane desktop; `restore_on_startup` kini memaksa remote OFF tiap launch; `connect_remote(named)` + `connect_mode` override agar pilihan Quick/Named panel tidak menghapus konfigurasi tersimpan |
| `src-tauri/src/state.rs` | UPDATE | `RemotePrefs` += `tunnelToken`/`tunnelHost` (persist camelCase); token tunnel tidak pernah dikirim balik ke renderer |
| `src-tauri/src/commands.rs` | UPDATE | Command `remote_set_tunnel` (token, host) |
| `src/src/views/remote.ts` | UPDATE | Panel ditulis ulang sebagai state machine: Off (hint, remote mati tiap launch) → On-belum-connect (pill tunnel Quick/Named, default ikut konfigurasi tersimpan; field named + Save per-field, null = pertahankan; "Remove saved config") → Connect eksplisit (`remoteConnect`, satu tombol) → Connecting (Retry bila error) → Connected (QR, URL, Copy, Stop). Stop/Disconnect = `remoteSetEnabled(false)` |
| `src-tauri/src/pty.rs` | UPDATE | `Link` struct: seluruh state koneksi daemon (transport, writer, term map, broadcast channel) dipindah ke struct clonable agar bisa dihidupkan ulang dari thread lain; `spawn_watchdog` reconnect otomatis 3 d; log alasan retire transport |
| `src-tauri/src/pty_host.rs` | UPDATE | Penyesuaian kecil protokol daemon (grid echo/attach) |
| `src-tauri/src/commands.rs` | UPDATE | Command terminal mengoperasikan pane id (bukan posisi panel) |
| `src-tauri/src/terminal.rs` | UPDATE | Snapshot mengikutkan `altScreen`/`mouse` untuk render yang benar di remote |
| `src-tauri/src/detect/screen.rs` | UPDATE | Snapshot cache: field alt-screen/mouse |
| `src-tauri/src/lib.rs` | UPDATE | Wiring `PtyManager` (Link) |
| `src/src/views/terminal.ts` | UPDATE | Desktop: grid event dari daemon (rows/cols + `held`) dipakai apa adanya; renderer menghormati hold remote. Lalu: `setRemoteHeldPanes` + overlay "Controlled from your phone" pada pane yang sedang ditonton ponsel (hanya pane itu yang blur & terkunci; pane lain tetap normal) |
| `src/styles/20-components.css` | UPDATE | `.pane.remote-held > .terminal-host` blur + `.pane-remote-overlay/.pane-remote-card` (blur konten, kartu penjelasan tetap tajam) |
| `src/src/main.ts` | UPDATE | Wiring `api.onRemoteWatching(setRemoteHeldPanes)` |
| `src/preload/bentomux.ts`, `src/shared/types.ts` | UPDATE | Tipe event grid; `onRemoteWatching`, `remoteConnect(named)` |
| `src-tauri/src/commands.rs` | UPDATE | Command `remote_connect(named)` (di samping `remote_set_tunnel`); `lib.rs` registrasi |
| `scripts/check-remote-page.mjs` | UPDATE | Harness statis remote-page: satu session per switch, back-then-list switching, grid assertion, scroll behavior, typing |

## Detail Teknis

- **Arsitektur:** session identity = pane id (`t-…`) yang dimiliki daemon pty, bukan node split-tree. Remote client meminta `watch <paneId>`; server mengalirkan output pane itu saja. UI mobile sepenuhnya milik remote-page (tidak ada sinkronisasi split-tree/UI state desktop).
- **Grid hold:** saat ponsel menonton sebuah pane, grid pty di-assert ke viewport ponsel (cols×rows dari klien, bukan hasil mirror); saat watch lepas (unwatch/tutup ws), grid desktop terakhir dipulihkan. Sebelumnya baris/kolom tertukar (regresi orientasi) — diperbaiki dan diuji.
- **Watchdog:** kematian transport dulu diam-diam (`retire_transport`) tanpa reconnect → semua write/resize/replay gagal senyap ("PTY host not connected") dan seluruh terminal desktop ikun beku. Sekarang retire mencatat alasannya dan `spawn_watchdog` menjalankan ulang handshake saat slot writer kosong.
- **DB Changes:** Tidak ada
- **API Changes:** ws message baru (`watch`/`unwatch`/`resize`), event grid `pty:grid` kini membawa `held`
- **Dependencies:** Tidak ada

## Testing

- **Test Results:** `npm run typecheck` PASS; `npm run test:ts` PASS; `npm run check:remote-page` PASS; `cargo fmt --check` PASS; `cargo clippy --all-targets -- -D warnings` PASS (0 warning); `npm run test:backend` **349/349 PASS** (termasuk test reconnect transport, held-grid, alt-screen arrow keys, `tunnel_args_come_in_two_shapes`, `a_named_tunnel_orphan_is_reclaimed_by_its_token`, `named_tunnel_exit_error_reflects_registration`, `merge_tunnel_field_none_keeps_empty_clears_otherwise_replaces`, dan `boot_forces_remote_off_and_keeps_pairing_config`)
- **Scope:** test backend pty/remote + harness remote-page (semuanya file yang berubah + modul tergantung); full suite dijalankan karena perubahan menyentuh pty core
- **Edge Cases:** daemon restart saat ponsel menonton (grid-gone), kill pane yang ditonton, release grid saat ws tutup mendadak, guard transposed restore, token dummy pada named tunnel (cloudflared keluar dengan "Provided Tunnel token is not valid." — generic error muncul, bukan "Starting..." selamanya). **Bug save per-field (dilaporkan user):** menyimpan hostname saja dulu menghapus token tersimpan — kontrak baru `set_remote_tunnel`: `None` = pertahankan nilai lama, string kosong = hapus (hanya tombol "Use quick tunnel" yang menghapus keduanya); regresi ditutup test `merge_tunnel_field_none_keeps_empty_clears_otherwise_replaces`
- **Manual Test (live, terverifikasi):** grid desk `40 100` → ponsel watch → `stty` = `18 167` (orientasi benar, grid ponsel masuk ke pty) → tutup browser → `stty` kembali `40 100`; ketik `echo REMOTELIVE-$((21*2))` dari ponsel → output `REMOTELIVE-42` tampil di ponsel. Smoke test named tunnel dengan token dummy: spawn path valid, error tersaji di panel.
- **Belum terverifikasi live:** named tunnel dengan token Cloudflare sungguhan (butuh akun + domain CF milik user) — jalur spawn/args/error sudah diuji unit + smoke; pindai QR dengan hostname stabil setelah user mengisi token.
- **Manual Test blur + panel (boot):** setelah app direstart, state `enabled` di disk dipaksa `false`, tidak ada listener :8765 dan tidak ada cloudflared spawn — remote benar-benar off sampai Connect ditekan.

## Deployment

- **Migration:** Tidak ada
- **Environment Variables:** Tidak ada
- **Config Changes:** Tidak ada

## Catatan

- Pane id sengaja tidak pernah di-reuse oleh daemon; selector ponsel menyimpan pane id, bukan indeks — pane hilang ditangani sebagai `gone` tanpa membuat session baru.
- Watchdog sengaja tidak punya test unit (loop 4 baris; bagian penyusunnya sudah tercakup test reconnect) — perilakunya diverifikasi live.
- Perubahan masih uncommitted pada saat devlog ini ditulis; commit beserta kode.

## Fix: blur pane tidak muncul saat ponsel menonton (2026-12-18)

- **Root cause:** `terminalPage()` (`src/src/views/terminal.ts`) merender layout single-terminal sebagai `.terminal-page > .mux-body > .terminal-host[data-tab-id]` **tanpa** wrapper `.pane[data-pane]`. Wrapper `.pane` hanya dibuat `mountAxis()` untuk layout split. `setRemoteHeldPanes` memilih `.pane[data-pane]`, jadi di layout single (kasus paling umum) tidak ada elemen yang cocok — blur/overlay tidak pernah dipasang. Event `remote:watching` sendiri sudah benar sampai ke webview (terbukti lewat dump DOM: `ids=["t-mxr8r7u70002"]`, `dom=` kosong).
- **Fix:** `setRemoteHeldPanes` menangani dua bentuk DOM: `.pane[data-pane]` (split, host di dalam pane) dan `.terminal-host[data-tab-id]` tanpa `.pane` ancestor (single; class `remote-held` di host, overlay `.pane-remote-overlay` di `.mux-body` agar tidak ikut ter-blur). `terminalPage` single branch dan `mountAxis` me-reapply state held saat mount ulang (pindah tab/split). CSS: tambah `.terminal-host.remote-held` di samping `.pane.remote-held > .terminal-host` (`src/styles/20-components.css`).
- **Verifikasi live:** watch `t-mxr8r7u70002` dari ws test → dump: `ids=["t-mxr8r7u70002"] held=host:t-mxr8r7u70002 overlays=1`; unwatch → `ids=[] held= overlays=0`.
- **Gates:** typecheck PASS, test:ts 24/24 PASS, check:remote-page PASS, cargo fmt PASS, clippy PASS (Rust tidak berubah; suite backend 349/349 hijau di run sebelumnya).

### Follow-up: blur tetap ada tapi overlay hilang setelah pindah tab (01:05)

- **Root cause:** `applyRemoteHeld` punya early-return bila class `remote-held` sudah terpasang di target. Saat tab diparkir, host tetap membawa class, tetapi `.mux-body` lama (tempat overlay) dibuang; kembali ke tab membuat `.mux-body` baru tanpa overlay dan early-return melewatkan pembuatan ulang.
- **Fix:** early-return dihapus; class di-toggle idempoten dan overlay dicek/dibuat per container aktif.
- **Verifikasi live (probe DOM sementara, sudah dihapus):** `after-apply overlays=1 held=1`, setelah pindah tab lalu kembali `after-return overlays=1 held=1`.
- **Gates:** typecheck PASS, test.ts 24/24 PASS, check-remote-page PASS (Rust tidak berubah).
