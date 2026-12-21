import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

// vitest's module transform turns a missing named export into `undefined`, so a broken import passes every test but
// stops the deployed service at startup. Loading the whole graph in a real Node process catches it.
describe('#server module graph', () => {
  test('Should link every module under real Node ESM', async () => {
    const { stderr } = await run(
      process.execPath,
      ['--input-type=module', '-e', "await import('#/server.js')"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          ENVIRONMENT: 'local',
          LOG_ENABLED: 'false'
        }
      }
    )

    expect(stderr).toBe('')
  }, 20_000)
})
