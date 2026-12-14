/**
 * Multi-tenant Storage Adapter supporting:
 * 1. Cloudflare D1 (env.DB) when bound
 * 2. Durable Object embedded SQLite (PhoneSessionDO) out-of-the-box with zero manual setup
 */

import type { Battlecard, FaqItem, LeadRow } from '../types';
import { DEFAULT_BATTLECARDS, DEFAULT_PRODUCT_FAQS } from '../rag/retriever';

export const SEED_DEMO_LEADS: LeadRow[] = [
  {
    ID: 'DEMO-01',
    row_index: 2,
    Danh_Xung: 'Chị',
    Ten_Khach: 'Nguyễn Thị Lan',
    Chuc_Vu: 'Trưởng phòng Mua hàng',
    Cong_Ty: 'VinaLogi Logistics',
    SDT: '0912 345 678',
    Email: 'lan.nguyen@vinalogi.example.vn',
    MST: '0101234567',
    Nganh_Nghe: 'Logistics B2B',
    Diem_Cham_Hook: 'Đang tối ưu chi phí đội 25 telesale, rất nhạy cảm về ngân sách.',
    Trang_Thai_Goi: 'Chưa gọi',
    So_Lan_Goi: 0,
    Lan_Goi_Cuoi: '',
    Ghi_Chu_Chi_Tiet: 'Khách quan tâm ROI và thời gian hoàn vốn trong quý.',
  },
  {
    ID: 'DEMO-02',
    row_index: 3,
    Danh_Xung: 'Anh',
    Ten_Khach: 'Trần Quang Minh',
    Chuc_Vu: 'CTO',
    Cong_Ty: 'FinPay Fintech',
    SDT: '0909 112 233',
    Email: 'minh.tran@finpay.example.vn',
    MST: '0312345678',
    Nganh_Nghe: 'Fintech / Thanh toán',
    Diem_Cham_Hook: 'Ưu tiên tuyệt đối bảo mật PII và khả năng chạy Local Agent riêng tư.',
    Trang_Thai_Goi: 'Chưa gọi',
    So_Lan_Goi: 0,
    Lan_Goi_Cuoi: '',
    Ghi_Chu_Chi_Tiet: 'Yêu cầu tuân thủ bảo mật dữ liệu khách hàng nghiêm ngặt.',
  },
  {
    ID: 'DEMO-03',
    row_index: 4,
    Danh_Xung: 'Anh',
    Ten_Khach: 'Lê Hoàng Tuấn',
    Chuc_Vu: 'Giám đốc Kinh doanh',
    Cong_Ty: 'CloudCRM Solutions',
    SDT: '0988 776 655',
    Email: 'tuan.le@cloudcrm.example.vn',
    MST: '0109876543',
    Nganh_Nghe: 'SaaS / B2B Tech',
    Diem_Cham_Hook: 'Đang dùng tổng đài cũ, muốn bổ trợ gợi ý phản biện thời gian thực cho 15 sale.',
    Trang_Thai_Goi: 'Quan tâm/Hẹn demo',
    So_Lan_Goi: 1,
    Lan_Goi_Cuoi: '2026-12-13 15:30',
    Ghi_Chu_Chi_Tiet: 'Muốn xem PoC tích hợp Excel và Webhook CRM.',
  },
];

export function normalizePhoneDigits(phone: unknown): string {
  return String(phone ?? '').replace(/\D+/g, '');
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function validateBattlecardList(raw: unknown): Battlecard[] {
  const list =
    raw && typeof raw === 'object' && !Array.isArray(raw) && 'battlecards' in raw
      ? (raw as { battlecards: unknown }).battlecards
      : raw;

  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('Danh sách battlecards phải là mảng không rỗng.');
  }

  return list.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Battlecard ở vị trí ${idx} không hợp lệ.`);
    }
    const obj = item as Record<string, unknown>;
    const id = String(obj.id ?? '').trim();
    const title = String(obj.title ?? '').trim();
    if (!id || !title) {
      throw new Error(`Battlecard ở vị trí ${idx} thiếu id hoặc title.`);
    }
    const keywords = Array.isArray(obj.keywords)
      ? obj.keywords.map((k) => String(k).trim()).filter(Boolean)
      : [];
    const bullets = Array.isArray(obj.bullet_points)
      ? obj.bullet_points.map((b) => String(b).trim()).filter(Boolean)
      : [];
    return {
      id,
      title,
      color: String(obj.color || 'sky').trim(),
      keywords,
      bullet_points: bullets,
      next_question: String(obj.next_question ?? '').trim(),
    };
  });
}

/**
 * Optional Cloudflare D1 multi-tenant storage operations when `env.DB` is bound.
 */
export class D1TenantRepository {
  constructor(
    private readonly db: D1Database,
    private readonly tenantId: string
  ) {}

  async getBattlecards(): Promise<Battlecard[] | null> {
    try {
      const row = await this.db
        .prepare('SELECT cards_json FROM custom_battlecards WHERE tenant_id = ?')
        .bind(this.tenantId)
        .first<{ cards_json: string }>();
      if (!row?.cards_json) return null;
      return JSON.parse(row.cards_json) as Battlecard[];
    } catch {
      return null;
    }
  }

  async saveBattlecards(cards: Battlecard[]): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO custom_battlecards (tenant_id, cards_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET cards_json = excluded.cards_json, updated_at = excluded.updated_at`
      )
      .bind(this.tenantId, JSON.stringify(cards), nowIso())
      .run();
  }

  async getLeads(): Promise<LeadRow[] | null> {
    try {
      const res = await this.db
        .prepare('SELECT data_json FROM leads WHERE tenant_id = ? ORDER BY row_index ASC')
        .bind(this.tenantId)
        .all<{ data_json: string }>();
      if (!res.results || res.results.length === 0) return null;
      return res.results.map((r) => JSON.parse(r.data_json) as LeadRow);
    } catch {
      return null;
    }
  }

  async replaceLeads(leads: LeadRow[]): Promise<void> {
    const now = nowIso();
    const stmts: D1PreparedStatement[] = [
      this.db.prepare('DELETE FROM leads WHERE tenant_id = ?').bind(this.tenantId),
    ];
    leads.forEach((lead, idx) => {
      const rowIndex = typeof lead.row_index === 'number' ? lead.row_index : idx + 2;
      const publicId = String(lead.ID || `LEAD-${rowIndex}`);
      const normalized = { ...lead, ID: publicId, row_index: rowIndex };
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO leads (
              tenant_id, lead_key, public_id, row_index, normalized_phone,
              contact_name, company_name, call_status, data_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            this.tenantId,
            `${publicId}_${rowIndex}`,
            publicId,
            rowIndex,
            normalizePhoneDigits(lead.SDT),
            String(lead.Ten_Khach ?? ''),
            String(lead.Cong_Ty ?? ''),
            String(lead.Trang_Thai_Goi ?? 'Chưa gọi'),
            JSON.stringify(normalized),
            now,
            now
          )
      );
    });
    await this.db.batch(stmts);
  }

  async logCallEvent(leadKey: string, eventType: string, payload: unknown): Promise<void> {
    try {
      await this.db
        .prepare(
          `INSERT INTO call_logs (tenant_id, lead_key, event_type, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(this.tenantId, leadKey, eventType, JSON.stringify(payload), nowIso())
        .run();
    } catch {
      // Ignore if D1 migration hasn't been executed yet; DO SQLite stores it independently.
    }
  }
}

export function getDefaultKbSnapshot(): { battlecards: Battlecard[]; faqs: FaqItem[] } {
  return {
    battlecards: DEFAULT_BATTLECARDS,
    faqs: DEFAULT_PRODUCT_FAQS,
  };
}
