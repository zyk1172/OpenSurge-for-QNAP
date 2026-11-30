import { afterAll } from 'vitest'

// Use the simulated document's origin-scoped storage on Node versions that
// also expose localStorage and sessionStorage as process globals.
const { jsdom } = globalThis as typeof globalThis & { jsdom?: { window: Window } }
if (jsdom) {
  const keys = ['localStorage', 'sessionStorage'] as const
  const originals = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key))
  keys.forEach(key => Object.defineProperty(globalThis, key, {
    configurable: true,
    get: () => jsdom.window[key],
  }))
  afterAll(() => keys.forEach((key, index) => {
    const original = originals[index]
    if (original) Object.defineProperty(globalThis, key, original)
    else Reflect.deleteProperty(globalThis, key)
  }))
}
