# Sellsupport AI

Trợ lý AI tiếng Việt hỗ trợ đội ngũ bán hàng và chăm sóc khách hàng trong các cuộc gọi B2B. Ứng dụng kết hợp hội thoại trực tiếp, thẻ xử lý tình huống theo kho tri thức RAG và AI tạo gợi ý trả lời, tóm tắt cuộc gọi.

## Mở ứng dụng nhanh

👉 **[Dùng thử Sellsupport AI](https://project-demo-ai-integrated-support-for-sellers.hangviet.io.vn/)**

Bản demo chạy trên Cloudflare Workers. Chọn **Giả lập Demo** để thử các tình huống hội thoại mẫu mà không cần điện thoại.

## Tính năng

- **Gợi ý trả lời trực tiếp:** tạo câu đối đáp và câu hỏi tiếp theo từ nội dung khách hàng vừa nói.
- **Thẻ xử lý tình huống:** nhận diện các chủ đề như giá cao, bảo mật, dùng giải pháp khác, cần duyệt nội bộ và đề nghị gửi tài liệu; tìm nội dung liên quan trong kho RAG.
- **Tóm tắt sau cuộc gọi:** tóm tắt nội dung, đề xuất trạng thái khách hàng, ghi nhận băn khoăn và soạn tin nhắn chăm sóc tiếp theo.
- **Nhiều chế độ nhận dạng tiếng nói:** Web Speech trên trình duyệt, Groq Whisper trên Cloudflare và lựa chọn xử lý cục bộ trong bản local.
- **Nhà cung cấp AI:** Groq và Gemini; bản demo Cloudflare đã cấu hình Groq. Chế độ giả lập vẫn dùng được để khám phá giao diện.
- **Tích hợp điện thoại:** giao diện hỗ trợ luồng Bluetooth HFP/Android ADB thông qua local agent. Kết nối thiết bị thật cần chạy agent trên máy có quyền truy cập Bluetooth/ADB.

## Công nghệ

| Phần | Công nghệ |
| --- | --- |
| Giao diện | React, TypeScript, Vite |
| Ứng dụng demo | Cloudflare Workers, Static Assets, Durable Objects, Workers AI |
| AI trên Cloudflare | Groq API; model chính `openai/gpt-oss-120b`, model phản hồi nhanh `openai/gpt-oss-20b` |
| Chạy local | FastAPI, Python, Hybrid RAG, Docker Compose |
| Kho tri thức mẫu | Thẻ xử lý tình huống và FAQ tiếng Việt trong `data/mock_kb/` |

## Chạy local

Yêu cầu: Docker Compose. Tạo file cấu hình local từ mẫu:

```bash
cp .env.example .env
```

Nếu muốn dùng Groq ở local, thêm khóa API vào `GROQ_API_KEY` trong `.env`. Không đưa `.env` lên GitHub. Model mặc định đã đặt trong file mẫu; có thể thay đổi qua `GROQ_MODEL` và `GROQ_FAST_MODEL`.

Khởi chạy ứng dụng:

```bash
docker compose up -d --build
```

- Giao diện: <http://localhost:5173>
- Backend health: <http://127.0.0.1:8000/api/health>
- Trạng thái kho RAG: <http://127.0.0.1:8000/api/rag/status>

Dừng ứng dụng:

```bash
docker compose down
```

## Triển khai Cloudflare

Đăng nhập Wrangler bằng tài khoản Cloudflare có quyền với Worker, sau đó chạy:

```bash
cd cloudflare
npm ci
npx wrangler secret put GROQ_API_KEY
npm run deploy
```

`npm run deploy` sẽ build giao diện rồi triển khai Worker. Có thể quản lý model và Secret trong **Workers & Pages → vietnamese-voice-rag-copilot → Settings → Runtime variables and secrets**. Không lưu API key dạng biến thường hoặc trong mã nguồn.

## Cấu trúc thư mục

```text
backend/       FastAPI, dịch vụ local, nhận dạng tiếng nói và Hybrid RAG
cloudflare/    Worker API, Durable Objects và cấu hình triển khai
frontend/      Giao diện React
data/mock_kb/ Kho thẻ tình huống và FAQ mẫu
eval/          Bộ dữ liệu và báo cáo đánh giá truy xuất RAG
tests/         Kiểm thử backend và các luồng chính
docker-compose.yml
```

## Ghi chú

- Bản Cloudflare phù hợp để truy cập giao diện và API qua mạng; tính năng Bluetooth/ADB với điện thoại thật cần local agent chạy trên máy người dùng.
- Không gửi dữ liệu khách hàng thật lên bản demo công khai. Hãy dùng dữ liệu đã được cho phép và cấu hình khóa API bằng Secret hoặc file `.env` local.
