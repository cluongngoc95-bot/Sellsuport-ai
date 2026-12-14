import type { Battlecard } from '../../types/contract';

export interface CardColorPalette {
  colorKey: string;
  label: string;
  border: string;
  bg: string;
  badge: string;
  chipActive: string;
  chipIdle: string;
  bullet: string;
  ring: string;
}

export const CARD_PALETTES: Record<string, CardColorPalette> = {
  rose: {
    colorKey: 'rose',
    label: 'Đỏ hồng',
    border: 'border-rose-500',
    bg: 'bg-rose-950/50',
    badge: 'bg-rose-500/20 text-rose-200 border-rose-500/50',
    chipActive: 'battlecard-chip-active',
    chipIdle: 'battlecard-chip-idle',
    bullet: 'text-rose-500',
    ring: 'ring-rose-400/80 shadow-rose-500/30',
  },
  amber: {
    colorKey: 'amber',
    label: 'Vàng cam',
    border: 'border-amber-500',
    bg: 'bg-amber-950/45',
    badge: 'bg-amber-500/20 text-amber-200 border-amber-500/50',
    chipActive: 'battlecard-chip-active',
    chipIdle: 'battlecard-chip-idle',
    bullet: 'text-amber-500',
    ring: 'ring-amber-400/80 shadow-amber-500/30',
  },
  violet: {
    colorKey: 'violet',
    label: 'Tím',
    border: 'border-violet-500',
    bg: 'bg-violet-950/50',
    badge: 'bg-violet-500/20 text-violet-200 border-violet-500/50',
    chipActive: 'battlecard-chip-active',
    chipIdle: 'battlecard-chip-idle',
    bullet: 'text-violet-500',
    ring: 'ring-violet-400/80 shadow-violet-500/30',
  },
  blue: {
    colorKey: 'blue',
    label: 'Xanh dương',
    border: 'border-sky-500',
    bg: 'bg-sky-950/50',
    badge: 'bg-sky-500/20 text-sky-200 border-sky-500/50',
    chipActive: 'battlecard-chip-active',
    chipIdle: 'battlecard-chip-idle',
    bullet: 'text-sky-500',
    ring: 'ring-sky-400/80 shadow-sky-500/30',
  },
  emerald: {
    colorKey: 'emerald',
    label: 'Xanh ngọc',
    border: 'border-emerald-500',
    bg: 'bg-emerald-950/45',
    badge: 'bg-emerald-500/20 text-emerald-200 border-emerald-500/50',
    chipActive: 'battlecard-chip-active',
    chipIdle: 'battlecard-chip-idle',
    bullet: 'text-emerald-500',
    ring: 'ring-emerald-400/80 shadow-emerald-500/30',
  },
  cyan: {
    colorKey: 'cyan',
    label: 'Xanh lam',
    border: 'border-cyan-500',
    bg: 'bg-cyan-950/45',
    badge: 'bg-cyan-500/20 text-cyan-200 border-cyan-500/50',
    chipActive: 'battlecard-chip-active',
    chipIdle: 'battlecard-chip-idle',
    bullet: 'text-cyan-500',
    ring: 'ring-cyan-400/80 shadow-cyan-500/30',
  },
  red: {
    colorKey: 'red',
    label: 'Đỏ đậm',
    border: 'border-red-500',
    bg: 'bg-red-950/50',
    badge: 'bg-red-500/20 text-red-200 border-red-500/50',
    chipActive: 'battlecard-chip-active',
    chipIdle: 'battlecard-chip-idle',
    bullet: 'text-red-500',
    ring: 'ring-red-400/80 shadow-red-500/30',
  },
  slate: {
    colorKey: 'slate',
    label: 'Xanh chàm',
    border: 'border-indigo-500',
    bg: 'bg-indigo-950/45',
    badge: 'bg-indigo-500/20 text-indigo-200 border-indigo-500/50',
    chipActive: 'battlecard-chip-active',
    chipIdle: 'battlecard-chip-idle',
    bullet: 'text-indigo-500',
    ring: 'ring-indigo-400/80 shadow-indigo-500/30',
  },
};

export function getCardPalette(color?: string): CardColorPalette {
  return CARD_PALETTES[color ?? 'blue'] ?? CARD_PALETTES.blue;
}

/** Dữ liệu dự phòng khi backend chưa bật để UI & Text Simulator luôn hoạt động. */
export const FALLBACK_BATTLECARDS: Battlecard[] = [
  {
    id: 'gia_cao',
    title: 'Xử lý phản đối: Chi phí cao / Chưa duyệt ngân sách',
    color: 'rose',
    keywords: [
      'giá cao',
      'cao quá',
      'hơi cao',
      'đắt quá',
      'quá đắt',
      'hơi đắt',
      'giá đắt',
      'mắc quá',
      'quá mắc',
      'chi phí cao',
      'chi phí lớn',
      'nhiều tiền',
      'tốn kém',
      'vượt ngân sách',
      'không đủ ngân sách',
      'giảm giá',
    ],
    bullet_points: [
      'Đồng cảm với bài toán tối ưu chi phí theo từng giai đoạn triển khai.',
      'Đề xuất gói Starter dùng thử miễn phí 14 ngày hoặc chia nhỏ theo số lượng user thực tế.',
      'Nhấn mạnh ROI: giảm 30% thời gian ghi chép hậu kỳ và tăng tỷ lệ chốt lịch hẹn.',
    ],
    next_question:
      'Hiện đội ngũ bên mình có bao nhiêu bạn thường xuyên gọi tư vấn để em tính đúng mức chi phí tối ưu nhất ạ?',
  },
  {
    id: 'dang_dung_ben_khac',
    title: 'Xử lý phản đối: Đang dùng giải pháp bên khác',
    color: 'amber',
    keywords: [
      'đang dùng bên khác',
      'dùng bên khác',
      'xài bên khác',
      'đơn vị khác',
      'có hệ thống rồi',
      'có phần mềm rồi',
      'đang dùng crm',
      'ổn định rồi',
    ],
    bullet_points: [
      'Không chê đối thủ; ghi nhận hệ thống hiện tại đã giải quyết tốt phần lưu trữ.',
      'Định vị Copilot là lớp trợ lý giọng nói thời gian thực (Voice RAG) bổ trợ trực tiếp trên cuộc gọi.',
      'Hỗ trợ xuất JSON đồng bộ qua API mà không cần thay thế hệ thống đang chạy.',
    ],
    next_question:
      'Với hệ thống hiện tại, đội sale bên mình có mất nhiều thời gian xử lý từ chối và tóm tắt lại sau mỗi cuộc gọi không ạ?',
  },
  {
    id: 'bao_mat_du_lieu',
    title: 'Xử lý lo ngại: Bảo mật dữ liệu & Quyền riêng tư',
    color: 'violet',
    keywords: [
      'bảo mật',
      'rò rỉ dữ liệu',
      'lộ dữ liệu',
      'lộ thông tin',
      'an toàn thông tin',
      'quyền riêng tư',
      'dữ liệu khách hàng',
      'on premise',
    ],
    bullet_points: [
      'Hỗ trợ chế độ Local STT và tự động che thông tin nhạy cảm (PII) trước khi ghi log.',
      'Dữ liệu lưu cục bộ có kiểm soát truy cập, không rò rỉ dữ liệu thô ra bên ngoài.',
      'Triển khai Docker Compose non-root, khóa chặt cổng loopback và CORS nghiêm ngặt.',
    ],
    next_question:
      'Bên mình có yêu cầu triển khai toàn bộ dữ liệu âm thanh và transcript ngay trên máy chủ nội bộ không ạ?',
  },
  {
    id: 'dang_ban',
    title: 'Khách hàng đang bận / Hẹn gọi lại sau',
    color: 'blue',
    keywords: [
      'đang bận',
      'bận rồi',
      'bận quá',
      'đang họp',
      'ngoài đường',
      'đang lái xe',
      'gọi lại sau',
      'lúc khác gọi',
      'không tiện nghe',
    ],
    bullet_points: [
      'Tôn trọng thời gian của khách hàng, xin phép kết thúc cuộc gọi gọn trong 15 giây.',
      'Chốt một khung giờ cụ thể (sáng mai 9h30 hoặc chiều nay 15h) để tránh gọi làm phiền.',
      'Xin phép gửi trước bản tóm tắt 1 trang để khách xem nhanh khi rảnh.',
    ],
    next_question:
      'Dạ vậy khoảng 9h30 sáng mai hoặc 15h chiều nay em xin phép gọi lại trao đổi 2 phút với anh/chị nhé?',
  },
  {
    id: 'gui_tai_lieu',
    title: 'Khách đề nghị gửi tài liệu / bảng giá qua Email',
    color: 'emerald',
    keywords: [
      'gửi tài liệu',
      'gửi báo giá',
      'gửi bảng giá',
      'gửi email',
      'gửi mail',
      'gửi zalo',
      'gửi thông tin',
      'xem trước',
      'tham khảo trước',
    ],
    bullet_points: [
      'Xác nhận địa chỉ Email/Zalo và hỏi rõ 1 điểm khách hàng quan tâm nhất.',
      'Gửi tài liệu tóm tắt đúng ngành nghề kèm 1 case study thực tế.',
      'Hẹn lịch gọi ngắn 3 phút sau 24 giờ để giải đáp câu hỏi phát sinh.',
    ],
    next_question:
      'Để em gửi đúng phần anh/chị cần nhất, bên mình đang ưu tiên xem bảng giá chi tiết hay luồng kỹ thuật tích hợp ạ?',
  },
];

export async function fetchBattlecards(): Promise<Battlecard[]> {
  const res = await fetch('/api/battlecards');
  if (!res.ok) {
    throw new Error(`GET /api/battlecards thất bại (${res.status})`);
  }
  const data = (await res.json()) as Battlecard[] | { battlecards: Battlecard[] };
  return Array.isArray(data) ? data : data.battlecards ?? [];
}

export async function updateBattlecards(
  cards: Battlecard[]
): Promise<Battlecard[]> {
  const res = await fetch('/api/battlecards', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cards),
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { detail?: unknown };
      if (body.detail) detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
    } catch {
      // ignore
    }
    throw new Error(detail);
  }
  return (await res.json()) as Battlecard[];
}
