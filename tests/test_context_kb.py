import shutil
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app
from app.services import ai_postcall
from app.services.context_service import ContextKnowledgeService

REAL_DATA_DIR = Path(__file__).resolve().parents[1] / "data"


def test_context_kb_crud_images_compiled_prompt_and_battlecard_sync(
    tmp_path: Path, monkeypatch
) -> None:
    kb_dir = tmp_path / "context"
    svc = ContextKnowledgeService(base_dir=kb_dir)

    from app.routers import context_kb as context_router

    monkeypatch.setattr(context_router, "context_service", svc)
    monkeypatch.setattr(ai_postcall, "context_service", svc)

    # Isolate battlecards.json in tmp_path
    shutil.copy2(REAL_DATA_DIR / "mock_kb" / "battlecards.json", tmp_path / "battlecards.json")
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.delenv("BATTLECARDS_PATH", raising=False)

    with TestClient(app) as client:
        # 1) Initial seeded list
        r_list = client.get("/api/context/items")
        assert r_list.status_code == 200
        init_data = r_list.json()
        assert init_data["stats"]["total"] >= 3

        # 2) Create new offer & objection
        r_offer = client.post(
            "/api/context/items",
            json={
                "category": "offers",
                "title": "Ưu đãi tháng 12 - Giảm 2% lãi suất",
                "content": "- Giảm ngay 2% lãi suất 6 tháng đầu\n- Miễn phí mở tài khoản số đẹp",
                "tags": ["giảm lãi suất", "tháng 12"],
                "pinned": True,
                "enabled": True,
            },
        )
        assert r_offer.status_code == 200
        offer_id = r_offer.json()["item"]["id"]

        r_obj = client.post(
            "/api/context/items",
            json={
                "category": "objections",
                "title": "Phản ứng: Chờ hỏi kế toán trưởng",
                "content": "- Dạ em gửi sẵn bảng tính tiết kiệm chi phí để anh/chị đưa kế toán xem\n- Chiều mai em gọi lại giải đáp cùng kế toán luôn được không ạ?",
                "tags": ["hỏi kế toán", "kế toán trưởng"],
                "pinned": False,
                "enabled": True,
            },
        )
        assert r_obj.status_code == 200
        obj_id = r_obj.json()["item"]["id"]

        # 3) Upload PNG image to offer & update caption
        png_bytes = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc```\x00\x00"
            b"\x00\x04\x00\x01\xf6\x178U\x00\x00\x00\x00IEND\xaeB`\x82"
        )
        r_up = client.post(
            f"/api/context/items/{offer_id}/images",
            files={"file": ("promo_q4.png", png_bytes, "image/png")},
            data={"caption": "Banner ưu đãi lãi suất 5.5%/năm"},
        )
        assert r_up.status_code == 200
        asset = r_up.json()["asset"]
        asset_id = asset["id"]
        asset_filename = asset["filename"]

        # Serve image safely & block traversal
        r_img = client.get(f"/api/context/assets/{asset_filename}")
        assert r_img.status_code == 200
        assert r_img.content == png_bytes

        r_bad = client.get("/api/context/assets/..%2Fsecret.png")
        assert r_bad.status_code in (400, 404)

        # Update image caption
        r_cap = client.put(
            f"/api/context/items/{offer_id}/images/{asset_id}",
            json={"caption": "Flyer ưu đãi 5.5%/năm áp dụng đến 31/12"},
        )
        assert r_cap.status_code == 200

        # 4) Verify compiled AI prompt includes active item & image caption, excludes disabled
        r_comp = client.get("/api/context/compiled", params={"product_context": "Gói SaaS Pro"})
        assert r_comp.status_code == 200
        compiled = r_comp.json()["compiled_prompt"]
        assert "Gói SaaS Pro" in compiled
        assert "Ưu đãi tháng 12 - Giảm 2% lãi suất" in compiled
        assert "Flyer ưu đãi 5.5%/năm áp dụng đến 31/12" in compiled

        # Disable offer -> disappears from compiled prompt
        r_dis = client.put(f"/api/context/items/{offer_id}", json={"enabled": False})
        assert r_dis.status_code == 200
        compiled_after = ai_postcall._default_product_context("Gói SaaS Pro")
        assert "Ưu đãi tháng 12 - Giảm 2% lãi suất" not in compiled_after["text"]

        # Re-enable offer -> check get_active_image_parts works for Gemini multimodal
        client.put(f"/api/context/items/{offer_id}", json={"enabled": True})
        img_parts = svc.get_active_image_parts(max_images=3)
        assert len(img_parts) == 1
        assert img_parts[0]["bytes"] == png_bytes

        # 5) Sync objection item to Battlecards & verify matcher picks it up
        r_sync = client.post("/api/context/sync-battlecard", json={"item_id": obj_id})
        assert r_sync.status_code == 200
        assert r_sync.json()["ok"] is True

        r_match = client.post(
            "/api/battlecards/match",
            json={"text": "Để anh hỏi kế toán trưởng bên anh đã nhé"},
        )
        assert r_match.status_code == 200
        matched_titles = [c["title"] for c in r_match.json()["matched"]]
        assert "Phản ứng: Chờ hỏi kế toán trưởng" in matched_titles

        # 6) Delete image & item cleans up disk file
        r_del_img = client.delete(f"/api/context/items/{offer_id}/images/{asset_id}")
        assert r_del_img.status_code == 200
        assert not (kb_dir / "assets" / asset_filename).exists()

        r_del_item = client.delete(f"/api/context/items/{offer_id}")
        assert r_del_item.status_code == 200
