import { describe, expect, it } from 'vitest'
import { AssetCache, cacheControlFor, type CachedAsset } from '../src/asset-cache.ts'

/** One retained entry whose identity the test controls. */
function entry(body: string, identity: Partial<Omit<CachedAsset, 'bytes' | 'etag'>> = {}): CachedAsset {
  return {
    bytes: Buffer.from(body),
    etag: `W/"${String(body.length)}"`,
    size: body.length,
    mtimeMs: 1,
    ctimeMs: 2,
    ...identity,
  }
}

describe('served-file cache policy', () => {
  it('treats build-hashed names as immutable and everything else as revalidating', () => {
    expect(cacheControlFor('/srv/dist/assets/index-DhwETCdw.js')).toBe('public, max-age=31536000, immutable')
    expect(cacheControlFor('/srv/dist/assets/vendor-B_Ft6Qw2.css')).toBe('public, max-age=31536000, immutable')
    expect(cacheControlFor('/srv/dist/assets/index-DhwETCdw.js.map')).toBe('public, max-age=31536000, immutable')
    expect(cacheControlFor('/srv/dist/assets/font-Bq_9dK1L.woff2')).toBe('public, max-age=31536000, immutable')
    // Unhashed entries change in place, so a stale copy must not survive a reload.
    expect(cacheControlFor('/srv/dist/app.js')).toBe('no-cache')
    expect(cacheControlFor('/srv/dist/icon-192.png')).toBe('no-cache')
    expect(cacheControlFor('/srv/dist/manifest.webmanifest')).toBe('no-cache')
  })
})

describe('dist file cache', () => {
  it('answers only for the identity it read, and a rewrite moves at least one field', () => {
    const cache = new AssetCache(1024)
    const retained = entry('BLOB')
    cache.retain('/srv/dist/app.js', retained)
    expect(cache.get('/srv/dist/app.js', { size: 4, mtimeMs: 1, ctimeMs: 2 })).toBe(retained)
    expect(cache.get('/srv/dist/app.js', { size: 5, mtimeMs: 1, ctimeMs: 2 })).toBeUndefined()
    expect(cache.get('/srv/dist/app.js', { size: 4, mtimeMs: 9, ctimeMs: 2 })).toBeUndefined()
    expect(cache.get('/srv/dist/app.js', { size: 4, mtimeMs: 1, ctimeMs: 9 })).toBeUndefined()
    expect(cache.get('/srv/dist/other.js', { size: 4, mtimeMs: 1, ctimeMs: 2 })).toBeUndefined()
  })

  it('evicts the least recently used entry past the byte budget', () => {
    const cache = new AssetCache(12)
    cache.retain('/a.js', entry('aaaaaa'))
    cache.retain('/b.js', entry('bbbbbb'))
    // Both fit; reading /a.js makes /b.js the least recently used.
    expect(cache.get('/a.js', { size: 6, mtimeMs: 1, ctimeMs: 2 })).toBeDefined()
    cache.retain('/c.js', entry('cccccc'))
    expect(cache.get('/a.js', { size: 6, mtimeMs: 1, ctimeMs: 2 })).toBeDefined()
    expect(cache.get('/b.js', { size: 6, mtimeMs: 1, ctimeMs: 2 })).toBeUndefined()
    expect(cache.get('/c.js', { size: 6, mtimeMs: 1, ctimeMs: 2 })).toBeDefined()
  })

  it('does not retain a file larger than the whole budget', () => {
    const cache = new AssetCache(4)
    cache.retain('/big.js', entry('aaaaaa'))
    expect(cache.get('/big.js', { size: 6, mtimeMs: 1, ctimeMs: 2 })).toBeUndefined()
  })

  it('replaces a retained file without charging the budget twice', () => {
    const cache = new AssetCache(12)
    cache.retain('/a.js', entry('aaaaaa'))
    const rebuilt = entry('aaaa')
    cache.retain('/a.js', rebuilt)
    expect(cache.get('/a.js', { size: 4, mtimeMs: 1, ctimeMs: 2 })).toBe(rebuilt)
    // The replaced 6 bytes are gone, so an unrelated 6-byte file still fits.
    cache.retain('/b.js', entry('bbbbbb'))
    expect(cache.get('/b.js', { size: 6, mtimeMs: 1, ctimeMs: 2 })).toBeDefined()
  })
})
