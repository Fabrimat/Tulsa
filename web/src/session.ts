// Token store. API and live tokens live in Web Storage as chosen at sign in (localStorage when
// "remember on this device" is on, sessionStorage otherwise) plus memory. The admin token is
// memory only: it is never written anywhere, not even with "remember".

export const KEY_PREFIX = 'tulsa.'
export const KEYS = { api: 'tulsa.api', live: 'tulsa.live' } as const
/** Not a secret; survives sign-out. */
export const THEME_KEY = 'tulsa.theme'

export interface TokenSource {
  api(): string | null
  admin(): string | null
}

export interface StoragePair {
  local: Storage | null
  session: Storage | null
}

function safe<T>(fn: () => T): T | null {
  try {
    return fn()
  } catch {
    return null
  }
}

export function browserStorage(): StoragePair {
  return { local: safe(() => globalThis.localStorage), session: safe(() => globalThis.sessionStorage) }
}

export interface SignInInput {
  api: string
  live?: string
  admin?: string
  remember: boolean
}

export class Session implements TokenSource {
  readonly #storage: StoragePair
  #api: string | null = null
  #live: string | null = null
  #admin: string | null = null
  #remember = false
  readonly #listeners = new Set<() => void>()

  constructor(storage: StoragePair) {
    this.#storage = storage
    this.#restore()
  }

  #restore(): void {
    for (const [store, remember] of [[this.#storage.local, true], [this.#storage.session, false]] as const) {
      const api = store ? safe(() => store.getItem(KEYS.api)) : null
      if (api) {
        this.#api = api
        this.#live = safe(() => store?.getItem(KEYS.live) ?? null) || null
        this.#remember = remember
        return
      }
    }
  }

  api(): string | null {
    return this.#api
  }
  live(): string | null {
    return this.#live
  }
  admin(): string | null {
    return this.#admin
  }
  get remember(): boolean {
    return this.#remember
  }
  get signedIn(): boolean {
    return this.#api !== null
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #emit(): void {
    for (const listener of this.#listeners) listener()
  }

  signIn(input: SignInInput): void {
    this.#wipeStorage()
    this.#api = input.api
    this.#live = input.live || null
    this.#admin = input.admin || null
    this.#remember = input.remember
    const store = input.remember ? this.#storage.local : this.#storage.session
    if (store) {
      safe(() => store.setItem(KEYS.api, input.api))
      if (this.#live) safe(() => store.setItem(KEYS.live, this.#live as string))
    }
    this.#emit()
  }

  /** Memory only, on purpose. */
  setAdmin(token: string | null): void {
    this.#admin = token || null
    this.#emit()
  }

  /** Removes every token from memory and from both storages, whatever mode they were saved in. */
  signOut(): void {
    this.#api = null
    this.#live = null
    this.#admin = null
    this.#remember = false
    this.#wipeStorage()
    this.#emit()
  }

  #wipeStorage(): void {
    for (const store of [this.#storage.local, this.#storage.session]) {
      if (!store) continue
      const keys: string[] = []
      safe(() => {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i)
          if (key?.startsWith(KEY_PREFIX) && key !== THEME_KEY) keys.push(key)
        }
      })
      for (const key of keys) safe(() => store.removeItem(key))
    }
  }
}
