import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import { EventNoteService } from '../src/events';
import { indexLacksEventId } from '../src/note-index';
import { OpenTracker } from '../src/open-progress';
import { DEFAULT_SETTINGS } from '../src/settings';
import { freshState, type StoredState } from '../src/state';
import { CalendarStore, type RecoveryJournal, type StoreIO } from '../src/store';
import type { CalendarEvent } from '../src/types';

/** Logs every operation a real vault would send to the disk. */
class LoggingVault implements StoreIO {
  files = new Map<string, string>();
  log: string[] = [];
  journal: RecoveryJournal | null = null;
  lacking = new Set<string>();
  failSave = false;
  async read(path: string) { const text = this.files.get(path); if (text !== undefined) this.log.push(`read ${path}`); return text ?? null; }
  async write(path: string, before: string | null, after: string | null) {
    assert.equal(this.files.get(path) ?? null, before);
    this.log.push(`write ${path}`);
    if (after === null) this.files.delete(path); else this.files.set(path, after);
  }
  markdownRevision(path: string) { return this.files.get(path); }
  lacksEventId(path: string) { return this.lacking.has(path); }
  async listMarkdown() { return [...this.files.keys()]; }
  async loadData(): Promise<StoredState | null> { return null; }
  async saveData() { if (this.failSave) throw new Error('save failed'); this.log.push('save'); }
  async loadJournal() { return this.journal; }
  async saveJournal(journal: RecoveryJournal) { this.log.push('journal'); this.journal = journal; }
  async clearJournal() { this.journal = null; }
}

const event: CalendarEvent = { id: 'work|u1|', sourceId: 'work', uid: 'u1', title: 'Standup',
  start: '2026-09-16T10:00:00+08:00', end: '2026-09-16T11:00:00+08:00', allDay: false };

function setup(io = new LoggingVault()) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.eventPattern = '[events]/{title}';
  settings.timeZone = 'Asia/Taipei';
  const store = new CalendarStore(io, freshState(settings));
  const hooks: { opened?: (path: string) => void } = {};
  const app = {
    vault: { getAbstractFileByPath: (path: string) => io.files.has(path) ? { path, extension: 'md' } : null },
    workspace: { getLeaf: () => ({ openFile: async (file: { path: string }) => { io.log.push(`open ${file.path}`); hooks.opened?.(file.path); } }) },
  } as unknown as App;
  return { io, store, hooks, notes: new EventNoteService(app, store, () => store.state.settings) };
}

test('a missing Event Note is shown before the Daily Note and the state are written', async () => {
  const { io, store, notes } = setup();
  const steps: string[] = [];
  const path = await notes.openEvent(event, undefined, undefined, step => { if (steps.at(-1) !== step) steps.push(step); });
  assert.deepEqual(io.log.slice(0, 2), [`write ${path}`, `open ${path}`]);
  assert.deepEqual(steps, ['queue', 'search', 'create', 'open', 'link']);
  const link = store.state.noteLinks[event.id];
  assert.equal(link.eventPath, path);
  assert.match(io.files.get(link.dailyPath)!, /Standup/);
  assert.equal(store.state.pathTypes[path.toLowerCase()].ownerId, event.id);
  assert.equal(io.journal, null);
});

test('opening an unchanged linked note writes nothing', async () => {
  const { io, notes } = setup();
  const path = await notes.openEvent(event);
  io.log = [];
  await notes.openEvent(event);
  assert.ok(io.log.includes(`open ${path}`));
  assert.deepEqual(io.log.filter(entry => !/^(read|open) /.test(entry)), []);
});

test('notes the index rules out are not read, and reading the others is reported', async () => {
  const { io, notes } = setup();
  for (let index = 0; index < 50; index++) { io.files.set(`n${index}.md`, 'text'); if (index >= 3) io.lacking.add(`n${index}.md`); }
  const counts: string[] = [];
  await notes.openEvent(event, undefined, undefined, (_step, detail) => { if (detail?.total) counts.push(`${detail.done}/${detail.total}`); });
  assert.equal(io.log.filter(entry => /^read n/.test(entry)).length, 3);
  assert.deepEqual(counts, ['1/3', '2/3', '3/3']);
});

test('a failed link keeps the shown note, and the next open completes it without a duplicate', async () => {
  const { io, store, notes } = setup();
  io.failSave = true;
  await assert.rejects(notes.openEvent(event), /The Event Note is at .*save failed/);
  assert.equal(store.state.noteLinks[event.id], undefined);
  io.failSave = false;
  const path = await notes.openEvent(event);
  assert.equal(store.state.noteLinks[event.id].eventPath, path);
  assert.equal([...io.files.values()].filter(text => text.includes('event_id:')).length, 1);
});

test('a note renamed before it is linked is not created again', async () => {
  const { io, store, hooks, notes } = setup();
  hooks.opened = path => { io.files.set('events/Renamed.md', io.files.get(path)!); io.files.delete(path); hooks.opened = undefined; };
  await notes.openEvent(event);
  assert.deepEqual([...io.files.keys()], ['events/Renamed.md']);
  assert.equal(await notes.openEvent(event), 'events/Renamed.md');
  assert.equal(store.state.noteLinks[event.id].eventPath, 'events/Renamed.md');
});

test('a rescan does not read unchanged Event Notes again', async () => {
  const { io, notes } = setup();
  const local = await notes.createLocal({ title: 'Focus', start: event.start, end: event.end });
  await notes.scanEvents();
  io.log = [];
  assert.deepEqual((await notes.scanEvents()).map(item => item.id), [local.id]);
  assert.deepEqual(io.log, []);
});

test('the index rules out a note only when it is current and its properties were read', () => {
  const stat = { mtime: 1, size: 2 };
  assert.equal(indexLacksEventId(stat, stat, {}), true);
  assert.equal(indexLacksEventId(stat, stat, { frontmatter: { tags: [] } }), true);
  assert.equal(indexLacksEventId(stat, stat, { frontmatter: { event_id: 'x' } }), false);
  assert.equal(indexLacksEventId(stat, { mtime: 0, size: 2 }, {}), false);
  assert.equal(indexLacksEventId(stat, undefined, {}), false);
  assert.equal(indexLacksEventId(stat, stat, null), false);
  const position = { start: { line: 0, col: 0, offset: 0 }, end: { line: 1, col: 0, offset: 1 } };
  assert.equal(indexLacksEventId(stat, stat, { sections: [{ type: 'yaml', position }] }), false);
});

test('the tracker times each step and names what failed', () => {
  let now = 0;
  const tracker = new OpenTracker(() => now);
  tracker.step('search'); tracker.step('search', { done: 4, total: 9 });
  now = 1500; tracker.step('create', { path: 'a.md' });
  now = 4000;
  let view = tracker.view();
  assert.equal(view.title, 'Opening Event Note…');
  assert.deepEqual(view.rows.map(row => [row.detail, row.seconds, row.state]), [['Read 4 of 9 notes', '1.5 s', 'done'], ['a.md', '2.5 s', 'running']]);
  tracker.step('open'); tracker.step('link');
  assert.equal(tracker.view().title, 'Event Note opened, finishing up…');
  tracker.fail(new Error('EPERM'));
  view = tracker.view();
  assert.deepEqual([view.title, view.error, view.rows.at(-1)!.state], ['Event Note opened, but not linked', 'EPERM', 'failed']);
});
