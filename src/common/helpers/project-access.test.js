import {
  PROJECT_ROLES,
  hasRole,
  assertProjectRole,
  isDashboardAdmin,
  resolveProjectRole
} from '#/common/helpers/project-access.js'

const project = { slug: 'CRAR' }

describe('#project-access', () => {
  describe('#resolveProjectRole', () => {
    test('Should make a dashboard admin an admin of every project', () => {
      const user = { roles: ['Dashboard.Admin'] }

      expect(resolveProjectRole(user, project)).toBe(
        PROJECT_ROLES.dashboardAdmin
      )
      expect(resolveProjectRole(user, {})).toBe(PROJECT_ROLES.dashboardAdmin)
    })

    test.each([
      ['project-admin', PROJECT_ROLES.admin],
      ['project-user', PROJECT_ROLES.user]
    ])('Should resolve a %s mapping for the project', (mapped, expected) => {
      expect(
        resolveProjectRole({ projectRoles: { CRAR: mapped } }, project)
      ).toBe(expected)
    })

    test.each([
      ['no mappings', {}, project],
      [
        'a mapping for another project',
        { projectRoles: { FES: 'project-admin' } },
        project
      ],
      ['an unknown mapped role', { projectRoles: { CRAR: 'owner' } }, project],
      ['group names alone', { groups: ['CRAR-Admin'] }, project],
      ['no project', { projectRoles: { CRAR: 'project-user' } }, undefined]
    ])('Should deny by default with %s', (_, user, target) => {
      expect(resolveProjectRole(user, target)).toBeNull()
    })

    test('Should not treat the Dashboard.User role as access', () => {
      expect(
        resolveProjectRole({ roles: ['Dashboard.User'] }, project)
      ).toBeNull()
    })
  })

  describe('#hasRole', () => {
    test('Should order the roles', () => {
      expect(hasRole(PROJECT_ROLES.dashboardAdmin, PROJECT_ROLES.admin)).toBe(
        true
      )
      expect(hasRole(PROJECT_ROLES.admin, PROJECT_ROLES.user)).toBe(true)
      expect(hasRole(PROJECT_ROLES.user, PROJECT_ROLES.admin)).toBe(false)
      expect(hasRole(null, PROJECT_ROLES.user)).toBe(false)
    })
  })

  describe('#isDashboardAdmin', () => {
    test('Should only trust the Dashboard.Admin role', () => {
      expect(isDashboardAdmin({ roles: ['Dashboard.Admin'] })).toBe(true)
      expect(isDashboardAdmin({ roles: ['Dashboard.User'] })).toBe(false)
      expect(isDashboardAdmin(null)).toBe(false)
    })
  })

  describe('#assertProjectRole', () => {
    test('Should log an access denial without the caller object id', () => {
      const oid = '55555555-5555-4555-8555-555555555555'
      const logger = { warn: vi.fn() }
      const request = {
        logger,
        auth: { credentials: { oid, roles: [], projectRoles: {} } }
      }

      expect(() => assertProjectRole(request, project)).toThrow(
        "Project 'CRAR' not found"
      )

      const [fields, message] = logger.warn.mock.calls[0]
      expect(message).toMatch(
        /^\[AUTHORIZATION\]\[PROJECT-ACCESS\]\[logDenied\]\[FAILURE\]/
      )
      expect(fields.event).toMatchObject({
        category: 'iam',
        action: 'project-access',
        outcome: 'failure',
        reason: 'project'
      })
      expect(fields.user).toBeUndefined()
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(oid)
    })
  })
})
