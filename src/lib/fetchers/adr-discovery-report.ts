import type { DiscoveredAdrDirs } from './adr-dir-discovery.js';

/**
 * One line per thing ADR discovery left unread, naming how many and where. Shared by the import's scope note and by the
 * `--strict` exit code, so the two can never disagree about whether something was cut.
 */
export function discoveryCuts(d: DiscoveredAdrDirs): string[] {
  const out: string[] = [];
  if (d.stoppedAtVisited !== undefined) {
    const nv = d.notVisited;
    const where = nv
      ? `: at least ${nv.count} more director${nv.count === 1 ? 'y' : 'ies'} not visited (${nv.first.join(', ')}${nv.count > nv.first.length ? ` and ${nv.count - nv.first.length} more` : ''})`
      : '';
    out.push(`scan stopped at ${d.stoppedAtVisited} dirs${where}; git could not list this folder (not a git repo, git missing, or the folder is gitignored), so the bounded walk was used`);
  }
  if (d.depthSkipped.length > 0) out.push(`ADR folders deeper than 6 levels not read: ${d.depthSkipped.join(', ')}`);
  else if (d.depthLimited) out.push('deeper than 6 levels not scanned');
  if (d.nonUtf8.length > 0) {
    out.push(`${d.nonUtf8.length} file name${d.nonUtf8.length === 1 ? '' : 's'} that ${d.nonUtf8.length === 1 ? 'is' : 'are'} not UTF-8 skipped: ${d.nonUtf8.join(', ')}`);
  }
  if (d.submodules.length > 0) {
    const n = d.submodules.length;
    out.push(`${n} git submodule${n === 1 ? '' : 's'} not scanned (run the import inside ${n === 1 ? 'it' : 'each'}): ${d.submodules.join(', ')}`);
  }
  if (d.nestedRepos.length > 0) {
    const n = d.nestedRepos.length;
    out.push(`${n} nested git repo${n === 1 ? '' : 's'} not scanned (run the import inside ${n === 1 ? 'it' : 'each'}): ${d.nestedRepos.join(', ')}`);
  }
  for (const { pattern, why } of d.configuredUnused) {
    out.push(why === 'refused' ? `configured ADR pattern git could not use: ${pattern}` : `configured ADR pattern matched no doc file: ${pattern}`);
  }
  if (d.configuredNotApplied) out.push('configured ADR patterns not applied: git could not list this folder');
  return out;
}
