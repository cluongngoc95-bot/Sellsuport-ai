/**
 * Bộ máy khớp từ khóa từ chối — chạy 100% client, không gọi LLM (< 1ms / lần).
 *
 * Thuật toán:
 * 1. Tokenize văn bản gốc theo chữ/số Unicode, giữ offset để tô vàng đúng vị trí.
 * 2. Chuẩn hóa mỗi token: lowercase NFC (`acc`) + bản bỏ dấu, đ→d (`plain`);
 *    mở rộng viết tắt chat/STT (ko, k, hok, khg → "không"; nc → "nhu cầu"; dc → "được"...).
 * 3. So khớp từng token "chịu được dấu": hai token bằng nhau nếu giống hệt có dấu,
 *    HOẶC một bên không có dấu và bản bỏ dấu trùng nhau. → "khong co nhu cau" khớp
 *    "không có nhu cầu", nhưng "đang bàn" KHÔNG khớp "đang bận".
 * 4. So khớp cụm từ khóa theo chuỗi token liên tiếp, cho phép:
 *    - bỏ qua token "đệm" (có, là, thì, đâu, rồi...) ở giữa/cuối từ khóa → "ko nhu cầu" khớp
 *      "không có nhu cầu" (token đầu luôn bắt buộc; từ khóa toàn từ đệm như "có rồi" giữ nguyên);
 *    - chen tối đa 1 token đệm trong lời khách → "không thật có nhu cầu".
 * 5. Nhiều khớp → ưu tiên khớp kết thúc muộn nhất (câu khách nói gần nhất), rồi cụm dài hơn.
 *
 * Cooldown (`BattlecardTrigger`): thẻ vừa bật không bật lại trong 20s (chống nháy do
 * kết quả interim lặp lại), nhưng từ khóa thuộc thẻ KHÁC thì chuyển ngay lập tức.
 */
import type { Battlecard } from '../../types/contract';

export interface Token {
  acc: string;
  plain: string;
  start: number;
  end: number;
}

export interface KeywordMatch {
  card: Battlecard;
  /** Từ khóa gốc trong battlecard */
  keyword: string;
  /** Đoạn văn bản gốc khách nói khớp với từ khóa */
  matchedText: string;
  start: number;
  end: number;
}

export interface HighlightSpan {
  start: number;
  end: number;
}

const COMBINING_MARKS = /[\u0300-\u036f]/g;
const WORD_RE = /[\p{L}\p{N}]+/gu;

/** Bỏ dấu tiếng Việt: lowercase, NFD bỏ dấu kết hợp, đ → d. */
export function stripDiacritics(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .replace(/đ/g, 'd')
    .normalize('NFC');
}

/** Chuẩn hóa chuỗi: lowercase, loại dấu câu, gộp khoảng trắng (giữ dấu thanh). */
export function normalizeVi(input: string, removeAccents = false): string {
  const lowered = input.toLowerCase().normalize('NFC');
  const words = lowered.match(WORD_RE) ?? [];
  const joined = words.join(' ');
  return removeAccents ? stripDiacritics(joined) : joined;
}

/** Viết tắt phổ biến khi chat / STT trả về (key là dạng không dấu). */
const ABBREVIATIONS: Record<string, string> = {
  ko: 'không',
  k: 'không',
  kg: 'không',
  kh: 'không',
  khg: 'không',
  khong: 'không',
  hok: 'không',
  hong: 'không',
  hông: 'không',
  hem: 'không',
  hk: 'không',
  nc: 'nhu cầu',
  dc: 'được',
  đc: 'được',
  dk: 'được',
  bh: 'bây giờ',
  mail: 'email',
  r: 'rồi',
  vs: 'với',
  j: 'gì',
};

/** Cụm 2 từ STT hay tách sai → gộp lại. */
const BIGRAM_MERGE: Record<string, string> = {
  'e mail': 'email',
  'i meo': 'email',
};

/** Token đệm trong từ khóa có thể lược bỏ khi khách nói tắt (VD "ko [có] nhu cầu"). */
const OPTIONAL_KEYWORD_FILLERS = new Set([
  'co', 'la', 'thi', 'a', 'u', 'ma', 'cung', 'van', 'that', 'su', 'nua', 'nhe', 'dau', 'roi',
]);

/** Giới từ / tiểu từ khách hay chêm vào giữa cụm từ khóa (VD "gửi [qua] email", "giá [gói này] cao"). */
const INPUT_BRIDGE_WORDS = new Set([
  ...OPTIONAL_KEYWORD_FILLERS,
  'qua', 'vao', 'len', 'cho', 'tin', 'he', 'cai', 'mot', 'chut', 'ti',
  'rat', 'hoi', 'nay', 'goi', 'ben', 'anh', 'chi', 'em',
]);
const MAX_INPUT_GAP = 2;

function makeToken(word: string, start: number, end: number): Token {
  const acc = word.toLowerCase().normalize('NFC');
  return { acc, plain: stripDiacritics(acc), start, end };
}

function hasDiacritics(t: Token): boolean {
  return t.acc !== t.plain;
}

/** Hai token bằng nhau theo kiểu "chịu được dấu". */
export function tokenEquals(a: Token, b: Token): boolean {
  if (a.acc === b.acc) return true;
  if (a.plain !== b.plain) return false;
  return !hasDiacritics(a) || !hasDiacritics(b);
}

/** Tokenize + mở rộng viết tắt, giữ offset trên chuỗi gốc. */
export function tokenize(text: string): Token[] {
  const raw: Token[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    const start = m.index ?? 0;
    raw.push(makeToken(m[0], start, start + m[0].length));
  }
  const out: Token[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    const next = raw[i + 1];
    if (next) {
      const merged = BIGRAM_MERGE[`${t.plain} ${next.plain}`];
      if (merged) {
        out.push({ ...makeToken(merged, t.start, next.end) });
        i++;
        continue;
      }
    }
    const expanded = ABBREVIATIONS[t.acc] ?? ABBREVIATIONS[t.plain];
    if (expanded && !(t.plain === 'khong' && hasDiacritics(t))) {
      for (const part of expanded.split(' ')) out.push(makeToken(part, t.start, t.end));
    } else {
      out.push(t);
    }
  }
  return out;
}

interface CompiledKeyword {
  card: Battlecard;
  keyword: string;
  tokens: Token[];
  /** optional[j] = token j là từ đệm có thể vắng (không áp dụng cho token đầu). */
  optional: boolean[];
}

export interface CompiledMatcher {
  keywords: CompiledKeyword[];
}

/** Biên dịch trước danh sách từ khóa (gọi lại khi battlecards thay đổi). */
export function compileMatcher(cards: Battlecard[]): CompiledMatcher {
  const keywords: CompiledKeyword[] = [];
  for (const card of cards) {
    for (const keyword of card.keywords) {
      const tokens = tokenize(keyword);
      if (!tokens.length) continue;
      const hasRequired = tokens.some(
        (t, j) => j === 0 || !OPTIONAL_KEYWORD_FILLERS.has(t.plain)
      );
      // Từ khóa toàn từ đệm (VD "có rồi") → mọi token đều bắt buộc.
      const allFiller = tokens.every((t) => OPTIONAL_KEYWORD_FILLERS.has(t.plain));
      const optional = tokens.map(
        (t, j) =>
          j > 0 && hasRequired && !allFiller && OPTIONAL_KEYWORD_FILLERS.has(t.plain)
      );
      keywords.push({ card, keyword, tokens, optional });
    }
  }
  return { keywords };
}

/**
 * Thử khớp từ khóa với token đầu tiên neo tại input[i].
 * Trả về chỉ số token input cuối cùng được khớp, hoặc -1.
 */
function matchAt(input: Token[], i: number, ck: CompiledKeyword): number {
  const { tokens: kw, optional } = ck;
  if (!tokenEquals(input[i], kw[0])) return -1;
  const walk = (k: number, pos: number, last: number, gap: number): number => {
    if (k === kw.length) return last;
    if (pos < input.length && tokenEquals(input[pos], kw[k])) {
      const r = walk(k + 1, pos + 1, pos, gap);
      if (r >= 0) return r;
    }
    if (optional[k]) {
      const r = walk(k + 1, pos, last, gap);
      if (r >= 0) return r;
    }
    if (gap < MAX_INPUT_GAP && pos < input.length && INPUT_BRIDGE_WORDS.has(input[pos].plain)) {
      return walk(k, pos + 1, last, gap + 1);
    }
    return -1;
  };
  return walk(1, i + 1, i, 0);
}

/** Tìm tất cả khớp trong văn bản. */
export function findAllMatches(text: string, matcher: CompiledMatcher): KeywordMatch[] {
  const input = tokenize(text);
  if (!input.length) return [];
  const results: KeywordMatch[] = [];
  for (const ck of matcher.keywords) {
    for (let i = 0; i < input.length; i++) {
      const endIdx = matchAt(input, i, ck);
      if (endIdx < 0) continue;
      const start = input[i].start;
      const end = input[endIdx].end;
      results.push({ card: ck.card, keyword: ck.keyword, matchedText: text.slice(start, end), start, end });
    }
  }
  return results;
}

/** Khớp tốt nhất: kết thúc muộn nhất (câu gần nhất), rồi cụm dài nhất. */
export function matchKeywords(text: string, matcher: CompiledMatcher): KeywordMatch | null {
  let best: KeywordMatch | null = null;
  for (const m of findAllMatches(text, matcher)) {
    if (
      !best ||
      m.end > best.end ||
      (m.end === best.end && m.end - m.start > best.end - best.start)
    ) {
      best = m;
    }
  }
  return best;
}

/** Các đoạn cần tô vàng (gộp chồng lấn). */
export function highlightSpans(text: string, matcher: CompiledMatcher): HighlightSpan[] {
  const spans = findAllMatches(text, matcher)
    .map(({ start, end }) => ({ start, end }))
    .sort((a, b) => a.start - b.start);
  const merged: HighlightSpan[] = [];
  for (const s of spans) {
    const prev = merged[merged.length - 1];
    if (prev && s.start <= prev.end) prev.end = Math.max(prev.end, s.end);
    else merged.push({ ...s });
  }
  return merged;
}

export const CARD_COOLDOWN_MS = 1_600;

export interface TriggerResult {
  fired: boolean;
  reason: 'new-card' | 'cooldown-expired' | 'cooldown' | 'manual';
}

/**
 * Trigger liên tục xuyên suốt cuộc hội thoại:
 * - Thẻ khác → chuyển & highlight ngay lập tức (<1ms).
 * - Câu hoàn chỉnh mới (`forceOnFinal = true`) → luôn kích hoạt lại hiệu ứng & cập nhật từ khóa vừa bắt (chỉ chặn trùng lặp <650ms).
 * - Kết quả interim đang nói dở cùng 1 thẻ → chống nháy trong 1.6s.
 */
export class BattlecardTrigger {
  private lastFiredAt = new Map<string, number>();
  private activeId: string | null = null;
  private readonly cooldownMs: number;

  constructor(cooldownMs = CARD_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  get active(): string | null {
    return this.activeId;
  }

  evaluate(cardId: string, now = performance.now(), forceOnFinal = false): TriggerResult {
    if (cardId !== this.activeId) {
      this.activeId = cardId;
      this.lastFiredAt.set(cardId, now);
      return { fired: true, reason: 'new-card' };
    }
    const last = this.lastFiredAt.get(cardId) ?? -Infinity;
    const effectiveCooldown = forceOnFinal ? 650 : this.cooldownMs;
    if (now - last < effectiveCooldown) return { fired: false, reason: 'cooldown' };
    this.lastFiredAt.set(cardId, now);
    return { fired: true, reason: 'cooldown-expired' };
  }

  /** Người dùng bấm chip mở tay (không khóa cooldown để câu khách nói tiếp theo vẫn tự bắt ngay). */
  manual(cardId: string, _now?: number): TriggerResult {
    this.activeId = cardId;
    this.lastFiredAt.set(cardId, -Infinity);
    return { fired: true, reason: 'manual' };
  }

  remainingCooldown(cardId: string, now = performance.now()): number {
    const last = this.lastFiredAt.get(cardId);
    if (last === undefined) return 0;
    return Math.max(0, this.cooldownMs - (now - last));
  }

  reset(): void {
    this.lastFiredAt.clear();
    this.activeId = null;
  }
}
