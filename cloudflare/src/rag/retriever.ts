/**
 * Modular Vietnamese Diacritic-Aware Hybrid RAG Engine for Cloudflare Workers.
 * Combines Dual-View Okapi BM25 (diacritic-preserved 0.65 + diacritic-folded 0.35)
 * with Dense Cosine Similarity (Workers AI @cf/baai/bge-m3 or deterministic vi-ngram-hash-384).
 */

import rawBattlecards from '../../../data/mock_kb/battlecards.json';
import rawProductFaq from '../../../data/mock_kb/product_faq.json';
import type {
  Battlecard,
  Env,
  FaqItem,
  IndexedChunk,
  RagChunkHit,
  RagDocument,
  RagQueryResponse,
} from '../types';
import {
  chunkText,
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  tokenizeViFolded,
  tokenizeViPreserved,
} from './chunking';
import {
  cosineSimilarity,
  type EmbeddingProvider,
  LocalHashEmbeddingProvider,
  WorkersAiOrHashEmbeddingProvider,
} from './embeddings';

export const DEFAULT_BATTLECARDS: Battlecard[] = rawBattlecards as Battlecard[];
export const DEFAULT_PRODUCT_FAQS: FaqItem[] = rawProductFaq as FaqItem[];

export function loadBattlecardDocuments(cards: Battlecard[]): RagDocument[] {
  const docs: RagDocument[] = [];
  for (const card of cards) {
    const cid = String(card.id || '').trim();
    if (!cid) continue;
    const title = String(card.title || cid).trim();
    const keywords = (card.keywords || []).map((k) => String(k).trim()).filter(Boolean);
    const bullets = (card.bullet_points || []).map((b) => String(b).trim()).filter(Boolean);
    const nextQ = String(card.next_question || '').trim();
    const content = [...bullets, nextQ].filter(Boolean).join(' ').trim();
    docs.push({
      doc_id: cid,
      title,
      content,
      category: 'objections',
      tags: keywords,
      metadata: { source_type: 'battlecard' },
    });
  }
  return docs;
}

export function loadFaqDocuments(items: FaqItem[]): RagDocument[] {
  const docs: RagDocument[] = [];
  for (const item of items) {
    if (item.enabled === false) continue;
    const docId = String(item.id || '').trim();
    if (!docId) continue;
    docs.push({
      doc_id: docId,
      title: String(item.title || docId).trim(),
      content: String(item.content || '').trim(),
      category: String(item.category || 'general').trim(),
      tags: (item.tags || []).map((t) => String(t).trim()).filter(Boolean),
      metadata: { source_type: 'faq' },
    });
  }
  return docs;
}

export class VietnameseBM25Index {
  private readonly k1: number;
  private readonly b: number;
  private preservedTf: Array<Map<string, number>> = [];
  private foldedTf: Array<Map<string, number>> = [];
  private preservedDf = new Map<string, number>();
  private foldedDf = new Map<string, number>();
  private preservedLens: number[] = [];
  private foldedLens: number[] = [];
  private avgPreservedLen = 0;
  private avgFoldedLen = 0;

  constructor(k1 = 1.5, b = 0.75) {
    this.k1 = k1;
    this.b = b;
  }

  fit(texts: string[]): void {
    this.preservedTf = [];
    this.foldedTf = [];
    this.preservedDf.clear();
    this.foldedDf.clear();
    this.preservedLens = [];
    this.foldedLens = [];

    let totalPreserved = 0;
    let totalFolded = 0;

    for (const text of texts) {
      const pTokens = tokenizeViPreserved(text);
      const fTokens = tokenizeViFolded(text);

      const pMap = new Map<string, number>();
      for (const tok of pTokens) {
        pMap.set(tok, (pMap.get(tok) ?? 0) + 1);
      }
      for (const key of pMap.keys()) {
        this.preservedDf.set(key, (this.preservedDf.get(key) ?? 0) + 1);
      }

      const fMap = new Map<string, number>();
      for (const tok of fTokens) {
        fMap.set(tok, (fMap.get(tok) ?? 0) + 1);
      }
      for (const key of fMap.keys()) {
        this.foldedDf.set(key, (this.foldedDf.get(key) ?? 0) + 1);
      }

      this.preservedTf.push(pMap);
      this.foldedTf.push(fMap);
      this.preservedLens.push(pTokens.length);
      this.foldedLens.push(fTokens.length);
      totalPreserved += pTokens.length;
      totalFolded += fTokens.length;
    }

    const n = texts.length;
    this.avgPreservedLen = n > 0 ? totalPreserved / n : 0;
    this.avgFoldedLen = n > 0 ? totalFolded / n : 0;
  }

  private scoreView(
    queryTokens: string[],
    tfList: Array<Map<string, number>>,
    dfMap: Map<string, number>,
    docLens: number[],
    avgLen: number
  ): Float32Array {
    const n = tfList.length;
    const scores = new Float32Array(n);
    if (n === 0 || queryTokens.length === 0 || avgLen <= 0) return scores;

    const uniqueTerms = new Set(queryTokens);
    for (const term of uniqueTerms) {
      const df = dfMap.get(term) ?? 0;
      if (df === 0) continue;
      const idf = Math.log(1.0 + (n - df + 0.5) / (df + 0.5));
      for (let idx = 0; idx < n; idx += 1) {
        const tf = tfList[idx].get(term) ?? 0;
        if (tf === 0) continue;
        const dl = docLens[idx];
        const denom = tf + this.k1 * (1.0 - this.b + this.b * (dl / avgLen));
        scores[idx] += (idf * (tf * (this.k1 + 1.0))) / Math.max(denom, 1e-9);
      }
    }
    return scores;
  }

  score(query: string): Float32Array {
    const pQuery = tokenizeViPreserved(query);
    const fQuery = tokenizeViFolded(query);
    const pScores = this.scoreView(
      pQuery,
      this.preservedTf,
      this.preservedDf,
      this.preservedLens,
      this.avgPreservedLen
    );
    const fScores = this.scoreView(
      fQuery,
      this.foldedTf,
      this.foldedDf,
      this.foldedLens,
      this.avgFoldedLen
    );

    const combined = new Float32Array(pScores.length);
    for (let i = 0; i < pScores.length; i += 1) {
      combined[i] = 0.65 * pScores[i] + 0.35 * fScores[i];
    }
    return combined;
  }
}

function normalizeScores(values: Float32Array): Float32Array {
  const out = new Float32Array(values.length);
  if (values.length === 0) return out;
  let maxVal = 0;
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] > maxVal) maxVal = values[i];
  }
  if (maxVal <= 1e-9) return out;
  for (let i = 0; i < values.length; i += 1) {
    out[i] = Math.max(0, values[i]) / maxVal;
  }
  return out;
}

export class HybridRagEngine {
  readonly chunkSize: number;
  readonly chunkOverlap: number;
  readonly bm25Weight: number;
  readonly vectorWeight: number;
  readonly embeddingProvider: EmbeddingProvider;

  private chunks: IndexedChunk[] = [];
  private bm25 = new VietnameseBM25Index();
  private embeddings: Float32Array[] = [];

  constructor(options?: {
    embeddingProvider?: EmbeddingProvider;
    chunkSize?: number;
    chunkOverlap?: number;
    bm25Weight?: number;
    vectorWeight?: number;
  }) {
    this.chunkSize = options?.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.chunkOverlap = options?.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP;
    const rawBm25 = options?.bm25Weight ?? 0.45;
    const rawVec = options?.vectorWeight ?? 0.55;
    const total = Math.max(1e-9, rawBm25 + rawVec);
    this.bm25Weight = rawBm25 / total;
    this.vectorWeight = rawVec / total;
    this.embeddingProvider = options?.embeddingProvider ?? new LocalHashEmbeddingProvider();
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  get documentCount(): number {
    return new Set(this.chunks.map((c) => c.doc_id)).size;
  }

  async indexDocuments(documents: RagDocument[]): Promise<number> {
    const nextChunks: IndexedChunk[] = [];
    for (const doc of documents) {
      const tagStr = doc.tags.map((t) => t.trim()).filter(Boolean).join(' ');
      const fullText = [doc.title.trim(), doc.content.trim(), tagStr].filter(Boolean).join(' ');
      const pieces = chunkText(fullText, this.chunkSize, this.chunkOverlap);
      pieces.forEach((piece, idx) => {
        nextChunks.push({
          chunk_id: `${doc.doc_id}#chunk_${idx}`,
          doc_id: doc.doc_id,
          title: doc.title,
          category: doc.category,
          chunk_index: idx,
          text: piece,
          metadata: { ...doc.metadata },
        });
      });
    }

    this.chunks = nextChunks;
    if (nextChunks.length === 0) {
      this.bm25.fit([]);
      this.embeddings = [];
      return 0;
    }

    const texts = nextChunks.map((c) => c.text);
    this.bm25.fit(texts);
    this.embeddings = await this.embeddingProvider.embedTexts(texts);
    return nextChunks.length;
  }

  async search(
    query: string,
    options?: { topK?: number; category?: string | null; minScore?: number }
  ): Promise<RagChunkHit[]> {
    const topK = options?.topK ?? 3;
    const minScore = options?.minScore ?? 0;
    if (topK <= 0 || this.chunks.length === 0 || typeof query !== 'string') return [];

    const cleanQuery = query.trim().replace(/\s+/g, ' ');
    if (!cleanQuery) return [];

    const rawBm25 = this.bm25.score(cleanQuery);
    let qVec = await this.embeddingProvider.embedQuery(cleanQuery);
    let docMatrix = this.embeddings;

    // Guard if Workers AI fell back dynamically to 384-dim hash after initial indexing
    if (docMatrix.length > 0 && docMatrix[0].length !== qVec.length) {
      docMatrix = await this.embeddingProvider.embedTexts(this.chunks.map((c) => c.text));
      this.embeddings = docMatrix;
      qVec = await this.embeddingProvider.embedQuery(cleanQuery);
    }

    const rawVec = cosineSimilarity(qVec, docMatrix);
    const normBm25 = normalizeScores(rawBm25);
    const normVec = normalizeScores(rawVec);

    const allowedCat = options?.category?.trim().toLowerCase() || null;
    const hits: RagChunkHit[] = [];

    for (let idx = 0; idx < this.chunks.length; idx += 1) {
      const chunk = this.chunks[idx];
      if (allowedCat && chunk.category.toLowerCase() !== allowedCat) continue;
      const bm25Val = rawBm25[idx];
      const vecVal = rawVec[idx];
      if (bm25Val <= 0 && vecVal <= 0.02) continue;
      const scoreVal = this.bm25Weight * normBm25[idx] + this.vectorWeight * normVec[idx];
      if (scoreVal < minScore) continue;

      hits.push({
        chunk_id: chunk.chunk_id,
        doc_id: chunk.doc_id,
        title: chunk.title,
        category: chunk.category,
        chunk_index: chunk.chunk_index,
        text: chunk.text,
        score: Number(scoreVal.toFixed(4)),
        bm25_score: Number(bm25Val.toFixed(4)),
        vector_score: Number(vecVal.toFixed(4)),
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.doc_id !== b.doc_id) return a.doc_id.localeCompare(b.doc_id);
      return a.chunk_index - b.chunk_index;
    });

    return hits.slice(0, topK);
  }
}

export class CallRagPipeline {
  private engine: HybridRagEngine;
  private indexed = false;
  private customCards: Battlecard[] | null = null;
  private customFaqs: FaqItem[] | null = null;

  constructor(env?: Pick<Env, 'AI' | 'EMBEDDING_MODEL'>, forceLocalHash = false) {
    const provider = forceLocalHash
      ? new LocalHashEmbeddingProvider()
      : new WorkersAiOrHashEmbeddingProvider(env);
    this.engine = new HybridRagEngine({ embeddingProvider: provider });
  }

  async ensureIndexed(cards?: Battlecard[] | null, faqs?: FaqItem[] | null): Promise<number> {
    const cardsChanged = cards !== undefined && cards !== this.customCards;
    const faqsChanged = faqs !== undefined && faqs !== this.customFaqs;
    if (this.indexed && this.engine.chunkCount > 0 && !cardsChanged && !faqsChanged) {
      return this.engine.chunkCount;
    }
    if (cards !== undefined) this.customCards = cards;
    if (faqs !== undefined) this.customFaqs = faqs;
    return this.reindex();
  }

  async reindex(): Promise<number> {
    const activeCards = this.customCards ?? DEFAULT_BATTLECARDS;
    const activeFaqs = this.customFaqs ?? DEFAULT_PRODUCT_FAQS;
    const docs = [...loadBattlecardDocuments(activeCards), ...loadFaqDocuments(activeFaqs)];
    const count = await this.engine.indexDocuments(docs);
    this.indexed = true;
    return count;
  }

  async status(cards?: Battlecard[] | null, faqs?: FaqItem[] | null) {
    await this.ensureIndexed(cards, faqs);
    return {
      status: 'ready',
      document_count: this.engine.documentCount,
      chunk_count: this.engine.chunkCount,
      embedding_provider: this.engine.embeddingProvider.providerName,
      embedding_model: this.engine.embeddingProvider.modelName,
      bm25_weight: Number(this.engine.bm25Weight.toFixed(2)),
      vector_weight: Number(this.engine.vectorWeight.toFixed(2)),
      chunk_size: this.engine.chunkSize,
      chunk_overlap: this.engine.chunkOverlap,
    };
  }

  async query(
    text: string,
    options?: {
      topK?: number;
      category?: string | null;
      cards?: Battlecard[] | null;
      faqs?: FaqItem[] | null;
    }
  ): Promise<RagQueryResponse> {
    await this.ensureIndexed(options?.cards, options?.faqs);
    const topK = Math.min(10, Math.max(1, options?.topK ?? 3));
    const t0 = performance.now();
    const hits = await this.engine.search(text, {
      topK,
      category: options?.category ?? null,
    });
    const latencyMs = Math.max(0.05, Number((performance.now() - t0).toFixed(2)));
    const groundedContext = hits
      .map((h) => `[${h.title} | score=${h.score.toFixed(2)}] ${h.text}`)
      .join('\n\n');

    return {
      query: text,
      top_k: topK,
      latency_ms: latencyMs,
      provider: this.engine.embeddingProvider.providerName,
      model: this.engine.embeddingProvider.modelName,
      hits,
      grounded_context: groundedContext,
    };
  }
}

let cachedPipeline: CallRagPipeline | null = null;
let cachedHasAiBinding = false;

export function getRagPipeline(env?: Pick<Env, 'AI' | 'EMBEDDING_MODEL'>): CallRagPipeline {
  const hasAi = Boolean(env?.AI);
  if (!cachedPipeline || cachedHasAiBinding !== hasAi) {
    cachedPipeline = new CallRagPipeline(env);
    cachedHasAiBinding = hasAi;
  }
  return cachedPipeline;
}
