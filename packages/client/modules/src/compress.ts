/**
 * Content-coding negotiation for immutable `/plugins` bodies. The Web server writes a
 * Fetch response with its headers flushed before the first chunk, so its response
 * compression middleware cannot add an encoding to this route; a bundle is therefore
 * compressed here, once per revision, and served as a cached twin.
 *
 * Brotli is preferred over gzip because the same JavaScript bundle is ~17% smaller and
 * compresses ~3× faster at quality 5 than gzip at level 9.
 * @module @deepseek-ai/dsh-client-modules/compress
 */

import { brotliCompress, constants, gzip } from 'node:zlib'
import { promisify } from 'node:util'

const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

/** Smallest body worth compressing; below it the encoding costs more than it saves. */
export const COMPRESS_MIN_BYTES = 1024

/** Content codings this server can produce, most preferred first. */
export type ContentCoding = 'br' | 'gzip'

/** Preference order when a client admits several codings. */
const PREFERENCE: readonly ContentCoding[] = ['br', 'gzip']

/**
 * Brotli quality. 5 is within a few percent of 9 for this payload while costing roughly
 * a third of the time, and the result is cached per revision anyway.
 */
const BROTLI_QUALITY = 5

/** Compressed twins kept at once; a revision is immutable, so entries never change. */
const CACHE_LIMIT = 32

/** Media types whose body is text and therefore compresses well. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|ecmascript|xml)|image\/svg\+xml)/i

/**
 * Whether one response media type is worth compressing.
 * @param mediaType - the `content-type` header value, with or without parameters.
 * @returns true for script, style, JSON, and SVG bodies.
 */
export function isCompressibleMediaType(mediaType: string | null | undefined): boolean {
  return typeof mediaType === 'string' && COMPRESSIBLE.test(mediaType.trim())
}

/**
 * Whether one `accept-encoding` header admits a coding. An entry with `q=0` forbids the
 * coding even when it is also listed without a weight; `*` stands for unlisted codings.
 * @param header - the raw `accept-encoding` request header.
 * @param coding - the content coding to test.
 * @returns true when the coding may be sent.
 */
export function acceptsEncoding(header: string | null | undefined, coding: ContentCoding): boolean {
  if (typeof header !== 'string') return false
  let admitted = false
  for (const part of header.split(',')) {
    const [name = '', ...parameters] = part.split(';')
    const token = name.trim().toLowerCase()
    if (token !== coding && token !== '*') continue
    const weight = parameters.map(parameter => parameter.trim()).find(parameter => parameter.startsWith('q='))
    if (weight !== undefined && Number(weight.slice(2)) === 0) return false
    admitted = true
  }
  return admitted
}

/**
 * Pick the best content coding one request admits.
 * @param header - the raw `accept-encoding` request header.
 * @returns the preferred coding, or null when the client accepts neither.
 */
export function negotiateEncoding(header: string | null | undefined): ContentCoding | null {
  return PREFERENCE.find(coding => acceptsEncoding(header, coding)) ?? null
}

/**
 * Compress one body under one coding.
 * @param body - uncompressed bytes.
 * @param coding - target content coding.
 * @returns the compressed bytes.
 */
async function compressWith(body: Buffer, coding: ContentCoding): Promise<Buffer> {
  if (coding === 'br') {
    return await brotliAsync(body, {
      params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
    })
  }
  return await gzipAsync(body)
}

/**
 * Cached compressed twins of immutable bodies. A key names one revision, so its bytes
 * never change and the compressed result stays valid for the process lifetime. Each
 * coding gets its own entry, so one process serves both brotli and gzip clients without
 * recompressing on every switch.
 */
export class EncodingTwins {
  private readonly cache = new Map<string, Promise<Buffer>>()

  /**
   * @param key - immutable identity of the body, normally the route URL with its revision.
   * @param body - the uncompressed bytes to compress once.
   * @param coding - the content coding the requester accepts.
   * @returns the compressed bytes, shared by every caller with the same key and coding.
   */
  get(key: string, body: Buffer, coding: ContentCoding): Promise<Buffer> {
    const slot = `${coding}\u0000${key}`
    const cached = this.cache.get(slot)
    if (cached !== undefined) return cached
    const compressed = compressWith(body, coding)
    this.cache.set(slot, compressed)
    // A failed compression must not poison the key.
    compressed.catch(() => this.cache.delete(slot))
    while (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next()
      if (oldest.done === true) break
      this.cache.delete(oldest.value)
    }
    return compressed
  }
}
