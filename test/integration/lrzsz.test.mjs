import test from 'node:test'
import { nativeTransfers, withTempDirectory } from './native-transfers.mjs'

for (const [name, run] of nativeTransfers) {
  test(name, () => withTempDirectory(run))
}
