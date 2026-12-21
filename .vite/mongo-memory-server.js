import { afterAll } from 'vitest'
import { setup, teardown } from 'vitest-mongodb'

// Top-level so MONGO_URI is set before a test file's static imports run: the
// logging helpers pull in config, which reads MONGO_URI once at import time.
await setup({
  binary: {
    version: 'latest'
  },
  serverOptions: {},
  autoStart: false
})
process.env.MONGO_URI = globalThis.__MONGO_URI__

afterAll(async () => {
  await teardown()
})
