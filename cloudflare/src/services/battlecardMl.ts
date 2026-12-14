/**
 * Lightweight Vietnamese Battlecard Matcher, Intent/Sentiment Classifier, Lead Scorer,
 * and Standardized 3-Mode Hybrid STT Contract for Cloudflare Workers (<1ms CPU).
 */

import { normalizeViPhrase, tokenizeViFolded } from '../rag/chunking';
import type { CallRagPipeline } from '../rag/retriever';
import type { Battlecard, LeadRow } from '../types';

export type SttMode = 'browser_webspeech' | 'local_lightweight' | 'mock_transcript';
export type SttSource = 'browser' | 'local' | 'mock';

export const MOCK_SCENARIO_TRANSCRIPTS: Record<string, string> = {
  gia_cao:
    'Đội bên anh có 15 bạn sale nhưng chi phí gói này hơi cao so với ngân sách quý này bên anh.',
  dang_dung_ben_khac:
    'Hiện tại bên chị đang dùng phần mềm của đơn vị khác ổn định rồi em.',
  bao_mat_du_lieu:
    'Bên anh làm tài chính nên lo ngại bảo mật dữ liệu khách hàng khi kết nối hệ thống ngoài.',
  dang_ban: 'Anh đang họp dở với đối tác, có gì sáng mai 9h30 gọi lại cho anh nhé.',
  gui_tai_lieu: 'Em cứ gửi tài liệu và bảng giá qua email để anh tham khảo trước.',
  khong_nhu_cau: 'Hiện tại công ty anh chưa có nhu cầu triển khai thêm giải pháp mới.',
  thoi_gian_trien_khai:
    'Triển khai hệ thống mới mất bao lâu, đội ngũ 20 nhân sự có phải đào tạo lại nhiều không?',
  tu_choi_thang: 'Thôi bên anh không quan tâm đâu, đừng gọi lại nữa nhé.',
  hoi_y_kien_sep:
    'Cái này anh thấy cũng ổn nhưng phải hỏi ý kiến sếp và trình ban giám đốc duyệt ngân sách đã em ạ.',
  ngai_thao_tac:
    'Sợ mấy bạn nhân viên ngại dùng vì rườm rà, các bạn sale bên chị lười nhập liệu lắm.',
  do_chinh_xac_giong_noi:
    'Đội anh gọi điện ngoài đường và có giọng miền trung, miền nam thì Bluetooth nghe có bị trễ hay nhận nhầm chữ không?',
  dung_thu_poc:
    'Nghe ổn đấy, bên em có cho team anh 8 bạn sale test thử PoC một tuần trên dữ liệu thật trước không?',
  tich_hop_he_thong:
    'Bên anh có tổng đài sẵn và đang quản lý khách trên file Excel, liệu có đồng bộ dữ liệu sang CRM được không?',
  quy_mo_nho_dac_thu:
    'Team bên chị quy mô nhỏ chỉ có 5 bạn làm ngành bất động sản đặc thù thì gói này có phù hợp không em?',
  hoan_sang_thang_sau:
    'Cuối tháng này bên anh mới hết hợp đồng cũ, để sang tháng sau rồi anh cân nhắc triển khai tiếp nhé.',
  chot_lich_demo:
    'Nghe hợp lý đấy, chiều mai hoặc sáng thứ năm em đặt lịch Demo 15 phút cho anh và trưởng phòng xem chi tiết nhé.',
};

const INTENT_EXEMPLARS: Array<[string, string]> = [
  ['ben anh chua co nhu cau su dung phan mem nay dang van hanh on', 'khong_nhu_cau'],
  ['dang dung he thong phan mem tong dai crm cua don vi nha cung cap khac', 'dang_dung_ben_khac'],
  ['so lo thong tin bao mat du lieu khach hang pii an toan thong tin offline', 'bao_mat_du_lieu'],
  ['dang hop voi doi tac dang ban lai xe ngoai duong goi lai sau', 'dang_ban'],
  ['dung goi lam phien xoa so khong mua dau tu choi thang', 'tu_choi_thang'],
  ['chi phi gia cao dat qua mac vuot ngan sach cat giam kinh phi giam gia', 'gia_cao'],
  ['gui tai lieu bang gia bao gia slide case study qua email zalo xem truoc', 'gui_tai_lieu'],
  ['cai dat dao tao trien khai mat bao lau onboarding huong dan nhan vien', 'thoi_gian_trien_khai'],
  ['hoi y kien sep trinh ban giam doc duyet ngan sach hop noi bo', 'hoi_y_kien_sep'],
  ['nhan vien luoi nhap lieu ruom ra ngai dung kho thao tac', 'ngai_thao_tac'],
  ['giong mien trung mien nam tieng on bluetooth bi tre nhan nham chu', 'do_chinh_xac_giong_noi'],
  ['dung thu mien phi test thu poc mot tuan tren du lieu that', 'dung_thu_poc'],
  ['ket noi tong dai dong bo crm xuat file excel webhook api', 'tich_hop_he_thong'],
  ['team quy mo nho 5 nguoi nganh bat dong san nha khoa dac thu goi nho', 'quy_mo_nho_dac_thu'],
  ['sang thang sau het hop dong cu roi tinh tiep hoan sang quy sau', 'hoan_sang_thang_sau'],
  ['hen lich demo 15 phut thu nam gui link hop xem chi tiet', 'chot_lich_demo'],
];

const POSITIVE_CUES = [
  'hop ly',
  'quan tam',
  'hen demo',
  'dat lich',
  'dung thu',
  'test thu',
  'poc',
  'nghe on',
  'thiet thuc',
  'gui link',
  'dong y',
  'ok em',
  'tot day',
];

const RESISTANT_CUES = [
  'khong mua',
  'dung goi',
  'xoa so',
  'lam phien',
  'dat qua',
  'cao qua',
  'mac qua',
  'khong quan tam',
  'khong nhu cau',
  'tu choi',
  'so lo',
  'ruom ra',
];

export interface SentimentState {
  sentiment: 'positive' | 'neutral' | 'resistant';
  label_vi: string;
  confidence: number;
}

export function matchBattlecardsText(
  text: string,
  cards: Battlecard[]
): { matched: Battlecard[]; keywordsHit: string[] } {
  const padded = ` ${normalizeViPhrase(text)} `;
  if (!padded.trim()) return { matched: [], keywordsHit: [] };

  const matched: Battlecard[] = [];
  const keywordsHit: string[] = [];

  for (const card of cards) {
    let cardHit = false;
    for (const kw of card.keywords || []) {
      const normKw = normalizeViPhrase(kw);
      if (normKw && padded.includes(` ${normKw} `)) {
        keywordsHit.push(kw);
        if (!cardHit) {
          matched.push(card);
          cardHit = true;
        }
      }
    }
  }
  return { matched, keywordsHit };
}

export function predictIntent(
  text: string,
  cards: Battlecard[],
  threshold = 0.28
): {
  predicted_class: string | null;
  confidence: number;
  matched_card: Battlecard | null;
  latency_ms: number;
} {
  const t0 = performance.now();
  const qTokens = new Set(tokenizeViFolded(text));
  if (qTokens.size === 0 || cards.length === 0) {
    return { predicted_class: null, confidence: 0, matched_card: null, latency_ms: 0.1 };
  }

  let bestId: string | null = null;
  let bestScore = 0;

  for (const card of cards) {
    const exemplarText = INTENT_EXEMPLARS.filter(([, cid]) => cid === card.id)
      .map(([sample]) => sample)
      .join(' ');
    const cardText = `${card.title} ${(card.keywords || []).join(' ')} ${exemplarText}`;
    const cTokens = new Set(tokenizeViFolded(cardText));
    if (cTokens.size === 0) continue;

    let overlap = 0;
    for (const tok of qTokens) {
      if (tok.length >= 2 && cTokens.has(tok)) overlap += 1;
    }
    const precision = overlap / Math.max(2, Math.min(qTokens.size, 8));
    const score = Math.min(0.96, precision * 0.92);
    if (score > bestScore) {
      bestScore = score;
      bestId = card.id;
    }
  }

  const latencyMs = Math.max(0.05, Number((performance.now() - t0).toFixed(2)));
  if (!bestId || bestScore < threshold) {
    return {
      predicted_class: null,
      confidence: Number(bestScore.toFixed(3)),
      matched_card: null,
      latency_ms: latencyMs,
    };
  }

  const matchedCard = cards.find((c) => c.id === bestId) ?? null;
  return {
    predicted_class: bestId,
    confidence: Number(bestScore.toFixed(3)),
    matched_card: matchedCard,
    latency_ms: latencyMs,
  };
}

export function predictSentiment(text: string): SentimentState {
  const norm = ` ${normalizeViPhrase(text)} `;
  if (!norm.trim()) {
    return { sentiment: 'neutral', label_vi: 'Trung tính', confidence: 0.6 };
  }

  let posHits = 0;
  let negHits = 0;
  for (const cue of POSITIVE_CUES) {
    if (norm.includes(` ${cue} `)) posHits += 1;
  }
  for (const cue of RESISTANT_CUES) {
    if (norm.includes(` ${cue} `)) negHits += 1;
  }

  if (posHits > negHits && posHits > 0) {
    return {
      sentiment: 'positive',
      label_vi: 'Tích cực / Cởi mở',
      confidence: Number(Math.min(0.95, 0.68 + posHits * 0.09).toFixed(2)),
    };
  }
  if (negHits > posHits && negHits > 0) {
    return {
      sentiment: 'resistant',
      label_vi: 'Đang dè dặt / Phản đối',
      confidence: Number(Math.min(0.95, 0.66 + negHits * 0.09).toFixed(2)),
    };
  }
  return { sentiment: 'neutral', label_vi: 'Trung tính / Thăm dò', confidence: 0.72 };
}

export function scoreLeads(leads: LeadRow[]) {
  const scored = leads.map((lead) => {
    let score = 52;
    const reasons: string[] = [];
    const status = String(lead.Trang_Thai_Goi ?? 'Chưa gọi');
    const title = normalizeViPhrase(String(lead.Chuc_Vu ?? ''));
    const hook = String(lead.Diem_Cham_Hook ?? '').trim();

    if (status.includes('Quan tâm') || status.includes('demo')) {
      score += 32;
      reasons.push('Đã bày tỏ quan tâm / hẹn Demo');
    } else if (status.includes('tài liệu')) {
      score += 18;
      reasons.push('Đang xem tài liệu sản phẩm');
    } else if (status.includes('bận')) {
      score += 6;
      reasons.push('Cần gọi lại đúng khung giờ hẹn');
    } else if (status.includes('Không nhu cầu')) {
      score -= 28;
      reasons.push('Khách từng báo chưa có nhu cầu');
    }

    if (
      title.includes('giam doc') ||
      title.includes('cto') ||
      title.includes('ceo') ||
      title.includes('truong phong')
    ) {
      score += 12;
      reasons.push('Người có thẩm quyền quyết định B2B');
    }
    if (hook.length > 15) {
      score += 8;
      reasons.push('Có điểm chạm (hook) rõ ràng');
    }

    const bounded = Math.max(5, Math.min(98, score));
    const tier = bounded >= 75 ? 'HOT' : bounded >= 48 ? 'WARM' : 'COLD';
    return {
      id: lead.ID,
      row_index: lead.row_index,
      score: bounded,
      tier,
      reasons: reasons.length > 0 ? reasons : ['Hồ sơ B2B tiêu chuẩn'],
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return { total: scored.length, scores: scored };
}

export interface SttTranscribeRequest {
  mode?: SttMode;
  transcript_text?: string;
  scenario?: string;
  audio_base64?: string | null;
  sample_rate?: number;
}

export interface SttTranscriptResponse {
  transcript: string;
  source: SttSource;
  latency_ms: number;
  battlecard_triggered: (Battlecard & Record<string, unknown>) | null;
}

export async function matchBattlecardForTranscript(
  transcript: string,
  cards: Battlecard[],
  ragPipeline: CallRagPipeline
): Promise<(Battlecard & Record<string, unknown>) | null> {
  const clean = (transcript || '').trim();
  if (!clean || cards.length === 0) return null;

  const { matched, keywordsHit } = matchBattlecardsText(clean, cards);
  if (matched.length > 0) {
    return {
      ...matched[0],
      matched_keywords: keywordsHit,
      match_stage: 'keyword',
    };
  }

  const mlPred = predictIntent(clean, cards, 0.35);
  if (mlPred.matched_card) {
    return {
      ...mlPred.matched_card,
      confidence: mlPred.confidence,
      match_stage: 'ml',
    };
  }

  const ragRes = await ragPipeline.query(clean, {
    topK: 1,
    category: 'objections',
    cards,
  });
  if (ragRes.hits.length > 0 && ragRes.hits[0].score >= 0.25) {
    const top = ragRes.hits[0];
    const card = cards.find((c) => c.id === top.doc_id);
    if (card) {
      return {
        ...card,
        rag_score: top.score,
        match_stage: 'hybrid_rag',
      };
    }
  }
  return null;
}

export async function executeHybridStt(
  req: SttTranscribeRequest,
  cards: Battlecard[],
  ragPipeline: CallRagPipeline
): Promise<SttTranscriptResponse> {
  const started = performance.now();
  const mode = req.mode ?? 'mock_transcript';

  let transcript = '';
  let source: SttSource = 'mock';

  if (mode === 'mock_transcript') {
    const scenarioKey = req.scenario && req.scenario in MOCK_SCENARIO_TRANSCRIPTS ? req.scenario : 'gia_cao';
    transcript = (req.transcript_text || '').trim() || MOCK_SCENARIO_TRANSCRIPTS[scenarioKey];
    source = 'mock';
  } else if (mode === 'browser_webspeech') {
    transcript = (req.transcript_text || '').trim();
    source = 'browser';
  } else if (mode === 'local_lightweight') {
    transcript = (req.transcript_text || '').trim();
    source = 'local';
  } else {
    throw new Error(`Unsupported STT mode: ${String(mode)}`);
  }

  const battlecard = await matchBattlecardForTranscript(transcript, cards, ragPipeline);
  const latencyMs = Math.max(0.1, Number((performance.now() - started).toFixed(2)));
  return {
    transcript,
    source,
    latency_ms: latencyMs,
    battlecard_triggered: battlecard,
  };
}
