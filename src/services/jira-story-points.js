import { logWarn } from '#/common/helpers/logging/trace-log.js'
import { DAY_MS } from '#/common/helpers/time.js'
import { PROJECTS_COLLECTION } from '#/services/projects.js'

const DETECT_EVERY_MS = DAY_MS
const time = (value) => (value ? new Date(value).getTime() : 0)

/** The project's story points field: the admin's choice, else detected from Jira at most daily. */
export async function resolveStoryPointsField({
  db,
  client,
  project,
  logger,
  now = new Date()
}) {
  const jira = project.jira ?? {}
  const current = jira.storyPointsField ?? null
  if (jira.storyPointsFieldSource === 'admin') {
    return current
  }
  const detectedAt = time(jira.storyPointsFieldDetectedAt)
  if (detectedAt && now.getTime() - detectedAt < DETECT_EVERY_MS) {
    return current
  }
  try {
    const detected = await client.getStoryPointsFieldId()
    await db.collection(PROJECTS_COLLECTION).updateOne(
      { slug: project.slug, 'jira.storyPointsFieldSource': { $ne: 'admin' } },
      {
        $set: {
          'jira.storyPointsField': detected,
          'jira.storyPointsFieldSource': 'detected',
          'jira.storyPointsFieldDetectedAt': now
        }
      }
    )
    if (!detected) {
      logWarn({
        logger,
        journey: 'JIRA-SYNC',
        reference: project.slug,
        entity: 'STORY-POINTS-FIELD',
        fn: 'resolveStoryPointsField',
        message: 'NOT-FOUND',
        event: {
          category: 'api',
          action: 'jira-field-detect',
          outcome: 'failure',
          reason: 'field-not-found'
        }
      })
    }
    return detected
  } catch (err) {
    logWarn({
      logger,
      journey: 'JIRA-SYNC',
      reference: project.slug,
      entity: 'STORY-POINTS-FIELD',
      fn: 'resolveStoryPointsField',
      message: 'FAILURE',
      data: { errorCode: err?.code ?? err?.name },
      event: {
        category: 'api',
        action: 'jira-field-detect',
        outcome: 'failure',
        reason: 'detect-failed'
      }
    })
    return current
  }
}
