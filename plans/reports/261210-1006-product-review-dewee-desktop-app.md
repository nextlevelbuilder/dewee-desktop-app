# Dewee Desktop / Dewee Chat — product & engineering review (2026-12-10)

Read-only review of `nextlevelbuilder/dewee-desktop-app` at `origin/dev` b79bbe9 (#341). No code, issue, or release was changed.

## 1. Tình trạng tổng quan

- Repo là shared client cho **Dewee Desktop (Tauri 2)** và **Dewee Chat (web/PWA trên Cloudflare Worker + BFF)**. Mobile native ở repo riêng.
- 146 PR merged trong ~9 ngày (#25 bootstrap 2026-12-01 → #341 2026-12-08). Toàn bộ code nằm trên `dev` (165 commit). **`main` vẫn dừng ở #24 (chỉ docs)** → chưa từng có stable release; mọi bản phát hành là beta pre-release.
- Releases: `v0.1.0-beta.97` (pre-release, macOS signed + notarized + stapled), `beta.95`/`beta.96` còn là draft (lần chạy lỗi trong lúc sửa notarization).
- Không tìm thấy chuỗi "Emree" trong repo. Tên đang dùng nhất quán: productName `Dewee` (id `sh.dewee.desktop`) và beta `Dewee Beta` (id `sh.dewee.desktop.beta`, binary `dewee-desktop-beta`). Thương hiệu web là "Dewee Chat".

## 2. Đã xây dựng gì

| Mảng | Nội dung chính | PR tiêu biểu |
| --- | --- | --- |
| Nền tảng | Monorepo pnpm: `packages/core`, `app-core`, `ui`; `apps/web`, `web-worker`, `desktop`; Rust crates | #25 |
| UI screens | Start/system, conversation, work & approval, agents/knowledge/workbench/usage, mini-app/extension, computer use/sharing/members, shell menus, density, shortcut sheet | #37–#50, #155, #259 |
| Auth / relay | Desktop native sign-in + client relay; loopback callback hardening; BFF HttpOnly session trên Worker; stale-tab guard | #81, #83, #104, #107, #108, #179 |
| Chat | Paging, attach files, refused-turn/encoding giải thích bằng lời app, queued messages, reattach run in flight (sau capability) | #189, #226, #232, #285–#294 |
| Capability | Capability map từ server read; capability ids cho tính năng giữ lại; role/spend-cap gate | #144, #153, #202 |
| Managed/enterprise | Server preset + lock, policy problem lúc sign-in, CA pin (flag off), xoá account bị lock loại trừ | #211, #228, #231, #236 |
| Desktop OS | Quit guard macOS (Cmd+Q), Linux logout inhibit, Windows end-session, App menu Settings/Show All | #109, #154, #200, #203, #209, #227 |
| Mini-apps | Panel trong room với MCP Apps bridge cô lập; sandbox proxy origin; Windows riêng origin; ADR 0014 dual-runtime | #82, #133, #134, #326 |
| Computer Use | Device command envelope, broker (grants, lease fencing, WAL journal, policy), desktop-control v1, provider macOS + Linux (X11, Wayland portal, PipeWire, clipboard), broker sidecar macOS/Linux, supervision + consent + stop, relay đến Gateway, scoped folder access | #218–#223, #299–#327, #337 |
| PWA | Update flow, precache sửa, navigation network-first, e2e 3 deploy | #198, #205, #206, #247 |
| CI/Release | PR gate compile macOS/Windows; git-cliff version; beta từ `dev`, stable từ `main` có environment `stable-release`; macOS Developer ID + notarize (API key) + staple DMG; stable bắt buộc có Windows signing | #43, #100, #296, #325, #339–#341 |

E2E/workflows: `ci.yml`, `desktop-escape.yml`, `linux-logout-e2e.yml`, `macos-density-e2e.yml`, `macos-quit-e2e.yml`, `pwa-update-e2e.yml`, `pr-title.yml`, `release.yml`; thêm density test trên WebView2 (#210) và WebKitGTK (#234), staging smoke gated (#249).

Matrix release: `macos-15-intel` (universal), `ubuntu-22.04` (AppImage/deb), `windows-latest`. Web deploy staging `staging.chat.dewee.sh` mỗi beta.

### Khoảng trống hạ tầng phát hành
- **Không có auto-update**: không thấy `tauri-plugin-updater`, endpoint hay pubkey trong config. Người dùng beta phải tải tay từng bản.
- **Windows/Linux beta chưa ký** (release notes nói rõ). Stable bị chặn cho tới khi có `signCommand`/`certificateThumbprint`.
- **Không có crash reporting/telemetry** (#141 còn mở).
- Beta web build bật `VITE_DEWEE_DEMO=1` (dữ liệu demo có nhãn) — phải chắc chắn không lọt vào stable (workflow đã chặn theo channel).

## 3. Backlog issues (86 mở / 79 đóng)

**A. MVP gates (khung chính)**: #1 epic, G0 #2 và G1 #3 in progress; G2 #4, G3 #5, G4 #6, G5a #7, G5b #8, G6 #9, G7 #10 chưa bắt đầu. #188 (G1 staging smoke + evidence) là bước cụ thể gần nhất để đóng G1.

**B. Release/phân phối (blocker public release)**
- #297 in progress — ký macOS beta identity ổn định để TCC grant sống qua update. Thực tế đã được #325/#339–#341 xử lý phần ký + notarize; cần xác nhận grant sống qua update rồi đóng.
- #160 `stable-blocker` — đo latency Cmd+Q trên Apple Silicon với bản signed; nay đã có bản signed (beta.97) → làm được ngay.
- #315 blocked — smoke AppImage trên Ubuntu 22.04 thật; #311 PipeWire 0.3.48.
- #141 crash reports có consent.
- #307 bug test phụ thuộc thời gian thật — có vẻ đã sửa bởi #308 → **ứng viên đóng**.

**C. Đã ship nhưng issue còn mở (dọn dẹp)**: #229, #222, #30 mang nhãn `shipped` nhưng OPEN. #186 (reattach run) đã có #226 merged sau capability → kiểm tra rồi đóng. #111 (capability ids) trùng hướng với #144 đã merged → kiểm tra phạm vi còn lại. #73 (loopback PKCE + secure store) phần lớn đã có ở #83/#104/#107 → xác nhận phần secure store. #98 (quit từ Dock/logout) một phần đã làm ở #209/#227.

**D. Mini-app / extension (lớn, phụ thuộc bảo mật)**: #85, #93, #113–#121, #151, #158 (bug egress WebRTC — phải xong trước khi render view bên thứ ba), #175–#177, #116/#115 (bật panel macOS/Linux cần escape-test). Có PR draft #180 (catalog v1), #173 (lane-4 egress spike).

**E. Computer Use**: epic #12; #16 P1 foundation và #18 P2 in progress; #17, #19 blocked. Đây là mảng đầu tư nhiều nhất tuần qua (~25 PR) nhưng là post-MVP.

**F. Tính năng workspace (feature parity với console)**: #122–#131, #137, #138, #147, #148, #250–#256.

**G. Epic UX mới (2026-12-07/08)**: #328 + #329–#336 (collab polish), #342–#344 + draft PR #345 (adaptive intelligence), #212–#214 + draft #219 (multimodal live). Nhiều phạm vi chồng lấn giữa #212/#328/#342 — nên gom hoặc gắn quan hệ rõ.

**H. Post-MVP xa**: #11, #13, #14.

Open PRs: tất cả 5 là draft (#345, #298, #219, #180, #173); #298 (device grants UI) và #180 gắn với mảng D/E.

Nhận xét: nhãn lifecycle không đồng đều (nhiều issue không nhãn, vài issue `shipped` nhưng mở). Tốc độ PR rất cao nhưng trọng tâm tuần 2 đã lệch sang Computer Use (post-MVP) trong khi G1–G4 chưa đóng.

## 4. Quan hệ với Dewee

- Quyết định: `app.dewee.sh` thành landing page của desktop app, console chuyển sang `console.dewee.sh` (dewee PR #3349, web-v2 PR #286 trang coming-soon `/desktop`). Repo này chưa tham chiếu `app.dewee.sh`/`console.dewee.sh` trong cấu hình release (chưa kiểm hết docs) — cần rà soát mọi link "mở console", OIDC redirect/issuer và docs khi domain đổi.
- Desktop phụ thuộc Gateway capabilities (run-status, chat refused codes, Computer Use socket). Cần theo dõi version contract khi Gateway đổi.
- Naming: không có "Emree" trong repo; nếu nơi khác (landing, web-v2, store listing) dùng "Emree" thì cần thống nhất "Dewee" / "Dewee Desktop" / "Dewee Chat". Lưu ý productName stable chỉ là "Dewee" (không có chữ Desktop) — cần quyết định tên hiển thị trên trang tải.

## 5. Đề xuất ưu tiên

### Now (1–2 tuần)
1. **Kênh phát hành rõ ràng**: dọn draft beta.95/96 (chủ quyết định), chọn một kênh "public beta" có link tải ổn định.
2. **Auto-update** (tauri-plugin-updater, ký update bằng key riêng, `latest.json` theo kênh beta/stable). Không có updater thì mỗi bản sửa lỗi đều mất người dùng.
3. **Windows code signing** (Azure Trusted Signing hoặc EV cert qua `signCommand`) — vừa là blocker stable vừa tránh SmartScreen.
4. **Đóng G1**: #188 staging smoke + evidence; xác nhận #297, #160 bằng bản beta.97 signed.
5. **Dọn backlog**: đóng/cập nhật #229, #222, #30, #307, #186; gắn nhãn lifecycle.
6. **Trang tải `app.dewee.sh`**: phát hiện OS, link tới asset mới nhất của kênh, hiển thị checksum; dùng GitHub release API hoặc manifest updater làm nguồn.

### Next (2–6 tuần)
7. Crash reporting + telemetry có consent (#141), opt-in, redact, theo đúng AGENTS.md (trace có tenant scope, không payload).
8. G2 onboarding (#4) và G3/G4 (#5, #6) — đây là hành trình người dùng mới cần cho public.
9. Linux: #315/#311 trên máy thật; quyết định Linux có ở public beta hay "experimental".
10. Merge `dev → main` có kiểm soát lần đầu để chạy đường stable (full suite + approval) — kể cả chưa publish, để chứng minh pipeline.
11. Bảo mật mini-app: #158 trước mọi view bên thứ ba.

### Later
12. Computer Use P1–P3 (#12, #16–#19) sau khi MVP có người dùng.
13. Epic UX collab/adaptive/multimodal (#328, #342, #212) — gom trùng lặp trước.
14. Mac App Store / winget / Homebrew cask, MSIX; federation/MCP enterprise (#13, #14).

### Gap tới public GA (checklist)
- [ ] Ký + notarize cả 3 OS; auto-update có chữ ký; rollback kênh
- [ ] Trang tải + release notes người dùng đọc được (hiện là commit list)
- [ ] Crash reporting/telemetry có consent, privacy policy
- [ ] G1–G4 + G7 pilot go/no-go có evidence
- [ ] Stable release đầu tiên từ `main`
- [ ] Docs người dùng (cài đặt, quyền macOS TCC, gỡ cài đặt), support channel
- [ ] Domain migration `app.`/`console.` hoàn tất, OIDC redirect cập nhật

## 6. Quyết định của owner (2026-12-10)

- Public beta: **Windows và macOS**. Linux chỉ là spike nhưng vẫn release bình thường (không chặn release).
- Windows ký bằng chứng chỉ **SSL.com** dùng chung với `bestagentkits/agentkit`. Chỉ ký kênh `stable` và `public-beta` vì số lượt ký mỗi năm có hạn; beta nội bộ từ `dev` vẫn không ký.
- Ưu tiên **MVP** (G1–G4, G7) trước Computer Use.
- File cập nhật (updater manifest + artifact) đặt ở **GitHub Releases**.
- Không dùng tên riêng "Emree"; tên sản phẩm là Dewee Desktop / Dewee Chat.
- Draft `v0.1.0-beta.95` và `beta.96` đã được xoá (chỉ release draft, giữ tag để số phiên bản không bị dùng lại).

Hệ quả cho kế hoạch: cần thêm kênh `public-beta` vào `release.yml` (hiện chỉ có beta từ `dev` và stable từ `main`), gắn bước ký SSL.com (eSigner/CodeSignTool qua `signCommand`) chỉ cho kênh đó và stable, và cấu hình `tauri-plugin-updater` trỏ tới `latest.json` trên GitHub Releases theo kênh.

Rà soát "Emree": không có trong repo này (mọi nhánh và toàn bộ lịch sử), cũng không có trong `dewee` và `dewee-web-v2`. Chỉ còn trong site cũ `nextlevelbuilder/dewee-web` (`apps/web/src/content/site-content.ts:80`, `apps/web/src/pages/roadmap.astro:8-9`) — site cũ, owner quyết định giữ nguyên.

## 7. Đề xuất cho hai câu hỏi còn lại

### Kênh public-beta
- **Nguồn:** cắt từ `main`. `dev` giữ vai trò beta nội bộ như hiện nay (`vX.Y.Z-beta.N`, Windows không ký). Đưa code lên `main` bằng PR `dev → main` có review.
- **Không tự phát hành khi push vào `main`.** Release trên `main` chỉ chạy bằng `workflow_dispatch`, chọn `channel: public-beta | stable`. Như vậy mỗi lượt ký SSL.com là một quyết định có chủ đích, không bị tiêu khi merge.
- **Tag:** public-beta dùng `vX.Y.Z-rc.N`, stable dùng `vX.Y.Z`. Ba kênh không đụng số của nhau.
- **Phê duyệt:** environment `public-beta-release` (mới) và `stable-release` (đã có), required reviewer là owner. Trước bước approve, job kiểm tra phải xanh: full suite, macOS notarize, Windows ký được.
- **Updater:** mỗi kênh một manifest cố định trên GitHub Releases, ví dụ release `updater` chứa `latest-public-beta.json` và `latest-stable.json`, được ghi đè khi publish. Bản public-beta chỉ đọc manifest của nó, bản stable chỉ đọc manifest stable. Bản beta nội bộ có thể đọc `latest-beta.json` (không ký Windows nên chỉ dùng nội bộ).

### #297 — quyền macOS sau khi cập nhật
macOS TCC ghi nhận quyền theo *designated requirement* (bundle id + Team ID), không theo từng bản build. Vì vậy:
- **Kiểm tra ngay, không cần beta.98:** chạy `codesign -d -r- "Dewee Beta.app"` trên bản beta.97 và xác nhận requirement chỉ gồm `identifier "sh.dewee.desktop.beta"` và Team ID (không có cdhash). Thêm assertion này vào bước verify trong `release.yml` để bản nào cũng phải giữ đúng.
- **Xác nhận thực tế khi beta.98 ra** (commit tiếp theo vào `dev` sẽ tự tạo): cài beta.97, cấp Accessibility và Screen Recording, thay bằng beta.98 trong `/Applications`, mở lại và kiểm tra quyền vẫn bật mà không bị hỏi lại. Ghi bằng chứng vào #297 rồi đóng. Nên làm cùng lúc với #160 (đo Cmd+Q trên Apple Silicon) vì cùng cần một máy thật và bản ký.

## Câu hỏi chưa giải quyết
Không còn. Hai đề xuất trên cần owner chấp thuận trước khi triển khai.
