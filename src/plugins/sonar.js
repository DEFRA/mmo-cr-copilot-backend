import { logInfo } from '#/common/helpers/logging/trace-log.js'
import { config } from '#/config.js'
import { createSonarClient } from '#/services/sonar.js'
import { createSonarSnapshotReader } from '#/services/sonar-snapshots.js'

export const sonar = {
  plugin: {
    name: 'sonar',
    version: '1.0.0',
    register: (server, _options) => {
      const live = createSonarClient({ logger: server.logger })
      const useSnapshots = config.get('sonar.snapshotFallback')
      const client = useSnapshots ? createSonarSnapshotReader() : live

      server.decorate('server', 'sonar', client)
      server.decorate('request', 'sonar', () => client, { apply: true })

      if (useSnapshots) {
        logInfo({
          logger: server.logger,
          journey: 'SONAR',
          entity: 'SNAPSHOT-FALLBACK',
          fn: 'register',
          message: 'ENABLED',
          event: { category: 'configuration', action: 'snapshot-fallback' }
        })
      } else {
        server.events.on('start', () => {
          // Diagnostic only — a bad token never blocks startup.
          void live.validateToken()
        })
      }
    }
  }
}
