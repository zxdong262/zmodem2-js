import test from 'node:test'
import { sshTransfer } from './common.mjs'
import { binaryFile } from './native-session.mjs'

test('uploads 5 MiB over SSH to native rz', async () => {
  await sshTransfer([binaryFile(5 * 1024 * 1024)], { upload: true, download: false })
})
