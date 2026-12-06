import test from 'node:test'
import { sshTransfer } from './common.mjs'
import { files } from './native-session.mjs'

test('round-trips a multi-file batch over SSH', async () => {
  await sshTransfer(files, { upload: true, download: true })
})
