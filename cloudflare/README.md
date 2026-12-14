# Triển khai phiên bản Cloudflare Cloud (Workers Free-Tier Ready)

Thư mục `cloudflare/` đóng gói toàn bộ ứng dụng **Vietnamese Voice RAG Copilot** lên **1 Cloudflare Worker duy nhất** (gồm giao diện tĩnh React `../frontend/dist`, TypeScript Edge API, Hybrid RAG tiếng Việt, và Durable Objects SQLite với WebSocket Hibernation), **giữ nguyên 100% bản Docker local hiện tại**.

---

## 1. Kiến trúc tối ưu cho gói Cloudflare Free

* **Giao diện & API chung 1 domain:** Dùng `Workers Static Assets` trỏ trực tiếp tới `../frontend/dist` (`run_worker_first: ["/api/*", "/ws/*"]`) → Không tốn Worker request cho tệp tĩnh và không gặp lỗi CORS.
* **Hybrid RAG tiếng Việt (< 2 ms CPU):**
  * Port trực tiếp **Dual-view Okapi BM25** (giữ dấu `0.65` + bỏ dấu `0.35`, phân biệt chuẩn `"đang bận"` và `"đang bàn"`) sang TypeScript.
  * Dense Vector dùng **Cloudflare Workers AI** (`@cf/baai/bge-m3`), tự động fallback về `vi-ngram-hash-384` khi chạy local/offline.
* **Lưu trữ bền vững chạy ngay không cần thẻ thanh toán:**
  * Không phụ thuộc R2.
  * Mặc định lưu bền vững Leads, Call Logs, Battlecards tùy chỉnh và Pairing State ngay trong **SQLite tích hợp sẵn của Durable Object (`PhoneSessionDO`)** — nên chạy `npm run deploy` là hoạt động ngay lập tức mà không bị vướng bước điền `database_id` thủ công.
  * Hỗ trợ mở rộng sang **Cloudflare D1** (`migrations/0001_init.sql`) bất cứ lúc nào khi bind `DB`.
* **Kết nối thiết bị thật qua Local Agent + WebSocket Hibernation:**
  * Sử dụng `this.ctx.acceptWebSocket()` và `WebSocketRequestResponsePair("ping", "pong")` để Durable Object tự ngủ đông (0 GB-s khi nhàn rỗi).
  * Local Agent (`python -m app.cloud_agent`) mở kết nối đi ra (`wss://.../ws/agent`), chỉ gửi gói tin khi `call_state` thực sự thay đổi.

---

## 2. Chạy thử & Deploy lên Cloudflare chỉ với 3 lệnh

```bash
cd cloudflare
npm install

# 1. Chạy thử local giống hệt môi trường Cloudflare Edge (tự build ../frontend/dist)
npm run dev

# 2. Đăng nhập Cloudflare (chỉ cần lần đầu) & Deploy lên Internet
npx wrangler login
npm run deploy
```

> Sau khi `npm run deploy` chạy xong, ứng dụng dùng được ngay trên link `https://vietnamese-voice-rag-copilot.<subdomain>.workers.dev` với đầy đủ **Chế độ Giả lập Demo**, **Browser Web Speech**, và **Hybrid RAG Fallback** ngay cả khi chưa nạp API Key ngoài!

---

## 3. Cấu hình API Key AI (Tùy chọn — lưu bảo mật trong Cloudflare Secrets)

```bash
cd cloudflare
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put GEMINI_API_KEY
```

*(Worker đã tích hợp sẵn bộ giới hạn tốc độ 25 lượt AI/phút/phiên để bảo vệ hạn mức miễn phí của bạn).*

---

## 4. Ghép nối Local Agent để gọi qua Bluetooth HFP / Android ADB thật

1. Mở link Cloudflare của bạn trên trình duyệt → Bấm nút **Ghép nối Agent** ở góc trên bên phải để lấy **Mã 6 chữ số** (hiệu lực 10 phút).
2. Trên máy tính cắm điện thoại / kết nối Bluetooth HFP, mở terminal tại thư mục dự án và dán lệnh hiển thị trên màn hình:

```bash
cd backend
python -m app.cloud_agent --url https://vietnamese-voice-rag-copilot.<subdomain>.workers.dev --code 123456
```

---

## 5. (Tùy chọn) Bật thêm Cloudflare D1 Database độc lập

```bash
cd cloudflare
npx wrangler d1 create telesale_copilot_db
# Bỏ comment mục "d1_databases" trong wrangler.jsonc, dán database_id vừa nhận được, rồi chạy:
npm run d1:migrate:remote
npm run deploy
```
