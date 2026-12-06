import { describe, expect, it, vi } from 'vitest'
import Addon from '../../src/client/zmodem/addon.js'
import { Encoding, Frame, Header, Receiver, Sender, createZrinit } from '../../src/lib/index.js'

function terminalAddon (): { addon: Addon, output: Uint8Array[], written: number[] } {
  const addon = new Addon()
  const output: Uint8Array[] = []
  const written: number[] = []
  addon.socket = { send: (bytes: Uint8Array) => output.push(bytes) } as unknown as WebSocket
  addon.term = {
    write: (bytes: Uint8Array) => written.push(...bytes),
    writeln: vi.fn()
  } as unknown as Addon['term']
  return { addon, output, written }
}

describe('terminal transfers', () => {
  it('recognizes a byte-fragmented ZRINIT and ends a cancelled file selection', () => {
    const { addon, output, written } = terminalAddon()
    const detect = vi.fn()
    addon.onDetect = detect
    const prefix = new TextEncoder().encode('prompt **x ')
    for (const byte of [...prefix, ...createZrinit().encode()]) {
      addon.consume(Uint8Array.of(byte).buffer)
    }
    expect(detect.mock.calls).toEqual([['send']])
    expect(written).toEqual([...prefix])
    addon.cancelFileSelection()
    expect(output.shift()).toEqual(new Uint8Array(8).fill(0x18))
    const prompt = new TextEncoder().encode('shell$ ')
    addon.consume(prompt)
    expect(written.slice(-prompt.length)).toEqual([...prompt])
    expect(addon.sender).toBeNull()
  })

  it('keeps an offer cancellable when a selected file exceeds the protocol limit', async () => {
    const { addon, output } = terminalAddon()
    addon.onOfferEnded = vi.fn()
    addon.error = vi.fn()
    addon.consume(createZrinit().encode())
    const file = { name: 'large', size: 2 ** 32, lastModified: 0 }
    await addon.sendFile(file as File)
    expect(addon.error).toHaveBeenCalledOnce()
    expect(addon.sender).toBeNull()
    expect(addon.sendingFile).toBeNull()
    expect(addon.onOfferEnded).not.toHaveBeenCalled()
    addon.cancelFileSelection()
    expect(addon.onOfferEnded).toHaveBeenCalledOnce()
    expect(output).toEqual([new Uint8Array(8).fill(0x18)])
  })

  it('cancels the peer and releases the selected file after a local read failure', async () => {
    const { addon, output } = terminalAddon()
    addon.error = vi.fn()
    const file = {
      name: 'missing',
      size: 3,
      lastModified: 0,
      slice: () => ({ arrayBuffer: async () => { throw new Error('file removed') } })
    }
    addon.consume(createZrinit().encode())
    await addon.sendFile(file as unknown as File)
    addon.consume(new Header(Encoding.ZHEX, Frame.ZRPOS).encode())
    await Promise.resolve()
    expect(addon.error).toHaveBeenCalledOnce()
    expect(addon.sender).toBeNull()
    expect(addon.sendingFile).toBeNull()
    expect(output.pop()).toEqual(new Uint8Array(8).fill(0x18))
  })

  it.each([
    ['OOready$ ', 'ready$ '],
    ['Open$ ', 'Open$ '],
    ['ready$ ', 'ready$ ']
  ])('preserves terminal output after a fragmented ZFIN and %s', (tail, prompt) => {
    const { addon, written } = terminalAddon()
    const finish = new Header(Encoding.ZHEX, Frame.ZFIN).encode()
    finish[finish.length - 1] = 0x8a // Native sz sends a parity-marked LF.
    addon.consume(new Header(Encoding.ZHEX, Frame.ZRQINIT).encode())
    for (const byte of [...finish, ...new TextEncoder().encode(tail)]) addon.consume(Uint8Array.of(byte))
    expect(addon.receiver).toBeNull()
    expect(written).toEqual([...new TextEncoder().encode(prompt)])
    addon.dispose()
  })

  it('withdraws an interrupted or expired offer and preserves subsequent shell output', () => {
    const { addon, output, written } = terminalAddon()
    addon.onDetect = vi.fn()
    addon.onOfferEnded = vi.fn()
    for (const prompt of ['shell$ ', '\x18'.repeat(8) + 'shell$ ']) {
      const init = createZrinit().encode()
      const shell = new TextEncoder().encode(prompt)
      addon.consume(init)
      addon.consume(Uint8Array.of(...init, ...shell))
      expect(written.slice(-shell.length)).toEqual([...shell])
      addon.cancelFileSelection()
    }
    expect(addon.onDetect).toHaveBeenCalledTimes(2)
    expect(addon.onOfferEnded).toHaveBeenCalledTimes(2)
    expect(output).toEqual([])
  })

  it('displays a trailing star once and still recognizes a delayed handshake', () => {
    vi.useFakeTimers()
    const { addon, written } = terminalAddon()
    try {
      addon.onDetect = vi.fn()
      const init = createZrinit().encode()
      addon.consume(init.subarray(0, 1))
      vi.advanceTimersByTime(500)
      expect(written).toEqual([42])
      addon.consume(init.subarray(1))
      expect(addon.onDetect).toHaveBeenCalledOnce()
      expect(written).toEqual([42])
    } finally {
      addon.dispose()
      vi.useRealTimers()
    }
  })

  it('passes a damaged handshake through to the terminal and recognizes the next valid header', () => {
    const { addon, written } = terminalAddon()
    const detect = vi.fn()
    addon.onDetect = detect
    const invalid = createZrinit().encode()
    invalid[10] ^= 1
    for (const byte of invalid) addon.consume(Uint8Array.of(byte))
    expect(detect).not.toHaveBeenCalled()
    expect(written).toEqual([...invalid])
    addon.consume(createZrinit().encode())
    expect(detect.mock.calls).toEqual([['send']])
  })

  it('flushes the ACK generated by draining the last byte of a WebSocket message', () => {
    const { addon, output } = terminalAddon()
    const sender = new Sender()
    sender.startFile('binary', 3)
    for (const byte of sender.drainOutgoing()) addon.consume(Uint8Array.of(byte).buffer)
    expect(addon.receiver).toBeInstanceOf(Receiver)
    // The receiver may also issue its initial ZRINIT before finishing the header.
    for (const reply of output.splice(0)) sender.feedIncoming(reply)
    addon.handleReceiver(sender.drainOutgoing())
    sender.feedIncoming(output.shift() as Uint8Array)
    const body = Uint8Array.of(0, 0x18, 255)
    sender.feedFile(body)
    addon.handleReceiver(sender.drainOutgoing())
    expect(addon.currentFile?.data).toEqual([body])
    expect(output.shift()).toEqual(new Header(Encoding.ZHEX, Frame.ZACK).withCount(3).encode())
  })
})
