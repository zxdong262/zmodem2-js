import type { Terminal } from '@xterm/xterm'
import { decodeHeader, Encoding, Frame, Header, Receiver, Sender, SenderEvent, ReceiverEvent, ZmodemError } from '../../lib/index.js'

const HEX_TRAILER = [0x0d, 0x0a, 0x11]

export default class ZmodemAddon {
  socket: WebSocket | null = null
  term: Terminal | null = null
  receiver: Receiver | null = null
  sender: Sender | null = null
  onDetect: ((type: 'receive' | 'send') => void) | null = null
  onOfferEnded: (() => void) | null = null
  private uploadOffer: Uint8Array | null = null
  private trailerOffset = HEX_TRAILER.length
  private closingOO = false
  private pendingO = false
  private closingTimer?: ReturnType<typeof setTimeout>
  private prefixTimer?: ReturnType<typeof setTimeout>
  private displayedPrefix = 0
  private detectionPrefix: Uint8Array = new Uint8Array(0)

  // FIX: Add a flag to prevent concurrent reads
  _reading = false

  // Buffer for read-ahead
  _fileBuffer: Uint8Array | null = null
  _fileBufferOffset = 0
  readonly BUFFER_SIZE = 10 * 1024 * 1024 // 10MB

  currentFile: { name: string, size: number, data: Uint8Array[] } | null = null
  sendingFile: File | null = null

  // Progress tracking
  transferStartTime: number = 0
  bytesTransferred: number = 0
  lastProgressUpdate: number = 0
  readonly PROGRESS_UPDATE_INTERVAL = 500

  // Debug mode - set to true to enable verbose logging
  readonly DEBUG = false

  formatFileSize (bytes: number): string {
    if (bytes === 0) return '0 B'
    const k = 1024
    const sizes = ['B', 'KB', 'MB', 'GB']
    const i = Math.floor(Math.log(bytes) / Math.log(k))
    return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`
  }

  formatSpeed (bytesPerSecond: number): string {
    return `${this.formatFileSize(bytesPerSecond)}/s`
  }

  updateProgress (current: number, total: number): void {
    const now = Date.now()
    if (now - this.lastProgressUpdate < this.PROGRESS_UPDATE_INTERVAL) {
      return
    }
    this.lastProgressUpdate = now

    const elapsed = (now - this.transferStartTime) / 1000
    const percent = total > 0 ? ((current / total) * 100).toFixed(1) : '0.0'
    const speed = elapsed > 0 ? Math.round(current / elapsed) : 0

    const progressBar = this.createProgressBar(parseFloat(percent), 30)
    this.term?.writeln(`\r\nZMODEM: Progress: [${progressBar}] ${percent}% | ${this.formatFileSize(current)}/${this.formatFileSize(total)} | ${this.formatSpeed(speed)}`)
  }

  createProgressBar (percent: number, width: number): string {
    const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)))
    const empty = width - filled
    return '='.repeat(filled) + '-'.repeat(empty)
  }

  debug (...args: unknown[]): void {
    if (this.DEBUG) {
      console.log('[ZMODEM]', ...args)
    }
  }

  info (...args: unknown[]): void {
    console.log('[ZMODEM]', ...args)
  }

  error (...args: unknown[]): void {
    console.error('[ZMODEM ERROR]', ...args)
  }

  activate (terminal: Terminal): void {
    this.term = terminal
  }

  dispose (): void {
    this.receiver = null
    this.sender = null
    this._fileBuffer = null
    this.clearDetection()
    this.clearClosing()
    this.uploadOffer = null
    this.onOfferEnded = null
    this.sendingFile = null
    this.currentFile = null
    this.socket = null
    this.term = null
  }

  zmodemAttach (ctx: { socket: WebSocket, term: Terminal, onDetect?: (type: 'receive' | 'send') => void, onOfferEnded?: () => void }): void {
    this.socket = ctx.socket
    this.term = ctx.term
    this.socket.binaryType = 'arraybuffer'
    if (ctx.onDetect != null) this.onDetect = ctx.onDetect
    this.onOfferEnded = ctx.onOfferEnded ?? null
    this.info('zmodemAttach called')
  }

  consume (data: ArrayBuffer | Uint8Array | string): void {
    try {
      this._consumeInternal(data)
    } catch (e) {
      this.error('Uncaught error in consume:', e)
      this.term?.writeln('\r\nZMODEM: Fatal error - ' + String(e))
      // Reset state to prevent further issues
      this.receiver = null
      this.sender = null
    }
  }

  _consumeInternal (data: ArrayBuffer | Uint8Array | string): void {
    if (this.receiver !== null) {
      this.handleReceiver(data)
      return
    }

    if (this.sender !== null) {
      this.handleSender(data)
      return
    }

    if (typeof data === 'string') {
      if (this.pendingO) this.writeTerminal(Uint8Array.of(0x4f))
      this.clearClosing()
      this.trailerOffset = HEX_TRAILER.length
      this.writeTerminal(this.detectionPrefix.subarray(this.displayedPrefix))
      this.clearDetection()
      this.writeTerminal(data)
      return
    }

    let bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    bytes = bytes.subarray(this.skipTrailer(bytes, 0))
    if (this.closingOO && bytes.length > 0) {
      if (!this.pendingO && bytes[0] === 0x4f) {
        this.pendingO = true
        bytes = bytes.subarray(1)
        if (bytes.length === 0) {
          this.closingTimer = setTimeout(() => {
            this.writeTerminal(Uint8Array.of(0x4f))
            this.clearClosing()
          }, 150)
          return
        }
      }
      if (this.pendingO) {
        if (bytes[0] === 0x4f) bytes = bytes.subarray(1)
        else this.writeTerminal(Uint8Array.of(0x4f))
      }
      this.clearClosing()
    }
    let displayed = this.displayedPrefix
    if (this.detectionPrefix.length > 0) {
      const combined = new Uint8Array(this.detectionPrefix.length + bytes.length)
      combined.set(this.detectionPrefix)
      combined.set(bytes, this.detectionPrefix.length)
      bytes = combined
      this.clearDetection()
    }

    const prefix = [0x2a, 0x2a, 0x18, 0x42, 0x30]
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] !== prefix[0]) continue
      const available = bytes.length - i
      let matched = 1
      while (matched < prefix.length && matched < available && bytes[i + matched] === prefix[matched]) matched++
      const headerEnd = i + 4 + Header.readSize(Encoding.ZHEX)
      if (matched === available ||
        (matched === prefix.length && (bytes[i + matched] === 0x30 || bytes[i + matched] === 0x31) && headerEnd > bytes.length)) {
        this.writeTerminal(bytes.subarray(displayed, i))
        this.holdPrefix(bytes.slice(i), Math.max(0, displayed - i))
        return
      }
      if (matched !== prefix.length || (bytes[i + matched] !== 0x30 && bytes[i + matched] !== 0x31)) continue
      let frame: Frame
      try {
        frame = decodeHeader(Encoding.ZHEX, bytes.subarray(i + 4, headerEnd)).frame
      } catch (error) {
        if (error instanceof ZmodemError) continue
        throw error
      }
      this.writeTerminal(bytes.subarray(displayed, i))
      if (frame === Frame.ZRQINIT) {
        this.endOffer()
        this.startReceiver(bytes.subarray(i))
        return
      }

      const firstOffer = this.uploadOffer === null
      this.uploadOffer = bytes.slice(i, headerEnd)
      if (firstOffer) this.onDetect?.('send')
      this.trailerOffset = 0
      displayed = this.skipTrailer(bytes, headerEnd)
      i = displayed - 1
    }
    this.writeTerminal(bytes.subarray(displayed))
  }

  private skipTrailer (bytes: Uint8Array, offset: number): number {
    while (this.trailerOffset < HEX_TRAILER.length && offset < bytes.length) {
      const expected = HEX_TRAILER[this.trailerOffset++]
      if (bytes[offset] === expected || (expected === 0x0a && bytes[offset] === 0x8a)) offset++
    }
    return offset
  }

  private clearClosing (): void {
    clearTimeout(this.closingTimer)
    this.closingOO = false
    this.pendingO = false
  }

  private clearDetection (): void {
    clearTimeout(this.prefixTimer)
    this.detectionPrefix = new Uint8Array(0)
    this.displayedPrefix = 0
  }

  private holdPrefix (prefix: Uint8Array, displayed: number): void {
    this.detectionPrefix = prefix
    this.displayedPrefix = displayed
    // Show an idle shell's trailing '*' while retaining the bytes in case a
    // slow link delivers the rest of a valid header after the echo is visible.
    this.prefixTimer = setTimeout(() => {
      this.term?.write(prefix.subarray(displayed))
      this.displayedPrefix = prefix.length
    }, 150)
  }

  private writeTerminal (data: Uint8Array | string): void {
    if (data.length === 0) return
    this.endOffer()
    this.term?.write(data)
  }

  private endOffer (): void {
    if (this.uploadOffer === null) return
    this.uploadOffer = null
    this.onOfferEnded?.()
  }

  cancelFileSelection (): void {
    if (this.uploadOffer === null) return
    this.endOffer()
    // CAN cancels a waiting rz even if it never sends another header.
    this.socket?.send(new Uint8Array(8).fill(0x18))
  }

  async sendFile (file: File): Promise<void> {
    const offer = this.uploadOffer
    const sender = new Sender(offer === null)
    if (offer !== null) sender.feedIncoming(offer)
    try {
      sender.startFile(file.name, file.size, file.lastModified)
    } catch (e) {
      this.error('Failed to start sender', e)
      this.term?.writeln('\r\nZMODEM: Failed to start send - ' + String(e))
      return
    }
    this.endOffer()
    this.sendingFile = file
    this.sender = sender
    this._reading = false
    this._fileBuffer = null
    this._fileBufferOffset = 0

    this.transferStartTime = Date.now()
    this.bytesTransferred = 0
    this.lastProgressUpdate = 0

    this.info(`Starting Sender for ${file.name} (${file.size} bytes)`)
    this.term?.writeln(`\r\nZMODEM: Sending ${file.name} (${this.formatFileSize(file.size)})...`)
    this.pumpSender()
  }

  handleSender (data: ArrayBuffer | Uint8Array | string): void {
    if (this.sender === null) return
    const u8 = typeof data === 'string' ? new TextEncoder().encode(data) : (data instanceof Uint8Array ? data : new Uint8Array(data))

    let offset = 0

    while (offset < u8.length) {
      if (this.sender === null) {
        this._consumeInternal(u8.subarray(offset))
        break
      }
      try {
        const chunk = u8.subarray(offset)
        const consumed = this.sender.feedIncoming(chunk)
        this.debug(`Sender consumed ${consumed} bytes`)
        offset += consumed

        const drained = this.pumpSender()

        // If we didn't consume input and didn't generate output/events, we are stuck.
        if (consumed === 0 && !drained) {
          // But maybe the sender is just waiting for file data and can't consume more ACKs?
          this.debug('Sender stuck: 0 consumed, 0 drained')
          break
        }
      } catch (e) {
        this.error('Sender error:', e)
        this.term?.writeln('\r\nZMODEM Sender Error: ' + String(e))
        this.sender = null
        this.sendingFile = null
        this._fileBuffer = null
        break
      }
    }
  }

  pumpSender (): boolean {
    if (this.sender === null) return false
    let didWork = false

    const outgoingChunks: Uint8Array[] = []
    let totalOutgoingSize = 0
    const FLUSH_THRESHOLD = 64 * 1024 // 64KB

    const flushOutgoing = (): void => {
      if (outgoingChunks.length === 0) return
      if (outgoingChunks.length === 1) {
        this.socket?.send(outgoingChunks[0])
      } else {
        this.socket?.send(new Blob(outgoingChunks as BlobPart[]))
      }
      this.debug(`Flushed ${totalOutgoingSize} bytes`)
      outgoingChunks.length = 0
      totalOutgoingSize = 0
    }

    try {
      const outgoing = this.sender.drainOutgoing()
      if (outgoing !== null && outgoing !== undefined && outgoing.length > 0) {
        this.debug(`Drained ${outgoing.length} outgoing bytes`)
        outgoingChunks.push(outgoing)
        totalOutgoingSize += outgoing.length
        didWork = true
      }

      while (true) {
        // Check for file data requests first
        const fileRequest = this.sender.pollFile()
        if (fileRequest !== null && fileRequest !== undefined) {
          this.debug(`File request: offset=${fileRequest.offset}, len=${fileRequest.len}`)
          const start = fileRequest.offset
          const length = fileRequest.len

          // 1. Try to serve from buffer synchronously
          if ((this._fileBuffer != null) &&
                      start >= this._fileBufferOffset &&
                      (start + length) <= (this._fileBufferOffset + this._fileBuffer.byteLength)) {
            const relativeStart = start - this._fileBufferOffset
            const chunk = this._fileBuffer.subarray(relativeStart, relativeStart + length)
            this.sender.feedFile(chunk)
            this.debug(`Fed ${chunk.length} bytes from buffer`)

            this.bytesTransferred = start + chunk.length
            if (this.sendingFile != null) {
              this.updateProgress(this.bytesTransferred, this.sendingFile.size)
            }

            // IMPORTANT: Drain outgoing data immediately after feeding
            const outgoingInner = this.sender.drainOutgoing()
            if (outgoingInner !== null && outgoingInner !== undefined && outgoingInner.length > 0) {
              outgoingChunks.push(outgoingInner)
              totalOutgoingSize += outgoingInner.length

              if (totalOutgoingSize > FLUSH_THRESHOLD) {
                flushOutgoing()
              }
            }

            // Continue loop synchronously
            continue
          }

          // 2. Not in buffer, need to load
          // FIX: Check if we are already reading to avoid race conditions
          if ((this.sendingFile != null) && !this._reading) {
            flushOutgoing() // Flush before async break
            this._reading = true // Lock
            void this.loadBufferAndFeed(start, length)

            // Break loop to wait for async read
            break
          } else if (this._reading) {
            // Already reading, break loop and wait for that to finish
            break
          }
        }

        // Check for events
        const event = this.sender.pollEvent()
        if (event === null || event === undefined) break

        didWork = true
        this.info('Sender event:', event)

        if (event === SenderEvent.FileComplete) {
          const elapsed = (Date.now() - this.transferStartTime) / 1000
          const avgSpeed = elapsed > 0 ? Math.round(this.bytesTransferred / elapsed) : 0
          this.term?.writeln(`\r\nZMODEM: File sent. Total: ${this.formatFileSize(this.bytesTransferred)} in ${elapsed.toFixed(1)}s (${this.formatSpeed(avgSpeed)})`)
          this.sender.finishSession()
          outgoingChunks.push(this.sender.drainOutgoing())
        } else if (event === SenderEvent.FileSkipped) {
          this.term?.writeln('\r\nZMODEM: Receiver skipped the file.')
          this.sender.finishSession()
          outgoingChunks.push(this.sender.drainOutgoing())
        } else if (event === SenderEvent.SessionComplete) {
          this.term?.writeln('\r\nZMODEM: Session complete.')
          this.trailerOffset = 0
          this.sender = null
          this.sendingFile = null
          this._fileBuffer = null
          flushOutgoing()
          return true
        }
      }
    } catch (e) {
      this.error('Pump Sender Error:', e)
      this.term?.writeln('\r\nZMODEM Pump Error: ' + String(e))
      this.sender = null
    }

    flushOutgoing() // Flush anything remaining at end of loop
    return didWork
  }

  async loadBufferAndFeed (offset: number, length: number): Promise<void> {
    if (this.sender === null || this.sendingFile === null) {
      this._reading = false
      return
    }
    const sender = this.sender
    try {
      // Read a larger chunk to minimize I/O and async overhead
      const readSize = Math.max(length, this.BUFFER_SIZE)
      const end = Math.min(offset + readSize, this.sendingFile.size)
      const slice = this.sendingFile.slice(offset, end)

      this.debug(`Loading buffer: offset=${offset}, end=${end}, size=${end - offset}`)
      const buffer = await slice.arrayBuffer()
      if (this.sender !== sender) return
      const u8 = new Uint8Array(buffer)

      // Update buffer
      this._fileBuffer = u8
      this._fileBufferOffset = offset

      // Feed the requested part
      // Since we read from 'offset', the requested data starts at 0 in the new buffer
      // Note: u8.length might be less than length if we hit EOF
      const feedLen = Math.min(length, u8.length)
      const chunk = u8.subarray(0, feedLen)

      this.debug(`Feeding ${chunk.length} bytes`)
      this.sender.feedFile(chunk)

      this.bytesTransferred = offset + chunk.length
      if (this.sendingFile != null) {
        this.updateProgress(this.bytesTransferred, this.sendingFile.size)
      }

      // Unlock BEFORE pumping
      this._reading = false

      this.pumpSender()
    } catch (e) {
      if (this.sender !== sender) return
      this.error('Buffer read error', e)
      this.term?.writeln('\r\nZMODEM: File read failed - ' + String(e))
      this._reading = false
      this.sender = null
      this.sendingFile = null
      this._fileBuffer = null
      this.socket?.send(new Uint8Array(8).fill(0x18))
    }
  }

  startReceiver (initialData: Uint8Array): void {
    this.info('Starting Receiver...')
    this.transferStartTime = Date.now()
    this.bytesTransferred = 0
    this.lastProgressUpdate = 0
    try {
      this.receiver = new Receiver()
      this.handleReceiver(initialData)
    } catch (e) {
      this.error('Failed to create Receiver', e)
      this.term?.writeln('\r\nZMODEM: Failed to start receiver - ' + String(e))
      this.receiver = null
    }
  }

  handleReceiver (data: ArrayBuffer | Uint8Array | string): void {
    if (this.receiver === null) return
    const u8 = typeof data === 'string' ? new TextEncoder().encode(data) : (data instanceof Uint8Array ? data : new Uint8Array(data))

    this.debug(`handleReceiver: ${u8.length} bytes`)

    let offset = 0

    while (offset < u8.length) {
      if (this.receiver === null) {
        this._consumeInternal(u8.subarray(offset))
        break
      }
      try {
        const chunk = u8.subarray(offset)
        const consumed = this.receiver.feedIncoming(chunk)
        this.debug(`Receiver consumed ${consumed} bytes`)
        offset += consumed

        const drained = this.pumpReceiver()

        if (consumed === 0 && !drained) {
          this.debug('Receiver stuck: 0 consumed, 0 drained')
          break
        }
      } catch (e) {
        const err = e as Error & { details?: unknown }
        this.error('Receiver error:', e, err.details)
        this.term?.writeln('\r\nZMODEM: Error ' + String(e) + ' ' + JSON.stringify(err.details ?? {}))
        this.receiver = null
        this.currentFile = null
        break
      }
    }
  }

  pumpReceiver (): boolean {
    if (this.receiver === null) return false
    let didWork = false

    try {
      const outgoing = this.receiver.drainOutgoing()
      if (outgoing !== null && outgoing !== undefined && outgoing.length > 0) {
        this.debug(`Sending ${outgoing.length} outgoing bytes`)
        this.socket?.send(outgoing)
        didWork = true
      }

      // Process events first
      while (true) {
        const event = this.receiver.pollEvent()
        if (event === null || event === undefined) break

        this.info('Receiver Event:', event)
        didWork = true

        if (event === ReceiverEvent.FileStart) {
          const name = this.receiver.getFileName()
          const size = this.receiver.getFileSize()
          this.term?.writeln(`\r\nZMODEM: Receiving ${name} (${this.formatFileSize(size)})...`)
          this.bytesTransferred = 0
          this.transferStartTime = Date.now()
          this.currentFile = { name, size, data: [] }
        } else if (event === ReceiverEvent.FileComplete) {
          const elapsed = (Date.now() - this.transferStartTime) / 1000
          const avgSpeed = elapsed > 0 ? Math.round(this.bytesTransferred / elapsed) : 0
          this.term?.writeln(`\r\nZMODEM: File complete. Total: ${this.formatFileSize(this.bytesTransferred)} in ${elapsed.toFixed(1)}s (${this.formatSpeed(avgSpeed)})`)
          this.saveFile()
        } else if (event === ReceiverEvent.SessionComplete) {
          this.term?.writeln('\r\nZMODEM: Session complete.')
          this.trailerOffset = 0
          this.closingOO = true
          this.receiver = null
          this.currentFile = null
          return true
        }
      }

      // Then drain file data
      const chunk = this.receiver.drainFile()
      if (chunk !== null && chunk !== undefined && chunk.length > 0) {
        this.debug(`Drained ${chunk.length} file bytes`)
        if (this.currentFile != null) {
          const ack = this.receiver.drainOutgoing()
          if (ack.length > 0) this.socket?.send(ack)
          this.currentFile.data.push(chunk)
          this.bytesTransferred += chunk.length
          this.updateProgress(this.bytesTransferred, this.currentFile.size)
          didWork = true
        } else {
          this.error('Got file data but no currentFile!')
        }
      }
    } catch (e) {
      this.error('Receiver pump error:', e)
      this.term?.writeln('\r\nZMODEM: Error ' + String(e))
      this.receiver = null
      this.currentFile = null
    }
    return didWork
  }

  saveFile (): void {
    if (this.currentFile === null) return
    try {
      const blob = new Blob(this.currentFile.data as BlobPart[], { type: 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = this.currentFile.name
      a.click()
      URL.revokeObjectURL(url)
      this.info(`Saved file: ${this.currentFile.name}`)
    } catch (e) {
      this.error('Failed to save file:', e)
      this.term?.writeln('\r\nZMODEM: Failed to save file - ' + String(e))
    }
    this.currentFile = null
  }
}
