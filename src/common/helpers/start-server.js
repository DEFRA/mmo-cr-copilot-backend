import { logInfo } from '#/common/helpers/logging/trace-log.js'
import { config } from '#/config.js'

import { createServer } from '#/server.js'

export async function startServer() {
  const server = await createServer()
  await server.start()

  logInfo({
    logger: server.logger,
    journey: 'STARTUP',
    entity: 'SERVER',
    fn: 'startServer',
    message: 'STARTED',
    data: { port: config.get('port') },
    event: { category: 'process', action: 'startup', outcome: 'success' }
  })

  return server
}
