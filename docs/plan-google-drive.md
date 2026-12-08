# Stream file mã hóa `.pmhf` trực tiếp từ Google Drive (Drive API)

## Context
Hiện tại PrivateVault chỉ đọc thư viện trên ổ đĩa local: mọi I/O đều đi qua `fs` (`server/index.cjs`, `server/pvfile.cjs`). Người dùng muốn để file `.pmhf` (đã mã hóa) trên Google Drive rồi xem/stream ngay trong app, không cần tải về trước. App kết nối thẳng tới Google Drive API qua OAuth, không dùng Drive for Desktop. Vì file đã được mã hóa AES-GCM trước khi lên Drive, Google không đọc được nội dung. Server chỉ tải về đúng các chunk 4 MiB cần thiết bằng HTTP Range rồi giải mã trong bộ nhớ.

Điều này khả thi vì định dạng `.pvf v2` vốn hỗ trợ truy cập ngẫu nhiên: header 80 byte ở đầu, metadata ở `metaOffset`, chunk thứ i nằm ở `HEADER_SIZE + i*(chunkSize+28)`. Drive API `files.get?alt=media` lại hỗ trợ header `Range`.

**Phạm vi giai đoạn 1: chỉ đọc.** Gồm duyệt thư mục Drive, liệt kê, xem ảnh, stream video/audio, thumbnail, like/xem/playlist. Không làm import, encrypt-all, đổi tên, di chuyển, xóa hay export trên Drive. Muốn đưa file lên thì upload thư mục `hfdata` bằng giao diện web của Drive.

## Thiết kế

### 1. Tách lớp đọc file: `pvfile.cjs`
- Thêm interface "reader": `{ size, read(buf, offset, length, position) → {bytesRead}, close() }`.
- `readInfo(src)` và `streamRange(src, …)` nhận **hoặc** đường dẫn local (giữ hành vi cũ bằng `fsp.open`) **hoặc** một reader object. Chỉ cần đổi `fsp.open(filePath)` thành helper `openReader(src)`, phần còn lại giữ nguyên.
- `hasMagic`, `rewriteMeta` và `recoverMeta` vẫn chỉ dùng cho local.

### 2. Module mới `server/gdrive.cjs` (không thêm dependency, dùng `fetch` của Node 22)
- **OAuth cho Desktop app, PKCE, loopback**: tạo URL consent với scope `https://www.googleapis.com/auth/drive.readonly`. Redirect về `http://127.0.0.1:<port>/api/gdrive/callback` trên chính server hiện tại. Đổi code lấy `refresh_token`, access token được tự refresh khi hết hạn.
- Client ID/secret lấy từ env `PVAULT_GDRIVE_CLIENT_ID` / `PVAULT_GDRIVE_CLIENT_SECRET` (người dùng tự tạo project trên Google Cloud, loại "Desktop app", và thêm mình làm test user).
- `listFolder(id)`: gọi `files.list` với `q='<id>' in parents and trashed=false`, lấy cả thư mục con lẫn file, có phân trang.
- `findPmhf(rootId)`: liệt kê đệ quy các file `.pmhf`/`.pvf` trong thư mục đã chọn và thư mục con (bao gồm `hfdata`).
- `driveReader(fileId, size)`: `read()` gọi `GET files/{id}?alt=media` kèm `Range: bytes=pos-(pos+len-1)`. Có một **LRU cache chunk trong RAM** (khoảng 64 MB, không ghi ra đĩa, theo đúng mong muốn trước đây của bạn) và **prefetch chunk kế tiếp** để video không bị khựng. Gặp lỗi 429/5xx thì retry với backoff.

### 3. Token lưu ở đâu
- `refresh_token` nằm trong userdata `.pvu` đã mã hóa của user (`server/userdata.cjs`, thêm `settings.gdrive = { refreshToken, email }` vào `sanitize`). Vì vậy **phải đăng nhập PrivateVault** thì mới kết nối Drive được, guest không dùng được.
- Khi đăng xuất: xóa access token khỏi RAM.

### 4. Server `server/index.cjs`
- Route mới:
  - `POST /api/gdrive/connect` → trả về URL consent. `GET /api/gdrive/callback` → lưu token rồi hiện trang "đã kết nối, đóng tab này". `POST /api/gdrive/disconnect`.
  - `GET /api/gdrive/fs?id=` → trình duyệt thư mục Drive, cấu trúc giống `/api/fs`.
  - `POST /api/folder` nhận thêm `{ gdrive: folderId }` → `scanDriveFolder(s, id)`.
- `scanDriveFolder` dựa theo `scanFolder` (dòng 258): với mỗi file `.pmhf`, `pvf.readInfo(driveReader(...))` (cần 2 request Range: header và meta, chạy song song qua `mapLimit` 8), rồi `s.key()` + `pvf.openMeta()`. Kết quả là `folder = { kind: 'gdrive', path: 'gdrive:<id>', files, plain: new Map(), readOnly: true, … }`. Mỗi entry lưu `src: { driveId, size }` thay cho `path`.
- `/api/media/:id` (dòng 1312) và `/api/thumb/:id` (dòng 1352): gọi `pvf.streamRange(entrySource(entry), …)`, trong đó `entrySource` trả về reader Drive hoặc đường dẫn local. `parseRange`, header 206 và pipeline dùng lại nguyên như cũ.
- Guard: thêm middleware `requireWritable`. Các route ghi (`/api/files` POST, `encrypt-all`, `export`, `rename`, `move`, delete, mkdir/folder ops, `/api/vault`) trả 400 "Thư viện Google Drive chỉ đọc" khi `folder.readOnly`. Ngoài ra `loadFolder`/`migrateVault` bỏ qua thư viện Drive.
- `folderSummary` (dòng 631) thêm `kind` và `readOnly`.

### 5. Frontend
- `src/App.vue` (màn chọn thư mục, quanh dòng 626): thêm mục "Google Drive". Chưa kết nối thì hiện nút "Kết nối Google Drive" và mở URL consent trong tab mới, sau đó poll trạng thái. Đã kết nối thì hiện trình duyệt thư mục Drive, chọn xong gọi `/api/folder` với `{ gdrive: id }`.
- Khi `summary.readOnly`: ẩn import/encrypt-all/thanh chọn (di chuyển, xóa, export), các mục đổi tên/di chuyển trong menu ⋮ (`MediaCard.vue`, `WatchPage.vue`) và các nút sửa thư mục của `FolderTree.vue`.
- `AccountMenu.vue`: hiện "Google Drive: <email>" kèm nút ngắt kết nối.

### 6. README
Thêm phần hướng dẫn tạo OAuth client, đặt biến môi trường, nêu giới hạn chỉ đọc, và ghi chú rằng app chưa verify nên Google sẽ hiện cảnh báo "unverified app" (bình thường khi dùng cá nhân với test user).

## Rủi ro / lưu ý
- Mỗi lần tua video cần 1–2 request (mỗi request khoảng 4 MiB, độ trễ 200–500 ms). Xem được, nhưng tua sẽ chậm hơn local. Cache và prefetch giúp phát liên tục mượt hơn.
- Thumbnail video được tạo trong trình duyệt từ `/api/media`, nên thư viện lớn sẽ tải khá nhiều dữ liệu. Giới hạn số thumbnail tạo đồng thời nếu cần.
- Quota Drive API (khoảng 12.000 request/phút/user) là đủ cho dùng cá nhân.

## Kiểm tra
1. `npm run dev`, đăng nhập, rồi đặt env client ID/secret.
2. Upload một thư mục `hfdata` có vài `.pmhf` (ảnh JPEG, video MP4 lớn hơn 100 MB, audio) lên Drive.
3. Kết nối Drive, chọn thư mục, kiểm tra grid liệt kê đúng file và file của mật khẩu khác bị ẩn.
4. Phát video, tua tới giữa và cuối. Trong DevTools Network, `/api/media` phải trả 206 đúng `Content-Range`. Kiểm tra mini player và thumbnail EXIF.
5. Thử các thao tác ghi qua API, phải nhận 400. Kiểm tra UI đã ẩn các nút ghi.
6. Đăng xuất rồi đăng nhập lại, Drive vẫn kết nối (token trong `.pvu`). Ngắt kết nối thì token bị xóa.
7. Mở lại thư viện local, mọi tính năng cũ (import, đổi tên, export) vẫn hoạt động như trước.
