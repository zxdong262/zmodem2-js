// The minimum supported Node version predates the built-in test runner.
import { nativeTransfers, withTempDirectory } from './native-transfers.mjs'

for (const [name, run] of nativeTransfers) {
  await withTempDirectory(run)
  console.log(`PASS ${process.version} — ${name}`)
}
