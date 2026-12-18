/**
 * Bounded in-process cache for served dist files. The packed client bundles are
 * read and hashed on every request otherwise, which a tunneled remote page pays
 * on each load.
 * @module
 */

import { basename } from 'node:path'

/**
 * A file name carrying a build hash such as `index-DhwETCdw.js`: a rebuild
 * changes the name, so one name always denotes the same bytes.
 */
const HASHED_ASSET_NAME = /-[\w.-]{8,}\.(?:js|css|map|woff2?|ttf|otf|png|svg|webp)$/

/** One retained file and the identity it was read at. */
export interface CachedAsset {
  readonly bytes: Buffer
  readonly etag: string
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

/** The file identity a retained entry was read at. */
export interface AssetIdentity {
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

/**
 * `cache-control` for one served file: a build-hashed name is immutable across
 * reloads, anything else (the manifest, an unhashed entry) revalidates.
 * @param path - absolute file path.
 * @returns the header value.
 */
export function cacheControlFor(path: string): string {
  return HASHED_ASSET_NAME.test(basename(path))
    ? 'public, max-age=31536000, immutable'
    : 'no-cache'
}

/** Least-recently-used dist file cache with a byte budget. */
export class AssetCache {
  /** Retained files by absolute path, least recently used first. */
  private readonly entries = new Map<string, CachedAsset>()
  private bytes = 0

  /**
   * @param maxBytes - total bytes the cache may retain.
   */
  constructor(private readonly maxBytes: number) {}

  /**
   * Look one file up by the identity the caller just observed.
   * @param path - absolute file path.
   * @param identity - size and timestamps from `stat`; a rewrite moves at least one of them.
   * @returns the retained bytes and ETag, or `undefined` when nothing valid is retained.
   */
  get(path: string, identity: AssetIdentity): CachedAsset | undefined {
    const entry = this.entries.get(path)
    if (entry === undefined || entry.size !== identity.size
      || entry.mtimeMs !== identity.mtimeMs || entry.ctimeMs !== identity.ctimeMs) return undefined
    // Re-insert so iteration order keeps the least recently used entry first.
    this.entries.delete(path)
    this.entries.set(path, entry)
    return entry
  }

  /**
   * Retain one file, evicting least recently used entries past the budget. A file
   * larger than the whole budget is not retained at all.
   * @param path - absolute file path.
   * @param entry - bytes, ETag, and the identity they were read at.
   */
  retain(path: string, entry: CachedAsset): void {
    this.delete(path)
    if (entry.bytes.byteLength > this.maxBytes) return
    this.entries.set(path, entry)
    this.bytes += entry.bytes.byteLength
    for (const [key, value] of this.entries) {
      if (this.bytes <= this.maxBytes) break
      this.entries.delete(key)
      this.bytes -= value.bytes.byteLength
    }
  }

  private delete(path: string): void {
    const previous = this.entries.get(path)
    if (previous === undefined) return
    this.entries.delete(path)
    this.bytes -= previous.bytes.byteLength
  }
}
