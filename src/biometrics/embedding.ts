/** Embeddings travel as little-endian Float32 bytes, encrypted at rest by the store. */
export function toBytes(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
}

export function fromBytes(b: Buffer): Float32Array {
  const copy = Buffer.from(b) // aligned copy
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4)
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return -1
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  return na === 0 || nb === 0 ? -1 : dot / Math.sqrt(na * nb)
}

export interface Candidate {
  personId: string
  embedding: Float32Array
}

export interface Assignment {
  label: string
  personId: string
  score: number
}

/**
 * Assigns each speaker label at most one person and each person at most one label, best
 * scores first, keeping only scores at or above `threshold`.
 */
export function assign(
  labels: { label: string; embedding: Float32Array }[],
  candidates: Candidate[],
  threshold: number
): Assignment[] {
  const pairs: Assignment[] = []
  for (const l of labels) {
    for (const c of candidates) {
      const score = cosine(l.embedding, c.embedding)
      if (score >= threshold) pairs.push({ label: l.label, personId: c.personId, score })
    }
  }
  pairs.sort((x, y) => y.score - x.score)
  const usedLabels = new Set<string>()
  const usedPeople = new Set<string>()
  const out: Assignment[] = []
  for (const p of pairs) {
    if (usedLabels.has(p.label) || usedPeople.has(p.personId)) continue
    usedLabels.add(p.label)
    usedPeople.add(p.personId)
    out.push(p)
  }
  return out
}
