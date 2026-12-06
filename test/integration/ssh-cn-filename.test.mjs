import test from 'node:test'
import { sshTransfer } from './common.mjs'
import { binaryFile } from './native-session.mjs'

test('round-trips a Unicode filename over SSH', async () => {
  await sshTransfer([binaryFile(1024)], { upload: true, download: true })
})
