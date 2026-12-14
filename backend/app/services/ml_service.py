"""Local Machine Learning Engine (scikit-learn) for AI Telesale Copilot.

Includes 3 fast, self-training local ML models:
1. ObjectionIntentClassifier: TF-IDF (word + char_wb n-grams) + LogisticRegression
   to catch paraphrased/semantic Vietnamese customer objections beyond exact keywords.
2. CustomerSentimentPredictor: TF-IDF + LogisticRegression 3-class sentiment analyzer
   (positive / neutral / resistant) with real-time attitude probabilities.
3. LeadPropensityScorer: RandomForestClassifier + engineered B2B features + online
   learning from labeled rows in the active Excel workbook to rank leads 0..100.
"""

from __future__ import annotations

import os
import re
import threading
import time
import unicodedata
from pathlib import Path
from typing import Any

import joblib
import numpy as np
from sklearn.ensemble import RandomForestClassifier
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import FeatureUnion, Pipeline

from app.services.stt_service import get_battlecards_path, load_battlecards

_BACKEND_DIR = Path(__file__).resolve().parents[2]
_DEFAULT_MODELS_DIR = _BACKEND_DIR.parent / "data" / "models"


def get_models_dir() -> Path:
    raw = os.getenv("DATA_DIR", "").strip()
    if not raw:
        return _DEFAULT_MODELS_DIR
    p = Path(raw)
    if not p.is_absolute():
        p = (_BACKEND_DIR / p).resolve()
    return p / "models"


def strip_vi(text: str) -> str:
    nfd = unicodedata.normalize("NFD", str(text).lower())
    no_marks = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")
    normalized = unicodedata.normalize("NFC", no_marks.replace("đ", "d"))
    return " ".join(re.findall(r"\w+", normalized))


# ---------------------------------------------------------------------------
# Seed Datasets for Vietnamese B2B Telesale ML Models
# ---------------------------------------------------------------------------

INTENT_SEED_SAMPLES: list[tuple[str, str]] = [
    # khong_nhu_cau
    ("bên anh chưa có nhu cầu sử dụng phần mềm này", "khong_nhu_cau"),
    ("hiện tại công ty đang vận hành ổn rồi em ơi", "khong_nhu_cau"),
    ("anh không quan tâm mảng này đâu nhé", "khong_nhu_cau"),
    ("chưa phù hợp với quy mô bên anh lúc này", "khong_nhu_cau"),
    ("team anh tự xử lý thủ công vẫn ổn rồi", "khong_nhu_cau"),
    ("khong can dau em ben anh co doi lam roi", "khong_nhu_cau"),
    ("chua co ke hoach trien khai phan mem moi", "khong_nhu_cau"),
    # dang_dung_ben_khac
    ("bên chị đang dùng hệ thống của bên khác ổn định rồi", "dang_dung_ben_khac"),
    ("công ty anh đã ký hợp đồng với đơn vị khác mất rồi", "dang_dung_ben_khac"),
    ("bên mình đang xài phần mềm tổng đài khác rồi em", "dang_dung_ben_khac"),
    ("có crm riêng đang chạy ổn rồi chưa muốn đổi", "dang_dung_ben_khac"),
    ("dang dung giai phap nha cung cap khac on dinh lam", "dang_dung_ben_khac"),
    # bao_mat_du_lieu
    ("bên anh rất sợ lộ thông tin khách hàng ra ngoài", "bao_mat_du_lieu"),
    ("dữ liệu tài chính nhạy cảm có đảm bảo an toàn thông tin không", "bao_mat_du_lieu"),
    ("có chạy hoàn toàn nội bộ offline trên server công ty được không", "bao_mat_du_lieu"),
    ("ngại nhất khoản rò rỉ dữ liệu khách khi kết nối cloud", "bao_mat_du_lieu"),
    ("ben anh bat buoc phai tuan thu bao mat pii", "bao_mat_du_lieu"),
    # dang_ban
    ("anh đang họp với đối tác có gì gọi lại sau nhé", "dang_ban"),
    ("chị đang bận xử lý đơn hàng không tiện nghe máy", "dang_ban"),
    ("đang chạy xe ngoài đường ồn lắm lúc khác gọi nha", "dang_ban"),
    ("chiều nay khoảng 4 giờ gọi lại cho anh", "dang_ban"),
    ("hôm nay anh kín lịch rồi để tuần sau trao đổi", "dang_ban"),
    ("dang ban lam em oi de chieu goi lai", "dang_ban"),
    ("chua ranh de nghe dau em nhan sau nhe", "dang_ban"),
    ("chị đang có khách đợi ngoài sảnh", "dang_ban"),
    # tu_choi_thang
    ("thôi đừng gọi làm phiền anh nữa nhé", "tu_choi_thang"),
    ("anh không mua đâu em dẹp đi", "tu_choi_thang"),
    ("xóa số chị ra khỏi danh sách gọi đi", "tu_choi_thang"),
    ("bên em gọi nhiều quá anh từ chối thẳng luôn", "tu_choi_thang"),
    ("không có tiền đầu tư mấy cái này đâu bỏ qua đi", "tu_choi_thang"),
    ("dung goi nua anh khong mua dau", "tu_choi_thang"),
    ("khong bao gio dung may dich vu nay", "tu_choi_thang"),
    ("stop calling me anh khong muon nghe", "tu_choi_thang"),
    # gia_cao
    ("chi phí bên em hơi cao so với ngân sách bên anh", "gia_cao"),
    ("giá đắt quá em ơi có gói nào rẻ hơn không", "gia_cao"),
    ("kinh phí quý này bên chị bị cắt giảm rồi", "gia_cao"),
    ("phần mềm gì mà mắc thế giảm giá thêm đi", "gia_cao"),
    ("ngân sách marketing hạn hẹp không đủ chi trả", "gia_cao"),
    ("chi phi lon qua khong du ngan sach dau tu", "gia_cao"),
    ("dat the em ben kia bao gia re hon nhieu", "gia_cao"),
    ("hoi mac so voi hieu qua mang lai", "gia_cao"),
    # gui_tai_lieu
    ("em cứ gửi thông tin tài liệu để anh đọc trước", "gui_tai_lieu"),
    ("nhắn bảng giá và tài liệu qua email này cho chị", "gui_tai_lieu"),
    ("gửi email giới thiệu sản phẩm đi rồi anh xem sau", "gui_tai_lieu"),
    ("gửi case study ngành của anh qua email nhé", "gui_tai_lieu"),
    ("nhắn qua zalo cho chị xem tài liệu trước đi", "gui_tai_lieu"),
    ("gui tai lieu tham khao qua email cho anh truoc", "gui_tai_lieu"),
    ("gui bao gia cho chi nhe", "gui_tai_lieu"),
    ("cho anh xin slide gioi thieu qua mail nhe", "gui_tai_lieu"),
    # thoi_gian_trien_khai
    ("cài đặt và đào tạo đội ngũ mất bao lâu thì chạy được", "thoi_gian_trien_khai"),
    ("triển khai hệ thống mới chắc phức tạp và tốn thời gian lắm", "thoi_gian_trien_khai"),
    ("bên em có hỗ trợ hướng dẫn sử dụng cho nhân viên mới không", "thoi_gian_trien_khai"),
    ("mat bao lau de onboarding xong cho team", "thoi_gian_trien_khai"),
    # hoi_y_kien_sep
    ("cái này anh phải hỏi lại ý kiến sếp mới quyết được", "hoi_y_kien_sep"),
    ("để chị trình ban giám đốc duyệt ngân sách rồi báo em", "hoi_y_kien_sep"),
    ("anh không tự quyết định được phải họp nội bộ đã", "hoi_y_kien_sep"),
    ("bên mua hàng và sếp bên chị duyệt mới mua được", "hoi_y_kien_sep"),
    ("phai xin y kien giam doc moi chot duoc em oi", "hoi_y_kien_sep"),
    # ngai_thao_tac
    ("sợ các bạn nhân viên lười nhập liệu rườm rà không chịu dùng", "ngai_thao_tac"),
    ("mấy bạn sale bên anh không rành công nghệ sợ khó thao tác", "ngai_thao_tac"),
    ("công cụ phức tạp quá nhân viên ngại dùng lắm em", "ngai_thao_tac"),
    ("nhap tay nhieu qua nhan su ngai dung", "ngai_thao_tac"),
    # do_chinh_xac_giong_noi
    ("giọng miền trung miền nam hoặc văn phòng ồn nó nghe có chuẩn không", "do_chinh_xac_giong_noi"),
    ("thu âm qua bluetooth có bị trễ hay nhận diện nhầm chữ không", "do_chinh_xac_giong_noi"),
    ("phòng sale nhiều tiếng ồn lắm AI nghe có bị lẫn không", "do_chinh_xac_giong_noi"),
    ("giong dia phuong nghe co bi sai nhieu khong em", "do_chinh_xac_giong_noi"),
    # dung_thu_poc
    ("bên em có cho dùng thử miễn phí trước khi mua không", "dung_thu_poc"),
    ("cho team anh test thử trên dữ liệu thật một tuần xem sao", "dung_thu_poc"),
    ("chạy thử PoC để kiểm chứng hiệu quả thực tế được không em", "dung_thu_poc"),
    ("muon trai nghiem thu truoc khi ky hop dong", "dung_thu_poc"),
    # tich_hop_he_thong
    ("có kết nối được với tổng đài hiện tại và đồng bộ crm không", "tich_hop_he_thong"),
    ("sau khi gọi xong có xuất ra file excel hay đẩy sang hệ thống khác không", "tich_hop_he_thong"),
    ("bên anh muốn lưu lịch sử gọi đồng bộ vào phần mềm bán hàng sẵn có", "tich_hop_he_thong"),
    ("dong bo excel va crm hien tai duoc khong", "tich_hop_he_thong"),
    # quy_mo_nho_dac_thu
    ("team anh có 5 người quy mô nhỏ có phù hợp dùng không", "quy_mo_nho_dac_thu"),
    ("ngành bất động sản hay nha khoa bên chị đặc thù lắm có kịch bản riêng không", "quy_mo_nho_dac_thu"),
    ("đội ngũ ít nhân sự sợ đầu tư phần mềm lớn không hợp", "quy_mo_nho_dac_thu"),
    ("nganh dac thu it nguoi co dung duoc goi nho khong", "quy_mo_nho_dac_thu"),
    # hoan_sang_thang_sau
    ("để sang tháng sau hết hợp đồng bên cũ rồi tính tiếp em nhé", "hoan_sang_thang_sau"),
    ("quý sau bên anh mới có kế hoạch duyệt ngân sách cho mảng này", "hoan_sang_thang_sau"),
    ("cuối năm bận lắm để đầu năm tới liên hệ lại nha", "hoan_sang_thang_sau"),
    ("chua toi ky ngan sach de thang toi trao doi nhe", "hoan_sang_thang_sau"),
    # chot_lich_demo
    ("nghe hợp lý đấy em đặt lịch demo sáng mai cho anh xem nhé", "chot_lich_demo"),
    ("ok nghe hay đấy gửi hợp đồng hoặc báo giá chi tiết đi em", "chot_lich_demo"),
    ("chiều nay hoặc thứ năm hẹn demo 15 phút với team chị nha", "chot_lich_demo"),
    ("chot lich demo tuan nay luon em nhe", "chot_lich_demo"),
    # open_positive (true neutral exploratory baseline to prevent false positives)
    ("alô anh đang nghe đây em nói nhanh giúp anh nhé", "open_positive"),
    ("em giới thiệu tổng quan xem bên em làm giải pháp gì thế", "open_positive"),
    ("ừ anh hiểu rồi em cứ chia sẻ thêm đi", "open_positive"),
    ("vâng bên chị đang lắng nghe em trình bày", "open_positive"),
    ("em bên công ty nào gọi đến đấy", "open_positive"),
    ("alo em oi cu noi tiep di anh van dang nghe", "open_positive"),
]

SENTIMENT_SEED_SAMPLES: list[tuple[str, str]] = [
    # positive
    ("nghe hay đấy em nói thêm giúp anh", "positive"),
    ("ok đặt lịch demo chiều mai nhé", "positive"),
    ("bên chị đang rất cần giải pháp này", "positive"),
    ("gửi tài liệu cho anh xem ngay nhé anh quan tâm", "positive"),
    ("tuyệt vời bên mình đúng lúc đang tuyển thêm sale", "positive"),
    ("hợp lý đấy chi phí vậy chấp nhận được", "positive"),
    ("cho anh dùng thử một tuần xem hiệu quả thế nào", "positive"),
    ("hay qua em tu van chi tiet cho chi nhe", "positive"),
    ("anh dong y xem demo ngan 10 phut", "positive"),
    ("cho team anh test thử PoC tuần này luôn nhé", "positive"),
    # neutral
    ("anh đang họp lát nữa gọi lại nhé", "neutral"),
    ("để chị cân nhắc rồi trao đổi lại với sếp", "neutral"),
    ("hiện tại bên anh đang bận kiểm kho", "neutral"),
    ("em cứ gửi thông tin đi để lúc rảnh anh đọc", "neutral"),
    ("tuần sau gọi lại cho anh vào buổi sáng", "neutral"),
    ("chị đang đi công tác chưa xem được", "neutral"),
    ("de anh hoi lai phong ky thuat xem sao", "neutral"),
    ("gio chua quyet dinh duoc de cuoi thang tinh", "neutral"),
    ("team anh nhỏ với lại phải hỏi giám đốc đã", "neutral"),
    ("tích hợp với excel và tổng đài hiện tại thế nào em", "neutral"),
    # resistant
    ("không có nhu cầu đâu đừng gọi nữa", "resistant"),
    ("đắt quá bên anh không đủ ngân sách", "resistant"),
    ("bên chị dùng phần mềm khác ổn định rồi", "resistant"),
    ("thôi không mua đâu mất thời gian lắm", "resistant"),
    ("dẹp đi anh không quan tâm quảng cáo", "resistant"),
    ("chi phi cao qua khong phu hop ben anh", "resistant"),
    ("ko can dau em dung goi lam phien", "resistant"),
    ("tu choi nhe ben anh khong co nhu cau", "resistant"),
    ("nhân viên lười dùng rườm rà lắm bên anh không triển khai đâu", "resistant"),
]

SENTIMENT_LABEL_VI = {
    "positive": "Cởi mở / Quan tâm",
    "neutral": "Trung lập / Đang cân nhắc",
    "resistant": "Phòng thủ / Từ chối",
}

HIGH_SENIORITY_TERMS = (
    "ceo",
    "chủ tịch",
    "giám đốc",
    "founder",
    "co-founder",
    "owner",
    "chủ xưởng",
    "chủ doanh nghiệp",
    "tổng giám đốc",
)
MID_SENIORITY_TERMS = (
    "phó giám đốc",
    "trưởng phòng",
    "quản lý",
    "manager",
    "lead",
    "trưởng nhóm",
    "head",
)
HOOK_POSITIVE_TERMS = (
    "mở rộng",
    "tuyển",
    "tăng",
    "quảng cáo",
    "tiktok",
    "khai trương",
    "ra mắt",
    "mở cơ sở",
    "xuất khẩu",
    "tối ưu",
    "tự động",
    "tập trung",
    "showroom",
    "chốt",
    "mới",
)
NOTE_POSITIVE_TERMS = (
    "quan tâm",
    "hẹn",
    "demo",
    "tài liệu",
    "email",
    "case study",
    "ưu tiên",
    "đúng người",
    "cần",
    "khung giờ",
)
NOTE_NEGATIVE_TERMS = (
    "từ chối",
    "không nhu cầu",
    "không có nhu cầu",
    "sai số",
    "hủy",
    "đừng gọi",
    "không mua",
)
FIT_INDUSTRIES = (
    "logistics",
    "vận tải",
    "y tế",
    "thẩm mỹ",
    "nha khoa",
    "nội thất",
    "xây dựng",
    "giáo dục",
    "đào tạo",
    "sản xuất",
    "công nghệ",
    "bất động sản",
    "thương mại",
)


def extract_lead_features(lead: dict[str, Any]) -> tuple[np.ndarray, list[str]]:
    """Extract 9 numerical ML features and human-readable Vietnamese signals."""
    reasons: list[str] = []

    role = strip_vi(str(lead.get("Chuc_Vu", "")))
    seniority = 0.40
    if any(strip_vi(t) in role for t in MID_SENIORITY_TERMS):
        seniority = 0.78
        reasons.append("Chức vụ quản lý cấp trung")
    if any(strip_vi(t) in role for t in HIGH_SENIORITY_TERMS) and "pho" not in role:
        seniority = 1.0
        reasons.append("Đúng người quyết định (C-level/GĐ)")

    hook_raw = str(lead.get("Diem_Cham_Hook", "")).strip()
    hook_norm = strip_vi(hook_raw)
    hook_hits = sum(1 for t in HOOK_POSITIVE_TERMS if strip_vi(t) in hook_norm)
    hook_buying = min(1.0, hook_hits / 3.0)
    hook_detail = min(1.0, len(hook_raw) / 70.0)
    if hook_hits >= 2:
        reasons.append("Điểm chạm tăng trưởng rõ rệt")
    elif hook_hits == 1:
        reasons.append("Có tín hiệu nhu cầu từ Hook")

    notes_raw = str(lead.get("Ghi_Chu_Chi_Tiet", "")).strip()
    notes_norm = strip_vi(notes_raw)
    pos_note_hits = sum(1 for t in NOTE_POSITIVE_TERMS if strip_vi(t) in notes_norm)
    neg_note_hits = sum(1 for t in NOTE_NEGATIVE_TERMS if strip_vi(t) in notes_norm)
    notes_pos = min(1.0, pos_note_hits / 2.0)
    notes_neg = min(1.0, neg_note_hits / 1.5)
    if pos_note_hits > 0 and neg_note_hits == 0:
        reasons.append("Ghi chú có tín hiệu tích cực")
    if neg_note_hits > 0:
        reasons.append("Ghi chú có dấu hiệu từ chối")

    status_norm = strip_vi(str(lead.get("Trang_Thai_Goi", "")))
    if "demo" in status_norm or "quan tam" in status_norm:
        status_momentum = 0.95
        reasons.append("Đang quan tâm / Hẹn demo")
    elif "tai lieu" in status_norm or "email" in status_norm:
        status_momentum = 0.78
        reasons.append("Đã gửi tài liệu tham khảo")
    elif "goi lai" in status_norm or "ban" in status_norm:
        status_momentum = 0.58
    elif "khong nhu cau" in status_norm or "tu choi" in status_norm:
        status_momentum = 0.08
    elif "khong nghe" in status_norm or "sai so" in status_norm:
        status_momentum = 0.30
    else:
        status_momentum = 0.54

    try:
        call_count = int(float(lead.get("So_Lan_Goi", 0) or 0))
    except (TypeError, ValueError):
        call_count = 0
    call_attempts_norm = min(1.0, max(0, call_count) / 5.0)

    sdt = str(lead.get("SDT", "")).strip()
    has_phone = 1.0 if len(re.sub(r"\D", "", sdt)) >= 8 else 0.0

    industry_norm = strip_vi(str(lead.get("Nganh_Nghe", "")))
    industry_fit = 0.85 if any(strip_vi(t) in industry_norm for t in FIT_INDUSTRIES) else 0.50

    if not reasons:
        reasons.append("Khách hàng mới chờ khai thác")

    vec = np.array(
        [
            seniority,
            hook_buying,
            hook_detail,
            notes_pos,
            notes_neg,
            status_momentum,
            call_attempts_norm,
            has_phone,
            industry_fit,
        ],
        dtype=np.float64,
    )
    return vec, reasons[:3]


class TelesaleMLService:
    """Manages 3 local scikit-learn ML models with thread-safe retraining."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._intent_pipeline: Pipeline | None = None
        self._sentiment_pipeline: Pipeline | None = None
        self._lead_scorer_model: RandomForestClassifier | None = None
        self._intent_samples_count: int = 0
        self._sentiment_samples_count: int = 0
        self._lead_samples_count: int = 0
        self._last_trained_at: str = ""

    def _build_text_pipeline(self, C: float = 2.5) -> Pipeline:
        features = FeatureUnion(
            [
                ("word", TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True)),
                (
                    "char",
                    TfidfVectorizer(
                        analyzer="char_wb",
                        ngram_range=(3, 5),
                        sublinear_tf=True,
                    ),
                ),
            ]
        )
        return Pipeline(
            [
                ("tfidf", features),
                (
                    "clf",
                    LogisticRegression(
                        C=C,
                        max_iter=1000,
                        class_weight="balanced",
                    ),
                ),
            ]
        )

    def _augment_text_pair(self, text: str, label: str, out: list[tuple[str, str]]) -> None:
        clean = " ".join(str(text).split())
        if not clean:
            return
        out.append((clean.lower(), label))
        stripped = strip_vi(clean)
        if stripped and stripped != clean.lower():
            out.append((stripped, label))

    def train_intent_model(self, battlecards: list[dict[str, Any]]) -> None:
        samples: list[tuple[str, str]] = []
        for text, label in INTENT_SEED_SAMPLES:
            self._augment_text_pair(text, label, samples)

        for card in battlecards:
            cid = str(card.get("id", "")).strip()
            if not cid:
                continue
            self._augment_text_pair(str(card.get("title", "")), cid, samples)
            for kw in card.get("keywords", []):
                self._augment_text_pair(str(kw), cid, samples)

        texts = [t for t, _ in samples]
        labels = [y for _, y in samples]

        pipeline = self._build_text_pipeline(C=3.0)
        pipeline.fit(texts, labels)

        with self._lock:
            self._intent_pipeline = pipeline
            self._intent_samples_count = len(samples)
            self._persist_artifact("intent_classifier.joblib", pipeline)

    def train_sentiment_model(self) -> None:
        samples: list[tuple[str, str]] = []
        for text, label in SENTIMENT_SEED_SAMPLES:
            self._augment_text_pair(text, label, samples)

        texts = [t for t, _ in samples]
        labels = [y for _, y in samples]

        pipeline = self._build_text_pipeline(C=2.0)
        pipeline.fit(texts, labels)

        with self._lock:
            self._sentiment_pipeline = pipeline
            self._sentiment_samples_count = len(samples)
            self._persist_artifact("sentiment_classifier.joblib", pipeline)

    def _generate_seed_lead_dataset(self) -> tuple[np.ndarray, np.ndarray]:
        rng = np.random.default_rng(42)
        rows: list[np.ndarray] = []
        labels: list[int] = []

        # Positive & Warm-Potential B2B profiles (including uncalled leads with strong role/hook)
        for idx in range(36):
            seniority = rng.choice([0.78, 1.0], p=[0.45, 0.55])
            hook_buy = rng.uniform(0.33, 1.0)
            hook_det = rng.uniform(0.35, 1.0)
            note_pos = 0.0 if idx < 14 else rng.uniform(0.35, 1.0)
            note_neg = 0.0
            status_m = 0.54 if idx < 14 else rng.uniform(0.55, 0.95)
            calls = 0.0 if idx < 14 else rng.uniform(0.0, 0.45)
            has_phone = 1.0
            ind_fit = rng.uniform(0.50, 1.0)
            rows.append(
                np.array(
                    [
                        seniority,
                        hook_buy,
                        hook_det,
                        note_pos,
                        note_neg,
                        status_m,
                        calls,
                        has_phone,
                        ind_fit,
                    ]
                )
            )
            labels.append(1)

        # Negative / Cold B2B profiles (weak role/hook or explicit rejection)
        for _ in range(36):
            seniority = rng.choice([0.35, 0.40, 0.78], p=[0.5, 0.35, 0.15])
            hook_buy = rng.uniform(0.0, 0.25)
            hook_det = rng.uniform(0.0, 0.35)
            note_pos = 0.0
            note_neg = rng.choice([0.0, 0.67, 1.0], p=[0.35, 0.35, 0.30])
            status_m = rng.uniform(0.08, 0.45)
            calls = rng.uniform(0.4, 1.0)
            has_phone = rng.choice([0.0, 1.0], p=[0.15, 0.85])
            ind_fit = rng.uniform(0.35, 0.65)
            rows.append(
                np.array(
                    [
                        seniority,
                        hook_buy,
                        hook_det,
                        note_pos,
                        note_neg,
                        status_m,
                        calls,
                        has_phone,
                        ind_fit,
                    ]
                )
            )
            labels.append(0)

        return np.vstack(rows), np.array(labels)

    def train_lead_scorer(self, leads: list[dict[str, Any]] | None = None) -> None:
        X_seed, y_seed = self._generate_seed_lead_dataset()
        extra_X: list[np.ndarray] = []
        extra_y: list[int] = []

        # Online learning from labeled rows in active Excel data
        for lead in leads or []:
            status_norm = strip_vi(str(lead.get("Trang_Thai_Goi", "")))
            vec, _ = extract_lead_features(lead)
            if "demo" in status_norm or "quan tam" in status_norm or "tai lieu" in status_norm:
                for _ in range(2):
                    extra_X.append(vec)
                    extra_y.append(1)
            elif "khong nhu cau" in status_norm or "tu choi" in status_norm or "sai so" in status_norm:
                for _ in range(2):
                    extra_X.append(vec)
                    extra_y.append(0)

        if extra_X:
            X = np.vstack([X_seed, np.vstack(extra_X)])
            y = np.concatenate([y_seed, np.array(extra_y)])
        else:
            X, y = X_seed, y_seed

        clf = RandomForestClassifier(
            n_estimators=80,
            max_depth=5,
            random_state=42,
        )
        clf.fit(X, y)

        with self._lock:
            self._lead_scorer_model = clf
            self._lead_samples_count = len(y)
            self._last_trained_at = time.strftime("%Y-%m-%d %H:%M:%S")
            self._persist_artifact("lead_scorer_rf.joblib", clf)

    def _persist_artifact(self, filename: str, obj: Any) -> None:
        try:
            models_dir = get_models_dir()
            models_dir.mkdir(parents=True, exist_ok=True)
            joblib.dump(obj, models_dir / filename)
        except Exception:
            pass

    def _ensure_models_loaded(self, battlecards: list[dict[str, Any]] | None = None) -> None:
        with self._lock:
            if self._intent_pipeline is None:
                cards = battlecards if battlecards is not None else []
                self.train_intent_model(cards)
            if self._sentiment_pipeline is None:
                self.train_sentiment_model()
            if self._lead_scorer_model is None:
                self.train_lead_scorer()

    async def ensure_initialized(self) -> None:
        cards = await load_battlecards()
        with self._lock:
            if self._intent_pipeline is None:
                self.train_intent_model(cards)
            if self._sentiment_pipeline is None:
                self.train_sentiment_model()
            if self._lead_scorer_model is None:
                self.train_lead_scorer()

    def predict_intent(
        self,
        text: str,
        battlecards: list[dict[str, Any]],
        threshold: float = 0.28,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        self._ensure_models_loaded(battlecards)
        clean = " ".join(str(text).split())
        if not clean:
            return {
                "matched_card_id": None,
                "matched_card": None,
                "predicted_class": "open_positive",
                "confidence": 0.0,
                "top_candidates": [],
                "latency_ms": 0.0,
            }

        # Combine raw & accent-stripped text so TF-IDF catches both forms simultaneously
        query = f"{clean.lower()} {strip_vi(clean)}"
        with self._lock:
            assert self._intent_pipeline is not None
            classes = list(self._intent_pipeline.classes_)
            probs = self._intent_pipeline.predict_proba([query])[0]

        ranked = sorted(
            zip(classes, probs),
            key=lambda item: float(item[1]),
            reverse=True,
        )
        top_class, top_prob = ranked[0][0], float(ranked[0][1])

        card_map = {str(c.get("id")): c for c in battlecards}
        matched_card = (
            card_map.get(top_class)
            if top_class != "open_positive" and top_prob >= threshold
            else None
        )

        latency_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "matched_card_id": matched_card["id"] if matched_card else None,
            "matched_card": matched_card,
            "predicted_class": top_class,
            "confidence": round(top_prob, 4),
            "top_candidates": [
                {"class_id": cid, "confidence": round(float(p), 4)}
                for cid, p in ranked[:3]
            ],
            "latency_ms": latency_ms,
        }

    def classify_battlecard_intent(
        self,
        text: str,
        battlecards: list[dict[str, Any]],
        threshold: float = 0.42,
    ) -> dict[str, Any]:
        """Second-stage intent classifier used only after deterministic keyword lookup."""
        return self.predict_intent(text, battlecards, threshold=threshold)

    def predict_sentiment(self, text: str) -> dict[str, Any]:
        t0 = time.perf_counter()
        self._ensure_models_loaded()
        clean = " ".join(str(text).split())
        if not clean:
            return {
                "sentiment": "neutral",
                "label_vi": SENTIMENT_LABEL_VI["neutral"],
                "confidence": 0.0,
                "scores": {"positive": 0.33, "neutral": 0.34, "resistant": 0.33},
                "latency_ms": 0.0,
            }

        query = f"{clean.lower()} {strip_vi(clean)}"
        with self._lock:
            assert self._sentiment_pipeline is not None
            classes = list(self._sentiment_pipeline.classes_)
            probs = self._sentiment_pipeline.predict_proba([query])[0]

        scores = {c: round(float(p), 4) for c, p in zip(classes, probs)}
        best_sentiment = max(scores, key=lambda k: scores[k])
        latency_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "sentiment": best_sentiment,
            "label_vi": SENTIMENT_LABEL_VI.get(best_sentiment, best_sentiment),
            "confidence": scores[best_sentiment],
            "scores": scores,
            "latency_ms": latency_ms,
        }

    def score_leads(self, leads: list[dict[str, Any]]) -> dict[str, Any]:
        t0 = time.perf_counter()
        # Re-fit online with labeled rows in current leads list if available
        self.train_lead_scorer(leads)

        if not leads:
            return {
                "scores": [],
                "summary": {"hot": 0, "warm": 0, "cold": 0, "avg_score": 0},
                "latency_ms": 0.0,
            }

        feature_rows: list[np.ndarray] = []
        reasons_list: list[list[str]] = []
        for lead in leads:
            vec, reasons = extract_lead_features(lead)
            feature_rows.append(vec)
            reasons_list.append(reasons)

        X = np.vstack(feature_rows)
        with self._lock:
            assert self._lead_scorer_model is not None
            probs = self._lead_scorer_model.predict_proba(X)[:, 1]

        results: list[dict[str, Any]] = []
        hot = warm = cold = 0
        total_score = 0

        for lead, prob, vec, reasons in zip(leads, probs, feature_rows, reasons_list):
            # Blend RandomForest probability with domain signal baseline for smooth 0..100 ranking
            domain_prior = (
                0.28 * vec[0]
                + 0.24 * vec[1]
                + 0.14 * vec[3]
                + 0.22 * vec[5]
                + 0.12 * vec[8]
                - 0.30 * vec[4]
            )
            blended = float(np.clip(0.50 * prob + 0.50 * np.clip(domain_prior, 0.0, 1.0), 0.03, 0.98))
            score = int(round(blended * 100))

            if score >= 75:
                tier = "HOT"
                hot += 1
                action = "Ưu tiên gọi ngay & chốt lịch demo"
            elif score >= 45:
                tier = "WARM"
                warm += 1
                action = "Gọi khai thác Hook & gửi tài liệu"
            else:
                tier = "COLD"
                cold += 1
                action = "Nuôi dưỡng nhẹ / gọi sau"

            total_score += score
            results.append(
                {
                    "ID": str(lead.get("ID", "")),
                    "row_index": lead.get("row_index"),
                    "score": score,
                    "tier": tier,
                    "win_probability": round(blended, 4),
                    "reasons": reasons,
                    "recommended_action": action,
                }
            )

        latency_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "scores": results,
            "summary": {
                "hot": hot,
                "warm": warm,
                "cold": cold,
                "avg_score": round(total_score / len(leads), 1),
            },
            "latency_ms": latency_ms,
        }

    def get_status(self) -> dict[str, Any]:
        self._ensure_models_loaded()
        models_dir = get_models_dir()
        return {
            "ready": True,
            "battlecards_source": str(get_battlecards_path()),
            "models_dir": str(models_dir),
            "last_trained_at": self._last_trained_at,
            "models": [
                {
                    "id": "objection_intent_clf",
                    "name": "Phân loại Ý định & Từ chối Ngữ nghĩa",
                    "algorithm": "TF-IDF (Word + Char N-gram) + LogisticRegression",
                    "samples": self._intent_samples_count,
                },
                {
                    "id": "sentiment_clf",
                    "name": "Nhận diện Tâm lý Khách hàng",
                    "algorithm": "TF-IDF (Word + Char N-gram) + LogisticRegression (3 lớp)",
                    "samples": self._sentiment_samples_count,
                },
                {
                    "id": "lead_propensity_rf",
                    "name": "Chấm điểm Tiềm năng & Xếp hạng Lead",
                    "algorithm": "RandomForestClassifier (80 trees) + Online Excel Learning",
                    "samples": self._lead_samples_count,
                },
            ],
        }


ml_service = TelesaleMLService()
