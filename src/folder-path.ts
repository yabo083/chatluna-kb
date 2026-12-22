/**
 * Pure folder-path helpers shared by the KB store, HTTP routes and migration
 * scripts. Folder paths are virtual taxonomy labels (for example the legacy
 * weknora `knowledges.folder_path`), never filesystem paths.
 */

export const MAX_FOLDER_PATH_CHARS = 300
export const MAX_FOLDER_SUMMARIES = 2000

export interface KbFolderSummary {
  path: string
  directCount: number
  totalCount: number
}

interface MutableFolderSummary {
  path: string
  directCount: number
  totalCount: number
}

/** Normalize arbitrary legacy folder text into `a/b/c` form (empty when absent). */
export function normalizeFolderPath(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const unified = raw.replace(/\\/gu, '/')
  const segments: string[] = []
  for (const rawSegment of unified.split('/')) {
    const cleaned = rawSegment.replace(/[\u0000-\u001f\u007f]/gu, '').trim()
    if (cleaned !== '') segments.push(cleaned)
  }
  const joined = segments.join('/')
  if (joined.length <= MAX_FOLDER_PATH_CHARS) return joined
  return joined.slice(0, MAX_FOLDER_PATH_CHARS).replace(/\/+$/u, '')
}

/** Empty filter matches everything; otherwise match the folder itself or any descendant. */
export function folderMatches(folderPath: string, filter: string): boolean {
  if (filter === '') return true
  return folderPath === filter || folderPath.startsWith(`${filter}/`)
}

/**
 * Build a folder tree summary (including intermediate ancestors) from document
 * folder paths. Counts are document counts; each entry in `folderPaths`
 * represents one document. Folder nodes are deduped, capped at 2000 entries and
 * 300 characters per path.
 */
export function summarizeFolders(folderPaths: readonly string[]): KbFolderSummary[] {
  const folders = new Map<string, MutableFolderSummary>()
  for (const rawPath of folderPaths) {
    const normalized = normalizeFolderPath(rawPath)
    if (normalized === '' || normalized.length > MAX_FOLDER_PATH_CHARS) continue
    const segments = normalized.split('/')
    let full = ''
    let leaf: MutableFolderSummary | undefined
    for (const segment of segments) {
      full = full === '' ? segment : `${full}/${segment}`
      if (full.length > MAX_FOLDER_PATH_CHARS) {
        leaf = undefined
        break
      }
      let entry = folders.get(full)
      if (entry === undefined) {
        if (folders.size >= MAX_FOLDER_SUMMARIES) {
          leaf = undefined
          break
        }
        entry = { path: full, directCount: 0, totalCount: 0 }
        folders.set(full, entry)
      }
      entry.totalCount += 1
      leaf = entry
    }
    if (leaf !== undefined && leaf.path === normalized) leaf.directCount += 1
  }
  return [...folders.values()]
    .map((entry) => ({ path: entry.path, directCount: entry.directCount, totalCount: entry.totalCount }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}
