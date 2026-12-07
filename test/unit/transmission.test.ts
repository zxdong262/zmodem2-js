/**
 * Tests for Sender and Receiver state machines.
 */

import { describe, it, expect } from 'vitest'
import { Sender, Receiver } from '../../src/lib/transmission.js'
import { Crc16 } from '../../src/lib/crc.js'
import { Frame, Encoding, Header, createZrinit, writeSliceEscaped } from '../../src/lib/header.js'

describe('Sender', () => {
  it('should create sender with ZRQINIT queued', () => {
    const sender = new Sender()
    const outgoing = sender.drainOutgoing()
    expect(outgoing.length).toBeGreaterThan(0)

    // Should start with ZPAD ZPAD ZDLE ZHEX
    expect(outgoing[0]).toBe(0x2a) // ZPAD
    expect(outgoing[1]).toBe(0x2a) // ZPAD
    expect(outgoing[2]).toBe(0x18) // ZDLE
    expect(outgoing[3]).toBe(0x42) // ZHEX
  })

  it('drains only the remaining bytes after a partial advance', () => {
    const sender = new Sender()
    const initial = new Sender().drainOutgoing()
    sender.advanceOutgoing(4)
    expect(sender.drainOutgoing()).toEqual(initial.subarray(4))
    expect(sender.drainOutgoing()).toHaveLength(0)
  })

  it('should handle ZRINIT from receiver', () => {
    const sender = new Sender()

    // Clear initial ZRQINIT
    sender.drainOutgoing()

    // Simulate receiving ZRINIT
    const zrinit = createZrinit(1024, 0x21).encode()
    sender.feedIncoming(zrinit)

    // No event should be pending yet
    expect(sender.pollEvent()).toBeNull()
  })

  it('should start file transfer after ZRINIT', () => {
    const sender = new Sender()

    // Clear initial ZRQINIT
    sender.drainOutgoing()

    // Simulate receiving ZRINIT
    const zrinit = createZrinit(1024, 0x21).encode()
    sender.feedIncoming(zrinit)

    // Start file transfer
    sender.startFile('test.txt', 100)

    // Should have ZFILE header queued
    const outgoing = sender.drainOutgoing()
    expect(outgoing.length).toBeGreaterThan(0)
  })

  it('should request file data after ZRPOS', () => {
    const sender = new Sender()

    // Clear initial ZRQINIT
    sender.drainOutgoing()

    // Simulate receiving ZRINIT
    const zrinit = createZrinit(1024, 0x21).encode()
    sender.feedIncoming(zrinit)

    // Start file transfer
    sender.startFile('test.txt', 100)
    sender.drainOutgoing()

    // Simulate receiving ZRPOS(0)
    const zrpos = new Header(Encoding.ZHEX, Frame.ZRPOS).withCount(0).encode()
    sender.feedIncoming(zrpos)

    // Should have a file request
    const request = sender.pollFile()
    expect(request).not.toBeNull()
    expect(request?.offset).toBe(0)
    expect(request?.len).toBeGreaterThan(0)
  })

  it.each([
    [128, 128, 1],
    [17000, 8192, 2],
    [0, 8192, 200]
  ])('honors receive buffer %i across ACK boundaries', (size, packet, count) => {
    const sender = new Sender(false)
    sender.feedIncoming(createZrinit(size).encode())
    sender.startFile('large.bin', 4000000)
    sender.drainOutgoing()
    sender.feedIncoming(new Header(Encoding.ZHEX, Frame.ZRPOS).withCount(0).encode())
    for (let i = 0; i < count; i++) {
      expect(sender.pollFile()).toEqual({ offset: i * packet, len: packet })
      sender.feedFile(new Uint8Array(packet))
      sender.drainOutgoing()
    }
    expect(sender.pollFile()).toBeNull()
    const offset = count * packet
    sender.feedIncoming(new Header(Encoding.ZHEX, Frame.ZACK).withCount(offset).encode())
    expect(sender.pollFile()).toEqual({ offset, len: packet })
  })

  it('should send file data', () => {
    const sender = new Sender()

    // Clear initial ZRQINIT
    sender.drainOutgoing()

    // Simulate receiving ZRINIT
    const zrinit = createZrinit(1024, 0x21).encode()
    sender.feedIncoming(zrinit)

    // Start file transfer
    sender.startFile('test.txt', 100)
    sender.drainOutgoing()

    // Simulate receiving ZRPOS(0)
    const zrpos = new Header(Encoding.ZHEX, Frame.ZRPOS).withCount(0).encode()
    sender.feedIncoming(zrpos)

    // Get file request
    const request = sender.pollFile()
    expect(request).not.toBeNull()

    // Feed file data
    if (request != null) {
      const data = new Uint8Array(request.len).fill(0x41) // Fill with 'A'
      sender.feedFile(data)
    }

    // Should have outgoing data
    const outgoing = sender.drainOutgoing()
    expect(outgoing.length).toBeGreaterThan(0)
  })

  it('should handle finish session', () => {
    const sender = new Sender()

    // Clear initial ZRQINIT
    sender.drainOutgoing()

    // Simulate receiving ZRINIT
    const zrinit = createZrinit(1024, 0x21).encode()
    sender.feedIncoming(zrinit)

    // Request finish
    sender.finishSession()

    // Should have ZFIN queued
    const outgoing = sender.drainOutgoing()
    expect(outgoing.length).toBeGreaterThan(0)
  })
})

describe('Receiver', () => {
  it('accepts ZEOF(0) exactly once for an offered empty file', () => {
    const sender = new Sender()
    const receiver = new Receiver()
    sender.drainOutgoing()
    sender.feedIncoming(receiver.drainOutgoing())
    sender.startFile('empty', 0)
    receiver.feedIncoming(sender.drainOutgoing())
    expect(receiver.pollEvent()).toBe('FileStart')
    receiver.drainOutgoing()
    const eof = new Header(Encoding.ZHEX, Frame.ZEOF)
    receiver.feedIncoming(eof.withCount(1).encode())
    expect(receiver.drainOutgoing()).toEqual(new Header(Encoding.ZHEX, Frame.ZRPOS).encode())
    expect(receiver.pollEvent()).toBeNull()
    receiver.feedIncoming(eof.withCount(0).encode())
    expect(receiver.pollEvent()).toBe('FileComplete')
    receiver.drainOutgoing()
    receiver.feedIncoming(eof.withCount(0).encode())
    expect(receiver.pollEvent()).toBeNull()
  })

  it('advertises continuous streaming in the initial ZRINIT', () => {
    const receiver = new Receiver()
    expect(receiver.drainOutgoing()).toEqual(createZrinit(0).encode())
  })

  it('requests an 8 KiB receive window on each handshake when streaming is disabled', () => {
    const receiver = new Receiver({ streaming: false })
    const bounded = createZrinit(8192).encode()
    expect(receiver.drainOutgoing()).toEqual(bounded)
    receiver.feedIncoming(new Header(Encoding.ZHEX, Frame.ZRQINIT).encode())
    expect(receiver.drainOutgoing()).toEqual(bounded)
  })

  it('drains only the remaining bytes after a partial advance', () => {
    const receiver = new Receiver()
    const initial = new Receiver().drainOutgoing()
    receiver.advanceOutgoing(4)
    expect(receiver.drainOutgoing()).toEqual(initial.subarray(4))
    expect(receiver.drainOutgoing()).toHaveLength(0)
  })

  it('should respond to ZRQINIT with ZRINIT', () => {
    const receiver = new Receiver()

    // Clear initial ZRINIT
    receiver.drainOutgoing()

    // Simulate receiving ZRQINIT
    const zrqinit = new Header(Encoding.ZHEX, Frame.ZRQINIT).encode()
    receiver.feedIncoming(zrqinit)

    // Should have ZRINIT queued
    const outgoing = receiver.drainOutgoing()
    expect(outgoing.length).toBeGreaterThan(0)
  })

  it.each(['-3', '1x', '4294967296'])('rejects malformed incoming file size %s', size => {
    const receiver = new Receiver()
    receiver.drainOutgoing()
    const metadata = new TextEncoder().encode(`file\0${size}\0`)
    const crc = new Crc16()
    crc.update(metadata)
    crc.updateByte(0x6b)
    const checksum = writeSliceEscaped(Uint8Array.of(crc.finalize() >>> 8, crc.finalize()))
    const wire = Uint8Array.of(...new Header(Encoding.ZBIN, Frame.ZFILE).encode(), ...metadata, 0x18, 0x6b, ...checksum)
    expect(() => receiver.feedIncoming(wire)).toThrow('Malformed file size')
    expect(receiver.pollEvent()).toBeNull()
  })
})

describe('Sender-Receiver Integration', () => {
  it('should complete handshake', () => {
    const sender = new Sender()
    const receiver = new Receiver()

    // Sender sends ZRQINIT
    let senderOut = sender.drainOutgoing()
    expect(senderOut.length).toBeGreaterThan(0)
    receiver.feedIncoming(senderOut)

    // Receiver responds with ZRINIT
    const receiverOut = receiver.drainOutgoing()
    expect(receiverOut.length).toBeGreaterThan(0)
    sender.feedIncoming(receiverOut)

    // Verify sender is ready for file
    sender.startFile('test.txt', 10)
    senderOut = sender.drainOutgoing()
    expect(senderOut.length).toBeGreaterThan(0)
  })

  it('should round-trip Chinese filename through Sender and Receiver', () => {
    const sender = new Sender()
    const receiver = new Receiver()

    // Exchange ZRQINIT / ZRINIT
    let senderOut = sender.drainOutgoing()
    receiver.feedIncoming(senderOut)

    const receiverOut = receiver.drainOutgoing()
    sender.feedIncoming(receiverOut)

    // Sender starts a file with Chinese filename
    const fileName = '中文文件名.txt'
    const fileSize = 12345
    sender.startFile(fileName, fileSize)
    senderOut = sender.drainOutgoing()
    expect(senderOut.length).toBeGreaterThan(0)

    // Feed sender output into receiver
    receiver.feedIncoming(senderOut)

    // Receiver should have parsed the file metadata
    expect(receiver.getFileName()).toBe(fileName)
    expect(receiver.getFileSize()).toBe(fileSize)

    // Receiver should emit FileStart event
    expect(receiver.pollEvent()).toBe('FileStart')
  })

  it('should round-trip file modification time through Sender and Receiver', () => {
    const sender = new Sender()
    const receiver = new Receiver()

    // Exchange ZRQINIT / ZRINIT
    let senderOut = sender.drainOutgoing()
    receiver.feedIncoming(senderOut)

    const receiverOut = receiver.drainOutgoing()
    sender.feedIncoming(receiverOut)

    // Sender starts a file with mtime (milliseconds, as Date.getTime())
    const fileName = 'test.txt'
    const fileSize = 100
    const mtime = 1700000000000 // 2023-11-14T22:13:20.000Z
    sender.startFile(fileName, fileSize, mtime)
    senderOut = sender.drainOutgoing()
    expect(senderOut.length).toBeGreaterThan(0)

    // Feed sender output into receiver
    receiver.feedIncoming(senderOut)

    // Receiver should have parsed the file metadata
    expect(receiver.getFileName()).toBe(fileName)
    expect(receiver.getFileSize()).toBe(fileSize)

    // Mtime should round-trip (note: ZMODEM stores seconds, so ms precision is lost)
    const expectedMtimeSec = Math.floor(mtime / 1000)
    expect(receiver.getFileMtime()).toBe(expectedMtimeSec * 1000)

    // Receiver should emit FileStart event
    expect(receiver.pollEvent()).toBe('FileStart')
  })

  it('should round-trip Chinese filename with mtime together', () => {
    const sender = new Sender()
    const receiver = new Receiver()

    // Exchange ZRQINIT / ZRINIT
    let senderOut = sender.drainOutgoing()
    receiver.feedIncoming(senderOut)

    const receiverOut = receiver.drainOutgoing()
    sender.feedIncoming(receiverOut)

    // Sender starts a file with Chinese name and mtime
    const fileName = '测试/数据报告.pdf'
    const fileSize = 99999
    const mtime = 1609459200000 // 2021-01-01T00:00:00.000Z
    sender.startFile(fileName, fileSize, mtime)
    senderOut = sender.drainOutgoing()
    expect(senderOut.length).toBeGreaterThan(0)

    // Feed sender output into receiver
    receiver.feedIncoming(senderOut)

    // Verify all metadata round-trips correctly
    expect(receiver.getFileName()).toBe(fileName)
    expect(receiver.getFileSize()).toBe(fileSize)
    const expectedMtimeSec = Math.floor(mtime / 1000)
    expect(receiver.getFileMtime()).toBe(expectedMtimeSec * 1000)

    expect(receiver.pollEvent()).toBe('FileStart')
  })
})

describe('stream boundaries and integrity', () => {
  it.each([Encoding.ZBIN, Encoding.ZHEX, Encoding.ZBIN32])('counts every byte in fragmented headers (encoding %i)', encoding => {
    const sender = new Sender(false)
    sender.startFile('a', 3)
    const header = new Header(encoding, Frame.ZRINIT, Uint8Array.of(0x18, 0, 0, 0x21)).encode()
    for (const byte of header) {
      expect(sender.feedIncoming(Uint8Array.of(byte))).toBe(1)
      sender.drainOutgoing()
    }
    sender.feedIncoming(new Header(Encoding.ZHEX, Frame.ZRPOS).encode())
    expect(sender.pollFile()).toEqual({ offset: 0, len: 3 })
  })

  it.each([0, 0x20])('rejects corrupt file data before exposing it (capabilities %i)', flags => {
    const sender = new Sender(false)
    const receiver = new Receiver()
    receiver.drainOutgoing()
    sender.feedIncoming(createZrinit(1024, flags).encode())
    sender.startFile('data', 3)
    const offer = sender.drainOutgoing()
    expect(offer[2]).toBe(flags === 0 ? Encoding.ZBIN : Encoding.ZBIN32)
    receiver.feedIncoming(offer)
    expect(receiver.pollEvent()).toBe('FileStart')
    sender.feedIncoming(receiver.drainOutgoing())
    sender.feedFile(Uint8Array.of(65, 66, 67))
    const packet = sender.drainOutgoing()
    packet[packet.lastIndexOf(67)] ^= 1
    expect(() => receiver.feedIncoming(packet)).toThrow(flags === 0 ? 'Unexpected CRC-16' : 'Unexpected CRC-32')
    expect(receiver.drainFile()).toHaveLength(0)
    expect(receiver.pollEvent()).toBeNull()
  })

  it('waits for the exact ACK offset and accepts a retransmit request after ZEOF', () => {
    const sender = new Sender(false)
    sender.feedIncoming(createZrinit().encode())
    sender.startFile('data', 3)
    sender.drainOutgoing()
    const pos = new Header(Encoding.ZHEX, Frame.ZRPOS)
    const ack = new Header(Encoding.ZHEX, Frame.ZACK)
    sender.feedIncoming(pos.encode())
    sender.feedFile(Uint8Array.of(1, 2, 3))
    sender.drainOutgoing()
    sender.feedIncoming(ack.withCount(2).encode())
    expect(sender.pollFile()).toBeNull()
    expect(sender.drainOutgoing()).toHaveLength(0)
    sender.feedIncoming(ack.withCount(3).encode())
    expect(sender.drainOutgoing()).not.toHaveLength(0)
    sender.feedIncoming(pos.withCount(1).encode())
    expect(sender.pollFile()).toEqual({ offset: 1, len: 2 })
  })

  it('rejects invalid offers without poisoning the next file', () => {
    const sender = new Sender(false)
    for (const size of [-1, 1.5, NaN, Infinity, 2 ** 32]) {
      expect(() => sender.startFile('data', size)).toThrow('Malformed file size')
    }
    expect(() => sender.startFile('bad\0name', 1)).toThrow('Malformed filename')
    expect(() => sender.startFile('a'.repeat(8192), 0)).toThrow()
    sender.feedIncoming(createZrinit().encode())
    expect(sender.drainOutgoing()).toHaveLength(0)
    sender.startFile('valid', 1)
    expect(sender.drainOutgoing()).not.toHaveLength(0)
  })

  it('finishes a session before any file is offered, even with a repeated ZRINIT', () => {
    const sender = new Sender(false)
    const receiver = new Receiver()
    sender.finishSession()
    sender.feedIncoming(receiver.drainOutgoing())
    const finish = sender.drainOutgoing()
    sender.feedIncoming(createZrinit().encode())
    expect(sender.pollEvent()).toBeNull()
    expect(sender.drainOutgoing()).toEqual(finish)
    receiver.feedIncoming(finish)
    expect(receiver.pollEvent()).toBe('SessionComplete')
    sender.feedIncoming(receiver.drainOutgoing())
    expect(sender.pollEvent()).toBe('SessionComplete')
    expect(sender.drainOutgoing()).toEqual(Uint8Array.of(79, 79))
  })
})

it('accepts the fragmented hex ZSINIT emitted by Linux sz -e', () => {
  const receiver = new Receiver()
  receiver.drainOutgoing()
  // Captured from lrzsz. The hex header ends in CR, parity-marked LF, XON.
  const init = Buffer.from('2a2a184230323030303030303430306334370d8a111840186bddcd11', 'hex')
  for (const byte of init) expect(receiver.feedIncoming(Uint8Array.of(byte))).toBe(1)
  expect(receiver.drainOutgoing()).toEqual(new Header(Encoding.ZHEX, Frame.ZACK).withCount(1).encode())
})

describe('peer retries and initialization', () => {
  it('acknowledges a repeated file offer without starting it twice', () => {
    const sender = new Sender(false)
    const receiver = new Receiver()
    sender.feedIncoming(receiver.drainOutgoing())
    sender.startFile('data', 3)
    const offer = sender.drainOutgoing()
    receiver.feedIncoming(offer)
    expect(receiver.pollEvent()).toBe('FileStart')
    const reply = receiver.drainOutgoing()
    receiver.feedIncoming(offer)
    expect(receiver.pollEvent()).toBeNull()
    expect(receiver.drainOutgoing()).toEqual(reply)
  })

  it.each([false, true])('reads fragmented ZSINIT with a parity-marked LF (corrupt CRC %s)', corrupt => {
    const receiver = new Receiver()
    receiver.drainOutgoing()
    const header = new Header(Encoding.ZHEX, Frame.ZSINIT, Uint8Array.of(0, 0, 0, 0x40)).encode()
    header[header.length - 2] = 0x8a
    const crc = new Crc16()
    crc.update(Uint8Array.of(0, 0x6b))
    const checksum = crc.finalize() ^ Number(corrupt)
    const wire = Uint8Array.of(...header, 0x18, 0x40, 0x18, 0x6b, ...writeSliceEscaped(Uint8Array.of(checksum >>> 8, checksum)))
    const feed = (): void => {
      for (const byte of wire) expect(receiver.feedIncoming(Uint8Array.of(byte))).toBe(1)
    }
    if (corrupt) {
      expect(feed).toThrow('Unexpected CRC-16')
      expect(receiver.drainOutgoing()).toHaveLength(0)
    } else {
      feed()
      expect(receiver.drainOutgoing()).toEqual(new Header(Encoding.ZHEX, Frame.ZACK).withCount(1).encode())
    }
    expect(receiver.drainFile()).toHaveLength(0)
    expect(receiver.pollEvent()).toBeNull()
  })
})
