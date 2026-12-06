import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import dotenv from 'dotenv'
import { Client } from 'ssh2'
import { mtime, receiveFiles, sendFiles } from './native-session.mjs'

dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true })

function quote (arg) {
  return "'" + arg.replaceAll("'", "'\\''") + "'"
}

async function sshPeer (client, directory, args) {
  // Use a raw PTY just as a terminal transfer would. Disable echo before
  // sending our handshake to avoid injecting a copy into the protocol stream.
  const cmd = `cd ${quote(directory)} && stty raw -echo && printf 'READY\\n' && exec ${args.map(quote).join(' ')}`
  const stream = await promisify(client.exec.bind(client))(cmd, { pty: true })
  const closed = once(stream, 'close').then(([code, signal]) => {
    assert.equal(code, 0, `${args[0]} exited with ${code ?? signal}`)
  })
  closed.catch(() => {})
  // Read exactly the marker, leaving any coalesced ZMODEM bytes in the stream.
  const marker = Buffer.from('READY\n')
  let ready
  while ((ready = stream.read(marker.length)) === null) {
    if (stream.readableEnded || stream.destroyed) throw new Error('Remote PTY closed before startup')
    await Promise.race([once(stream, 'readable'), closed.then(() => { throw new Error('Remote command ended before startup') })])
  }
  assert.deepEqual(ready, marker)
  return { input: stream, output: stream, closed, stop: () => stream.close() }
}

export async function sshTransfer (files, { upload, download }) {
  const client = new Client()
  const key = process.env.TEST_KEY_PATH
  const timer = setTimeout(() => client.destroy(), 90000)
  try {
    const ready = once(client, 'ready')
    client.connect({
      host: process.env.TEST_HOST || 'localhost',
      port: Number(process.env.TEST_PORT || 23355),
      username: process.env.TEST_USER || 'zxd',
      ...(key ? { privateKey: readFileSync(key) } : { password: process.env.TEST_PASS }),
      readyTimeout: 10000
    })
    await ready
    const sftp = await promisify(client.sftp.bind(client))()
    const call = (method, ...args) => promisify(sftp[method].bind(sftp))(...args)
    const directory = `zmodem2-test-${randomUUID()}`
    await call('mkdir', directory, { mode: 0o700 })
    try {
      if (upload) {
        await sendFiles(await sshPeer(client, directory, ['rz', '-q', '-b']), files)
      }
      for (const file of files) {
        const path = directory + '/' + file.name
        if (upload) {
          assert.equal(Buffer.compare(await call('readFile', path), file.data), 0, file.name)
          assert.equal((await call('stat', path)).mtime, mtime)
        } else {
          await call('writeFile', path, file.data)
          await call('utimes', path, mtime, mtime)
        }
      }
      if (download) {
        await receiveFiles(await sshPeer(client, directory, ['sz', '-q', '-b', ...files.map(f => f.name)]), files)
      }
    } finally {
      for (const entry of await call('readdir', directory)) await call('unlink', directory + '/' + entry.filename)
      await call('rmdir', directory)
    }
  } finally {
    clearTimeout(timer)
    client.end()
  }
}
