"""Automated Hybrid RAG evaluation harness supporting offline deterministic mode and LLM-as-a-judge."""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = PROJECT_ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.services.rag_engine import Document, HybridRagEngine, tokenize_vi_folded  # noqa: E402


def load_corpus(kb_dir: Path) -> list[Document]:
    """Load battlecards and product FAQs into unified Document objects."""
    docs: list[Document] = []
    battlecards_file = kb_dir / "battlecards.json"
    faq_file = kb_dir / "product_faq.json"

    if battlecards_file.exists():
        cards = json.loads(battlecards_file.read_text(encoding="utf-8"))
        for card in cards:
            cid = str(card.get("id") or "")
            bullets = " ".join(str(b) for b in card.get("bullet_points", []))
            next_q = str(card.get("next_question") or "")
            docs.append(
                Document(
                    doc_id=cid,
                    title=str(card.get("title") or cid),
                    content=f"{bullets} {next_q}".strip(),
                    category="objections",
                    tags=tuple(str(k) for k in card.get("keywords", [])),
                )
            )

    if faq_file.exists():
        faqs = json.loads(faq_file.read_text(encoding="utf-8"))
        for faq in faqs:
            fid = str(faq.get("id") or "")
            docs.append(
                Document(
                    doc_id=fid,
                    title=str(faq.get("title") or fid),
                    content=str(faq.get("content") or ""),
                    category=str(faq.get("category") or "general"),
                    tags=tuple(str(t) for t in faq.get("tags", [])),
                )
            )
    return docs


def _offline_grounding_check(expected_keywords: list[str], retrieved_texts: list[str]) -> tuple[bool, float]:
    """Deterministic keyword-overlap grounding check requiring >= 50% expected keywords."""
    if not expected_keywords:
        return True, 1.0
    combined = " ".join(tokenize_vi_folded(" ".join(retrieved_texts)))
    matched = 0
    for kw in expected_keywords:
        kw_tokens = tokenize_vi_folded(kw)
        if kw_tokens and all(tok in combined for tok in kw_tokens):
            matched += 1
    ratio = matched / len(expected_keywords)
    return ratio >= 0.5, round(ratio, 3)


def _llm_judge_faithfulness(query: str, expected_keywords: list[str], context_text: str) -> tuple[bool, str]:
    """Optional LLM-as-a-judge grounding verification when LLM_API_KEY/GEMINI_API_KEY is set."""
    api_key = os.getenv("LLM_API_KEY", "").strip() or os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        ok, ratio = _offline_grounding_check(expected_keywords, [context_text])
        return ok, f"offline-fallback ({ratio:.0%})"
    try:
        from google import genai  # type: ignore

        client = genai.Client(api_key=api_key)
        prompt = (
            "You are a strict RAG faithfulness judge. Answer ONLY 'GROUNDED' or 'HALLUCINATED'.\n"
            f"Query: {query}\n"
            f"Expected concepts: {', '.join(expected_keywords)}\n"
            f"Retrieved context:\n{context_text}\n"
        )
        resp = client.models.generate_content(
            model=os.getenv("GEMINI_MODEL", "gemini-2.5-flash"),
            contents=prompt,
        )
        verdict = (getattr(resp, "text", "") or "").strip().upper()
        is_grounded = "GROUNDED" in verdict and "HALLUCINATED" not in verdict
        return is_grounded, f"llm-judge ({verdict[:24]})"
    except Exception:
        ok, ratio = _offline_grounding_check(expected_keywords, [context_text])
        return ok, f"offline-fallback ({ratio:.0%})"


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    rank = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(rank)
    hi = min(lo + 1, len(sorted_vals) - 1)
    frac = rank - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def evaluate(
    *,
    dataset_path: Path,
    kb_dir: Path,
    output_path: Path,
    top_k: int = 3,
    offline: bool = True,
) -> dict[str, Any]:
    cases = json.loads(dataset_path.read_text(encoding="utf-8"))
    docs = load_corpus(kb_dir)
    engine = HybridRagEngine(offline=offline)
    engine.index_documents(docs)

    latencies_ms: list[float] = []
    hits_at_k = 0
    reciprocal_ranks: list[float] = []
    grounded_count = 0
    case_rows: list[dict[str, Any]] = []

    for case in cases:
        t0 = time.perf_counter()
        results = engine.search(case["query"], top_k=top_k)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        latencies_ms.append(elapsed_ms)

        retrieved_ids = [r.doc_id for r in results]
        target_id = case["ground_truth_doc_id"]
        hit = target_id in retrieved_ids
        if hit:
            hits_at_k += 1
            rank = retrieved_ids.index(target_id) + 1
            rr = 1.0 / rank
        else:
            rank = 0
            rr = 0.0
        reciprocal_ranks.append(rr)

        top_texts = [r.text for r in results]
        if offline or not (os.getenv("LLM_API_KEY", "").strip() or os.getenv("GEMINI_API_KEY", "").strip()):
            grounded, grounding_note = _offline_grounding_check(case.get("expected_keywords", []), top_texts)
        else:
            grounded, grounding_note = _llm_judge_faithfulness(
                case["query"], case.get("expected_keywords", []), "\n".join(top_texts)
            )
        if grounded:
            grounded_count += 1

        case_rows.append(
            {
                "id": case["id"],
                "ground_truth": target_id,
                "top_1": retrieved_ids[0] if retrieved_ids else "NONE",
                "rank": rank if hit else "-",
                "hit": "PASS" if hit else "MISS",
                "latency_ms": round(elapsed_ms, 2),
                "faithfulness": "GROUNDED" if grounded else "HALLUCINATION_RISK",
                "grounding_note": str(grounding_note),
            }
        )

    total = max(1, len(cases))
    sorted_lat = sorted(latencies_ms)
    hit_rate = hits_at_k / total
    mrr = sum(reciprocal_ranks) / total
    p50 = statistics.median(sorted_lat) if sorted_lat else 0.0
    p95 = _percentile(sorted_lat, 95.0)
    faithfulness_rate = grounded_count / total
    mode_label = "offline-deterministic" if offline else "online-hybrid"

    lines = [
        "# Hybrid RAG Evaluation Report",
        "",
        f"- **Evaluation Mode:** `{mode_label}`",
        f"- **Embedding Provider:** `{engine.embedding_provider.provider_name}` (`{engine.embedding_provider.model_name}`)",
        f"- **Test Cases:** `{len(cases)}` | **Indexed Docs:** `{len(docs)}` | **Indexed Chunks:** `{engine.chunk_count}`",
        f"- **Top-K:** `{top_k}`",
        "",
        "## Summary Metrics",
        "",
        "| Metric | Value |",
        "| --- | --- |",
        f"| Hit Rate @{top_k} (Recall@{top_k}) | **{hit_rate:.1%}** ({hits_at_k}/{len(cases)}) |",
        f"| MRR (Mean Reciprocal Rank) | **{mrr:.4f}** |",
        f"| Latency p50 (ms) | **{p50:.2f} ms** |",
        f"| Latency p95 (ms) | **{p95:.2f} ms** |",
        f"| Faithfulness / Grounding Pass | **{faithfulness_rate:.1%}** ({grounded_count}/{len(cases)}) |",
        f"| Hallucination Flag | **{'NONE' if grounded_count == len(cases) else f'{len(cases) - grounded_count} FLAGGED'}** |",
        "",
        "## Per-Query Breakdown",
        "",
        "| Case | Ground Truth | Top-1 Retrieved | Rank | Hit@3 | Latency (ms) | Faithfulness Flag |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for row in case_rows:
        lines.append(
            f"| `{row['id']}` | `{row['ground_truth']}` | `{row['top_1']}` | {row['rank']} | {row['hit']} | {row['latency_ms']:.2f} | {row['faithfulness']} |"
        )
    lines.append("")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text("\n".join(lines), encoding="utf-8")

    return {
        "hit_rate_at_k": hit_rate,
        "mrr": mrr,
        "p50_ms": p50,
        "p95_ms": p95,
        "faithfulness_rate": faithfulness_rate,
        "total": len(cases),
        "output_path": str(output_path),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Run automated Hybrid RAG evaluation.")
    parser.add_argument("--offline", action="store_true", help="Run offline without external paid API keys.")
    parser.add_argument("--top-k", type=int, default=3, help="Top-k chunks to retrieve per query.")
    parser.add_argument(
        "--dataset",
        type=Path,
        default=PROJECT_ROOT / "eval" / "golden_dataset.json",
        help="Path to golden_dataset.json.",
    )
    parser.add_argument(
        "--kb-dir",
        type=Path,
        default=PROJECT_ROOT / "data" / "mock_kb",
        help="Path to mock knowledge base folder.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=PROJECT_ROOT / "eval" / "eval_report.md",
        help="Markdown report output path.",
    )
    args = parser.parse_args()

    summary = evaluate(
        dataset_path=args.dataset,
        kb_dir=args.kb_dir,
        output_path=args.output,
        top_k=args.top_k,
        offline=args.offline,
    )
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
