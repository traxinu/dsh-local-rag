/** Small float32 vector helpers used by both indexing and semantic search. */

export function normalizeVector(vector) {
  let sum = 0
  for (let i = 0; i < vector.length; i++) {
    const value = Number(vector[i])
    sum += value * value
  }
  const norm = Math.sqrt(sum)
  if (!Number.isFinite(norm) || norm === 0) return Float32Array.from(vector, Number)
  return Float32Array.from(vector, value => Number(value) / norm)
}

export function encodeVector(vector) {
  const buffer = Buffer.allocUnsafe(vector.length * 4)
  for (let i = 0; i < vector.length; i++) buffer.writeFloatLE(Number(vector[i]), i * 4)
  return buffer
}

export function decodeVector(blob) {
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob)
  const count = Math.floor(bytes.byteLength / 4)
  const vector = new Float32Array(count)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < count; i++) vector[i] = view.getFloat32(i * 4, true)
  return vector
}

export function dotProduct(a, b) {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}
