/** Pure mapping of SonarCloud measures and metric keys; no I/O. */

// Overall (whole-branch) metrics shown on a repository's main branch.
export const BRANCH_METRIC_KEYS = [
  'alert_status',
  'reliability_rating',
  'security_rating',
  'sqale_rating',
  'coverage',
  'bugs',
  'vulnerabilities',
  'code_smells',
  'security_hotspots',
  'duplicated_lines_density',
  'ncloc'
]

// New-code metrics — the meaningful figures for a single pull request.
export const PR_METRIC_KEYS = [
  'alert_status',
  'reliability_rating',
  'security_rating',
  'sqale_rating',
  'new_coverage',
  'new_bugs',
  'new_vulnerabilities',
  'new_code_smells',
  'new_violations',
  'new_security_hotspots',
  'new_duplicated_lines_density',
  'new_lines',
  'new_sqale_debt_ratio',
  'new_software_quality_blocker_issues',
  'new_software_quality_high_issues'
]

const RATING_LETTER = { 1: 'A', 2: 'B', 3: 'C', 4: 'D', 5: 'E' }

export function toNumber(value) {
  if (value == null) {
    return null
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function ratingLetter(value) {
  return value == null ? null : (RATING_LETTER[Math.round(value)] ?? null)
}

/** Flattens a measures/component response into `{ metricKey: number|null }`. */
export function flattenMeasures(response) {
  const measures = response?.component?.measures ?? []
  return Object.fromEntries(
    measures.map((measure) => {
      const raw =
        measure.value ?? measure.period?.value ?? measure.periods?.[0]?.value
      return [
        measure.metric,
        measure.metric === 'alert_status' ? (raw ?? null) : toNumber(raw)
      ]
    })
  )
}

/** The last value of each metric in a `measures/search_history` response. */
export function historyMeasures(response) {
  return Object.fromEntries(
    (response?.measures ?? []).map(({ metric, history = [] }) => {
      const raw = history.at(-1)?.value
      return [metric, metric === 'alert_status' ? (raw ?? null) : toNumber(raw)]
    })
  )
}

// Sonar Web API v1 datetime parameters take `yyyy-MM-ddTHH:mm:ss+0000`.
const ISO_SECONDS_LENGTH = 'yyyy-MM-ddTHH:mm:ss'.length
export function sonarDateTime(date) {
  return `${date.toISOString().slice(0, ISO_SECONDS_LENGTH)}+0000`
}

export function mapGateStatus(status) {
  switch ((status ?? '').toUpperCase()) {
    case 'OK':
      return 'passed'
    case 'WARN':
      return 'warning'
    case 'ERROR':
      return 'failed'
    default:
      return 'none'
  }
}

export function ratingsFrom(measures) {
  return {
    reliability: ratingLetter(measures.reliability_rating),
    security: ratingLetter(measures.security_rating),
    maintainability: ratingLetter(measures.sqale_rating)
  }
}

/** The headline measures shown on each portfolio card. */
export function overviewMeasures(measures = {}) {
  return {
    coverage: toNumber(measures.coverage),
    bugs: toNumber(measures.bugs),
    vulnerabilities: toNumber(measures.vulnerabilities)
  }
}
