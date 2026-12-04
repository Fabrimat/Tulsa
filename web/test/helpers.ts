export class MemoryStorage implements Storage {
  #map = new Map<string, string>()
  get length(): number {
    return this.#map.size
  }
  clear(): void {
    this.#map.clear()
  }
  getItem(key: string): string | null {
    return this.#map.get(key) ?? null
  }
  key(index: number): string | null {
    return [...this.#map.keys()][index] ?? null
  }
  removeItem(key: string): void {
    this.#map.delete(key)
  }
  setItem(key: string, value: string): void {
    this.#map.set(key, String(value))
  }
  dump(): string {
    return JSON.stringify([...this.#map])
  }
}

export interface Call {
  url: string
  init: RequestInit
}

/** A fetch double that records calls and answers from a queue or a function. */
export function fakeFetch(respond: (url: string, init: RequestInit) => { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>) {
  const calls: Call[] = []
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    calls.push({ url, init })
    const { status = 200, body } = await respond(url, init)
    return new Response(body === undefined ? '' : JSON.stringify(body), { status })
  }) as typeof fetch
  return { impl, calls }
}
