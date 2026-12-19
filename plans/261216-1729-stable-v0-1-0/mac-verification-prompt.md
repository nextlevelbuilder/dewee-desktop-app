# Kiểm trên máy Mac cho bản stable v0.1.0 (#160 và hành trình G1 #188/#73)

Người làm: owner, ngồi trực tiếp trên một máy Mac **Apple Silicon** (M1 trở lên).
Thời gian dự kiến: 45–60 phút.
Kết quả cần có: một comment bằng chứng trên #160 và một trên #188. Khi hai comment đó có rồi, phiên phát hành sẽ cập nhật `plans/EVIDENCE.md` và checklist của #411.

Có hai cách làm, chọn một:

- **Cách A (khuyên dùng):** mở Claude Code trên Mac, dán nguyên khối "Prompt cho Claude Code" ở mục 5. Claude sẽ tải bản cài, kiểm chữ ký, đo thời gian và soạn sẵn comment. Phần đăng nhập và thao tác trên giao diện là bạn tự làm, vì Claude không nhập mật khẩu.
- **Cách B:** tự làm theo các mục 1–4.

> Không dán mật khẩu, token, email hay mã định danh nội bộ vào comment hay ảnh chụp. Ảnh chụp thì che email và tên workspace nếu cần.

---

## 0. Chuẩn bị

1. Ghi lại cấu hình máy: Apple menu → About This Mac → chip (ví dụ M2), phiên bản macOS.
2. Cài GitHub CLI nếu chưa có: `brew install gh`, rồi `gh auth login`.
3. Tạo thư mục bằng chứng:
   ```bash
   mkdir -p ~/dewee-evidence && cd ~/dewee-evidence
   ```
4. Đóng mọi bản Dewee hoặc Dewee Beta đang chạy.

## 1. Tải và kiểm chữ ký các bản cài

Dùng hai bản:

| Dùng cho | Bản | Đăng nhập vào |
| --- | --- | --- |
| #160 (Cmd+Q) và G1 | **Dewee Beta** mới nhất (`v0.1.0-beta.N`, N lớn nhất trên trang Releases) | staging |
| #160 kiểm lại trên bản mang danh tính stable | **Dewee** `v0.1.0-rc.3` (hoặc rc mới hơn nếu đã có) | production |

```bash
cd ~/dewee-evidence
BETA=$(gh release list -R nextlevelbuilder/dewee-desktop-app --limit 20 | awk '/-beta\./{print $3; exit}')
echo "Beta: $BETA"
gh release download "$BETA" -R nextlevelbuilder/dewee-desktop-app -p '*universal.dmg'
gh release download v0.1.0-rc.3 -R nextlevelbuilder/dewee-desktop-app -p '*universal.dmg'
ls -la *.dmg
```

Cài từng bản: mở file `.dmg`, kéo app vào Applications, đẩy đĩa ra. Hai app có tên và bundle id khác nhau (`Dewee Beta` và `Dewee`), nên nằm cạnh nhau được.

Kiểm chữ ký và notarization, rồi lưu kết quả:

```bash
for APP in "/Applications/Dewee Beta.app" "/Applications/Dewee.app"; do
  echo "== $APP" | tee -a signing.txt
  codesign --verify --deep --strict --verbose=2 "$APP" 2>&1 | tee -a signing.txt
  spctl --assess --type execute --verbose "$APP" 2>&1 | tee -a signing.txt
  xcrun stapler validate "$APP" 2>&1 | tee -a signing.txt
  defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString | tee -a signing.txt
done
```

**Mong đợi:**
- `codesign` báo `valid on disk` và `satisfies its Designated Requirement`.
- `spctl` báo `accepted` và `source=Notarized Developer ID`.
- `stapler` báo `The validate action worked!`.
- Lần mở đầu tiên không có cảnh báo "không thể kiểm tra nhà phát triển".

Nếu bản Beta không có chữ ký hoặc notarization thì ghi lại, rồi dùng bản rc.3 cho phần #160. Lưu ý #160 yêu cầu đúng một bản **đã ký**.

## 2. #160: phím Cmd+Q trên máy thật

Làm trên **Dewee Beta** trước, rồi lặp lại trên **Dewee rc.3**. Với rc.3, nếu không đăng nhập được production thì vẫn ghi lại được bước 2a ở màn hình đăng nhập (ghi rõ "chưa đăng nhập").

Trước mỗi bước, mở Terminal và chạy lệnh dưới để ghi mốc thời gian lúc app thoát:

```bash
APPNAME="Dewee Beta"   # đổi thành "Dewee" khi kiểm rc.3
while pgrep -xq "$APPNAME"; do sleep 0.05; done; date +%H:%M:%S.%N | tee -a cmdq-$APPNAME.txt
```

(`%N` có thể không chạy trên `date` của macOS. Khi đó dùng `python3 -c 'import time;print(time.time())'` thay cho `date`, hoặc quay màn hình bằng Cmd+Shift+5 rồi đọc thời gian từ video.)

**2a. Composer trống: thoát ngay**
1. Mở app, đăng nhập (với bản Beta), mở một đoạn chat, bấm vào ô soạn tin, **không gõ gì**.
2. Chạy lệnh đo ở trên trong Terminal, quay lại app, bấm **Cmd+Q đúng một lần**, nhớ hoặc quay lại lúc bấm.
3. **Mong đợi:** app thoát ngay, dưới 1,5 giây (thường dưới 0,3 giây). Không có hộp thoại nào, không phải bấm lần hai.

Làm 3 lần, ghi thời gian từng lần.

**2b. Có bản nháp: phải hỏi trước khi thoát**
1. Mở app, gõ một câu nháp vào ô soạn tin, **không gửi**.
2. Bấm Cmd+Q.
3. **Mong đợi:** app hỏi xác nhận vì còn bản nháp, chưa thoát.
4. Bấm Cmd+Q lần nữa hoặc bấm nút Quit trong hộp thoại. **Mong đợi:** app thoát.
5. Mở lại app. Ghi lại bản nháp còn hay mất; cả hai đều được, chỉ cần ghi đúng.

**2c. Menu**
1. Menu app (tên app ở thanh trên cùng) có: About, Hide, Hide Others, Show All, Quit. Ghi lại mục nào thiếu hoặc bị mờ.
2. Menu **Edit**: Undo/Redo/Cut/Copy/Paste/Select All chạy đúng trong ô soạn tin.
3. Menu **Window**: Minimize (Cmd+M) và Zoom chạy đúng.
4. Chụp ảnh từng menu bằng Cmd+Shift+4, lưu vào `~/dewee-evidence`.

**Nếu bấm Cmd+Q lần đầu vẫn chậm** (≥ 1,5 giây) trên máy thật, đó là lỗi cũ #142 quay lại. Ghi rõ điều này trong comment.

## 3. Hành trình G1 trên Dewee Beta (staging) — #188 và #73

Chỉ dùng **Dewee Beta**, vì bản này đăng nhập vào staging. Không tạo workspace hay tài khoản mới, dùng tài khoản staging sẵn có của bạn.

| # | Bước | Mong đợi |
| --- | --- | --- |
| 1 | Mở Dewee Beta, chọn Đăng nhập | Trình duyệt ngoài mở trang đăng nhập Dewee SSO; app không tự hỏi mật khẩu |
| 2 | Đăng nhập trên trình duyệt | Trình duyệt quay lại app, **không** có màn hình consent lạ; app hiện workspace |
| 3 | Mở một agent, gửi "Xin chào, tóm tắt hôm nay giúp mình" | Câu trả lời stream ra từng phần |
| 4 | Thoát app rồi mở lại | Lịch sử chat vẫn còn, cuộn lên tải được tin cũ |
| 5 | Gửi một câu dài (ví dụ "Viết 600 chữ về lịch sử máy tính"), 6–8 giây sau bấm **Cmd+R** (hoặc View → Reload) | Sau khi tải lại, đoạn chat vẫn ở trạng thái "đang trả lời", câu trả lời đầy đủ hiện ra **mà không phải tải lại lần nữa**, và câu hỏi **không bị gửi hai lần** |
| 6 | Mở Control Plane staging trên trình duyệt, vào Traces/Runs | Chỉ có **một** run cho câu hỏi ở bước 5. Ghi lại thời điểm run, không chép id |
| 7 | (Nếu có tài khoản staging thứ hai) chuyển tài khoản ngay lúc agent đang trả lời | Tài khoản kia không thấy run hay câu trả lời của tài khoản trước |
| 8 | Đăng xuất | App về màn hình đăng nhập; mở lại app vẫn ở trạng thái đã đăng xuất |
| 9 | Settings → About / Kiểm tra cập nhật | Hiện đúng phiên bản Beta; kiểm cập nhật không báo lỗi |

Chụp ảnh các bước 2, 3, 5 (lúc đang trả lời sau khi tải lại, và lúc trả lời xong), 6 và 8, lưu vào `~/dewee-evidence`. Che email và tên workspace.

## 4. Gửi bằng chứng

Comment cho #160 (sửa các giá trị trong ngoặc):

```bash
cat > c160.md <<'EOF'
**[Evidence: physical Apple Silicon Mac]**

- Mac: <chip, ví dụ M2>, macOS <version>
- Builds: Dewee Beta <version> (signed: <yes/no>, notarized: <yes/no>); Dewee <rc version> (signed: <yes/no>, notarized: <yes/no>)
- 2a. First Cmd+Q, empty composer: <t1> s, <t2> s, <t3> s (Beta); <...> (rc) — PASS/FAIL
- 2b. Draft quit guard: asks first <yes/no>; second Cmd+Q quits <yes/no>; draft after relaunch <kept/lost> — PASS/FAIL
- 2c. App menu: <items present>; Edit: <ok/issues>; Window: <ok/issues> — PASS/FAIL
- Notes: <...>
EOF
gh issue comment 160 -R nextlevelbuilder/dewee-desktop-app --body-file c160.md
```

Comment cho #188:

```bash
cat > c188.md <<'EOF'
**[Evidence: desktop G1 journey on Dewee Beta, macOS]**

- Build: Dewee Beta <version>, macOS <version>, <chip>
- 1–2 Sign-in via external browser, no extra consent: PASS/FAIL
- 3 Streamed reply: PASS/FAIL
- 4 History after relaunch: PASS/FAIL
- 5 Reload mid-answer → still answering, full answer without second reload, no duplicate send: PASS/FAIL
- 6 One run in CCP traces for that prompt (time <hh:mm>): PASS/FAIL
- 7 Account switch isolation: PASS/FAIL/NOT RUN
- 8 Sign-out: PASS/FAIL
- 9 Version and update check: PASS/FAIL
- Notes: <...>
EOF
gh issue comment 188 -R nextlevelbuilder/dewee-desktop-app --body-file c188.md
```

Kéo thả ảnh chụp vào comment trên trang web GitHub nếu muốn đính kèm. Xong thì nhắn phiên "dewee - development (win)" một câu: "Đã kiểm Mac xong, có comment trên #160 và #188".

---

## 5. Prompt cho Claude Code trên Mac (cách A)

Dán nguyên khối dưới đây vào Claude Code trên máy Mac:

```text
Bạn giúp tôi kiểm bản desktop Dewee trên máy Mac Apple Silicon này cho bản stable v0.1.0, theo đúng file quy trình sau (đọc trước khi làm):
https://github.com/nextlevelbuilder/dewee-desktop-app/issues/411 (issue theo dõi) và issue #160, #188 trên cùng repo.

Việc của bạn:
1. Ghi chip và phiên bản macOS (sysctl -n machdep.cpu.brand_string; sw_vers).
2. Tạo ~/dewee-evidence. Dùng gh để tải file *universal.dmg của bản Dewee Beta mới nhất (tag v0.1.0-beta.N lớn nhất) và của v0.1.0-rc.3 từ nextlevelbuilder/dewee-desktop-app. Hướng dẫn tôi cài từng bản vào /Applications, đợi tôi xác nhận đã cài.
3. Chạy codesign --verify --deep --strict, spctl --assess --type execute và xcrun stapler validate cho "/Applications/Dewee Beta.app" và "/Applications/Dewee.app", lưu vào ~/dewee-evidence/signing.txt, rồi tóm tắt app nào đã ký và notarize.
4. Kiểm #160: với từng app, nhắc tôi từng bước (composer trống → Cmd+Q một lần, 3 lần; có bản nháp → Cmd+Q phải hỏi, rồi Cmd+Q lần nữa thoát; kiểm menu App/Edit/Window). Trước mỗi lần tôi bấm Cmd+Q, chạy một script ghi thời gian chính xác (python3 time.time()) lúc tiến trình app biến mất, và một script ghi lúc tôi bấm (tôi sẽ gõ Enter trong Terminal ngay trước khi chuyển sang app và bấm Cmd+Q; nếu cách này không đủ chính xác thì hướng dẫn tôi quay màn hình bằng Cmd+Shift+5 và đọc thời gian từ video). Tính thời gian thoát từng lần. Ngưỡng đạt: dưới 1,5 giây.
5. Kiểm G1 trên Dewee Beta (staging): nhắc tôi lần lượt 9 bước trong bảng "Hành trình G1" (đăng nhập qua trình duyệt ngoài, stream, lịch sử sau khi mở lại, tải lại giữa lúc trả lời bằng Cmd+R rồi xác nhận vẫn đang trả lời và không gửi trùng, một run trên CCP traces, đổi tài khoản nếu có, đăng xuất, phiên bản và kiểm cập nhật). Tôi tự đăng nhập; bạn không bao giờ hỏi hay nhập mật khẩu, mã OTP hay token.
6. Soạn hai comment theo mẫu: "[Evidence: physical Apple Silicon Mac]" cho #160 và "[Evidence: desktop G1 journey on Dewee Beta, macOS]" cho #188, mỗi bước ghi PASS/FAIL/NOT RUN kèm số đo. Không đưa vào email, tên workspace, id nội bộ, hostname hay token. Cho tôi xem trước, tôi đồng ý thì mới đăng bằng gh issue comment --body-file.
7. Nếu bấm Cmd+Q lần đầu mà ≥ 1,5 giây, ghi rõ là lỗi #142 quay lại. Nếu bước nào FAIL, ghi lại cách tái hiện ngắn gọn.
Không sửa code, không cài gì ngoài gh nếu thiếu, không đụng production ngoài việc mở app rc.3 để kiểm Cmd+Q.
```
