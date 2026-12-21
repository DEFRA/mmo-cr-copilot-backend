const SPRINT_SCOPE_COLLECTION = 'jira-sprint-scope'
const DUPLICATE_KEY_ERROR = 11000

const toDate = (value) => (value ? new Date(value) : null)

// Every issue key in a sprint, following Jira's page tokens.
async function sprintIssueKeys(client, sprintId, nextPageToken) {
  const page = await client.searchIssues(`sprint = ${sprintId}`, {
    fields: ['key'],
    expand: '',
    nextPageToken
  })
  const keys = (page.issues ?? []).map((issue) => issue.key)
  if (page.isLast !== false || !page.nextPageToken) {
    return keys
  }
  return [
    ...keys,
    ...(await sprintIssueKeys(client, sprintId, page.nextPageToken))
  ]
}

async function recordSprintScope({ scope, client, project, sprint }) {
  if (await scope.findOne({ sprintId: sprint.id })) {
    return
  }
  const issueKeys = await sprintIssueKeys(client, sprint.id)
  try {
    await scope.insertOne({
      sprintId: sprint.id,
      projectSlug: project.slug,
      name: sprint.name,
      startDate: toDate(sprint.startDate),
      endDate: toDate(sprint.endDate),
      issueKeys,
      capturedAt: new Date()
    })
  } catch (err) {
    if (err?.code !== DUPLICATE_KEY_ERROR) {
      throw err
    }
  }
}

/**
 * Records the issues in each active sprint the first time it is seen, so
 * sprint predictability compares delivery against the scope committed at start.
 */
export async function captureSprintScope({ db, client, project }) {
  const sprints = await client.getBoardSprints(project.jira.boardId)
  const scope = db.collection(SPRINT_SCOPE_COLLECTION)
  const active = sprints.filter(
    (sprint) => sprint.state === 'active' && Number.isInteger(sprint.id)
  )
  await Promise.all(
    active.map((sprint) =>
      recordSprintScope({ scope, client, project, sprint })
    )
  )
}
