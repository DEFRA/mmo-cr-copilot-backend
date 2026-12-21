import { ensureProjectBoard, discoverProjectBoards } from './jira-boards.js'

describe('#jira-boards', () => {
  let server
  let db
  let seq = 0
  const NOW = new Date('2026-12-21T12:00:00.000Z')

  beforeAll(async () => {
    const { createServer } = await import('#/server.js')
    server = await createServer()
    await server.initialize()
    db = server.db
  })

  afterAll(async () => {
    await server.stop({ timeout: 1000 })
  })

  // A project with a fresh slug, so the hourly throttle never carries over between tests.
  async function makeProject(jira = {}) {
    seq += 1
    const slug = `BD${seq}`
    await db.collection('projects').insertOne({
      slug,
      archivedAt: null,
      jira: { projectKeys: ['CRAR'], ...jira }
    })
    return db.collection('projects').findOne({ slug })
  }
  const client = (boards, configured = true) => ({
    isConfigured: () => configured,
    discoverBoards: vi.fn(async () =>
      typeof boards === 'function' ? boards() : boards
    )
  })
  const stored = async (project) =>
    (await db.collection('projects').findOne({ slug: project.slug })).jira

  describe('#discoverProjectBoards', () => {
    test('Should merge boards across keys by id', async () => {
      const jira = {
        discoverBoards: vi.fn(async (key) =>
          key === 'A'
            ? [{ id: 1, label: 'One' }]
            : [
                { id: 1, label: 'One' },
                { id: 2, label: 'Two' }
              ]
        )
      }

      await expect(discoverProjectBoards(jira, ['A', 'B'])).resolves.toEqual([
        { id: 1, label: 'One' },
        { id: 2, label: 'Two' }
      ])
    })
  })

  describe('#ensureProjectBoard', () => {
    test('Should detect a single scrum board', async () => {
      const project = await makeProject()

      const board = await ensureProjectBoard({
        db,
        client: client([{ id: 7, label: 'CRAR board' }]),
        project,
        now: NOW
      })

      expect(board).toEqual({ id: 7, label: 'CRAR board' })
      expect(await stored(project)).toMatchObject({
        boardId: 7,
        boardLabel: 'CRAR board',
        boardSource: 'detected'
      })
    })

    test('Should leave the project alone with several boards or none', async () => {
      const several = await makeProject()
      const none = await makeProject()

      await ensureProjectBoard({
        db,
        client: client([
          { id: 1, label: 'A' },
          { id: 2, label: 'B' }
        ]),
        project: several,
        now: NOW
      })
      await ensureProjectBoard({
        db,
        client: client([]),
        project: none,
        now: NOW
      })

      expect(await stored(several)).not.toHaveProperty('boardId')
      expect(await stored(none)).not.toHaveProperty('boardId')
    })

    test.each(['admin', 'none'])(
      'Should never change a board chosen as %s',
      async (boardSource) => {
        const project = await makeProject({ boardSource })
        const jira = client([{ id: 7, label: 'B' }])

        const board = await ensureProjectBoard({
          db,
          client: jira,
          project,
          now: NOW,
          force: true
        })

        expect(board).toBeNull()
        expect(jira.discoverBoards).not.toHaveBeenCalled()
        expect(await stored(project)).not.toHaveProperty('boardId')
      }
    )

    test('Should not overwrite an admin choice made during discovery', async () => {
      const project = await makeProject()
      const jira = client(async () => {
        await db
          .collection('projects')
          .updateOne(
            { slug: project.slug },
            { $set: { 'jira.boardSource': 'none' } }
          )
        return [{ id: 7, label: 'B' }]
      })

      const board = await ensureProjectBoard({
        db,
        client: jira,
        project,
        now: NOW
      })

      expect(board).toBeNull()
      expect(await stored(project)).not.toHaveProperty('boardId')
    })

    test('Should skip without keys or when Jira is not configured', async () => {
      const keyless = await makeProject({ projectKeys: [] })
      const off = await makeProject()
      const jira = client([{ id: 7, label: 'B' }])

      await ensureProjectBoard({ db, client: jira, project: keyless, now: NOW })
      await ensureProjectBoard({
        db,
        client: client([{ id: 7, label: 'B' }], false),
        project: off,
        now: NOW
      })

      expect(jira.discoverBoards).not.toHaveBeenCalled()
      expect(await stored(off)).not.toHaveProperty('boardId')
    })

    test('Should check at most hourly unless forced', async () => {
      const project = await makeProject()
      const jira = client([])

      await ensureProjectBoard({ db, client: jira, project, now: NOW })
      await ensureProjectBoard({
        db,
        client: jira,
        project,
        now: new Date(NOW.getTime() + 60_000)
      })
      await ensureProjectBoard({
        db,
        client: jira,
        project,
        now: new Date(NOW.getTime() + 61_000),
        force: true
      })
      await ensureProjectBoard({
        db,
        client: jira,
        project,
        now: new Date(NOW.getTime() + 3_700_000)
      })

      expect(jira.discoverBoards).toHaveBeenCalledTimes(3)
    })

    test('Should warn and change nothing on a Jira error', async () => {
      const project = await makeProject()
      const logger = { warn: vi.fn() }
      const jira = client(() => {
        throw new Error('down')
      })

      const board = await ensureProjectBoard({
        db,
        client: jira,
        project,
        logger,
        now: NOW
      })

      expect(board).toBeNull()
      expect(logger.warn.mock.calls[0][0].event.reason).toBe(
        'boards-unavailable'
      )
      expect(await stored(project)).not.toHaveProperty('boardId')
    })
  })
})
