import { normalizePath, TFile, type App, type Plugin } from 'obsidian';
import { indexLacksEventId } from './note-index';
import type { RecoveryJournal, StoreIO } from './store';
import type { StoredState } from './state';

/** Create the folders above `path` that do not exist yet. */
export async function ensureParentFolder(app: App, path: string): Promise<void> {
  let folder = '';
  for (const part of path.split('/').slice(0, -1)) {
    folder = folder ? `${folder}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(folder)) await app.vault.createFolder(folder);
  }
}

/** Vault backed compare-and-swap adapter. The store serializes transactions above it. */
export function createObsidianStoreIO(app: App, plugin: Plugin): StoreIO {
  const journalPath = `${plugin.manifest.dir ?? `${app.vault.configDir}/plugins/${plugin.manifest.id}`}/recovery.json`;
  const fileAt = (path: string): TFile | null => {
    const file = app.vault.getAbstractFileByPath(path);
    if (file === null) return null;
    if (!(file instanceof TFile)) throw new Error(`Expected Markdown file: ${path}`);
    return file;
  };
  const read = async (path: string): Promise<string | null> => {
    const file = fileAt(path);
    return file ? app.vault.read(file) : null;
  };
  const ensureParent = (path: string): Promise<void> => ensureParentFolder(app, path);
  const adapter = app.vault.adapter;
  // A replacement TFile gets a new token even at the same path. Invalidate on
  // modify even when Windows reports the same timestamp and file size.
  const revisions = new WeakMap<TFile, { mtime: number; size: number }>();
  plugin.registerEvent(app.vault.on('modify', file => {
    if (file instanceof TFile) revisions.delete(file);
  }));
  // Changed files whose new index has not arrived; the size and time alone may not tell on Windows.
  const unindexed = new WeakSet<TFile>();
  plugin.registerEvent(app.vault.on('modify', file => { if (file instanceof TFile) unindexed.add(file); }));
  plugin.registerEvent(app.metadataCache.on('changed', file => { unindexed.delete(file); }));
  return {
    read,
    lacksEventId(path) {
      const file = fileAt(path);
      if (!file || unindexed.has(file)) return false;
      // Obsidian keeps the version it indexed at runtime but leaves it out of its typings.
      const indexed = (app.metadataCache as { fileCache?: Record<string, { mtime: number; size: number } | undefined> }).fileCache?.[path];
      return indexLacksEventId(file.stat, indexed, app.metadataCache.getFileCache(file));
    },
    markdownRevision(path) {
      const file = fileAt(path);
      if (!file) return undefined;
      const revision = revisions.get(file);
      const { mtime, size } = file.stat;
      if (revision && revision.mtime === mtime && revision.size === size) return revision;
      const current = { mtime, size };
      revisions.set(file, current);
      return current;
    },
    async write(path, before, after) {
      // `process` compares the content itself; reading first would open the file once more.
      if (before === null || after === null || before === after) {
        if (await read(path) !== before) throw new Error(`Note changed before write: ${path}`);
        if (before === after) return;
      }
      if (after === null) {
        const file = fileAt(path);
        if (file) await app.fileManager.trashFile(file);
      } else if (before === null) {
        await ensureParent(path);
        await app.vault.create(path, after);
      } else {
        const file = fileAt(path);
        if (!file) throw new Error(`Note disappeared before write: ${path}`);
        await app.vault.process(file, current => {
          if (current !== before) throw new Error(`Note changed before write: ${path}`);
          return after;
        });
      }
    },
    async listMarkdown() { return app.vault.getMarkdownFiles().map(file => file.path); },
    async loadData() { return (await plugin.loadData() as StoredState | null) ?? null; },
    async saveData(state) { await plugin.saveData(state); },
    async loadJournal() {
      if (!await adapter.exists(journalPath)) return null;
      return JSON.parse(await adapter.read(journalPath)) as RecoveryJournal;
    },
    async saveJournal(journal) {
      const parent = normalizePath(journalPath.slice(0, journalPath.lastIndexOf('/')));
      if (!await adapter.exists(parent)) await adapter.mkdir(parent);
      await adapter.write(journalPath, JSON.stringify(journal));
    },
    async clearJournal() { if (await adapter.exists(journalPath)) await adapter.remove(journalPath); },
  };
}
