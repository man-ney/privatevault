# PrivateVault (0.2.0)

PrivateVault is an **encrypted photo / video / audio library that runs entirely on your own computer**. The UI is a YouTube-style Vue 3 web app opened in Chrome/Edge; a local Node.js server handles file access and cryptography. It does not use Electron and never sends data to the Internet.

- Original files are encrypted with AES-256-GCM into `<random-id>.pmhf` files inside a **vault folder** (`hfdata` by default).
- Each user (username + password) sees only their own files. One folder can hold several users' vaults without anyone learning what the others have.
- Watch on the computer itself, or from your own phone through Tailscale (HTTPS, no port opened to the Internet).

> ⚠️ This is a prototype that has not had an independent security audit. **Keep a backup of your original files** until you have tested it thoroughly. A forgotten password means lost data; there is no recovery.

The UI is in Vietnamese. Labels are quoted below as they appear in the app, with an English translation.

---

## Contents

1. [Requirements](#requirements)
2. [Running the app](#running-the-app)
3. [Building the Windows EXE](#building-the-windows-exe)
4. [Remote access over Tailscale](#remote-access-over-tailscale)
5. [User guide](#user-guide)
6. [Feature list](#feature-list)
7. [Vault folders and how encrypted files are found](#vault-folders-and-how-encrypted-files-are-found)
8. [User data](#user-data)
9. [Environment variables](#environment-variables)
10. [File format](#file-format)
11. [Security and limitations](#security-and-limitations)
12. [Source layout](#source-layout)

---

## Requirements

- Windows 10/11
- [Node.js](https://nodejs.org) 22 LTS or newer (with npm). Only needed to run from source or to build; people who just use `PrivateVault.exe` do not need it.
- A recent Chrome or Edge
- (Optional) [Tailscale](https://tailscale.com) to watch from your phone

## Running the app

### Option 1: run the EXE (end users)

Double-click `release\PrivateVault.exe`. A console window opens (that is the server, **do not close it** while using the app) and the default browser opens `http://127.0.0.1:43127`.

To quit, close the console window (or press Ctrl+C in it).

### Option 2: from source, development mode

```powershell
npm install
npm run dev
```

Or double-click `START-DEV.bat` (runs `npm install` the first time).

This runs, side by side:
- the Vite dev server at `http://127.0.0.1:5173` (hot reload). **Open this address.**
- the API server at `127.0.0.1:43127` (`node server/index.cjs --dev`). Vite proxies `/api` requests to it.

### Option 3: from source, production build (no EXE)

```powershell
npm install
npm run build      # builds the UI into dist/
npm start          # runs the server only, serving dist/ at http://127.0.0.1:43127
```

Or `node launcher.cjs`: same as `npm start`, but it waits until the server is ready and then opens the browser. This is what the EXE bundles.

### npm scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite (5173) + server in dev mode |
| `npm run build` | Builds the UI into `dist/` |
| `npm start` | Runs the server, serving `dist/` on port 43127 |
| `npm run start:remote` | Launcher + remote access through Tailscale |
| `npm run build:win` | Builds the UI, then packages `release/PrivateVault.exe` |

## Building the Windows EXE

```powershell
npm install
npm run build:win
```

Or double-click `BUILD-WINDOWS.bat`.

The result is `release\PrivateVault.exe`, a self-contained executable (Node 22 x64 + server + the UI from `dist/`) packaged with [`@yao-pkg/pkg`](https://github.com/yao-pkg/pkg). Copy it to another machine and run it; Node does not need to be installed there.

Command-line options:
- `PrivateVault.exe`: start and open the browser.
- `PrivateVault.exe --remote`: the same, and also turn on Tailscale Serve (see below).

Before distributing:
- Test the EXE on a clean Windows machine before trusting important data to it.
- Antivirus products may flag unsigned self-contained executables. Code signing is recommended.
- Port `43127` is fixed. If it is already taken (for example by another running copy), startup fails.

## Remote access over Tailscale

Watch your library from **your own** phone or laptop over HTTPS without opening any port to the Internet. The server still listens only on `127.0.0.1`; [Tailscale Serve](https://tailscale.com/kb/1312/serve) accepts HTTPS connections from devices in your tailnet and forwards them to the server.

1. Install Tailscale on the PC and on the phone, and sign in with the **same account** on both. In the Tailscale admin console, enable **MagicDNS** and **HTTPS Certificates** (DNS → HTTPS Certificates).
2. On the PC, run `START-REMOTE.bat` (it uses `release\PrivateVault.exe --remote` if it has been built; otherwise it builds the UI and runs `node launcher.cjs --remote`), or `npm run start:remote`. The launcher runs `tailscale serve --bg 43127` and prints an address like `https://<machine>.<tailnet>.ts.net`.
3. Open that address on the phone and log in as usual. You can "Add to Home Screen" to use it like an app (a manifest and icons are included).

To turn remote access off: `tailscale serve reset`.

Notes:
- Each device (each browser) has its **own session**: logging in on the PC does not unlock the phone and vice versa; logout, auto-lock and the open folder also apply to that device only. Likes, history, playlists and settings of the same user are still shared across devices.
- The folder field takes a path on the **PC** (e.g. `E:\...`), even when used from the phone.
- Only one bulk encrypt/export job runs at a time on the whole computer; while it runs, no device can rename or move files and folders. Files that another device has just added, renamed or moved show up only after a **rescan**.
- Safari/iPhone does not play `.mkv`; some `.mov`/HEVC files play only on some devices.
- Speed depends on your home connection's upload speed. Tailscale usually connects peer-to-peer; going through a relay (DERP) is slower.

---

## User guide

### 1. Choose a library folder

On the start screen, type an absolute path (e.g. `D:\Photos`) or click **Duyệt…** (Browse…) to pick one with the built-in folder browser (it can also create folders), then **Chọn thư mục này** (Choose this folder).

The app scans this folder **and all its subfolders** for:
- ordinary (unencrypted) images, videos and audio at any depth;
- encrypted `.pmhf` files in this folder's vault **and in every vault folder deeper down** (e.g. choosing `D:\` still shows files from `D:\Photos\Travel\hfdata`), as long as they open with the logged-in account.

To switch folders, click the folder name in the top bar. To rescan, use the ⟳ button.

### 2. Log in (optional)

Click **Đăng nhập** (Log in) in the top-right corner and enter a **username + password** (at least 12 characters).

- **Not logged in (guest)**: only ordinary files are shown; encrypted files are not even opened; encryption, import and folder management are disabled.
- **Logged in**: every file encrypted with this account is shown too, and all encryption features are available.
- Usernames are case-insensitive, trimmed, and **never stored** in the encrypted files.
- There is no "sign up" step: a new username + password pair is simply a new, empty vault. The first time you encrypt into a folder that has none of your files yet, the app asks you to **retype the password**, so a typo does not lock files behind an unknown password.
- Files encrypted by another account are completely hidden (the app does not even say how many there are).
- **Đăng xuất** (Log out, in the account menu) wipes the password and keys from memory and keeps the current folder open, view-only.

### 3. Browsing

- **Sidebar**: filter by *Tất cả / Video / Ảnh / Âm thanh* (All / Video / Images / Audio); the encryption status bar (click the green/grey part to show only encrypted/unencrypted files); the library's **folder tree**.
- **Chips above the grid** (logged in): *Tất cả* (All), *Đã thích* (Liked), *Xem gần đây* (Recently watched), *Chưa xem* (Unwatched), *Xem nhiều* (Most watched), one chip per playlist, and **+ Playlist**.
- **Sort**: newest, oldest, name A–Z, largest, random (with a reshuffle button).
- **Group**: none, by date (Today, Yesterday, Last week… like File Explorer), or by folder. Remembered per browser.
- **Search** by name in the top bar.
- Click a folder name (on a card or in the tree) to open its **folder page**, like a YouTube channel page, with breadcrumbs and subfolders.
- Encrypted files carry a lock badge. An ordinary file that already has an encrypted copy is shown only once.

### 4. Viewing, watching, listening

Click a card to open the watch page:
- **Video/audio**: a custom player with frame previews on the scrubber, playback speed, loop, auto-next, theater mode, fullscreen and picture-in-picture. An "Up next" list sits alongside.
- **Images**: zoom with the mouse wheel or a pinch around the pointer, drag to pan. HEIC/HEIF is supported.
- **Description**: what the file itself records (camera, lens, exposure, date taken, GPS; duration, resolution, codecs, bitrate, artist/album tags…). "Thông tin chi tiết" (Details) expands the full list.
- **Mini player**: leaving the watch page while a video or song is playing (Esc, the back button…) keeps it playing in a small window in the bottom-right corner, without restarting.

Player shortcuts:

| Key | Action |
|---|---|
| `Space` / `K` | Play / pause |
| `J` / `L` | Back / forward 10 s |
| `←` / `→` | Back / forward 5 s (images: previous / next) |
| `↑` / `↓` | Volume up / down |
| `M` | Mute |
| `F` | Fullscreen |
| `T` | Theater mode |
| `I` | Picture-in-picture |
| `Shift+N` / `Shift+P` | Next / previous file |
| `>` / `<` | Faster / slower |
| `.` / `,` | When paused: one frame forward / back |
| `Home` / `End` | Start / end |
| `+` / `-` / `0` | (Images) zoom in / out / reset |
| `Esc` | Leave the watch page |

On a phone: tap to show the controls, double-tap either side to seek 10 s, swipe between images, drag the player down to minimise it.

### 5. Encrypting files

Requires login. Three ways:
- **Thêm file từ máy và mã hóa** (Add files and encrypt, in the account menu): pick files on the device running the browser; they are uploaded and encrypted straight into the vault. The originals are not touched.
- **Mã hóa tất cả file thường** (Encrypt all plain files, in the account menu or the suggestion card on the home page): encrypts every ordinary image/video/audio file in the folder and its subfolders as a background job with progress and cancel.
- **Selection mode**: ⋮ on a card → *Chọn* (Select), hold Shift to select a range, then click **Mã hóa** (Encrypt).

The optional **delete originals** checkbox deletes an original only after the new `.pmhf` has been decrypted again and its SHA-256 matches, and the original has not changed in the meantime. Files that were already encrypted (same name + size + modified time) are skipped on later runs.

### 6. Exporting (decrypting)

⋮ on an encrypted file, the watch page, or selection mode → **Xuất** (Export). Files are decrypted with their original name and modified time into the subfolder they were encrypted from. Nothing is ever overwritten (a clash gets ` (1)`), and an identical file that is already there is skipped. The optional delete checkbox removes a `.pmhf` only after the exported file has been read back and its SHA-256 matches.

### 7. Managing files and folders

- **Rename a file** (⋮ → *Đổi tên*): only the part before the extension can change. Encrypted: the name inside the encrypted metadata changes (the `.pmhf` keeps its random name). Plain: the file is renamed on disk, never overwriting another file; likes, history and playlists follow it.
- **Move** (⋮ → *Di chuyển đến thư mục…*, or *Di chuyển* in selection mode): plain files are moved on disk; encrypted files stay in the vault and only the folder (album) in their metadata changes. Name clashes are checked before anything moves; the app then offers a ` (1)` suffix or lets you type new names.
- **Folders** (sidebar tree, logged in): the **+** next to "Thư mục" (Folders) creates a top-level folder; hovering a folder shows buttons to create a subfolder, rename it or delete it. Renaming changes the folder on disk and the album of the encrypted files that belong to it. Only **completely empty** folders can be deleted (no media and no other file, not even hidden ones).
- **Delete** encrypted files (⋮, or *Xóa* in selection mode): the `.pmhf` is deleted from disk (a normal OS delete, not a secure erase).

### 8. Likes, history, playlists

Available to everyone, guests included: likes (♥), watch history and view counts, playlists (⋮ → *Lưu vào playlist*, Save to playlist). Logged-in users' data is encrypted separately (see [User data](#user-data)). Files are identified by original name + size + modified time, so likes and playlists survive encrypting and exporting a file.

### 9. Account menu

- **Theme**: light / dark.
- **Auto-lock** after 5 minutes to 2 hours of inactivity, or never (default 15 minutes).
- **Thư mục kho** (Vault folder): give the vault folder an inconspicuous name (see below).
- **Add files and encrypt**, **Encrypt all plain files**.
- **Log out**.

---

## Feature list

**Encryption and security**
- AES-256-GCM in 4 MiB chunks; keys derived with scrypt from username + password + a random salt.
- Every encrypted file is self-contained: it can be copied, renamed or moved elsewhere and still opens.
- Several users can share one folder; each sees only their own files.
- Safe writes (`.part` + fsync + rename); renames are journaled to `.pvmeta`, and an interrupted rename is finished or undone on the next scan.
- Thumbnails, previews and decrypted data are kept in memory only, never written to disk.
- Auto logout after inactivity or once every tab is closed; one session per device.

**Library**
- Images: JPEG, PNG, GIF, WebP, AVIF, BMP, HEIC/HEIF.
- Video: MP4, M4V, WebM, OGV, MOV, MKV.
- Audio: MP3, M4A, AAC, WAV, FLAC, OGG/OGA, Opus, WEBA.
- Recursive scan of both ordinary files and vault folders at any depth.
- Filter by type, encryption status and folder; search; sort; group by date or folder.
- Fast thumbnails (the JPEG's embedded EXIF preview, decoding in Web Workers, on-screen cards first).
- The grid loads in pages as you scroll and restores its scroll position on Back.

**Viewing**
- YouTube-style video/audio player with keyboard shortcuts, scrubber previews, auto-next and a mini player.
- Image viewer with zoom/pan; HEIC decoded in hardware (WebCodecs) when available, otherwise with libheif WASM.
- EXIF/XMP and media tags shown; the server reads (and decrypts) only the parts of a file that hold metadata.

**Management**
- Encrypt single files, a selection, or everything (background job, cancellable).
- Export (decrypt) back to the original folder.
- Rename, move and delete files; create, rename and delete folders.
- Likes, history, playlists.

**Devices**
- Phone layout (bottom navigation, bottom-sheet menus, touch gestures).
- Secure remote access through Tailscale Serve.
- Light and dark themes.

---

## Vault folders and how encrypted files are found

New encrypted files go to a **vault folder** directly inside the open folder, named `hfdata` by default, each file named `<random-id>.pmhf`.

**When a folder is opened, encrypted files are read from:**
- `.pmhf`/`.pvf` files directly in that folder (the 0.2.0 layout);
- its vault folder: the subfolder whose files carry the PrivateVault header (`PVFILE01`). It is **recognised by content, not by name**;
- **every vault folder deeper in the tree**. Their files' album is taken relative to the vault's parent folder: for example, with `A` open, a file in `A/B/hfdata` whose album is `C` appears in folder `B/C`. These vault folders are not shown in the folder tree.

New encryptions and imports always go to the vault of the folder that is **open**, never to a nested vault.

**Naming the vault folder** (account menu → *Thư mục kho*): pick an ordinary-looking name. It is stored in the user's encrypted data (not readable on disk) and is the same for every library:
- The open library's vault is renamed right away. Other libraries are migrated the next time they are opened (only the library's own, top-level vault): the folder is renamed, and old `.pvf` files in it (every user's) get the `.pmhf` extension. Guests never rename anything.
- Renaming the vault by hand in Explorer loses nothing: the app still finds it and renames it back to the chosen name.
- A `PrivateVault` folder (the old default name) is still recognised, and renamed to `hfdata` for users who have not chosen a name.
- A name already used in the library is refused (any file or folder at the top level, or a folder anywhere below it, case-insensitive), as are reserved Windows names (`CON`, `NUL`…), names starting with `$`, and names ending in a dot or space.
- A vault folder open in Explorer, or a video playing from it, can block the rename; the app then asks you to stop it and retry.

A 0.2.0-style library (`.pvf` directly in the folder, no subfolder) keeps receiving new files directly until a vault folder name is set.

## User data

- Logged-in users: `%APPDATA%\PrivateVault\userdata\<opaque-name>.pvu`, encrypted with AES-256-GCM under a scrypt key from username + password. The file name is also derived from that key, so the folder reveals neither usernames nor whose file is whose. It holds likes, watch history, playlists and settings (theme, auto-lock time, vault folder name).
- Guests: one shared, **unencrypted** `guest.json` in the same folder. It only ever refers to unencrypted media; logged-in activity never goes into it.
- Change the location with the `PVAULT_DATA_DIR` environment variable.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PVAULT_DATA_DIR` | `%APPDATA%\PrivateVault\userdata` | Where user data is stored |
| `PVAULT_PORT` | `43127` | Server port when running `node server/index.cjs` directly (the launcher/EXE always uses 43127, and the Vite dev proxy targets 43127) |
| `PVAULT_IDLE_MS` | 15 min | Default auto-lock time for a session with no setting of its own |
| `PVAULT_PAGE_TIMEOUT_MS` | 3 min | Log out this long after no tab has sent a heartbeat |
| `PVAULT_WATCHDOG_MS` | 15 s | How often auto-lock is checked |
| `PVAULT_DEVICE_TTL_MS` | 12 h | Forget a device after this long unused |
| `PVAULT_REMOTE_HOSTS` | | Tailscale host names to accept (`a.tail1234.ts.net,...`), without `--remote` auto-detection |
| `PVAULT_REMOTE_USERS` | | Accept remote requests only from these tailnet logins (`Tailscale-User-Login` header) |

Example (PowerShell): `$env:PVAULT_DATA_DIR = 'E:\pvdata'; npm start`

## File format

**Header**: 80 bytes, plaintext: magic `PVFILE01`, version, scrypt N/r/p, 16-byte random salt, 16-byte random file ID, chunk size, metadata length and offset.

**Content** is split into 4 MiB chunks, each stored as `nonce(12) || ciphertext || GCM-tag(16)` with AES-256-GCM; each chunk's AAD binds the file ID and chunk index. **Metadata** (original name, MIME type, size, date, album, source file info) is an encrypted JSON record at the end of the file whose AAD is the full header, so the header cannot be altered without detection.

**Key**: scrypt (N=2^17, r=8, p=1) over `"PVF-USER-v2" || u32le(len(username)) || username || password` with the file's 16-byte salt. The username acts as a second, per-user salt, so two users with the same password get different keys. Version 1 files (key from the password alone) still open; new files are always v2. New files reuse the salt of existing files in the folder, so opening a folder needs only one key derivation.

**Safe writes**: files are written to `<id>.pmhf.part`, fsynced, then renamed, so an interrupted import never leaves a half-written file.

**Rename / album change** rewrites only the metadata record and the header (metadata length, plus a rewrite counter in bytes 72-75). The old header and record are first saved to `<file>.pvmeta` with a SHA-256 checksum and fsynced; the new record is fsynced before the new header is written. When a folder is opened, any leftover `.pvmeta` is resolved without a key: if the header on disk is still the old one, the old record is put back; otherwise the journal is removed.

## Security and limitations

This is a prototype, not an audited security product.

- There is no recovery key or password reset. **Losing the password means losing the data.**
- Auto logout happens after the chosen idle time, and about 3 minutes after the last open PrivateVault page stops sending its heartbeat (all tabs closed). It applies per device. Real interaction and a playing video count as activity; a running encrypt/export job is never interrupted. After an automatic logout the same folder stays open, view-only.
- While logged in, the server keeps the password in memory (so it can open files with different salts). Locking wipes that buffer, but JavaScript string copies may linger until garbage collection.
- File names and contents are hidden, but the number of files and their approximate sizes are visible to anyone who can see the folder.
- The browser may retain decoded pixels, media buffers or OS-level display artifacts. Locking cannot guarantee that RAM or GPU caches are wiped.
- The server binds only to IPv4 loopback. API requests need an allowed Origin/Host plus a random per-device token, which is accepted only together with that device's HttpOnly, SameSite=Strict cookie. Do not expose the port through any proxy or firewall rule other than Tailscale Serve to your own tailnet.
- Port 43127 is fixed; if it is taken, the app cannot start.
- Each time a library is opened, the app walks its whole folder tree; very large folders (more than about 200,000 entries) are refused. Choose a smaller folder in that case.
- Deleting a file is a normal delete, not a secure erase.

The cryptographic primitives come from Node.js `crypto`; no cipher is implemented by hand. The format, key handling, chunking and streaming code are custom and should be reviewed independently before storing irreplaceable data.

## Source layout

```
launcher.cjs          EXE entry point: starts the server, opens the browser, --remote
server/
  index.cjs           Express server: sessions, folder scanning, file/folder API, background jobs
  pvfile.cjs          The .pmhf format: encryption/decryption, ranged streaming, metadata rewrite
  userdata.cjs        Encrypted user data (.pvu) and guest.json
  mediainfo.cjs       EXIF/XMP and media tag reader
  exifthumb.cjs       Embedded JPEG thumbnail extraction
  remote.cjs          Tailscale integration
  vault.cjs           Old vault format (PVAULT01), not used by the server
src/
  App.vue             Main UI (grid, sidebar, dialogs)
  components/         WatchPage, VideoPlayer, MediaCard, FolderTree, AccountMenu, Icon
  thumbs.js, thumb-worker.js   Thumbnail generation in Web Workers
  heic*.js, heif-parse.js      HEIC/HEIF decoding
  phone.js, theme.js, popup.js Phone layout, light/dark theme, menus
docs/                 Feature plans (e.g. streaming from Google Drive)
START-DEV.bat         Run in development mode
START-REMOTE.bat      Run with remote access
BUILD-WINDOWS.bat     Build the EXE
```
