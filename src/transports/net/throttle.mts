import { performance } from 'node:perf_hooks'

/** One direction of a slow link: whatever any connection on it sends shares its rate. */
export class Throttle {
  #freeAt = 0

  constructor(
    readonly bytesPerSecond: number,
    readonly inEffect: () => boolean,
  ) {}

  /** Milliseconds until `bytes` sent now have crossed the link. */
  reserve(bytes: number): number {
    if (!this.inEffect()) return 0
    const now = performance.now()
    this.#freeAt =
      Math.max(now, this.#freeAt) + (bytes * 1000) / this.bytesPerSecond
    return this.#freeAt - now
  }
}

export interface SlowLink {
  /** From the host to the client. */
  down: Throttle
  /** From the client to the host. */
  up: Throttle
}

export const slowLink = (
  bytesPerSecond: number,
  inEffect: () => boolean,
): SlowLink => ({
  down: new Throttle(bytesPerSecond, inEffect),
  up: new Throttle(bytesPerSecond, inEffect),
})
