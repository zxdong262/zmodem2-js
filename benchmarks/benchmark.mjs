import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { Crc32, Receiver, Sender } from 'zmodem2'
import { initSync, WasmReceiver, WasmSender } from 'zmodem2-wasm'

const data = Buffer.alloc(10 * 1024 * 1024)
for (let i = 0; i < data.length; i++) data[i] = i & 255
initSync({ module: readFileSync(new URL('../node_modules/zmodem2-wasm/pkg/zmodem2_wasm_bg.wasm', import.meta.url)) })

function transfer (wasm) {
  const sender = wasm ? new WasmSender() : new Sender()
  const receiver = wasm ? new WasmReceiver() : new Receiver()
  const fromSender = () => wasm ? sender.drain_outgoing() : sender.drainOutgoing()
  const fromReceiver = () => wasm ? receiver.drain_outgoing() : receiver.drainOutgoing()
  let written = 0
  let read = 0
  const received = []
  const sent = []
  try {
    // Use the receiver's initial ZRINIT to begin the session.
    fromSender()
    if (wasm) sender.start_file('bench.bin', data.length)
    else sender.startFile('bench.bin', data.length)

    while (sent.at(-1) !== 'session_complete') {
      const reply = fromReceiver()
      if (reply.length) {
        // Each reply is one complete control header with optional CR/LF/XON.
        const used = wasm ? sender.feed(reply) : sender.feedIncoming(reply)
        assert.ok(used > 0 && reply.subarray(used).every(b => [13, 10, 17].includes(b)))
      }
      const event = wasm ? sender.poll() : null
      const request = wasm ? (event?.type === 'need_file_data' && event) : sender.pollFile()
      if (request) {
        assert.equal(request.offset, written)
        const part = data.subarray(written, written + (wasm ? request.length : request.len))
        if (wasm) sender.feed_file(part)
        else sender.feedFile(part)
        written += part.length
      } else {
        const type = wasm ? event?.type : sender.pollEvent()
        if (type === 'FileComplete' || type === 'file_complete') {
          sent.push('file_complete')
          if (wasm) sender.finish_session()
          else sender.finishSession()
        }
        if (type === 'SessionComplete' || type === 'session_complete') sent.push('session_complete')
      }

      const wire = fromSender()
      if (sent.at(-1) === 'session_complete') {
        assert.deepEqual(Array.from(wire), [79, 79])
        break
      }
      assert.ok(wire.length || reply.length, 'transfer made no progress')
      for (let pos = 0; pos < wire.length;) {
        const input = wire.subarray(pos)
        const used = wasm ? receiver.feed(input) : receiver.feedIncoming(input)
        const type = wasm ? receiver.poll()?.type : receiver.pollEvent()
        if (type) received.push(type)
        const part = wasm ? receiver.drain_file() : receiver.drainFile()
        if (part?.length) {
          assert.equal(Buffer.compare(part, data.subarray(read, read + part.length)), 0)
          read += part.length
        }
        if (!used && input.every(b => b === 13 || b === 10 || b === 17)) break
        assert.ok(used > 0, 'receiver stalled')
        pos += used
      }
    }
    assert.deepEqual(sent, ['file_complete', 'session_complete'])
    assert.deepEqual(received, wasm ? ['file_start', 'file_complete', 'session_complete'] : ['FileStart', 'FileComplete', 'SessionComplete'])
    assert.equal(written, data.length)
    assert.equal(read, data.length)
  } finally {
    if (wasm) {
      sender.free()
      receiver.free()
    }
  }
}

function measure (name, run) {
  run()
  const times = []
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    run()
    times.push(performance.now() - start)
  }
  const median = times.sort((a, b) => a - b)[2]
  return `| ${name} | ${median.toFixed(2)} | ${(data.length / 1024 ** 2 * 1000 / median).toFixed(2)} |`
}

const report = [
  '# ZMODEM benchmark', '',
  `Node ${process.version}, ${process.platform} ${process.arch}. Median of five runs after one warm-up. Each run processes 10 MiB.`, '',
  '| Operation | Median ms | MiB/s |', '| --- | ---: | ---: |',
  measure('JS CRC-32', () => {
    const crc = new Crc32()
    crc.update(data)
    assert.equal(crc.finalize(), 0x2b11d791)
  }),
  measure('JS in-memory transfer', () => transfer(false)),
  measure('WASM in-memory transfer', () => transfer(true))
].join('\n') + '\n'
console.log(report)
writeFileSync('benchmark-report.md', report)
