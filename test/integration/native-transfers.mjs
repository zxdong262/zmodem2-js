import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { files, mtime, receiveFiles, sendFiles } from './native-session.mjs'

export async function withTempDirectory (run) {
  const dir = await mkdtemp(join(tmpdir(), 'zmodem2-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function localPeer (cwd, command, args = []) {
  const child = spawn(command, ['-q', '-b', ...args], { cwd, timeout: 30000, killSignal: 'SIGKILL' })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') child.stdout.destroy(error) })
  const closed = once(child, 'close').then(([code, signal]) => {
    assert.equal(code, 0, `${command} exited with ${code ?? signal}: ${stderr}`)
  })
  closed.catch(() => {})
  return { input: child.stdin, output: child.stdout, closed, stop: () => child.kill('SIGKILL') }
}

async function upload (dir) {
  await sendFiles(localPeer(dir, 'rz'), files)
  for (const file of files) {
    const path = join(dir, file.name)
    assert.equal(Buffer.compare(await readFile(path), file.data), 0, file.name)
    assert.equal((await stat(path)).mtimeMs, mtime * 1000)
  }
}

async function download (dir, args) {
  for (const file of files) {
    const path = join(dir, file.name)
    await writeFile(path, file.data)
    await utimes(path, mtime, mtime)
  }
  await receiveFiles(localPeer(dir, 'sz', [...args, ...files.map(file => file.name)]), files)
}

async function skipExisting (dir) {
  const existing = { name: 'existing.bin', data: Buffer.from('new data'), skip: true }
  const next = { name: 'next.bin', data: Buffer.from('next file') }
  await writeFile(join(dir, existing.name), 'original')
  await sendFiles(localPeer(dir, 'rz', ['-p']), [existing, next])
  assert.equal(await readFile(join(dir, existing.name), 'utf8'), 'original')
  assert.deepEqual(await readFile(join(dir, next.name)), next.data)
}

async function uploadEscaped (dir) {
  const peer = localPeer(dir, 'rz', ['-e'])
  // Model a terminal link that discards unquoted NUL bytes.
  const input = { write: bytes => peer.input.write(bytes.filter(b => b !== 0)) }
  await sendFiles({ ...peer, input }, files)
  for (const file of files) {
    assert.equal(Buffer.compare(await readFile(join(dir, file.name)), file.data), 0, file.name)
  }
}

async function retransmit (dir) {
  const file = { name: 'retry.bin', data: Buffer.alloc(4096, 65) }
  const peer = localPeer(dir, 'rz')
  let dataFrames = 0
  const input = {
    write (bytes) {
      // A small file fits in one ZDATA frame. Damage one payload byte on
      // its first transmission, leaving the checksum intact on the wire.
      if (bytes[0] === 0x2a && bytes[1] === 0x18 && bytes[3] === 10) {
        if (++dataFrames === 1) bytes[100] ^= 1
      }
      return peer.input.write(bytes)
    }
  }
  await sendFiles({ ...peer, input }, [file])
  assert.ok(dataFrames >= 2, 'native receiver requested a retransmission')
  assert.deepEqual(await readFile(join(dir, file.name)), file.data)
}

export const nativeTransfers = [
  ['native rz receives a batch from the JS sender', upload],
  ['JS receiver reads native sz batch with CRC-32', dir => download(dir, [])],
  ['JS receiver reads native sz batch with CRC-16', dir => download(dir, ['-o'])],
  ['JS receiver handles native sz -e sender initialization', dir => download(dir, ['-e'])],
  ['native rz -e receives a batch across a NUL-stripping link', uploadEscaped],
  ['native rz recovers a damaged JS data frame', retransmit],
  ['native rz can skip an existing file and receive the next offer', skipExisting]
]
