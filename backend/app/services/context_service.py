"""Context Knowledge Base service — Offers, Sales Scripts, Objections & Multimodal Assets.

Lưu trữ nguyên tử tại `data/context/knowledge_base.json` và `data/context/assets/`.
Tổng hợp dữ liệu bật (enabled) thành ngữ cảnh văn bản + ảnh multimodal cho:
- AI Post-Call, AI Smart Reply, AI Smart Script (/api/ai/*)
- Đồng bộ thành Thẻ phản ứng Battlecards (/api/battlecards)
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from google import genai
from google.genai import types
from pydantic import BaseModel, Field

logger = logging.getLogger("telesale.context")

ContextCategory = Literal["offers", "scripts", "objections", "general"]

CATEGORY_LABELS: dict[str, str] = {
    "offers": "Ưu đãi & Chính sách đang có",
    "scripts": "Kịch bản Sale & Điểm nhấn",
    "objections": "Tình huống phản ứng khi sale",
    "general": "Tài liệu & Thông tin bổ sung",
}

ALLOWED_IMAGE_EXTS: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}
MIME_TO_EXT: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}
MAX_IMAGE_BYTES = 8 * 1024 * 1024  # 8 MB
_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,120}$")


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


class ContextImageAsset(BaseModel):
    id: str
    filename: str
    original_name: str = ""
    mime_type: str = "image/png"
    size_bytes: int = 0
    caption: str = ""
    url: str = ""
    created_at: str = Field(default_factory=_now_iso)


class ContextKnowledgeItem(BaseModel):
    id: str
    category: ContextCategory = "general"
    title: str
    content: str = ""
    tags: list[str] = Field(default_factory=list)
    pinned: bool = False
    enabled: bool = True
    images: list[ContextImageAsset] = Field(default_factory=list)
    created_at: str = Field(default_factory=_now_iso)
    updated_at: str = Field(default_factory=_now_iso)


class ContextKnowledgeStorePayload(BaseModel):
    version: int = 1
    updated_at: str = Field(default_factory=_now_iso)
    items: list[ContextKnowledgeItem] = Field(default_factory=list)


def _default_seed_items() -> list[ContextKnowledgeItem]:
    now = _now_iso()
    return [
        ContextKnowledgeItem(
            id="ctx_offer_starter",
            category="offers",
            title="Ưu đãi trải nghiệm & Miễn phí dùng thử 14 ngày",
            content=(
                "- Miễn phí trải nghiệm đầy đủ tính năng trong 14 ngày đầu cho khách hàng mới.\n"
                "- Giảm 20% phí thiết lập khi ký gói năm hoặc đăng ký trong tuần này.\n"
                "- Tặng kèm 01 buổi đào tạo trực tiếp 1-1 cho đội ngũ kinh doanh."
            ),
            tags=["ưu đãi", "dùng thử", "giảm giá", "tuần này"],
            pinned=True,
            enabled=True,
            created_at=now,
            updated_at=now,
        ),
        ContextKnowledgeItem(
            id="ctx_script_starter",
            category="scripts",
            title="Khung mở đầu 30 giây chạm đúng nỗi đau",
            content=(
                "Chào {{Danh_Xung}} {{Ten_Khach}}, em gọi cho {{Danh_Xung}} từ bộ phận giải pháp B2B.\n"
                "Em thấy bên {{Cong_Ty}} đang mở rộng mảng {{Nganh_Nghe}} nên xin phép chia sẻ nhanh cách giảm 30% thời gian xử lý data & tăng tỷ lệ chốt lịch hẹn.\n"
                "{{Danh_Xung}} cho em xin 45 giây nêu 2 điểm chính trước rồi mình cân nhắc sau nhé?"
            ),
            tags=["mở đầu", "kịch bản", "30s"],
            pinned=False,
            enabled=True,
            created_at=now,
            updated_at=now,
        ),
        ContextKnowledgeItem(
            id="ctx_obj_starter",
            category="objections",
            title="Phản ứng: Khách nói 'Đang dùng bên khác rồi / Không cần'",
            content=(
                "Từ khóa khách hay nói: đang dùng bên khác, có rồi, không có nhu cầu, ổn rồi.\n"
                "Hướng xử lý: Không tranh cãi. Xác nhận tích cực rồi hỏi 1 câu về điểm nghẽn hiện tại.\n"
                "Câu gợi ý: 'Dạ tuyệt vời quá ạ, đa số khách hàng bên em ban đầu cũng đã có sẵn hệ thống, nhưng vẫn kết hợp thêm phần tự động lọc khách & gửi tài liệu theo dõi để đội sale không bỏ sót kèo nóng. Hiện bên mình tỷ lệ phản hồi sau cuộc gọi đầu đạt khoảng bao nhiêu % ạ?'"
            ),
            tags=["đang dùng bên khác", "không có nhu cầu", "từ chối"],
            pinned=False,
            enabled=True,
            created_at=now,
            updated_at=now,
        ),
    ]


class ContextKnowledgeService:
    """Quản lý Kho Dữ liệu Bối cảnh (text + ảnh) đồng bộ cho toàn bộ AI & chiến dịch."""

    def __init__(self, base_dir: Path | None = None) -> None:
        project_root = Path(__file__).resolve().parents[3]
        self._context_dir = base_dir or (project_root / "data" / "context")
        self._assets_dir = self._context_dir / "assets"
        self._store_file = self._context_dir / "knowledge_base.json"
        self._lock = threading.RLock()

    def _use_temp_fallback_dir(self) -> None:
        fallback_dir = Path(tempfile.gettempdir()) / "vietnamese_voice_rag_context"
        self._context_dir = fallback_dir
        self._assets_dir = fallback_dir / "assets"
        self._store_file = fallback_dir / "knowledge_base.json"

    def _ensure_dirs(self) -> None:
        try:
            self._context_dir.mkdir(parents=True, exist_ok=True)
            self._assets_dir.mkdir(parents=True, exist_ok=True)
            if not os.access(self._context_dir, os.W_OK):
                raise PermissionError(f"Directory not writable: {self._context_dir}")
        except OSError as exc:
            logger.warning(
                "Context dir '%s' not writable (%s); using temporary directory fallback.",
                self._context_dir,
                exc,
            )
            self._use_temp_fallback_dir()
            self._context_dir.mkdir(parents=True, exist_ok=True)
            self._assets_dir.mkdir(parents=True, exist_ok=True)

    def _atomic_write_store(self, payload: ContextKnowledgeStorePayload) -> None:
        self._ensure_dirs()
        raw = json.dumps(payload.model_dump(), ensure_ascii=False, indent=2)
        fd, tmp_name = tempfile.mkstemp(
            dir=str(self._context_dir),
            prefix=".kb_",
            suffix=".tmp",
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(raw)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_name, self._store_file)
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass

    def _load_store(self) -> ContextKnowledgeStorePayload:
        with self._lock:
            self._ensure_dirs()
            if not self._store_file.exists():
                seeded = ContextKnowledgeStorePayload(
                    version=1,
                    updated_at=_now_iso(),
                    items=_default_seed_items(),
                )
                self._atomic_write_store(seeded)
                return seeded

            try:
                raw_data = json.loads(self._store_file.read_text(encoding="utf-8"))
                store = ContextKnowledgeStorePayload.model_validate(raw_data)
                return store
            except Exception as exc:
                logger.warning("Failed reading context store, returning empty fallback: %s", exc)
                return ContextKnowledgeStorePayload(items=[])

    @staticmethod
    def _sort_items(items: list[ContextKnowledgeItem]) -> list[ContextKnowledgeItem]:
        newest_first = sorted(items, key=lambda item: item.updated_at or "", reverse=True)
        return sorted(newest_first, key=lambda item: (not item.enabled, not item.pinned))

    def list_items(
        self,
        category: str | None = None,
        only_enabled: bool = False,
        search: str | None = None,
    ) -> dict[str, Any]:
        store = self._load_store()
        all_items = self._sort_items(store.items)

        counts: dict[str, int] = {k: 0 for k in CATEGORY_LABELS}
        enabled_count = 0
        total_images = 0
        for item in all_items:
            counts[item.category] = counts.get(item.category, 0) + 1
            if item.enabled:
                enabled_count += 1
                total_images += len(item.images)

        filtered = all_items
        if category and category != "all":
            filtered = [i for i in filtered if i.category == category]
        if only_enabled:
            filtered = [i for i in filtered if i.enabled]
        if search and search.strip():
            q = search.strip().lower()
            filtered = [
                i
                for i in filtered
                if q in i.title.lower()
                or q in i.content.lower()
                or any(q in t.lower() for t in i.tags)
                or any(q in (img.caption or "").lower() for img in i.images)
            ]

        return {
            "items": [i.model_dump() for i in filtered],
            "stats": {
                "total": len(all_items),
                "enabled_count": enabled_count,
                "active_images_count": total_images,
                "by_category": counts,
            },
            "updated_at": store.updated_at,
        }

    def get_item(self, item_id: str) -> ContextKnowledgeItem | None:
        store = self._load_store()
        for item in store.items:
            if item.id == item_id:
                return item
        return None

    def create_item(
        self,
        *,
        category: ContextCategory,
        title: str,
        content: str = "",
        tags: list[str] | None = None,
        pinned: bool = False,
        enabled: bool = True,
    ) -> ContextKnowledgeItem:
        clean_title = (title or "").strip()
        if not clean_title:
            raise ValueError("Tiêu đề dữ liệu bối cảnh không được để trống.")
        now = _now_iso()
        clean_tags = [t.strip() for t in (tags or []) if t and t.strip()]
        item = ContextKnowledgeItem(
            id=f"ctx_{uuid.uuid4().hex[:10]}",
            category=category,
            title=clean_title,
            content=(content or "").strip(),
            tags=clean_tags,
            pinned=pinned,
            enabled=enabled,
            images=[],
            created_at=now,
            updated_at=now,
        )
        with self._lock:
            store = self._load_store()
            store.items.insert(0, item)
            store.updated_at = now
            self._atomic_write_store(store)
        return item

    def update_item(
        self,
        item_id: str,
        *,
        category: ContextCategory | None = None,
        title: str | None = None,
        content: str | None = None,
        tags: list[str] | None = None,
        pinned: bool | None = None,
        enabled: bool | None = None,
    ) -> ContextKnowledgeItem:
        with self._lock:
            store = self._load_store()
            idx = next((i for i, x in enumerate(store.items) if x.id == item_id), -1)
            if idx < 0:
                raise KeyError(f"Không tìm thấy mục bối cảnh '{item_id}'.")

            existing = store.items[idx]
            next_title = existing.title if title is None else title.strip()
            if not next_title:
                raise ValueError("Tiêu đề dữ liệu bối cảnh không được để trống.")

            now = _now_iso()
            updated = existing.model_copy(
                update={
                    "category": existing.category if category is None else category,
                    "title": next_title,
                    "content": existing.content if content is None else content.strip(),
                    "tags": (
                        existing.tags
                        if tags is None
                        else [t.strip() for t in tags if t and t.strip()]
                    ),
                    "pinned": existing.pinned if pinned is None else bool(pinned),
                    "enabled": existing.enabled if enabled is None else bool(enabled),
                    "updated_at": now,
                }
            )
            store.items[idx] = updated
            store.updated_at = now
            self._atomic_write_store(store)
            return updated

    def delete_item(self, item_id: str) -> dict[str, Any]:
        with self._lock:
            store = self._load_store()
            idx = next((i for i, x in enumerate(store.items) if x.id == item_id), -1)
            if idx < 0:
                raise KeyError(f"Không tìm thấy mục bối cảnh '{item_id}'.")
            removed = store.items.pop(idx)
            store.updated_at = _now_iso()
            self._atomic_write_store(store)

            # Remove stored image assets only belonging to this item
            for img in removed.images:
                self._remove_asset_file_if_unreferenced(img.filename, store.items)
        return {"ok": True, "deleted_id": item_id}

    def _remove_asset_file_if_unreferenced(
        self, filename: str, remaining_items: list[ContextKnowledgeItem]
    ) -> None:
        if any(img.filename == filename for item in remaining_items for img in item.images):
            return
        try:
            safe_path = self.resolve_asset_path(filename)
            if safe_path.exists():
                safe_path.unlink()
        except Exception:
            pass

    def resolve_asset_path(self, filename: str) -> Path:
        clean_name = Path(filename or "").name
        if not clean_name or not _SAFE_FILENAME_RE.match(clean_name):
            raise ValueError("Tên file ảnh không hợp lệ.")
        assets_root = self._assets_dir.resolve()
        candidate = (assets_root / clean_name).resolve()
        if candidate.parent != assets_root:
            raise ValueError("Đường dẫn ảnh không hợp lệ.")
        return candidate

    @staticmethod
    def _matches_image_magic(ext: str, data: bytes) -> bool:
        if ext == ".png":
            return data.startswith(b"\x89PNG\r\n\x1a\n")
        if ext in (".jpg", ".jpeg"):
            return data.startswith(b"\xff\xd8\xff")
        if ext == ".gif":
            return data.startswith((b"GIF87a", b"GIF89a"))
        if ext == ".webp":
            return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
        return False

    def attach_image(
        self,
        *,
        item_id: str,
        raw_bytes: bytes,
        original_name: str,
        content_type: str | None = None,
        caption: str = "",
    ) -> tuple[ContextKnowledgeItem, ContextImageAsset]:
        if not raw_bytes:
            raise ValueError("File ảnh bị rỗng.")
        if len(raw_bytes) > MAX_IMAGE_BYTES:
            raise ValueError("Ảnh vượt quá dung lượng tối đa 8 MB.")

        ext = Path(original_name or "").suffix.lower()
        mime = (content_type or "").strip().lower().split(";")[0]
        if ext not in ALLOWED_IMAGE_EXTS:
            ext = MIME_TO_EXT.get(mime, "")
        if ext not in ALLOWED_IMAGE_EXTS:
            raise ValueError("Chỉ hỗ trợ ảnh PNG, JPG, JPEG, WEBP hoặc GIF.")
        if not self._matches_image_magic(ext, raw_bytes):
            raise ValueError("Nội dung file không khớp chữ ký nhị phân hình ảnh hợp lệ (PNG/JPEG/WEBP/GIF).")
        final_mime = ALLOWED_IMAGE_EXTS[ext]

        safe_filename = f"ctx_{uuid.uuid4().hex[:12]}{ext}"
        with self._lock:
            self._ensure_dirs()
            store = self._load_store()
            idx = next((i for i, x in enumerate(store.items) if x.id == item_id), -1)
            if idx < 0:
                raise KeyError(f"Không tìm thấy mục bối cảnh '{item_id}'.")

            dest_path = self._assets_dir / safe_filename
            dest_path.write_bytes(raw_bytes)

            now = _now_iso()
            asset = ContextImageAsset(
                id=f"img_{uuid.uuid4().hex[:8]}",
                filename=safe_filename,
                original_name=(original_name or safe_filename)[:120],
                mime_type=final_mime,
                size_bytes=len(raw_bytes),
                caption=(caption or "").strip(),
                url=f"/api/context/assets/{safe_filename}",
                created_at=now,
            )
            existing = store.items[idx]
            updated = existing.model_copy(
                update={
                    "images": [*existing.images, asset],
                    "updated_at": now,
                }
            )
            store.items[idx] = updated
            store.updated_at = now
            self._atomic_write_store(store)
            return updated, asset

    def update_image_caption(
        self, item_id: str, image_id: str, caption: str
    ) -> ContextKnowledgeItem:
        with self._lock:
            store = self._load_store()
            idx = next((i for i, x in enumerate(store.items) if x.id == item_id), -1)
            if idx < 0:
                raise KeyError(f"Không tìm thấy mục bối cảnh '{item_id}'.")
            existing = store.items[idx]
            found = False
            new_images: list[ContextImageAsset] = []
            for img in existing.images:
                if img.id == image_id:
                    found = True
                    new_images.append(img.model_copy(update={"caption": (caption or "").strip()}))
                else:
                    new_images.append(img)
            if not found:
                raise KeyError(f"Không tìm thấy ảnh '{image_id}' trong mục '{item_id}'.")
            now = _now_iso()
            updated = existing.model_copy(update={"images": new_images, "updated_at": now})
            store.items[idx] = updated
            store.updated_at = now
            self._atomic_write_store(store)
            return updated

    def delete_image(self, item_id: str, image_id: str) -> ContextKnowledgeItem:
        with self._lock:
            store = self._load_store()
            idx = next((i for i, x in enumerate(store.items) if x.id == item_id), -1)
            if idx < 0:
                raise KeyError(f"Không tìm thấy mục bối cảnh '{item_id}'.")
            existing = store.items[idx]
            target_img = next((img for img in existing.images if img.id == image_id), None)
            if not target_img:
                raise KeyError(f"Không tìm thấy ảnh '{image_id}'.")

            now = _now_iso()
            remaining_images = [img for img in existing.images if img.id != image_id]
            updated = existing.model_copy(update={"images": remaining_images, "updated_at": now})
            store.items[idx] = updated
            store.updated_at = now
            self._atomic_write_store(store)
            self._remove_asset_file_if_unreferenced(target_img.filename, store.items)
            return updated

    def build_compiled_prompt_context(
        self,
        extra_product_context: str = "",
        *,
        categories: list[str] | None = None,
        max_chars: int = 4500,
    ) -> str:
        """Compile enabled context items into clean prompt context for AI suggestions."""
        store = self._load_store()
        active_items = [i for i in self._sort_items(store.items) if i.enabled]
        if categories:
            allowed = set(categories)
            active_items = [i for i in active_items if i.category in allowed]

        sections: list[str] = []
        base_ctx = (extra_product_context or "").strip()
        if base_ctx:
            sections.append(f"[MÔ TẢ SẢN PHẨM / DỊCH VỤ CHUNG]\n{base_ctx}")

        by_cat: dict[str, list[ContextKnowledgeItem]] = {}
        for item in active_items:
            by_cat.setdefault(item.category, []).append(item)

        for cat_key in ("offers", "scripts", "objections", "general"):
            cat_items = by_cat.get(cat_key)
            if not cat_items:
                continue
            label = CATEGORY_LABELS[cat_key].upper()
            lines: list[str] = [f"[{label}]"]
            for item in cat_items:
                pin_prefix = "★ " if item.pinned else "- "
                lines.append(f"{pin_prefix}{item.title}")
                if item.content:
                    lines.append(f"  {item.content}")
                if item.tags:
                    lines.append(f"  Từ khóa: {', '.join(item.tags)}")
                for idx_img, img in enumerate(item.images, start=1):
                    cap = img.caption or img.original_name or img.filename
                    lines.append(f"  [Ảnh đính kèm #{idx_img}: {cap}]")
            sections.append("\n".join(lines))

        compiled = "\n\n".join(sections).strip()
        if not compiled:
            return "Giải pháp AI Telesale Copilot & CRM hỗ trợ tự động hóa chăm sóc khách hàng B2B."
        if len(compiled) > max_chars:
            return compiled[: max_chars - 3].rstrip() + "..."
        return compiled

    def build_retrieved_prompt_context(
        self,
        *,
        query: str,
        lead_info: dict[str, Any] | None = None,
        extra_product_context: str = "",
        top_k: int = 3,
    ) -> dict[str, Any]:
        """Return a bounded local RAG context and source metadata for AI calls."""
        # Lazy import keeps the store independent from its retrieval strategy.
        from app.services.rag_context_builder import RagContextBuilder

        return RagContextBuilder(self).build_prompt_context(
            query,
            extra_context=extra_product_context,
            lead_info=lead_info,
            top_k=top_k,
        )

    def get_active_image_parts(self, max_images: int = 4) -> list[dict[str, Any]]:
        """Trả về danh sách ảnh đang BẬT (bytes + mime_type + caption) để đính kèm cho Gemini Multimodal."""
        store = self._load_store()
        parts: list[dict[str, Any]] = []
        for item in self._sort_items(store.items):
            if not item.enabled:
                continue
            for img in item.images:
                if len(parts) >= max_images:
                    return parts
                try:
                    path = self.resolve_asset_path(img.filename)
                    if not path.exists():
                        continue
                    data = path.read_bytes()
                    if not data or len(data) > MAX_IMAGE_BYTES:
                        continue
                    parts.append(
                        {
                            "title": item.title,
                            "category": CATEGORY_LABELS.get(item.category, item.category),
                            "caption": img.caption or img.original_name or img.filename,
                            "mime_type": img.mime_type or "image/png",
                            "bytes": data,
                        }
                    )
                except Exception:
                    continue
        return parts

    def extract_text_from_image(
        self,
        *,
        item_id: str,
        image_id: str,
        gemini_api_key: str,
    ) -> dict[str, Any]:
        """Dùng Gemini Vision đọc chữ, ưu đãi, điều kiện & điểm nhấn từ ảnh đính kèm rồi lưu vào caption."""
        item = self.get_item(item_id)
        if not item:
            raise KeyError(f"Không tìm thấy mục bối cảnh '{item_id}'.")
        img = next((x for x in item.images if x.id == image_id), None)
        if not img:
            raise KeyError(f"Không tìm thấy ảnh '{image_id}'.")
        path = self.resolve_asset_path(img.filename)
        if not path.exists():
            raise FileNotFoundError(f"Không tìm thấy file ảnh trên ổ đĩa: {img.filename}")

        raw_bytes = path.read_bytes()
        model_name = (os.getenv("GEMINI_MODEL") or "gemini-2.5-flash").strip() or "gemini-2.5-flash"
        client = genai.Client(api_key=gemini_api_key)
        prompt = (
            "Hãy đọc và trích xuất toàn bộ thông tin quan trọng trên hình ảnh này bằng tiếng Việt "
            "(ví dụ: tên chương trình ưu đãi, mức giảm giá/lãi suất, điều kiện áp dụng, thời hạn, "
            "bảng giá, hotline/quy trình tư vấn, hoặc kịch bản bán hàng). "
            "Trình bày gọn gàng theo gạch đầu dòng súc tích để AI Telesale có thể dùng trực tiếp khi tư vấn."
        )
        response = client.models.generate_content(
            model=model_name,
            contents=[
                prompt,
                types.Part.from_bytes(data=raw_bytes, mime_type=img.mime_type or "image/png"),
            ],
            config=types.GenerateContentConfig(temperature=0.2),
        )
        extracted = (getattr(response, "text", None) or "").strip()
        if not extracted:
            raise RuntimeError("Gemini không trích xuất được nội dung từ ảnh này.")

        updated_item = self.update_image_caption(item_id, image_id, extracted)
        return {
            "ok": True,
            "extracted_text": extracted,
            "item": updated_item.model_dump(),
            "model": model_name,
        }


context_service = ContextKnowledgeService()
