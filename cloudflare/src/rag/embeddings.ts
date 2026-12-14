/**
 * Dense embedding providers for Cloudflare Workers:
 * 1. WorkersAiEmbeddingProvider (@cf/baai/bge-m3 on Cloudflare Workers AI, 0 Worker CPU ms during GPU wait)
 * 2. LocalHashEmbeddingProvider (Deterministic 384-dim Vietnamese CRC32 n-gram hash fallback, <0.4ms CPU)
 */

import type { Env } from '../types';
import { tokenizeViFolded, tokenizeViPreserved } from './chunking';

export const DEFAULT_EMBEDDING_DIM = 384;
export const DEFAULT_WORKERS_AI_MODEL = '@cf/baai/bge-m3';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(input: string): number {
  let crc = 0xffffffff;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      crc = CRC32_TABLE[(crc ^ code) & 0xff] ^ (crc >>> 8);
    } else {
      crc = CRC32_TABLE[(crc ^ (code & 0xff)) & 0xff] ^ (crc >>> 8);
      crc = CRC32_TABLE[(crc ^ (code >>> 8)) & 0xff] ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function cosineSimilarity(queryVec: Float32Array, docMatrix: Float32Array[]): Float32Array {
  const n = docMatrix.length;
  const scores = new Float32Array(n);
  if (n === 0 || queryVec.length === 0) return scores;

  let qNormSq = 0;
  for (let i = 0; i < queryVec.length; i += 1) {
    qNormSq += queryVec[i] * queryVec[i];
  }
  const qNorm = Math.sqrt(qNormSq);
  if (qNorm <= 1e-12 || !Number.isFinite(qNorm)) return scores;

  for (let row = 0; row < n; row += 1) {
    const doc = docMatrix[row];
    if (!doc || doc.length !== queryVec.length) continue;
    let dot = 0;
    let dNormSq = 0;
    for (let j = 0; j < doc.length; j += 1) {
      dot += doc[j] * queryVec[j];
      dNormSq += doc[j] * doc[j];
    }
    const dNorm = Math.sqrt(dNormSq);
    if (dNorm > 1e-12 && Number.isFinite(dNorm)) {
      const sim = dot / (dNorm * qNorm);
      scores[row] = Number.isFinite(sim) ? sim : 0;
    }
  }
  return scores;
}

export interface EmbeddingProvider {
  readonly providerName: string;
  readonly modelName: string;
  embedTexts(texts: string[]): Promise<Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
}

/**
 * Deterministic Vietnamese-aware hashed n-gram embedding (exact parity with backend LocalHashEmbeddingProvider).
 */
export class LocalHashEmbeddingProvider implements EmbeddingProvider {
  readonly providerName = 'local_hash';
  readonly modelName: string;
  readonly dimension: number;

  constructor(dimension = DEFAULT_EMBEDDING_DIM, modelName = 'vi-ngram-hash-384') {
    this.dimension = Math.max(64, Math.floor(dimension));
    this.modelName = modelName;
  }

  encodeOne(text: string): Float32Array {
    const vec = new Float32Array(this.dimension);
    if (!text || !text.trim()) return vec;

    const preserved = tokenizeViPreserved(text);
    const folded = tokenizeViFolded(text);

    const addFeature = (feature: string, weight: number) => {
      const digest = crc32(feature);
      const idx = digest % this.dimension;
      const sign = ((digest >>> 16) & 1) === 0 ? 1.0 : -1.0;
      vec[idx] += sign * weight;
    };

    for (let i = 0; i < preserved.length; i += 1) {
      addFeature(`p:${preserved[i]}`, 1.45);
      if (i < preserved.length - 1) {
        addFeature(`pb:${preserved[i]}_${preserved[i + 1]}`, 1.15);
      }
    }

    for (let i = 0; i < folded.length; i += 1) {
      const tok = folded[i];
      addFeature(`f:${tok}`, 0.9);
      if (tok.length >= 3) {
        const padded = `<${tok}>`;
        for (const n of [3, 4, 5]) {
          if (padded.length >= n) {
            for (let j = 0; j <= padded.length - n; j += 1) {
              addFeature(`c${n}:${padded.slice(j, j + n)}`, 0.35);
            }
          }
        }
      }
      if (i < folded.length - 1) {
        addFeature(`fb:${folded[i]}_${folded[i + 1]}`, 0.7);
      }
    }

    let normSq = 0;
    for (let i = 0; i < vec.length; i += 1) {
      normSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(normSq);
    if (norm > 1e-12) {
      for (let i = 0; i < vec.length; i += 1) {
        vec[i] /= norm;
      }
    }
    return vec;
  }

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.encodeOne(t));
  }

  async embedQuery(text: string): Promise<Float32Array> {
    return this.encodeOne(text);
  }
}

/**
 * Cloudflare Workers AI Embedding Provider (@cf/baai/bge-m3) with in-memory vector cache
 * and seamless automatic fallback to LocalHashEmbeddingProvider when running locally offline.
 */
export class WorkersAiOrHashEmbeddingProvider implements EmbeddingProvider {
  private readonly ai?: Env['AI'];
  private readonly requestedModel: string;
  private readonly fallback = new LocalHashEmbeddingProvider();
  private readonly vectorCache = new Map<string, Float32Array>();
  private activeProvider = 'local_hash';
  private activeModel = 'vi-ngram-hash-384';
  private workersAiFailed = false;

  constructor(env?: Pick<Env, 'AI' | 'EMBEDDING_MODEL'>) {
    this.ai = env?.AI;
    this.requestedModel = (env?.EMBEDDING_MODEL || DEFAULT_WORKERS_AI_MODEL).trim();
    if (this.ai) {
      this.activeProvider = 'workers_ai';
      this.activeModel = this.requestedModel;
    }
  }

  get providerName(): string {
    return this.activeProvider;
  }

  get modelName(): string {
    return this.activeModel;
  }

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    if (!this.ai || this.workersAiFailed) {
      this.activeProvider = this.fallback.providerName;
      this.activeModel = this.fallback.modelName;
      return this.fallback.embedTexts(texts);
    }

    const results: Array<Float32Array | null> = texts.map((t) => this.vectorCache.get(t) ?? null);
    const missingIndices: number[] = [];
    const missingTexts: string[] = [];

    for (let i = 0; i < texts.length; i += 1) {
      if (!results[i]) {
        missingIndices.push(i);
        missingTexts.push(texts[i]);
      }
    }

    if (missingTexts.length > 0) {
      try {
        const raw = (await this.ai.run(this.requestedModel, { text: missingTexts })) as {
          data?: number[][];
        };
        if (!raw || !Array.isArray(raw.data) || raw.data.length !== missingTexts.length) {
          throw new Error('Invalid Workers AI embedding output');
        }
        for (let k = 0; k < missingTexts.length; k += 1) {
          const arr = Float32Array.from(raw.data[k]);
          if (this.vectorCache.size < 1024) {
            this.vectorCache.set(missingTexts[k], arr);
          }
          results[missingIndices[k]] = arr;
        }
        this.activeProvider = 'workers_ai';
        this.activeModel = this.requestedModel;
      } catch {
        // Fallback transparently during local `wrangler dev` without remote AI login or quota exhaustion
        this.workersAiFailed = true;
        this.activeProvider = this.fallback.providerName;
        this.activeModel = this.fallback.modelName;
        return this.fallback.embedTexts(texts);
      }
    }

    return results.map((vec, idx) => vec ?? this.fallback.encodeOne(texts[idx]));
  }

  async embedQuery(text: string): Promise<Float32Array> {
    const [vec] = await this.embedTexts([text]);
    return vec ?? this.fallback.encodeOne(text);
  }
}
