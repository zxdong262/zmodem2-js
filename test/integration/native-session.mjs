import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { Receiver, ReceiverEvent } from 'zmodem2'

// Electerm consumes the CommonJS sender. Exercise both package entry points
// against independent peers in every runtime compatibility run.
const { Sender, SenderEvent } = createRequire(import.meta.url)('zmodem2')

export const mtime = 1700000000

export function binaryFile (size) {
  const data = Buffer.alloc(size)
  // Make full subpackets distinct so an offset error cannot silently pass.
  let state = 1
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    data[i] = state >>> 24
  }
  return { name: '数据 file.bin', data }
}

export const files = [
  { name: 'empty', data: Buffer.alloc(0) },
  binaryFile(2 * 1024 * 1024 + 17),
  { name: 'escapes.bin', data: Buffer.alloc(8192, 0x18) }
]

// Split stdout independently of protocol boundaries. A peer can stop consuming
// input to request file data or to let the caller drain a verified subpacket.
async function exchange (peer, session, pump) {
  const { input, output, closed } = peer
  const flush = () => {
    const data = session.drainOutgoing()
    if (data.length) input.write(data)
  }
  let finished = false
  try {
    flush()
    const sizes = [1, 2, 7, 31, 4096]
    let fragment = 0
    for await (const chunk of output) {
      for (let pos = 0; !finished && pos < chunk.length;) {
        const end = Math.min(chunk.length, pos + sizes[fragment++ % sizes.length])
        while (!finished && pos < end) {
          const consumed = session.feedIncoming(chunk.subarray(pos, end))
          pos += consumed
          flush()
          finished = pump(flush) === true
          flush()
          assert.ok(consumed > 0, 'session stalled with pending peer input')
        }
      }
    }
    await closed
  } finally {
    peer.stop()
    await closed.catch(() => {})
  }
}

export async function sendFiles (peer, files) {
  const sender = new Sender(false)
  let completed = 0
  let finished = false
  const offer = () => sender.startFile(files[completed].name, files[completed].data.length, mtime * 1000)
  offer()
  await exchange(peer, sender, flush => {
    let event
    while ((event = sender.pollEvent()) !== null) {
      if (event === SenderEvent.FileComplete || event === SenderEvent.FileSkipped) {
        assert.equal(event, files[completed].skip ? SenderEvent.FileSkipped : SenderEvent.FileComplete)
        if (++completed < files.length) offer()
        else sender.finishSession()
      } else if (event === SenderEvent.SessionComplete) finished = true
    }
    let req
    while ((req = sender.pollFile()) !== null) {
      sender.feedFile(files[completed].data.subarray(req.offset, req.offset + req.len))
      flush()
    }
    return finished
  })
  assert.equal(completed, files.length)
  assert.ok(finished)
}

export async function receiveFiles (peer, files) {
  const receiver = new Receiver()
  let index = 0
  let offset = 0
  const events = []
  await exchange(peer, receiver, () => {
    let event
    while ((event = receiver.pollEvent()) !== null) {
      events.push(event)
      if (event === ReceiverEvent.FileStart) {
        assert.equal(receiver.getFileName(), files[index].name)
        assert.equal(receiver.getFileSize(), files[index].data.length)
        assert.equal(receiver.getFileMtime(), mtime * 1000)
        offset = 0
      } else if (event === ReceiverEvent.FileComplete) {
        assert.equal(offset, files[index++].data.length)
      }
    }
    const bytes = receiver.drainFile()
    if (bytes.length) {
      assert.equal(Buffer.compare(bytes, files[index].data.subarray(offset, offset + bytes.length)), 0)
      offset += bytes.length
    }
    return events[events.length - 1] === ReceiverEvent.SessionComplete
  })
  assert.deepEqual(events, [...files.flatMap(() => [ReceiverEvent.FileStart, ReceiverEvent.FileComplete]), ReceiverEvent.SessionComplete])
}
