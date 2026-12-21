# 0016. Sprints from Jira boards

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

Sprint windows drive the period filter, live labels, sprint trends and the Delivery Quadrant baseline.
Until now they came from a hand-set fixed cadence (`sprintCalendar`), and `jira.boardId` could be sent
by hand on a project write. [ADR 0003](0003-jira-cloud-integration.md) left open whether sprints always
come from Jira boards or a fixed cadence per project. Teams that already run sprints in Jira want the
real sprint names and dates, including the gaps between sprints.

## Decision

This closes the open point on sprints in ADR 0003: **a Jira scrum board is the source when one is
known; the fixed cadence is the fallback.**

1. **Board fields.** `jira` gains `boardId`, `boardLabel` (the Jira board name, max 255) and
   `boardSource`: `detected` (discovery chose it; discovery may replace or clear it later), `admin`
   (an admin chose it; discovery never changes it) or `none` (an admin chose a fixed period; discovery
   never sets a board). Absent means never decided.
2. **Discovery.** `ensureProjectBoard` lists the scrum boards of every project key, keeps those located
   in the key's project, and de-duplicates by id. With exactly one board it sets `detected`; with none
   or several it changes nothing (several means an admin chooses). It runs at most hourly per project
   from the lazy Jira refresh, and once after a project create or Jira key change. It is fire and
   forget: a Jira error is logged as a warning and never fails a request.
3. **Admin choice.** `GET /api/projects/{slug}/jira/boards` lists boards live (`502` when Jira fails).
   `PUT /api/projects/{slug}/jira/board` with `{ boardId }` verifies the board is a scrum board of the
   project (`400` otherwise) and sets `admin`; `{ boardId: null }` sets `none`. Both audit
   `sprint-source.updated`. `boardId` is no longer accepted on project create or update.
4. **Cache.** Board sprints (`active,closed,future`) are cached in `jira-sprints` (unique
   `{ boardId, sprintId }`, index `{ boardId, startDate: -1 }`), keeping sprints whose `originBoardId`
   is the board or absent. A board's cache is stale after 10 minutes; a refresh upserts each sprint,
   deletes the ones Jira no longer returns, and is shared between concurrent callers. Page loads read
   the cache and do not page through Jira while it is fresh.
5. **`GET /sprints` shape.** `{ source: 'jira' | 'cadence', board, sprints }`, newest first, at most
   `count`. Each sprint is `{ id, index, label, start, end, state }`. With Jira, the first element is the
   active sprint (the latest-starting when several run in parallel), or a **"Between sprints"** gap
   window (`state: 'gap'`) running from the last closed sprint's end to the next future sprint's start,
   or the next UTC midnight; then closed sprints by start date descending. An overdue sprint Jira still
   calls active ends at the next UTC midnight. No sprint is returned with `end <= start`.
6. **Fallback.** The cadence (`state: 'cadence'`, `board: null`) is used when no board is set, Jira is
   not configured, no sprint has started, or Jira fails with nothing cached. A Jira failure with a
   cache serves the cache. Both log a warning with reason `sprints-unavailable`.
7. **Delivery Quadrant baseline.** With a board and enough cached sprints, the baseline ends at the end
   of the Nth Jira sprint starting at or after the first pull request; otherwise the cadence applies.
   It reads only the cache.

**Amends [ADR 0013](0013-editable-jira-project-key.md):** a Jira key change also unsets
`jira.boardLabel` and `jira.boardSource` (and always unsets `jira.boardId`), so discovery runs again.

## Consequences

- Sprint names and dates match Jira, and the gap between sprints is visible.
- The `/sprints` response shape changed: `mmo-cr-copilot-dashboard` must change with it, and this
  repository lands first.
- Jira needs the **Browse projects** permission; a scoped token needs `read:board-scope:jira-software`,
  `read:project:jira` and `read:sprint:jira-software`.
- Sprints can be up to 10 minutes stale.
- The hand-set sprint period stays and remains the fallback.

## Alternatives considered

- **Admin-only board choice** — more clicks for the common single-board project.
- **Live Jira call on every page load** — slow and rate-limit prone.
- **Drop the cadence** — projects without Jira would have no sprints.

## References

- [ADR 0003](0003-jira-cloud-integration.md), [ADR 0012](0012-lazy-pr-scoped-jira-fetch.md),
  [ADR 0013](0013-editable-jira-project-key.md)
