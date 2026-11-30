import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TemplateCipher } from '../src/privacy/template-cipher.ts'

describe('TemplateCipher', () => {
  const cipher = new TemplateCipher(randomBytes(32))

  it('round-trips', () => {
    const data = randomBytes(256)
    const blob = cipher.encrypt(data, 'a|b|voiceprint')
    expect(blob.includes(data)).toBe(false)
    expect(cipher.decrypt(blob, 'a|b|voiceprint').equals(data)).toBe(true)
  })

  it('fails with the wrong aad (template moved to another person)', () => {
    const blob = cipher.encrypt(randomBytes(16), 'a|b|voiceprint')
    expect(() => cipher.decrypt(blob, 'a|c|voiceprint')).toThrow()
  })

  it('fails with the wrong key', () => {
    const blob = cipher.encrypt(randomBytes(16), 'x')
    expect(() => new TemplateCipher(randomBytes(32)).decrypt(blob, 'x')).toThrow()
  })

  it('rejects short keys', () => {
    expect(() => new TemplateCipher(randomBytes(16))).toThrow()
  })
})
