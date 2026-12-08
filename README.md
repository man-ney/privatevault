# PrivateVault (0.2.0)

PrivateVault is a local-only encrypted photo/video library. The UI is Vue 3 in Chrome/Edge; a local Node.js server handles file access and cryptography. It does not use Electron.

## How it works

1. **Choose a folder** (the home screen), by typing an absolute path or using the built-in folder browser (it can also create folders). Without logging in, the app shows only unencrypted images/videos; encrypted files are not even opened, and import/encryption is disabled.
2. **Log in (optional)** with the **Đăng nhập** button in the top bar, using a **username + password** (password at least 12 characters). Together they open the encrypted files made with that account and enable encryption. Usernames are case-insensitive and trimmed; they are never stored in the files. The current folder is rescanned in place. **Đăng xuất** wipes the password and keys from memory and keeps showing the same folder view-only.
3. The library shows, in one video-site style grid, every ordinary image/video in the folder and its subfolders **plus** every `.pvf` file that opens with your password. Encrypted files made with a different password are silently hidden (the app does not even report how many there are), so one folder can hold separate libraries per password. Encrypted items carry a lock badge; a plain file that already has an encrypted copy is shown only once. Thumbnails and video previews are generated in the browser and kept only in memory.
4. **Import** photos/videos: each one becomes its own encrypted `<random-id>.pmhf` file in the folder's vault subfolder (see below). The original file is not modified or deleted.
5. **Encrypt all**: when the chosen folder (or any subfolder) contains unencrypted images/videos, a card offers to encrypt all of them into the vault subfolder as a background job with progress and cancel. An optional checkbox deletes each original, but only after the new `.pmhf` has been decrypted again and its SHA-256 matches the original, and the original has not changed in the meantime. Files that were already encrypted (same name, size and modified time) are skipped on later runs.

6. **Export** (logged in): the ⋮ menu of an encrypted item, the watch page, or selection mode decrypts files back to ordinary files, with their original name and modified time, into the subfolder they were encrypted from. It runs as a background job. Existing files are never overwritten (a clash gets " (1)"), and an identical file that is already there is skipped. An optional checkbox deletes each `.pvf` only after the exported file has been read back and its SHA-256 matches.
7. **Rename** (⋮ menu of a card or the watch page → "Đổi tên"): only the part before the extension can be changed. For an encrypted item, the name inside its encrypted metadata is changed (the `.pmhf` file keeps its random name; export then uses the new name); its likes and playlists stay attached because its key comes from the original file. For an unencrypted item, the file itself is renamed in its folder (never overwriting another file; needs no login), and this user's likes, views and playlist entries (plus the guest data's) move to the new name.
8. **Folders** (logged in): the sidebar tree lists every subfolder of the library, empty ones included. The + button next to "Thư mục" creates a folder at the top level; hovering a folder shows buttons to create a subfolder, rename it, or delete it. Renaming changes the folder on disk and the album stored in each encrypted file that came from it (and from its subfolders), so export puts them in the renamed folder. A folder can only be deleted when it holds nothing at all: no media, encrypted or not, and no other file, even hidden; only empty folders are ever removed. Names used by the vault folder are refused.
9. **Move** (logged in; ⋮ menu → "Di chuyển đến thư mục…", or "Di chuyển" in selection mode): moves files to another folder of the library. Plain files are moved on disk; encrypted files stay in the vault and get the new folder as their album. Name clashes in the destination (any file there, or an encrypted file already shown there; case-insensitive) are checked for every file before anything moves; the dialog then offers to add a suffix (`x (1).jpg`) or to type new names. Likes, views and playlists follow a plain file whose name changed.
10. **Mini player**: leaving the watch page (Esc, the close/back button, the sidebar…) while a video or audio file is playing keeps it playing in a small window in the bottom-right corner of the home page, like YouTube. It is the same player, so playback does not restart. The window has prev/play/next and the progress bar; its title or the expand button reopens the watch page, × closes it. Opening another file replaces it; at the end, auto-next continues inside the mini player. Keyboard shortcuts stay with the home page while it is shown.
11. **Likes, views and playlists**: everyone, logged in or not, can like items, has a view count/history, and can make playlists. The chips above the grid filter by them (Đã thích, Xem gần đây, Chưa xem, Xem nhiều, one chip per playlist). The data is kept per user in `%APPDATA%\PrivateVault\userdata\<opaque>.pvu` (override with `PVAULT_DATA_DIR`), encrypted with AES-256-GCM. The key comes from scrypt over the username + password, and the file name comes from that key, so the folder reveals neither usernames nor whose file is whose. Items are identified by the original name + size + modified time, so likes and playlists survive encrypting and exporting a file. Without logging in, the same features use one shared, **unencrypted** `guest.json` in the same folder. It only ever refers to unencrypted media, and logged-in activity never goes into it.

When a folder is opened, encrypted files are read from both the folder itself and its vault subfolder. Folders created with 0.2.0 (`.pvf` directly in the folder, no subfolder) keep receiving new files directly until a vault folder name is set.

**Vault folder name and `.pmhf` extension.** New encrypted files are named `<random-id>.pmhf` (earlier versions used `.pvf`; both are read). The vault subfolder is called `hfdata` (`PrivateVault` before; such folders are still recognised and renamed to `hfdata` when a logged-in user who has not chosen a name opens the library) until the user picks an inconspicuous name in the account menu ("Thư mục kho"). The name is stored in the user's encrypted data, so it is not readable in plain text on disk, and it is the same for every library:
- The open library's vault is renamed right away. Other libraries are migrated the next time a logged-in user opens them: the folder is renamed and any `.pvf` files in it (other users' too) are renamed to `.pmhf`. Guests never rename anything.
- The vault subfolder is recognised by its files' header (`PVFILE01`), not by its name, so renaming it by hand in Explorer loses nothing: the app finds it and renames it back to the chosen name.
- A name that is already used in the library is refused: any file or folder at the top level, or a folder anywhere below it (case-insensitive). Reserved Windows names (`CON`, `NUL`…), `$…` names and names ending in a dot or space are rejected too. If the chosen name is taken in a library opened later, that vault keeps its current name and the app says so.
- A folder that is open in Explorer, or a video that is playing, can block the rename; the app then asks to stop it and retry.

Notes:
- The first import into a folder with no encrypted files asks you to retype the password, so a typo does not lock new files behind an unknown password.
- If a folder has `.pvf` files but none open with your password, import is blocked and a warning is shown.
- `.pvf` files are self-contained: they can be copied, renamed or moved to another folder and still open with the same password.
- Deleting a file in the app deletes its `.pvf` from disk (normal OS delete, not secure erase).

## File format (.pvf v2)

An 80-byte plaintext header: magic `PVFILE01`, version, scrypt N/r/p, 16-byte random salt, 16-byte random file ID, chunk size, metadata length and offset.

Content is split into 4 MiB chunks, each stored as `nonce(12) || ciphertext || GCM-tag(16)` with AES-256-GCM; chunk AAD binds the file ID and chunk index. The metadata (original name, MIME type, size, date) is an encrypted JSON record at the end of the file whose AAD is the full header, so the header cannot be altered without detection. The key is derived with scrypt (N=2^17, r=8, p=1) from `"PVF-USER-v2" || u32le(len(username)) || username || password` and the file's random 16-byte salt, so the username acts as a second, per-user salt: two users with the same password get different keys. Version 1 files (key from the password alone, made before usernames existed) are still opened with the matching password; new files are always v2. New imports reuse the salt of existing files in the folder so opening a folder needs only one key derivation.

Files are written to `<id>.pvf.part`, fsynced, then renamed, so an interrupted import never leaves a half-written `.pvf`.

Renaming an encrypted file rewrites only the metadata record and the header (meta length, plus a rewrite counter in reserved bytes 72-75). The old header and record are first saved with a SHA-256 checksum to `<file>.pvmeta` and fsynced; the new record is fsynced before the new header is written. When a folder is opened, any leftover `.pvmeta` is resolved without a key: if the header on disk is still the old one, the old record is put back; otherwise the journal is removed.

## Requirements

- Windows 10/11
- Node.js 22 LTS or newer
- npm

## Run from source (development)

```powershell
npm install
npm run dev
```

Open `http://127.0.0.1:5173`. The frontend proxies API requests to the local backend at `127.0.0.1:43127`.

## Build Windows EXE

```powershell
npm install
npm run build:win
```

The build script creates `release/PrivateVault.exe` using `@yao-pkg/pkg` and bundles the production `dist` assets. The EXE starts the Node server and opens the default browser at `http://127.0.0.1:43127`.

For an initial release, test the EXE on a clean Windows machine. Antivirus products may flag unsigned self-contained executables; code signing is recommended before distribution.

## Xem từ xa (Tailscale)

Xem thư viện từ điện thoại/laptop của chính bạn qua HTTPS mà không mở cổng nào ra Internet. Server vẫn chỉ nghe trên `127.0.0.1`; [Tailscale Serve](https://tailscale.com/kb/1312/serve) nhận kết nối HTTPS từ các thiết bị trong tailnet của bạn rồi chuyển về server.

1. Cài Tailscale trên PC và trên điện thoại, đăng nhập **cùng một tài khoản**. Trong trang quản trị Tailscale, bật **MagicDNS** và **HTTPS Certificates** (DNS → HTTPS Certificates).
2. Trên PC chạy `START-REMOTE.bat` (hoặc `PrivateVault.exe --remote`, hoặc `npm run start:remote`). Launcher tự chạy `tailscale serve --bg 43127` và in ra địa chỉ dạng `https://<tên-máy>.<tailnet>.ts.net`.
3. Mở địa chỉ đó trên điện thoại và đăng nhập như bình thường.

Tắt truy cập từ xa: `tailscale serve reset`.

Tuỳ chọn (biến môi trường):
- `PVAULT_REMOTE_HOSTS=a.tail1234.ts.net,...`: khai báo host thủ công (không cần `--remote` tự dò).
- `PVAULT_REMOTE_USERS=ban@example.com`: chỉ nhận request từ xa của các tài khoản tailnet này (dựa vào header `Tailscale-User-Login`). Hữu ích nếu bạn share máy cho người khác trong tailnet.

Lưu ý:
- Mỗi thiết bị (mỗi trình duyệt) có **phiên đăng nhập riêng**: đăng nhập trên PC không mở khoá điện thoại và ngược lại; đăng xuất, tự khoá và thư mục đang mở cũng chỉ áp dụng cho thiết bị đó. Lượt thích, lịch sử xem, playlist và thiết lập của cùng một người dùng vẫn chung giữa các thiết bị.
- Mỗi lúc chỉ chạy một tác vụ mã hoá/xuất hàng loạt trên cả máy; trong lúc đó, mọi thiết bị đều không đổi tên/di chuyển được file và thư mục. File mà thiết bị khác vừa thêm, đổi tên hay di chuyển chỉ hiện ra sau khi **quét lại** thư mục.
- Ô chọn thư mục nhận đường dẫn trên **PC** (vd. `E:\...`), kể cả khi thao tác từ điện thoại.
- Safari/iPhone không phát `.mkv`; một số `.mov`/HEVC chỉ phát trên một số thiết bị.
- Tốc độ phụ thuộc upload của mạng nhà. Tailscale thường nối P2P trực tiếp; nếu phải đi qua relay (DERP) sẽ chậm hơn.

## Important limitations of this MVP

This is a development prototype, not yet an audited security product.

- The MVP has no recovery key, password reset, or multi-user support. Losing the password means losing access.
- Auto logout: the server logs out after the idle time chosen in the account menu (default 15 minutes; 5 min to 2 h, or never). It also logs out about 3 minutes after the last open PrivateVault page stops sending its 30-second heartbeat, i.e. all tabs were closed. Each device (browser) has its own session, so these rules apply per device; a device unused for 12 hours is forgotten. Real requests, user input and a playing video count as activity, and a running encrypt/export job is never interrupted. After an automatic logout the same folder stays open view-only.
- While logged in, the server keeps the password in memory (so it can open files encrypted with different salts); locking wipes that buffer, but JavaScript string copies may linger until garbage collection.
- File names and contents are hidden, but the number of files and their approximate sizes are visible to anyone who can see the folder.
- The browser can retain decoded pixels, media buffers, or OS-level display artifacts while unlocked. Locking cannot guarantee forensic erasure of all RAM or GPU caches.
- The server binds only to IPv4 loopback. API requests require an allowed Origin/Host plus a random per-device token, which is only accepted together with that device's HttpOnly, SameSite=Strict cookie. Keep the app updated and do not expose the port through a proxy or firewall rule other than Tailscale Serve to your own tailnet (see "Xem từ xa").
- The launcher currently uses the fixed port `43127`; if that port is already occupied, startup fails. A later iteration should choose an available loopback port and pass it to the UI securely.
- The EXE build has not been executed on Windows in this environment. Build it on Windows and test before trusting important data.
- Always keep a separate backup of the original photos/videos until the format and recovery workflow have been thoroughly tested.

## Development notes

The cryptographic primitives come from Node.js `crypto`; no custom cipher is implemented. The format, key handling, chunking, and streaming code are custom and should receive independent review before storing irreplaceable data.
