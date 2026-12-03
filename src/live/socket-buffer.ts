import type WebSocket from 'ws'

/** Cap each live socket's pending payloads, including base64 expansion on provider transports. */
export function sendBounded(ws: WebSocket, payload: string | Buffer, limit: number): boolean {
  if (ws.readyState !== ws.OPEN) return false
  if (ws.bufferedAmount + Buffer.byteLength(payload) > limit) {
    ws.terminate()
    return false
  }
  ws.send(payload)
  return true
}

export function sendSttAudio(ws: WebSocket, payload: string | Buffer): void {
  if (!sendBounded(ws, payload, 1024 * 1024)) throw new Error('speech-to-text transport unavailable')
}

/** One deadline covers both transcription and the closing handshake of a stalled provider. */
export async function closeAfterFinal(ws: WebSocket, final: Promise<void>, closed: Promise<void>): Promise<void> {
  const deadline = setTimeout(() => ws.terminate(), 5000)
  try {
    await Promise.race([final, closed])
    if (ws.readyState === ws.OPEN) ws.close()
    await closed
  } finally {
    clearTimeout(deadline)
  }
}
