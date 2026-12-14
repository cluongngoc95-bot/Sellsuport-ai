import { describe, expect, it } from 'vitest';
import goldenDataset from '../../eval/golden_dataset.json';
import { tokenizeViFolded, tokenizeViPreserved } from '../src/rag/chunking';
import { CallRagPipeline, DEFAULT_BATTLECARDS, DEFAULT_PRODUCT_FAQS } from '../src/rag/retriever';
import {
  analyzePostCallCloud,
  generateSmartReplyCloud,
} from '../src/services/aiService';
import {
  executeHybridStt,
  predictIntent,
  predictSentiment,
} from '../src/services/battlecardMl';
import type { Env } from '../src/types';

interface GoldenCase {
  id: string;
  query: string;
  ground_truth_doc_id: string;
  category?: string | null;
}

describe('Cloudflare Worker Vietnamese Hybrid RAG & API Contracts', () => {
  it('preserves Vietnamese tone marks in preserved view while folding cleanly in folded view', () => {
    const busy = tokenizeViPreserved('Anh đang bận họp');
    const discuss = tokenizeViPreserved('Anh đang bàn hợp đồng');
    expect(busy).not.toEqual(discuss);
    expect(tokenizeViFolded('Đội ngũ ở Đà Nẵng đang bận')).toEqual([
      'doi',
      'ngu',
      'o',
      'da',
      'nang',
      'dang',
      'ban',
    ]);
  });

  it('achieves high Recall@3 across eval/golden_dataset.json within <5ms per query', async () => {
    const pipeline = new CallRagPipeline(undefined, true);
    await pipeline.ensureIndexed(DEFAULT_BATTLECARDS, DEFAULT_PRODUCT_FAQS);

    const cases = goldenDataset as GoldenCase[];
    let hitsAt3 = 0;
    let totalLatency = 0;

    for (const c of cases) {
      const res = await pipeline.query(c.query, { topK: 3 });
      totalLatency += res.latency_ms;
      const topIds = res.hits.map((h) => h.doc_id);
      if (topIds.includes(c.ground_truth_doc_id)) {
        hitsAt3 += 1;
      }
    }

    expect(totalLatency / cases.length).toBeLessThan(5);
    const recall = hitsAt3 / cases.length;
    expect(recall).toBeGreaterThanOrEqual(0.93);
  });

  it('enforces the 3-mode Hybrid STT contract and triggers matching battlecard', async () => {
    const pipeline = new CallRagPipeline(undefined, true);
    const mockRes = await executeHybridStt(
      { mode: 'mock_transcript', scenario: 'gia_cao' },
      DEFAULT_BATTLECARDS,
      pipeline
    );
    expect(mockRes.source).toBe('mock');
    expect(mockRes.transcript.length).toBeGreaterThan(10);
    expect(mockRes.battlecard_triggered?.id).toBe('gia_cao');

    const webRes = await executeHybridStt(
      {
        mode: 'browser_webspeech',
        transcript_text: 'Bên anh làm tài chính rất sợ lộ dữ liệu khách hàng ra ngoài',
      },
      DEFAULT_BATTLECARDS,
      pipeline
    );
    expect(webRes.source).toBe('browser');
    expect(webRes.battlecard_triggered?.id).toBe('bao_mat_du_lieu');
  });

  it('provides zero-key grounded Hybrid RAG fallback for Smart Reply & Post-Call Summary', async () => {
    const pipeline = new CallRagPipeline(undefined, true);
    const dummyEnv = { APP_ENV: 'cloudflare' } as unknown as Env;

    const smart = await generateSmartReplyCloud({
      env: dummyEnv,
      leadInfo: {
        ID: 'DEMO-01',
        Danh_Xung: 'Chị',
        Ten_Khach: 'Nguyễn Thị Lan',
        Cong_Ty: 'VinaLogi',
      },
      transcript: 'Khách: Chi phí gói này hơi cao so với ngân sách bên chị.',
      ragPipeline: pipeline,
      cards: DEFAULT_BATTLECARDS,
      faqs: DEFAULT_PRODUCT_FAQS,
    });
    expect(smart.provider_used).toBe('hybrid_rag_offline');
    expect(smart.reply_script).toContain('Chị Lan');
    expect(smart.next_question.length).toBeGreaterThan(10);

    const post = await analyzePostCallCloud({
      env: dummyEnv,
      leadInfo: {
        ID: 'DEMO-01',
        Danh_Xung: 'Chị',
        Ten_Khach: 'Nguyễn Thị Lan',
        Cong_Ty: 'VinaLogi',
      },
      transcript: 'Khách: Thứ năm 9h30 gửi link đặt lịch Demo 15 phút cho chị nhé.',
      ragPipeline: pipeline,
      cards: DEFAULT_BATTLECARDS,
      faqs: DEFAULT_PRODUCT_FAQS,
    });
    expect(post.suggested_status).toBe('Quan tâm/Hẹn demo');
    expect(post.lead_potential_stars).toBe(5);
  });

  it('classifies Vietnamese customer sentiment and intent fast', () => {
    const pos = predictSentiment('Nghe hợp lý đấy, đặt lịch demo giúp anh');
    expect(pos.sentiment).toBe('positive');

    const res = predictSentiment('Thôi không mua đâu đừng gọi làm phiền anh');
    expect(res.sentiment).toBe('resistant');

    const intent = predictIntent('phải trình ban giám đốc hỏi ý kiến sếp duyệt đã', DEFAULT_BATTLECARDS);
    expect(intent.predicted_class).toBe('hoi_y_kien_sep');
  });
});
