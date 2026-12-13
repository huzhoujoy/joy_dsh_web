// @vitest-environment jsdom
// writeClipboard fallback selection — the mobile WebKit (iOS Safari) copy path
// over LAN HTTP, where navigator.clipboard is absent and execCommand('copy')
// is the only route. Real iOS Safari ignores textarea.select() alone, so the
// fallback must focus, select, and set an explicit selection range.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeClipboard } from '../src/client/clipboard.ts'

const PRIOR_CLIPBOARD = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

afterEach(() => {
  if (PRIOR_CLIPBOARD === undefined) Reflect.deleteProperty(navigator, 'clipboard')
  else Object.defineProperty(navigator, 'clipboard', PRIOR_CLIPBOARD)
  Reflect.deleteProperty(document, 'execCommand')
  vi.restoreAllMocks()
})

/** Install an execCommand spy that captures the textarea the copy ran on. */
function installExec(result = true): { exec: ReturnType<typeof vi.fn>; captured: () => HTMLTextAreaElement | null } {
  let captured: HTMLTextAreaElement | null = null
  const exec = vi.fn(() => {
    captured = document.querySelector('textarea')
    return result
  })
  Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })
  return { exec, captured: () => captured }
}

describe('writeClipboard', () => {
  it('writes through the async API when the host provides it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const { exec } = installExec()
    await expect(writeClipboard('async body')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith('async body')
    expect(exec).not.toHaveBeenCalled()
  })

  it('selects the fallback textarea with an explicit range for iOS Safari', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    const { exec } = installExec()
    const focus = vi.spyOn(HTMLTextAreaElement.prototype, 'focus')
    const select = vi.spyOn(HTMLTextAreaElement.prototype, 'select')
    const setSelectionRange = vi.spyOn(HTMLTextAreaElement.prototype, 'setSelectionRange')
    await expect(writeClipboard('iOS body')).resolves.toBe(true)
    expect(exec).toHaveBeenCalledWith('copy')
    // select() alone is ignored by real iOS Safari; the explicit range is what
    // survives to the copy, and focus keeps the page from scrolling.
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(select).toHaveBeenCalled()
    expect(setSelectionRange).toHaveBeenCalledWith(0, 'iOS body'.length)
  })

  it('keeps the fallback textarea readonly, off-screen, and 16px', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    const { captured } = installExec()
    await writeClipboard('styled body')
    const el = captured()
    expect(el).toBeTruthy()
    expect(el?.getAttribute('readonly')).toBe('')
    expect(el?.style.position).toBe('fixed')
    expect(el?.style.left).toBe('-9999px')
    // iOS Safari zooms focused controls rendering below 16px.
    expect(el?.style.fontSize).toBe('16px')
  })

  it('falls back when the async API refuses and reports host acceptance', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) },
    })
    installExec()
    await expect(writeClipboard('refused body')).resolves.toBe(true)

    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })
    await expect(writeClipboard('rejected body')).resolves.toBe(false)
  })
})
