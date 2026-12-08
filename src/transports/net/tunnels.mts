import { connect, type Socket } from 'node:net'
import { performance } from 'node:perf_hooks'
import { pipeline, Transform, type Duplex } from 'node:stream'
import { hostMatches, type ArmedRule } from './rules.mjs'
import type { SlowLink, Throttle } from './throttle.mjs'
import type { NetworkOutcome } from './types.mjs'

interface Tunnel {
  host: string
  port: number
  openedAt: number
  client: Duplex
  /** What the client sent with its CONNECT, before the tunnel was set up. */
  head: Buffer
  upstream?: Socket
  timer?: NodeJS.Timeout
}

const ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\n\r\n'
const REFUSED = 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'

// Small enough that connections sharing a link take turns, large enough not to wake
// the proxy for every few bytes.
const SLICE_BYTES = 16 * 1024

/** Lets bytes through no faster than `throttle` allows. */
function throttled(throttle: Throttle): Transform {
  let timer: NodeJS.Timeout | undefined
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const pass = (offset: number): void => {
        if (offset >= chunk.length) return done()
        const slice = chunk.subarray(offset, offset + SLICE_BYTES)
        const push = () => {
          this.push(slice)
          pass(offset + slice.length)
        }
        const wait = throttle.reserve(slice.length)
        if (wait > 0) timer = setTimeout(push, wait)
        else push()
      }
      pass(0)
    },
    destroy(error, done) {
      clearTimeout(timer)
      done(error)
    },
  })
}

export const refuse = (client: Duplex) => client.end(REFUSED)

/** The host and port of a CONNECT request's target, or null when it has none. */
export function parseAuthority(
  authority: string,
): { host: string; port: number } | null {
  const separator = authority.lastIndexOf(':')
  const host = authority.slice(0, separator).replace(/^\[(.*)\]$/, '$1')
  const port = Number(authority.slice(separator + 1))
  if (
    separator <= 0 ||
    !host ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return null
  return { host: host.toLowerCase(), port }
}

/** The open CONNECT tunnels: passed through to the host, or failed by a rule. */
export class Tunnels {
  readonly #open = new Set<Tunnel>()

  open(target: { host: string; port: number }, client: Duplex, head: Buffer) {
    const tunnel: Tunnel = {
      host: target.host,
      port: target.port,
      openedAt: performance.now(),
      client,
      head,
    }
    this.#open.add(tunnel)
    client.on('error', () => this.close(tunnel))
    client.once('close', () => this.close(tunnel))
    return tunnel
  }

  close(tunnel: Tunnel): void {
    clearTimeout(tunnel.timer)
    tunnel.client.destroy()
    tunnel.upstream?.destroy()
    this.#open.delete(tunnel)
  }

  /**
   * Connects the tunnel to its host, over `link` when it is throttled; `onResult` hears
   * whether that worked.
   */
  passThrough(
    tunnel: Tunnel,
    onResult?: (outcome: NetworkOutcome) => void,
    link?: SlowLink,
  ): void {
    // Half-open when throttled, so each direction ends only once its bytes have crossed.
    const upstream = connect({
      port: tunnel.port,
      host: tunnel.host,
      allowHalfOpen: link !== undefined,
    })
    let connected = false
    tunnel.upstream = upstream
    upstream.once('connect', () => {
      connected = true
      onResult?.('passed')
      tunnel.client.write(ESTABLISHED)
      if (tunnel.head.length) upstream.write(tunnel.head)
      if (link) {
        // A throttled host can close while its last bytes are still crossing, so the
        // tunnel closes once the client has them.
        pipeline(upstream, throttled(link.down), tunnel.client, () =>
          this.close(tunnel),
        )
        pipeline(tunnel.client, throttled(link.up), upstream, (error) => {
          if (error) this.close(tunnel)
        })
      } else {
        upstream.pipe(tunnel.client)
        tunnel.client.pipe(upstream)
      }
    })
    upstream.once('error', () => {
      if (!connected) {
        onResult?.('upstream-error')
        tunnel.client.end(REFUSED)
      }
      this.close(tunnel)
    })
    upstream.once('close', () => {
      if (!link) this.close(tunnel)
    })
  }

  /** Fails the tunnel the way `rule` says. */
  fault(tunnel: Tunnel, rule: ArmedRule): void {
    const { client, head } = tunnel
    switch (rule.fault) {
      case 'refuse':
        refuse(client)
        return
      case 'reset':
        client.write(ESTABLISHED)
        // Reset once the client starts its handshake.
        if (head.length) (client as Socket).resetAndDestroy()
        else client.once('data', () => (client as Socket).resetAndDestroy())
        return
      case 'stall':
        return
      case 'delay':
        tunnel.timer = setTimeout(() => this.passThrough(tunnel), rule.delayMs)
        return
      case 'throttle':
        this.passThrough(tunnel, undefined, rule.link)
    }
  }

  /** Closes the tunnels to hosts matching `host` (all when left out) opened before `openedBefore`. */
  dropOpen(host?: string, openedBefore = Infinity): number {
    let dropped = 0
    for (const tunnel of [...this.#open]) {
      if (host !== undefined && !hostMatches(host.toLowerCase(), tunnel.host))
        continue
      if (tunnel.openedAt >= openedBefore) continue
      this.close(tunnel)
      dropped += 1
    }
    return dropped
  }
}
