/**
 * ZMODEM transmission state and logic.
 *
 * @module zmodem2-js/transmission
 */

import { ZDLE, ZPAD, SUBPACKET_MAX_SIZE, SUBPACKET_PER_ACK, WIRE_BUF_SIZE } from './constants.js'
import { MalformedPacketError, MalformedFileNameError, MalformedFileSizeError, MalformedHeaderError, OutOfMemoryError, UnexpectedCrc16Error, UnexpectedCrc32Error, UnexpectedEofError, UnsupportedError } from './error.js'
import { Encoding, Frame, Header, ZACK_HEADER, ZFIN_HEADER, ZNAK_HEADER, ZRPOS_HEADER, ZRQINIT_HEADER, decodeHeader, createZrinit, Zrinit } from './header.js'
import { Crc16, Crc32 } from './crc.js'
import { ZDLE_TABLE, ZDLE_CONTROL_TABLE, UNZDLE_TABLE } from './zdle.js'

/**
 * The ZMODEM protocol subpacket type.
 */
export enum SubpacketType {
  /** End of frame, CRC next */
  ZCRCE = 0x68,
  /** Data continues, CRC next */
  ZCRCG = 0x69,
  /** Data continues, CRC next, ZACK expected */
  ZCRCQ = 0x6a,
  /** End of frame, CRC next, ZACK expected */
  ZCRCW = 0x6b
}

/**
 * Creates a SubpacketType from a byte value.
 * @param value - The byte value
 * @returns The SubpacketType
 * @throws MalformedPacketError if the value is not a valid subpacket type
 */
export function subpacketTypeFromByte (value: number): SubpacketType {
  switch (value) {
    case 0x68:
      return SubpacketType.ZCRCE
    case 0x69:
      return SubpacketType.ZCRCG
    case 0x6a:
      return SubpacketType.ZCRCQ
    case 0x6b:
      return SubpacketType.ZCRCW
    default:
      throw new MalformedPacketError(value)
  }
}

/**
 * A request for file data from the sender.
 */
export interface FileRequest {
  /** The offset in the file to read from */
  offset: number
  /** The number of bytes to read */
  len: number
}

/**
 * Events emitted by the Sender.
 */
export enum SenderEvent {
  /** Receiver declined the offered file */
  FileSkipped = 'FileSkipped',
  /** File transfer complete */
  FileComplete = 'FileComplete',
  /** Session complete */
  SessionComplete = 'SessionComplete'
}

/**
 * Events emitted by the Receiver.
 */
export enum ReceiverEvent {
  /** File transfer starting */
  FileStart = 'FileStart',
  /** File transfer complete */
  FileComplete = 'FileComplete',
  /** Session complete */
  SessionComplete = 'SessionComplete'
}

/**
 * Internal state for reading a subpacket byte-by-byte.
 */
enum SubpacketState {
  Idle,
  Reading,
  Writing,
  Crc
}

// A hex header can be followed by CR, LF (sometimes parity-marked), and XON.
const HEX_TRAILER = [0x0D, 0x0A, 0x11]

/**
 * Internal state for ZPAD detection.
 */
enum ZpadState {
  Idle,
  Zpad,
  ZpadZpad
}

/**
 * Internal state for header reading.
 */
enum HeaderReadState {
  SeekingZpad,
  ReadingEncoding,
  ReadingData
}

/**
 * Internal state for the sender.
 */
enum SendState {
  WaitReceiverInit,
  ReadyForFile,
  WaitFilePos,
  NeedFileData,
  WaitFileAck,
  WaitFileDone,
  WaitFinish,
  Done
}

/**
 * Internal state for the receiver.
 */
enum RecvState {
  SessionBegin,
  ReadingSenderInit,
  BetweenFiles,
  FileBegin,
  FileReadingMetadata,
  FileReadingSubpacket,
  FileWaitingSubpacket,
  SessionEnd
}

/**
 * A simple buffer class for managing byte arrays.
 */
class Buffer {
  private readonly data: Uint8Array
  length: number = 0

  constructor (capacity: number) {
    this.data = new Uint8Array(capacity)
  }

  clear (): void {
    this.length = 0
  }

  push (byte: number): void {
    if (this.length >= this.data.length) throw new OutOfMemoryError()
    this.data[this.length++] = byte
  }

  extend (bytes: Uint8Array | number[]): void {
    if (this.length + bytes.length > this.data.length) throw new OutOfMemoryError()
    this.data.set(bytes, this.length)
    this.length += bytes.length
  }

  pushEscaped (byte: number, table: Uint8Array): void {
    const escaped = table[byte]
    if (escaped !== byte) this.push(ZDLE)
    this.push(escaped)
  }

  extendEscaped (bytes: Uint8Array, table: Uint8Array): void {
    if (this.length + 2 * bytes.length > this.data.length) throw new OutOfMemoryError()
    let pos = this.length
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i]
      const escaped = table[byte]
      if (escaped !== byte) this.data[pos++] = ZDLE
      this.data[pos++] = escaped
    }
    this.length = pos
  }

  view (): Uint8Array {
    return this.data.subarray(0, this.length)
  }

  slice (start: number = 0): Uint8Array {
    return this.data.slice(start, this.length)
  }
}

/**
 * ZMODEM sender state machine.
 */
export class Sender {
  private state: SendState = SendState.WaitReceiverInit
  private metadata = new Uint8Array(0)
  private fileSize: number = 0
  private ackOffset: number = 0
  private pendingRequest: FileRequest | null = null
  private frameRemaining: number = 0
  private frameNeedsHeader: boolean = false
  private maxSubpacketSize: number = SUBPACKET_MAX_SIZE
  private maxSubpacketsPerAck: number = SUBPACKET_PER_ACK
  private escapeControls = false
  private encoding: Encoding = Encoding.ZBIN32
  private readonly outgoing: Buffer = new Buffer(WIRE_BUF_SIZE)
  private outgoingOffset: number = 0
  private readonly headerReader: HeaderReader = new HeaderReader()
  private pendingEvent: SenderEvent | null = null
  private finishRequested: boolean = false
  readonly initiator: boolean = true

  /**
   * Creates a new sender instance.
   * @param initiator - If true, sender initiates by sending ZRQINIT. If false, waits for ZRINIT.
   */
  constructor (initiator: boolean = true) {
    this.initiator = initiator
    if (initiator) {
      this.queueZrqinit()
    }
  }

  /**
   * Starts sending a file with the provided metadata.
   * @param fileName - The name of the file
   * @param fileSize - The size of the file in bytes
   * @param mtime - The file modification time in milliseconds (optional)
   */
  startFile (fileName: string, fileSize: number, mtime?: number): void {
    if ((this.state !== SendState.WaitReceiverInit && this.state !== SendState.ReadyForFile) ||
        (this.state === SendState.ReadyForFile && this.hasOutgoing())) {
      throw new UnsupportedError()
    }

    if (fileName.length === 0 || fileName.includes('\0')) throw new MalformedFileNameError()
    if (!Number.isInteger(fileSize) || fileSize < 0 || fileSize > 0xFFFFFFFF) throw new MalformedFileSizeError()

    const timestamp = mtime !== undefined && mtime > 0 ? ` ${Math.floor(mtime / 1000).toString(8)}` : ''
    const metadata = new TextEncoder().encode(`${fileName}\0${fileSize}${timestamp}\0`)
    if (metadata.length > SUBPACKET_MAX_SIZE) throw new OutOfMemoryError()
    this.metadata = metadata
    this.fileSize = fileSize
    this.pendingRequest = null
    this.frameRemaining = 0
    this.frameNeedsHeader = false

    if (this.state === SendState.ReadyForFile) {
      this.queueZfile()
      this.state = SendState.WaitFilePos
    }
  }

  /**
   * Requests to finish the session after the current file completes.
   */
  finishSession (): void {
    this.finishRequested = true
    if (this.state === SendState.ReadyForFile) {
      if (this.hasOutgoing()) {
        throw new UnsupportedError()
      }
      this.queueZfin()
      this.state = SendState.WaitFinish
    }
  }

  /**
   * Returns a pending file data request, if any.
   */
  pollFile (): FileRequest | null {
    return this.pendingRequest
  }

  /**
   * Feeds a chunk of file data for the current request.
   * @param data - The file data to send
   */
  feedFile (data: Uint8Array): void {
    if (this.state !== SendState.NeedFileData) {
      throw new UnsupportedError()
    }
    if (this.pendingRequest === null) {
      throw new UnsupportedError()
    }

    const request = this.pendingRequest

    if (data.length === 0) {
      throw new UnexpectedEofError()
    }
    if (data.length > request.len) {
      throw new UnexpectedEofError()
    }
    const remaining = Math.max(0, this.fileSize - request.offset)
    if (data.length > remaining) {
      throw new UnexpectedEofError()
    }
    if (this.hasOutgoing()) {
      throw new UnsupportedError()
    }

    const offset = request.offset
    const nextOffset = offset + data.length
    const remainingAfter = Math.max(0, this.fileSize - nextOffset)
    const maxLen = Math.min(this.maxSubpacketSize, remainingAfter)
    const isLastInFrame =
      this.frameRemaining <= 1 || data.length < request.len || remainingAfter === 0
    const kind = isLastInFrame ? SubpacketType.ZCRCW : SubpacketType.ZCRCG

    this.queueZdata(offset, data, kind, this.frameNeedsHeader)
    this.frameNeedsHeader = false

    if (this.frameRemaining > 0) {
      this.frameRemaining--
    }

    if (isLastInFrame) {
      this.pendingRequest = null
      this.ackOffset = nextOffset
      this.state = SendState.WaitFileAck
      this.frameRemaining = 0
    } else {
      this.pendingRequest = { offset: nextOffset, len: maxLen }
    }
  }

  /**
   * Feeds incoming wire data into the state machine.
   * @param input - The incoming data
   * @returns The number of bytes consumed
   */
  feedIncoming (input: Uint8Array): number {
    let consumed = 0

    while (true) {
      if (this.hasOutgoing() || this.state === SendState.Done || this.pendingRequest !== null) {
        break
      }

      const before = consumed
      const header = this.headerReader.read(input, consumed)
      if (header === null) {
        // The reader retained the partial header and scanned the entire input.
        consumed = input.length
        break
      }
      consumed = header.consumed

      this.handleHeader(header.header)

      if (consumed === before || consumed === input.length) {
        break
      }
    }

    return consumed
  }

  /**
   * Returns pending outgoing bytes and automatically advances the buffer.
   * This matches the WASM behavior where drain automatically advances.
   */
  drainOutgoing (): Uint8Array {
    const data = this.outgoing.slice(this.outgoingOffset)
    // Auto-advance to match WASM behavior
    this.outgoing.clear()
    this.outgoingOffset = 0
    return data
  }

  /**
   * Advances the outgoing cursor by n bytes.
   * @param n - The number of bytes to advance
   * @deprecated Use drainOutgoing() which auto-advances
   */
  advanceOutgoing (n: number): void {
    const remaining = this.outgoing.length - this.outgoingOffset
    n = Math.min(n, remaining)
    this.outgoingOffset += n
    if (this.outgoingOffset >= this.outgoing.length) {
      this.outgoing.clear()
      this.outgoingOffset = 0
    }
  }

  /**
   * Returns the next pending sender event.
   */
  pollEvent (): SenderEvent | null {
    const event = this.pendingEvent
    this.pendingEvent = null
    return event
  }

  private hasOutgoing (): boolean {
    return this.outgoingOffset < this.outgoing.length
  }

  private queueZrqinit (): void {
    const header = ZRQINIT_HEADER.encode()
    this.outgoing.clear()
    this.outgoing.extend(header)
    this.outgoingOffset = 0
  }

  private queueZfile (): void {
    this.outgoing.clear()
    this.outgoingOffset = 0
    this.outgoing.extend(new Header(this.encoding, Frame.ZFILE).encode(this.escapeControls))
    this.writeSubpacket(this.metadata, SubpacketType.ZCRCW)
  }

  private queueZdata (offset: number, data: Uint8Array, kind: SubpacketType, includeHeader: boolean): void {
    this.outgoing.clear()
    this.outgoingOffset = 0
    if (includeHeader) {
      this.outgoing.extend(new Header(this.encoding, Frame.ZDATA).withCount(offset).encode(this.escapeControls))
    }
    this.writeSubpacket(data, kind)
  }

  private writeSubpacket (data: Uint8Array, kind: SubpacketType): void {
    const useCrc32 = this.encoding === Encoding.ZBIN32
    const crc = useCrc32 ? new Crc32() : new Crc16()
    crc.update(data)
    crc.updateByte(kind)
    const table = this.escapeControls ? ZDLE_CONTROL_TABLE : ZDLE_TABLE
    this.outgoing.extendEscaped(data, table)
    this.outgoing.push(ZDLE)
    this.outgoing.push(kind)
    const value = crc.finalize()
    if (useCrc32) {
      for (let shift = 0; shift < 32; shift += 8) this.outgoing.pushEscaped((value >>> shift) & 0xFF, table)
    } else {
      this.outgoing.pushEscaped(value >>> 8, table)
      this.outgoing.pushEscaped(value & 0xFF, table)
    }
  }

  private queueZeof (offset: number): void {
    const header = new Header(this.encoding, Frame.ZEOF).withCount(offset).encode(this.escapeControls)
    this.outgoing.clear()
    this.outgoing.extend(header)
    this.outgoingOffset = 0
  }

  private queueZfin (): void {
    const header = ZFIN_HEADER.encode()
    this.outgoing.clear()
    this.outgoing.extend(header)
    this.outgoingOffset = 0
  }

  private queueNak (): void {
    const header = ZNAK_HEADER.encode()
    this.outgoing.clear()
    this.outgoing.extend(header)
    this.outgoingOffset = 0
  }

  private queueOo (): void {
    this.outgoing.clear()
    this.outgoing.extend([0x4f, 0x4f]) // "OO"
    this.outgoingOffset = 0
  }

  private handleHeader (header: Header): void {
    switch (header.frame) {
      case Frame.ZRINIT:
        this.onZrinit(header)
        break
      case Frame.ZSKIP:
        if (this.state === SendState.WaitFilePos) this.endFile(SenderEvent.FileSkipped)
        break
      case Frame.ZRPOS:
        this.onZrpos(header.count)
        break
      case Frame.ZACK:
        if (this.state === SendState.WaitFileAck && header.count === this.ackOffset) this.onZrpos(header.count)
        break
      case Frame.ZFIN:
        this.onZfin()
        break
      default:
        if (this.state === SendState.WaitReceiverInit) {
          this.queueZrqinit()
        }
    }
  }

  private onZrinit (header: Header): void {
    this.updateReceiverCaps(header)
    switch (this.state) {
      case SendState.WaitReceiverInit:
        if (this.metadata.length > 0) {
          this.queueZfile()
          this.state = SendState.WaitFilePos
        } else {
          this.state = SendState.ReadyForFile
          if (this.finishRequested) {
            this.queueZfin()
            this.state = SendState.WaitFinish
          }
        }
        break
      case SendState.WaitFileDone:
        this.endFile(SenderEvent.FileComplete)
        break
      case SendState.WaitFinish:
        this.queueZfin()
        break
    }
  }

  private endFile (event: SenderEvent): void {
    this.pendingEvent = event
    this.metadata = new Uint8Array(0)
    if (this.finishRequested) {
      this.queueZfin()
      this.state = SendState.WaitFinish
    } else {
      this.state = SendState.ReadyForFile
    }
  }

  private updateReceiverCaps (header: Header): void {
    const flags = header.flags
    // Caps is in flags[3], not (flags[2] | flags[3] << 8)
    // This matches the Rust implementation
    const caps = flags[3]
    this.escapeControls = (caps & Zrinit.ESCCTL) !== 0
    this.encoding = (caps & Zrinit.CANFC32) !== 0 ? Encoding.ZBIN32 : Encoding.ZBIN
    const canOvio = (caps & Zrinit.CANOVIO) !== 0

    // A zero receive buffer permits streaming. Otherwise the whole frame
    // must fit the advertised buffer before the sender waits for its ACK.
    const bufferSize = flags[0] | (flags[1] << 8)
    this.maxSubpacketSize = bufferSize === 0 ? SUBPACKET_MAX_SIZE : Math.min(bufferSize, SUBPACKET_MAX_SIZE)
    const window = bufferSize === 0 ? SUBPACKET_PER_ACK : Math.floor(bufferSize / this.maxSubpacketSize)
    this.maxSubpacketsPerAck = canOvio ? Math.min(window, SUBPACKET_PER_ACK) : 1
  }

  private onZrpos (offset: number): void {
    switch (this.state) {
      case SendState.WaitReceiverInit:
        this.queueZrqinit()
        break
      case SendState.WaitFilePos:
      case SendState.WaitFileAck:
      case SendState.NeedFileData:
      case SendState.WaitFileDone:
        if (offset > this.fileSize) {
          this.queueNak()
          return
        }
        if (offset === this.fileSize) {
          this.queueZeof(offset)
          this.state = SendState.WaitFileDone
          this.pendingRequest = null
        } else {
          const remaining = this.fileSize - offset
          const maxSubpackets = Math.ceil(remaining / this.maxSubpacketSize)
          this.frameRemaining = Math.min(this.maxSubpacketsPerAck, maxSubpackets)
          this.frameNeedsHeader = true
          const len = Math.min(this.maxSubpacketSize, remaining)
          this.pendingRequest = { offset, len }
          this.state = SendState.NeedFileData
        }
        break
    }
  }

  private onZfin (): void {
    if (this.state === SendState.WaitFinish) {
      this.queueOo()
      this.state = SendState.Done
      this.pendingEvent = SenderEvent.SessionComplete
    }
  }
}

/**
 * ZMODEM receiver state machine.
 */
export class Receiver {
  private readonly receiveBufferSize: number
  private state: RecvState = RecvState.SessionBegin
  private count: number = 0
  private repeatedOffer = false
  private fileName: string = ''
  private fileSize: number = 0
  private fileMtime: number = 0
  private readonly buf: Buffer = new Buffer(SUBPACKET_MAX_SIZE)
  private bufWriteOffset: number = 0
  private hexTrailerOffset = HEX_TRAILER.length
  private dataEncoding: Encoding = Encoding.ZBIN
  private readonly headerReader: HeaderReader = new HeaderReader()
  private subpacketState: SubpacketState = SubpacketState.Idle
  private subpacketType: SubpacketType = SubpacketType.ZCRCG
  private subpacketEscapePending: boolean = false
  private crcEscapePending: boolean = false // Separate escape state for CRC reading (like Rust's RxCrc)
  private crcBytesRead: number = 0 // Number of CRC bytes read so far (persists across calls)
  private readonly crcBuf = new Uint8Array(4)
  private readonly crc16: Crc16 = new Crc16()
  private readonly crc32: Crc32 = new Crc32()
  private readonly outgoing: Buffer = new Buffer(WIRE_BUF_SIZE)
  private outgoingOffset: number = 0
  private pendingEvents: Array<ReceiverEvent | null> = [null, null, null, null]
  private pendingEventHead: number = 0
  private pendingEventLen: number = 0

  /**
   * Creates a new receiver instance.
   * Set streaming to false to request an ACK boundary every 8 KiB on links without flow control.
   */
  constructor ({ streaming = true } = {}) {
    this.receiveBufferSize = streaming ? 0 : SUBPACKET_MAX_SIZE
    this.queueZrinit()
  }

  /**
   * Feeds incoming wire data into the state machine.
   * @param input - The incoming data
   * @returns The number of bytes consumed
   */
  feedIncoming (input: Uint8Array): number {
    let consumed = 0

    while (true) {
      if (this.hasFileData() || this.pendingEventsFull()) {
        break
      }

      const before = consumed

      if (this.state === RecvState.FileReadingSubpacket || this.state === RecvState.FileReadingMetadata || this.state === RecvState.ReadingSenderInit) {
        const result = this.processSubpacket(input, consumed)
        if (result.done) {
          consumed = result.consumed
          if (this.hasOutgoing() || this.hasFileData() || this.pendingEventsFull()) {
            break
          }
          if (consumed === before) {
            break
          }
          continue
        } else {
          consumed = result.consumed
          break
        }
      }

      const header = this.headerReader.read(input, consumed)
      if (header === null) {
        // The reader retained the partial header and scanned the entire input.
        consumed = input.length
        break
      }
      consumed = header.consumed

      this.handleHeader(header.header)

      if (this.pendingEventsFull()) {
        break
      }

      // Break if we have outgoing data to send
      if (this.hasOutgoing()) {
        break
      }

      if (consumed === before || consumed === input.length) {
        break
      }
    }

    return consumed
  }

  /**
   * Returns pending outgoing bytes and automatically advances the buffer.
   * This matches the WASM behavior where drain automatically advances.
   */
  drainOutgoing (): Uint8Array {
    const data = this.outgoing.slice(this.outgoingOffset)
    // Auto-advance to match WASM behavior
    this.outgoing.clear()
    this.outgoingOffset = 0
    return data
  }

  /**
   * Advances the outgoing cursor by n bytes.
   * @param n - The number of bytes to advance
   * @deprecated Use drainOutgoing() which auto-advances
   */
  advanceOutgoing (n: number): void {
    const remaining = this.outgoing.length - this.outgoingOffset
    n = Math.min(n, remaining)
    this.outgoingOffset += n
    if (this.outgoingOffset >= this.outgoing.length) {
      this.outgoing.clear()
      this.outgoingOffset = 0
    }
  }

  /**
   * Returns pending file data bytes and automatically advances the buffer.
   * This matches the WASM behavior where drain automatically advances.
   */
  drainFile (): Uint8Array {
    if (this.subpacketState === SubpacketState.Writing) {
      const data = this.buf.slice(this.bufWriteOffset)
      // Auto-advance and finish subpacket to match WASM behavior
      this.finishSubpacket(this.subpacketType)
      return data
    }
    return new Uint8Array(0)
  }

  /**
   * Advances the file output cursor by n bytes.
   * @param n - The number of bytes to advance
   */
  advanceFile (n: number): void {
    if (this.subpacketState !== SubpacketState.Writing) {
      return
    }

    const remaining = this.buf.length - this.bufWriteOffset
    n = Math.min(n, remaining)
    this.bufWriteOffset += n

    if (this.bufWriteOffset < this.buf.length) {
      return
    }

    this.finishSubpacket(this.subpacketType)
  }

  /**
   * Returns the next pending receiver event.
   */
  pollEvent (): ReceiverEvent | null {
    return this.popEvent()
  }

  /**
   * Returns the current file name.
   */
  getFileName (): string {
    return this.fileName
  }

  /**
   * Returns the current file size.
   */
  getFileSize (): number {
    return this.fileSize
  }

  /**
   * Returns the current file modification time in milliseconds.
   */
  getFileMtime (): number {
    return this.fileMtime
  }

  private hasOutgoing (): boolean {
    return this.outgoingOffset < this.outgoing.length
  }

  private hasFileData (): boolean {
    return this.subpacketState === SubpacketState.Writing
  }

  private pendingEventsFull (): boolean {
    return this.pendingEventLen >= 4
  }

  private pushEvent (event: ReceiverEvent): void {
    if (this.pendingEventsFull()) {
      throw new OutOfMemoryError()
    }
    const index = (this.pendingEventHead + this.pendingEventLen) % 4
    this.pendingEvents[index] = event
    this.pendingEventLen++
  }

  private popEvent (): ReceiverEvent | null {
    if (this.pendingEventLen === 0) {
      return null
    }
    const event = this.pendingEvents[this.pendingEventHead]
    this.pendingEvents[this.pendingEventHead] = null
    this.pendingEventHead = (this.pendingEventHead + 1) % 4
    this.pendingEventLen--
    return event
  }

  private queueZrinit (): void {
    const header = createZrinit(this.receiveBufferSize, Zrinit.CANFDX | Zrinit.CANOVIO | Zrinit.CANFC32).encode()
    this.outgoing.clear()
    this.outgoing.extend(header)
    this.outgoingOffset = 0
  }

  private queueZrpos (count: number): void {
    const header = ZRPOS_HEADER.withCount(count).encode()
    this.outgoing.clear()
    this.outgoing.extend(header)
    this.outgoingOffset = 0
  }

  private queueZack (offset: number = this.count): void {
    const header = ZACK_HEADER.withCount(offset).encode()
    this.outgoing.clear()
    this.outgoing.extend(header)
    this.outgoingOffset = 0
  }

  private queueZfin (): void {
    const header = ZFIN_HEADER.encode()
    this.outgoing.clear()
    this.outgoing.extend(header)
    this.outgoingOffset = 0
  }

  private handleHeader (header: Header): void {
    switch (header.frame) {
      case Frame.ZRQINIT:
        if (this.state === RecvState.SessionBegin) {
          this.queueZrinit()
        }
        break
      case Frame.ZSINIT:
        if (this.state === RecvState.SessionBegin || this.state === RecvState.BetweenFiles) {
          this.beginSubpacket(header, RecvState.ReadingSenderInit)
        }
        break
      case Frame.ZFILE:
        if (this.state === RecvState.SessionBegin || this.state === RecvState.BetweenFiles || this.state === RecvState.FileBegin) {
          this.repeatedOffer = this.state === RecvState.FileBegin
          this.beginSubpacket(header, RecvState.FileReadingMetadata)
        }
        break
      case Frame.ZDATA:
        if (this.state === RecvState.SessionBegin) {
          this.queueZrinit()
        } else if (this.state === RecvState.FileBegin || this.state === RecvState.FileWaitingSubpacket) {
          if (header.count !== this.count) {
            this.queueZrpos(this.count)
            return
          }
          this.beginSubpacket(header, RecvState.FileReadingSubpacket)
        }
        break
      case Frame.ZEOF:
        if (this.state === RecvState.FileWaitingSubpacket || this.state === RecvState.FileBegin) {
          if (header.count !== this.count || (this.state === RecvState.FileBegin && this.fileSize > 0)) {
            this.queueZrpos(this.count)
            break
          }
          this.queueZrinit()
          this.state = RecvState.BetweenFiles
          this.pushEvent(ReceiverEvent.FileComplete)
        }
        break
      case Frame.ZFIN:
        if (this.state === RecvState.SessionBegin || this.state === RecvState.BetweenFiles || this.state === RecvState.FileWaitingSubpacket || this.state === RecvState.FileBegin) {
          this.queueZfin()
          this.state = RecvState.SessionEnd
          this.pushEvent(ReceiverEvent.SessionComplete)
        }
        break
    }
  }

  private beginSubpacket (header: Header, state: RecvState): void {
    this.hexTrailerOffset = header.encoding === Encoding.ZHEX ? 0 : HEX_TRAILER.length
    this.dataEncoding = header.encoding
    this.state = state
    this.subpacketState = SubpacketState.Reading
    this.subpacketEscapePending = false
    this.resetCrc()
    this.buf.clear()
    this.bufWriteOffset = 0
  }

  private resetCrc (): void {
    this.crc16.reset()
    this.crc32.reset()
    this.crcEscapePending = false // Reset CRC escape state (like Rust's RxCrc.reset())
    this.crcBytesRead = 0 // Reset CRC bytes read counter
  }

  private processSubpacket (input: Uint8Array, startOffset: number): { consumed: number, done: boolean } {
    let consumed = startOffset
    while (this.hexTrailerOffset < HEX_TRAILER.length && consumed < input.length) {
      const expected = HEX_TRAILER[this.hexTrailerOffset++]
      const byte = input[consumed]
      if (byte === expected || (expected === 0x0A && byte === 0x8A)) consumed++
    }

    while (consumed < input.length) {
      const byte = input[consumed]

      switch (this.subpacketState) {
        case SubpacketState.Reading:
          if (this.subpacketEscapePending) {
            this.subpacketEscapePending = false
            if (byte >= SubpacketType.ZCRCE && byte <= SubpacketType.ZCRCW) {
              this.subpacketType = byte
              this.subpacketState = SubpacketState.Crc
            } else {
              const unescaped = UNZDLE_TABLE[byte]
              this.buf.push(unescaped)
            }
            consumed++
          } else if (byte === ZDLE) {
            this.subpacketEscapePending = true
            consumed++
          } else {
            do {
              this.buf.push(input[consumed++])
            } while (consumed < input.length && input[consumed] !== ZDLE)
          }
          break

        case SubpacketState.Crc: {
          const crcLen = this.dataEncoding === Encoding.ZBIN32 ? 4 : 2

          while (consumed < input.length && this.crcBytesRead < crcLen) {
            const currentByte = input[consumed]
            if (this.crcEscapePending) {
              this.crcEscapePending = false
              const unescaped = UNZDLE_TABLE[currentByte]
              this.crcBuf[this.crcBytesRead++] = unescaped
              consumed++
            } else if (currentByte === ZDLE) {
              this.crcEscapePending = true
              consumed++
            } else {
              this.crcBuf[this.crcBytesRead++] = currentByte
              consumed++
            }
          }

          if (this.crcBytesRead < crcLen) {
            return { consumed, done: false }
          }

          const crc = this.dataEncoding === Encoding.ZBIN32 ? this.crc32 : this.crc16
          crc.update(this.buf.view())
          crc.updateByte(this.subpacketType)

          if (this.dataEncoding === Encoding.ZBIN32) {
            const expected = this.crc32.finalize() >>> 0 // Ensure unsigned
            // Little-endian interpretation (as per ZMODEM spec)
            const received = (this.crcBuf[0] | (this.crcBuf[1] << 8) | (this.crcBuf[2] << 16) | (this.crcBuf[3] << 24)) >>> 0

            if (expected !== received) {
              throw new UnexpectedCrc32Error()
            }
          } else {
            const expected = this.crc16.finalize()
            const received = (this.crcBuf[0] << 8) | this.crcBuf[1]
            if (expected !== received) {
              throw new UnexpectedCrc16Error()
            }
          }

          if (this.state === RecvState.ReadingSenderInit) {
            if (this.subpacketType !== SubpacketType.ZCRCW) throw new MalformedPacketError(this.subpacketType)
            this.queueZack(1)
            this.state = RecvState.BetweenFiles
            this.subpacketState = SubpacketState.Idle
          } else if (this.state === RecvState.FileReadingMetadata) {
            this.parseZfileBuf()
            this.buf.clear()
            this.bufWriteOffset = 0
            this.resetCrc()
            this.subpacketEscapePending = false
            this.queueZrpos(0)
            this.state = RecvState.FileBegin
            this.subpacketState = SubpacketState.Idle
            if (!this.repeatedOffer) this.pushEvent(ReceiverEvent.FileStart)
          } else {
            this.subpacketState = SubpacketState.Writing
            this.bufWriteOffset = 0
            if (this.buf.length === 0) {
              this.finishSubpacket(this.subpacketType)
            }
          }
          return { consumed, done: true }
        }

        case SubpacketState.Writing:
          return { consumed, done: true }

        default:
          throw new UnsupportedError()
      }
    }

    return { consumed, done: false }
  }

  private parseZfileBuf (): void {
    const [name, attributes] = new TextDecoder().decode(this.buf.view()).split('\0', 2)
    if (name.length === 0) throw new MalformedFileNameError()

    const [size, mtime] = (attributes ?? '').trim().split(/\s+/, 2)
    const fileSize = Number(size)
    if ((size !== '' && !/^\d+$/.test(size)) || fileSize > 0xFFFFFFFF) {
      throw new MalformedFileSizeError()
    }

    const seconds = /^[0-7]+$/.test(mtime ?? '') ? parseInt(mtime, 8) : 0
    const fileMtime = Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : 0
    if (this.repeatedOffer && (name !== this.fileName || fileSize !== this.fileSize || fileMtime !== this.fileMtime)) {
      throw new MalformedPacketError(Frame.ZFILE)
    }
    this.fileName = name
    this.fileSize = fileSize
    this.fileMtime = fileMtime
    this.count = 0
  }

  private finishSubpacket (packet: SubpacketType): void {
    this.count += this.buf.length
    this.buf.clear()
    this.bufWriteOffset = 0
    this.resetCrc()

    switch (packet) {
      case SubpacketType.ZCRCW:
        this.queueZack()
        this.state = RecvState.FileWaitingSubpacket
        this.subpacketState = SubpacketState.Idle
        this.subpacketEscapePending = false
        break
      case SubpacketType.ZCRCQ:
        this.queueZack()
        this.subpacketState = SubpacketState.Reading
        this.subpacketEscapePending = false
        break
      case SubpacketType.ZCRCG:
        this.subpacketState = SubpacketState.Reading
        this.subpacketEscapePending = false
        break
      case SubpacketType.ZCRCE:
        this.state = RecvState.FileWaitingSubpacket
        this.subpacketState = SubpacketState.Idle
        this.subpacketEscapePending = false
        break
    }
  }
}

/**
 * Header reader state machine.
 */
class HeaderReader {
  private state: HeaderReadState = HeaderReadState.SeekingZpad
  private zpadState: ZpadState = ZpadState.Idle
  private buf: number[] = []
  private encoding: Encoding | null = null
  private expectedLen: number = 0
  private escapePending: boolean = false

  /**
   * Reads a header from the input data.
   * @param input - The input data
   * @param startOffset - The starting offset in the input
   * @returns The header and consumed bytes, or null if not enough data
   */
  read (input: Uint8Array, startOffset: number): { header: Header, consumed: number } | null {
    let consumed = startOffset

    while (consumed < input.length) {
      switch (this.state) {
        case HeaderReadState.SeekingZpad: {
          const byte = input[consumed]
          consumed++

          if (this.advanceZpadState(byte)) {
            this.state = HeaderReadState.ReadingEncoding
          }
          break
        }

        case HeaderReadState.ReadingEncoding: {
          const byte = input[consumed]
          consumed++

          if (byte !== Encoding.ZBIN && byte !== Encoding.ZBIN32 && byte !== Encoding.ZHEX) {
            this.reset()
            throw new MalformedPacketError(byte)
          }
          this.encoding = byte

          this.expectedLen = Header.readSize(this.encoding)
          this.escapePending = false
          this.buf = []
          this.state = HeaderReadState.ReadingData
          break
        }

        case HeaderReadState.ReadingData:
          while (this.buf.length < this.expectedLen && consumed < input.length) {
            const byte = input[consumed]
            consumed++

            if (this.escapePending) {
              this.escapePending = false
              this.buf.push(UNZDLE_TABLE[byte])
            } else if (byte === ZDLE) {
              this.escapePending = true
            } else {
              this.buf.push(byte)
            }
          }

          if (this.buf.length >= this.expectedLen) {
            if (this.encoding === null) {
              this.reset()
              throw new MalformedHeaderError()
            }

            const encoding = this.encoding
            const payload = new Uint8Array(this.buf)
            this.reset()
            return { header: decodeHeader(encoding, payload), consumed }
          }
          break
      }
    }

    return null
  }

  private reset (): void {
    this.state = HeaderReadState.SeekingZpad
    this.zpadState = ZpadState.Idle
    this.encoding = null
    this.expectedLen = 0
    this.escapePending = false
    this.buf = []
  }

  private advanceZpadState (byte: number): boolean {
    switch (this.zpadState) {
      case ZpadState.Idle:
        if (byte === ZPAD) {
          this.zpadState = ZpadState.Zpad
        }
        break
      case ZpadState.Zpad:
      case ZpadState.ZpadZpad:
        if (byte === ZDLE) {
          this.zpadState = ZpadState.Idle
          return true
        }
        if (byte === ZPAD) {
          this.zpadState = ZpadState.ZpadZpad
        } else {
          this.zpadState = ZpadState.Idle
        }
        break
    }
    return false
  }
}
