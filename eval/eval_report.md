# Hybrid RAG Evaluation Report

- **Evaluation Mode:** `offline-deterministic`
- **Embedding Provider:** `huggingface` (`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`)
- **Test Cases:** `15` | **Indexed Docs:** `15` | **Indexed Chunks:** `22`
- **Top-K:** `3`

## Summary Metrics

| Metric | Value |
| --- | --- |
| Hit Rate @3 (Recall@3) | **100.0%** (15/15) |
| MRR (Mean Reciprocal Rank) | **1.0000** |
| Latency p50 (ms) | **0.50 ms** |
| Latency p95 (ms) | **0.69 ms** |
| Faithfulness / Grounding Pass | **100.0%** (15/15) |
| Hallucination Flag | **NONE** |

## Per-Query Breakdown

| Case | Ground Truth | Top-1 Retrieved | Rank | Hit@3 | Latency (ms) | Faithfulness Flag |
| --- | --- | --- | --- | --- | --- | --- |
| `eval_01` | `gia_cao` | `gia_cao` | 1 | PASS | 0.89 | GROUNDED |
| `eval_02` | `dang_dung_ben_khac` | `dang_dung_ben_khac` | 1 | PASS | 0.61 | GROUNDED |
| `eval_03` | `bao_mat_du_lieu` | `bao_mat_du_lieu` | 1 | PASS | 0.58 | GROUNDED |
| `eval_04` | `dang_ban` | `dang_ban` | 1 | PASS | 0.46 | GROUNDED |
| `eval_05` | `gui_tai_lieu` | `gui_tai_lieu` | 1 | PASS | 0.46 | GROUNDED |
| `eval_06` | `khong_nhu_cau` | `khong_nhu_cau` | 1 | PASS | 0.50 | GROUNDED |
| `eval_07` | `thoi_gian_trien_khai` | `thoi_gian_trien_khai` | 1 | PASS | 0.54 | GROUNDED |
| `eval_08` | `tu_choi_thang` | `tu_choi_thang` | 1 | PASS | 0.43 | GROUNDED |
| `eval_09` | `faq_api_integration` | `faq_api_integration` | 1 | PASS | 0.56 | GROUNDED |
| `eval_10` | `faq_security_compliance` | `faq_security_compliance` | 1 | PASS | 0.49 | GROUNDED |
| `eval_11` | `faq_pricing_tiers` | `faq_pricing_tiers` | 1 | PASS | 0.41 | GROUNDED |
| `eval_12` | `faq_stt_accuracy` | `faq_stt_accuracy` | 1 | PASS | 0.49 | GROUNDED |
| `eval_13` | `faq_onboarding_sla` | `faq_onboarding_sla` | 1 | PASS | 0.51 | GROUNDED |
| `eval_14` | `faq_excel_sqlite_sync` | `faq_excel_sqlite_sync` | 1 | PASS | 0.47 | GROUNDED |
| `eval_15` | `faq_trial_policy` | `faq_trial_policy` | 1 | PASS | 0.60 | GROUNDED |
