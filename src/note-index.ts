import type { CachedMetadata } from 'obsidian';

/**
 * True only when Obsidian's index of a note rules out an event_id property.
 * Properties it could not parse are not ruled out, so the scan can report them.
 */
export function indexLacksEventId(file: { mtime: number; size: number }, indexed: { mtime: number; size: number } | undefined,
  cache: CachedMetadata | null): boolean {
  if (!cache || !indexed || indexed.mtime !== file.mtime || indexed.size !== file.size) return false;
  if (cache.frontmatter) return !('event_id' in cache.frontmatter);
  const first = cache.sections?.[0]?.type;
  return first !== 'yaml' && first !== 'thematicBreak';
}
