export interface Env {
  ASSETS: Fetcher;
  PHONE_SESSION: DurableObjectNamespace;
  AI?: {
    run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
  };
  DB?: D1Database;

  APP_ENV?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  GEMINI_MODEL?: string;
  GROQ_MODEL?: string;
  GROQ_FAST_MODEL?: string;
  EMBEDDING_MODEL?: string;
}

export type CallState = 'IDLE' | 'RINGING' | 'OFFHOOK';
export type TransportMode = 'auto' | 'usb' | 'bluetooth' | 'wifi' | 'mock';
export type ConnectionType = 'usb' | 'wifi' | 'bluetooth' | 'mock' | null;

export interface Battlecard {
  id: string;
  title: string;
  color: string;
  keywords: string[];
  bullet_points: string[];
  next_question: string;
}

export interface FaqItem {
  id: string;
  category: string;
  title: string;
  content: string;
  tags: string[];
  enabled?: boolean;
}

export interface LeadRow {
  ID: string;
  row_index?: number;
  Danh_Xung?: string;
  Ten_Khach?: string;
  Chuc_Vu?: string;
  Cong_Ty?: string;
  SDT?: string;
  Email?: string;
  MST?: string;
  Nganh_Nghe?: string;
  Diem_Cham_Hook?: string;
  Trang_Thai_Goi?: string;
  So_Lan_Goi?: number;
  Lan_Goi_Cuoi?: string;
  Ghi_Chu_Chi_Tiet?: string;
  [key: string]: unknown;
}

export interface RagDocument {
  doc_id: string;
  title: string;
  content: string;
  category: string;
  tags: string[];
  metadata: Record<string, unknown>;
}

export interface IndexedChunk {
  chunk_id: string;
  doc_id: string;
  title: string;
  category: string;
  chunk_index: number;
  text: string;
  metadata: Record<string, unknown>;
}

export interface RagChunkHit {
  chunk_id: string;
  doc_id: string;
  title: string;
  category: string;
  chunk_index: number;
  text: string;
  score: number;
  bm25_score: number;
  vector_score: number;
}

export interface RagQueryResponse {
  query: string;
  top_k: number;
  latency_ms: number;
  provider: string;
  model: string;
  hits: RagChunkHit[];
  grounded_context: string;
}
