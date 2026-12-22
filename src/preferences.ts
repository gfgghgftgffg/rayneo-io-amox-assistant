import type { Preferences } from './contracts.ts'

export const defaults: Readonly<Preferences> = {
  idleMs: 15000, pauseMs: 1500, sleepPhrase: 'over over', fontSize: 16, follow: true
}

export function preferences(input: unknown): Preferences {
  const p = (input && typeof input === 'object' ? input : {}) as Partial<Preferences>
  const number = (value: unknown, lo: number, hi: number, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value >= lo && value <= hi ? Math.round(value) : fallback
  const phrase = typeof p.sleepPhrase === 'string' ? p.sleepPhrase.trim() : ''
  return {
    idleMs: number(p.idleMs, 5000, 300000, defaults.idleMs),
    pauseMs: number(p.pauseMs, 400, 4000, defaults.pauseMs),
    sleepPhrase: phrase.length >= 2 && phrase.length <= 40 && !/[\r\n]/.test(phrase) ? phrase : defaults.sleepPhrase,
    fontSize: number(p.fontSize, 14, 22, defaults.fontSize),
    follow: typeof p.follow === 'boolean' ? p.follow : defaults.follow
  }
}
