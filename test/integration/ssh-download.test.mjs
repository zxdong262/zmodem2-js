import test from 'node:test'
import { sshTransfer } from './common.mjs'
import { binaryFile } from './native-session.mjs'

test('downloads 5 MiB over SSH from native sz', async () => {
  await sshTransfer([binaryFile(5 * 1024 * 1024)], { upload: false, download: true })
})
