export type CallState = 'IDLE' | 'RINGING' | 'OFFHOOK';

export interface LeadRow {
  ID: string;
  Danh_Xung: string;
  Ten_Khach: string;
  Chuc_Vu: string;
  Cong_Ty: string;
  SDT: string;
  Nganh_Nghe: string;
  Diem_Cham_Hook: string;
  Trang_Thai_Goi: string;
  So_Lan_Goi: number;
  Lan_Goi_Cuoi: string;
  Ghi_Chu_Chi_Tiet: string;
  [key: string]: string | number;
}

export interface Battlecard {
  id: string;
  title: string;
  color: string;
  keywords: string[];
  bullet_points: string[];
  next_question: string;
}

export interface AiPostCallResult {
  status: string;
  note: string;
  summary?: string;
  next_action?: string;
}

export interface PendingAiNote {
  status: string;
  note: string;
}

export interface AppSettings {
  geminiApiKey: string;
  deepgramApiKey: string;
  productContext: string;
  mockPhone: boolean;
  autoOpenCallTab: boolean;
}
