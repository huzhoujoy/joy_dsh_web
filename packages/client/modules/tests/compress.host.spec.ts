/** Compressed twins for immutable `/plugins` bodies: negotiation, threshold, and cache identity. */

import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { acceptsEncoding, COMPRESS_MIN_BYTES, EncodingTwins, isCompressibleMediaType, negotiateEncoding } from '../src/compress.ts'

describe('isCompressibleMediaType', () => {
  it('accepts script, JSON, and SVG bodies with or without parameters', () => {
    expect(isCompressibleMediaType('text/javascript; charset=utf-8')).toBe(true)
    expect(isCompressibleMediaType('application/javascript')).toBe(true)
    expect(isCompressibleMediaType('application/json')).toBe(true)
    expect(isCompressibleMediaType('image/svg+xml')).toBe(true)
  })

  it('rejects bodies that are already compressed or not text', () => {
    expect(isCompressibleMediaType('image/png')).toBe(false)
    expect(isCompressibleMediaType('application/octet-stream')).toBe(false)
    expect(isCompressibleMediaType(undefined)).toBe(false)
    expect(isCompressibleMediaType(null)).toBe(false)
  })
})

describe('acceptsEncoding', () => {
  it('admits a plain or weighted offer', () => {
    expect(acceptsEncoding('gzip', 'gzip')).toBe(true)
    expect(acceptsEncoding('deflate, gzip;q=0.8', 'gzip')).toBe(true)
    expect(acceptsEncoding('br', 'br')).toBe(true)
    expect(acceptsEncoding('*', 'br')).toBe(true)
    expect(acceptsEncoding('GZIP ', 'gzip')).toBe(true)
  })

  it('refuses a coding the header forbids or never names', () => {
    expect(acceptsEncoding('gzip;q=0', 'gzip')).toBe(false)
    expect(acceptsEncoding('br;q=0, gzip', 'br')).toBe(false)
    expect(acceptsEncoding('*;q=0', 'gzip')).toBe(false)
    expect(acceptsEncoding('deflate', 'br')).toBe(false)
    expect(acceptsEncoding('gzip', 'br')).toBe(false)
    expect(acceptsEncoding(undefined, 'gzip')).toBe(false)
    expect(acceptsEncoding(null, 'gzip')).toBe(false)
  })
})

describe('negotiateEncoding', () => {
  it('prefers brotli, falls back to gzip, and refuses both', () => {
    expect(negotiateEncoding('gzip, deflate, br')).toBe('br')
    expect(negotiateEncoding('gzip, deflate')).toBe('gzip')
    expect(negotiateEncoding('br;q=0, gzip')).toBe('gzip')
    expect(negotiateEncoding('identity')).toBeNull()
    expect(negotiateEncoding(undefined)).toBeNull()
  })
})

describe('EncodingTwins', () => {
  it('compresses once per key and coding, and returns decodable bytes', async () => {
    const twins = new EncodingTwins()
    const body = Buffer.from('console.log("one")\n'.repeat(200))
    const first = twins.get('/plugins/??a.js&rev=1', body, 'br')
    const second = twins.get('/plugins/??a.js&rev=1', body, 'br')
    expect(second).toBe(first)
    expect(brotliDecompressSync(await first).equals(body)).toBe(true)
  })

  it('keeps the two codings of one revision apart', async () => {
    const twins = new EncodingTwins()
    const body = Buffer.from('console.log("two")\n'.repeat(200))
    const br = twins.get('/plugins/??b.js&rev=1', body, 'br')
    const gz = twins.get('/plugins/??b.js&rev=1', body, 'gzip')
    expect(br).not.toBe(gz)
    expect(brotliDecompressSync(await br).equals(body)).toBe(true)
    expect(gunzipSync(await gz).equals(body)).toBe(true)
  })

  it('produces a brotli twin smaller than the gzip twin for script bodies', async () => {
    const twins = new EncodingTwins()
    const body = Buffer.from('export const value = "deepseek-harness";\n'.repeat(400))
    const br = await twins.get('/plugins/??c.js&rev=1', body, 'br')
    const gz = await twins.get('/plugins/??c.js&rev=1', body, 'gzip')
    expect(br.byteLength).toBeLessThan(gz.byteLength)
  })

  it('supports the compression threshold the route applies', () => {
    expect(COMPRESS_MIN_BYTES).toBe(1024)
  })

  it('keeps distinct revisions apart and bounds the cache', async () => {
    const twins = new EncodingTwins()
    const body = Buffer.from('x'.repeat(2048))
    const one = twins.get('/plugins/??a.js&rev=1', body, 'gzip')
    const two = twins.get('/plugins/??a.js&rev=2', Buffer.from('y'.repeat(2048)), 'gzip')
    expect(one).not.toBe(two)
    for (let index = 0; index < 40; index++) await twins.get(`/plugins/??a.js&rev=${String(index)}`, body, 'gzip')
    // Oldest keys are evicted, so a fresh promise replaces the first one.
    expect(twins.get('/plugins/??a.js&rev=1', body, 'gzip')).not.toBe(one)
  })
})
