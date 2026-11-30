import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/**
 * AES-256-GCM encryption for biometric templates at rest. The key comes from
 * config (env or a file outside the repo) and is never stored next to the data.
 *
 * Layout: version(1) | iv(12) | tag(16) | ciphertext
 */
const VERSION = 1
const IV_LEN = 12
const TAG_LEN = 16

export class TemplateCipher {
  readonly #key: Buffer

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('Template key must be 32 bytes')
    this.#key = key
  }

  static fromBase64(b64: string): TemplateCipher {
    return new TemplateCipher(Buffer.from(b64, 'base64'))
  }

  encrypt(plain: Uint8Array, aad: string): Buffer {
    const iv = randomBytes(IV_LEN)
    const c = createCipheriv('aes-256-gcm', this.#key, iv)
    c.setAAD(Buffer.from(aad, 'utf8'))
    const body = Buffer.concat([c.update(plain), c.final()])
    return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), body])
  }

  /** `aad` binds the ciphertext to its owner (e.g. template id + person id). */
  decrypt(blob: Uint8Array, aad: string): Buffer {
    const buf = Buffer.from(blob)
    if (buf[0] !== VERSION) throw new Error('Unknown template encryption version')
    const iv = buf.subarray(1, 1 + IV_LEN)
    const tag = buf.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN)
    const body = buf.subarray(1 + IV_LEN + TAG_LEN)
    const d = createDecipheriv('aes-256-gcm', this.#key, iv)
    d.setAAD(Buffer.from(aad, 'utf8'))
    d.setAuthTag(tag)
    return Buffer.concat([d.update(body), d.final()])
  }
}
