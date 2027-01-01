/**
 * How each connector is named in the capture report, and what one of its items
 * IS. One writer for two readers - `align setup` (buildSources) and every
 * `align connect <x>` - so one command cannot say "PRs and issues" while another says
 * "items" for the same connector (code-style.md, two writers of one fact). A count with no noun is
 * a number nobody can check, which is why the noun is a required half of every entry.
 *
 * Keyed by connector id, the same id `src/commands/import/<id>.ts` carries; a parity
 * test holds the two sets equal.
 */
export const CAPTURE_SOURCES = {
  git: { label: 'Git', unit: 'commits', one: 'commit' },
  docs: { label: 'Repo docs', unit: 'ADRs and sections', one: 'ADR or section' },
  github: { label: 'GitHub', unit: 'PRs and issues', one: 'PR or issue' },
  jira: { label: 'Jira', unit: 'issues', one: 'issue' },
  confluence: { label: 'Confluence', unit: 'pages', one: 'page' },
  slack: { label: 'Slack', unit: 'threads', one: 'thread' },
  teams: { label: 'Microsoft Teams', unit: 'messages', one: 'message' },
  zoom: { label: 'Zoom', unit: 'recordings', one: 'recording' },
  gitlab: { label: 'GitLab', unit: 'merge requests', one: 'merge request' },
  linear: { label: 'Linear', unit: 'issues', one: 'issue' },
  notion: { label: 'Notion', unit: 'pages', one: 'page' },
  sessions: { label: 'Agent sessions', unit: 'decisions', one: 'decision' },
  mirsad: { label: 'MIRSAD', unit: 'decisions', one: 'decision' },
  nightshift: { label: 'nightshift', unit: 'decisions', one: 'decision' },
  'adr-guard': { label: 'ADR Guard', unit: 'replacements', one: 'replacement' },
} as const satisfies Record<string, { label: string; unit: string; one: string }>;
