import { randomBytes } from 'node:crypto'
import { TemplateCipher } from '../src/privacy/template-cipher.ts'
import { Store } from '../src/store/store.ts'

export function memoryStore(withCipher = true): Store {
  return new Store({
    dataDir: '/nonexistent',
    inMemory: true,
    cipher: withCipher ? new TemplateCipher(randomBytes(32)) : undefined
  })
}
