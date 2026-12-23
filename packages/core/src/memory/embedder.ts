// Embedder interface + the deterministic local fallback.
//
// The real local model (ONNX bge/nomic-class) and cloud embedders plug in
// behind the same interface (DESIGN.md §8.0). HashEmbedder gives genuine
// cosine geometry driven by token/char-ngram overlap with zero dependencies —
// it is the test-suite workhorse (TESTING.md's "testable without a model")
// and the last-resort runtime fallback.

export type EmbedPurpose = "document" | "query";

export interface Embedder {
  readonly dims: number;
  readonly id: string;
  embed(text: string, purpose: EmbedPurpose): Float32Array;
}

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export class HashEmbedder implements Embedder {
  readonly dims: number;
  readonly id: string;

  constructor(dims = 256) {
    this.dims = dims;
    this.id = `hash-${dims}`;
  }

  embed(text: string, _purpose: EmbedPurpose): Float32Array {
    const v = new Float32Array(this.dims);
    const norm = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
    const tokens = norm.split(/\s+/).filter((t) => t.length > 0);
    const grams: string[] = [...tokens];
    for (let i = 0; i < tokens.length - 1; i++) grams.push(`${tokens[i]}_${tokens[i + 1]}`);
    for (const t of tokens) {
      for (let i = 0; i + 3 <= t.length; i++) grams.push(`#${t.slice(i, i + 3)}`);
    }
    for (const g of grams) {
      const h = fnv1a(g);
      const idx = h % this.dims;
      const sign = (h >>> 16) & 1 ? 1 : -1;
      v[idx]! += sign;
    }
    let mag = 0;
    for (let i = 0; i < this.dims; i++) mag += v[i]! * v[i]!;
    mag = Math.sqrt(mag) || 1;
    for (let i = 0; i < this.dims; i++) v[i]! /= mag;
    return v;
  }
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error("embedder: dimension mismatch");
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot; // inputs are normalized
}
