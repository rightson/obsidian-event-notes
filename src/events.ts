import type { App, TAbstractFile, TFile, WorkspaceLeaf } from 'obsidian';
import { dateAt, eventCalendarDate, weekInfo } from './date';
import { dailyNotePath, eventNotePath, followPatternPath, weeklyNotePath } from './paths';
import { resolveDailySettings, resolveWeeklySettings, resolveWeekRules } from './settings';
import { claimPath, pathKey, type NoteLink } from './state';
import { CalendarStore, type PlannedWrite } from './store';
import type { CalendarEvent, Interval, PluginSettings } from './types';
import type { OpenProgress } from './open-progress';
import { type ParsedEventNote, adoptEventFrontmatter, assertValidFrontmatter, detachEventFrontmatter, eventBullet, eventBulletText, hasEventBullet, managedEventKeys, newEventNote, parseEventNote, removeDuplicateEventNoteTitle, removeEventBullets, restoreEventFrontmatter, upsertEventBullet, validateEventInterval, validateInterval, writeEventFrontmatter } from './notes';
import { matchNotesToEvents, mergeNoteText, noteEvent, summaryMessage, type EventNoteProblem, type NoteFacts, type NoteReference } from './note-problems';

/**
 * Narrows a Vault entry to a file. TFile is only imported as a type so the
 * service runs in the Node tests, which use plain objects for Vault entries.
 */
function isFile(entry: TAbstractFile | null): entry is TFile {
  return entry !== null && 'extension' in entry;
}

export interface EventWritePlan {
  writes: PlannedWrite[];
  notePath: string;
  dailyPath: string;
  bullet: string;
  link: NoteLink;
}

export interface IntervalWritePlan {
  writes: PlannedWrite[];
  link?: NoteLink;
  event: CalendarEvent;
}

function sameEffectiveInterval(note: { start: string; end: string; allDay: boolean }, source: CalendarEvent): boolean {
  if (note.allDay !== source.allDay) return false;
  if (note.allDay) return note.start.slice(0, 10) === source.start.slice(0, 10)
    && note.end.slice(0, 10) === source.end.slice(0, 10);
  return Date.parse(note.start) === Date.parse(source.start) && Date.parse(note.end) === Date.parse(source.end);
}

/** A note as the scan read it, with the event_id it carried then. */
interface ScannedNote { path: string; content: string; id: string; title: string; start: string; allDay: boolean }

interface Orphan extends ScannedNote { uid: string; recurrenceId?: string }

/**
 * A note whose calendar identity matches no listed event. `removed` notes
 * still show their last accepted event, so they are reported only if reconnected.
 */
interface LostNote extends ScannedNote { cause: 'unlisted' | 'orphan' | 'removed'; sourceId?: string }

const isListed = (event: CalendarEvent): boolean => event.status !== 'removed' && event.status !== 'cancelled';

/** Asks the user which of several matching Event Notes keeps the event; undefined when cancelled. */
export type ChooseNote = (paths: string[]) => Promise<string | undefined>;

/** What happens to a note that does not keep the event. */
export type NoteDisposition = 'detach' | 'trash' | 'merge';

export class EventNoteService {
  /** Problems found by the last scan, each naming its notes and cause. */
  public problems: EventNoteProblem[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private lastValid = new Map<string, CalendarEvent>();

  constructor(private readonly app: App, public readonly store: CalendarStore,
    private readonly getSettings: () => PluginSettings = () => store.state.settings) {}

  get diagnostics(): string[] { return this.problems.map(problem => problem.message); }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  // Never cache note bodies. Plans and orphan adoption read their targets afresh.
  private readonly identities = new Map<string, { revision: unknown; note: ParsedEventNote | null }>();

  private async findEventPath(id: string, visit?: (path: string, note: ParsedEventNote) => void,
    progress?: (done: number, total: number) => void): Promise<string | null> {
    const io = this.store.io;
    const paths = await io.listMarkdown();
    const notes = new Array<ParsedEventNote | null>(paths.length);
    // Read only notes that neither an earlier read nor Obsidian's index can answer for.
    const unread: { index: number; path: string; revision: unknown }[] = [];
    for (const [index, path] of paths.entries()) {
      const revision = io.markdownRevision?.(path);
      const cached = this.identities.get(path);
      if (cached && cached.revision === revision) notes[index] = cached.note;
      else if (!io.lacksEventId?.(path)) unread.push({ index, path, revision });
    }
    let next = 0;
    let done = 0;
    // Bound cold-start I/O and keep vault order for the duplicate chooser.
    const worker = async () => {
      while (next < unread.length) {
        const { index, path, revision } = unread[next++];
        const content = await io.read(path);
        let note: ParsedEventNote | null = null;
        try { if (content?.includes('event_id:')) note = parseEventNote(content, path); }
        catch { /* malformed notes are reported by scanEvents */ }
        if (revision !== undefined && (note || !content?.includes('event_id:'))) this.identities.set(path, { revision, note });
        notes[index] = note;
        progress?.(++done, unread.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, unread.length) }, worker));
    let match: string | null = null;
    for (const [index, note] of notes.entries()) {
      if (!note) continue;
      visit?.(paths[index], note);
      if (note.id !== id) continue;
      if (match !== null) throw new Error(`Duplicate event_id ${id}; review the Event Notes before writing.`);
      match = paths[index];
    }
    return match;
  }

  private async availableEventPath(event: CalendarEvent, found?: string | null): Promise<string> {
    const previous = found === undefined ? await this.findEventPath(event.id) : found;
    // The linked path is authoritative while it still holds this event's note.
    const linked = this.store.state.noteLinks[event.id]?.eventPath;
    if (linked && linked === previous) return linked;
    const linkedContent = linked ? await this.store.io.read(linked) : null;
    if (linked && linkedContent) {
      try { if (parseEventNote(linkedContent, linked)?.id === event.id) return linked; }
      catch { /* an invalid linked note is reported by planEventWrites */ }
    }
    if (previous) return previous;
    return this.freeEventPath(eventNotePath(event, this.sourceName(event), this.app, this.getSettings()), event.id);
  }

  /** The calendar name that `{calendar}` in the Event Note pattern stands for. */
  sourceName(event: CalendarEvent): string {
    return this.getSettings().sources.find(source => source.id === event.sourceId)?.name
      ?? (event.sourceId === 'local' ? 'Local' : event.sourceId);
  }

  /** `base`, or `base (2)` and so on when another note or claim holds it. */
  private async freeEventPath(base: string, id: string): Promise<string> {
    const known = new Set((await this.store.io.listMarkdown()).map(pathKey));
    for (let number = 1; number < 10_000; number++) {
      const candidate = number === 1 ? base : base.replace(/\.md$/i, ` (${number}).md`);
      const claim = this.store.state.pathTypes[pathKey(candidate)];
      if (claim && (claim.type !== 'event' || claim.ownerId !== id)) continue;
      if (!known.has(pathKey(candidate))) return candidate;
      const content = await this.store.io.read(candidate);
      if (content) {
        try { if (parseEventNote(content, candidate)?.id === id) return candidate; }
        catch { /* occupied by another or invalid note */ }
      }
    }
    throw new Error('Could not find an unused Event Note filename.');
  }

  /** Returns the content of a Daily or Weekly Note, which it has to read, so callers need not read it again. */
  private async assertPathType(path: string, type: 'event' | 'daily' | 'weekly', ownerId?: string): Promise<string | null> {
    const claim = this.store.state.pathTypes[pathKey(path)];
    if (claim && (claim.type !== type || (type === 'event' && claim.ownerId !== ownerId))) {
      throw new Error(`The ${type} Note path conflicts with an existing ${claim.type} Note: ${path}`);
    }
    if (type !== 'event') {
      for (const [id, link] of Object.entries(this.store.state.noteLinks)) {
        if (pathKey(link.eventPath) === pathKey(path)) throw new Error(`The ${type} Note path conflicts with Event Note ${id}.`);
      }
      const content = await this.store.io.read(path);
      if (content) {
        try { if (parseEventNote(content, path)) throw new Error(`The ${type} Note path is an Event Note.`); }
        catch (error) { if (String(error).includes('is an Event Note')) throw error; }
      }
      return content;
    }
    return null;
  }

  private async templateContent(path: string, fallback: string, date: string): Promise<string> {
    if (!path.trim()) return fallback;
    const source = path.endsWith('.md') ? path : `${path}.md`;
    const template = await this.store.io.read(source);
    if (template === null) throw new Error(`Note template does not exist: ${source}`);
    const zone = this.getSettings().timeZone;
    return template.replace(/\{\{date(?::([^}]+))?\}\}/g, (_match, format: string | undefined) => dateAt(date, zone).format(format || 'YYYY-MM-DD'))
      .replace(/\{\{time(?::([^}]+))?\}\}/g, (_match, format: string | undefined) => dateAt(date, zone).format(format || 'HH:mm'));
  }

  private async initialDaily(date: string): Promise<string> {
    const provider = resolveDailySettings(this.app, this.getSettings());
    return this.templateContent(provider.template, '## Journal\n\n', date);
  }

  private async initialWeekly(date: string): Promise<string> {
    const settings = this.getSettings();
    const provider = resolveWeeklySettings(this.app, settings);
    const week = weekInfo(date, resolveWeekRules(this.app, settings), settings.timeZone);
    return this.templateContent(provider.template, '## Weekly review\n\n', week.start);
  }

  private async openPath(path: string, target?: () => WorkspaceLeaf): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!isFile(file) || file.extension !== 'md') throw new Error(`Note is unavailable: ${path}`);
    const leaf = target?.() ?? this.app.workspace.getLeaf(true);
    await leaf.openFile(file);
    // A tab added to another pane is not necessarily the one it shows.
    if (target) await this.app.workspace.revealLeaf(leaf);
  }

  async scanEvents(): Promise<CalendarEvent[]> {
    const events = new Map<string, CalendarEvent>();
    const paths = new Map<string, string>();
    const ambiguous = new Set<string>();
    const validIds = new Set<string>();
    const problems: EventNoteProblem[] = [];
    const report = (kind: EventNoteProblem['kind'], path: string, message: string, lastValid?: CalendarEvent) => {
      problems.push({ kind, paths: [path], message: `${path}: ${message}`, ...lastValid ? { lastValid } : {} });
    };
    const duplicates = new Map<string, string[]>();
    const overrides = { ...this.store.state.overrides };
    const configured = new Set(this.getSettings().sources.map(source => source.id));
    const orphans: Orphan[] = [];
    const lost: LostNote[] = [];
    const markdownPaths = await this.store.io.listMarkdown();
    const present = new Set(markdownPaths);
    for (const path of this.identities.keys()) if (!present.has(path)) this.identities.delete(path);
    for (const remembered of this.lastValid.keys()) if (!present.has(remembered)) this.lastValid.delete(remembered);
    for (const path of markdownPaths) {
      const revision = this.store.io.markdownRevision?.(path);
      const cached = this.identities.get(path);
      const known = cached && cached.revision === revision ? cached.note : undefined;
      if (!known && !this.lastValid.has(path) && (known === null || this.store.io.lacksEventId?.(path))) continue;
      // An unchanged Event Note is not read again; a scan follows every change to the vault.
      const content = known ? '' : await this.store.io.read(path);
      if (content === null) continue;
      if (!known && !content.includes('event_id:')) {
        if (revision !== undefined) this.identities.set(path, { revision, note: null });
        const remembered = this.lastValid.get(path);
        // A note the user relinked away from is no longer this event's.
        const moved = remembered && this.store.state.noteLinks[remembered.id] && this.store.state.noteLinks[remembered.id].eventPath !== path;
        if (moved) this.lastValid.delete(path);
        else if (remembered) { events.set(remembered.id, remembered); report('missing-id', path, 'Event Note is missing event_id; last valid event remains visible.', remembered); }
        continue;
      }
      try {
        const note = known ?? parseEventNote(content, path);
        if (!note) continue;
        if (revision !== undefined) this.identities.set(path, { revision, note });
        // Only notes that may be reconnected need their text.
        const text = async () => known ? await this.store.io.read(path) ?? '' : content;
        // Reconnected after this loop, together with any copies of the same note.
        if (note.source && note.uid && !note.id.startsWith('local|') && !configured.has(note.source)
          && !this.store.state.sourceCaches[note.source]?.accepted[note.id]) {
          orphans.push({ path, content: await text(), id: note.id, title: note.title, start: note.start, allDay: note.allDay,
            uid: note.uid, recurrenceId: note.recurrenceId });
          continue;
        }
        if (!note.id.trim()) { report('invalid', path, 'The event_id is empty; the note was skipped.'); continue; }
        if (paths.has(note.id)) {
          duplicates.set(note.id, [...duplicates.get(note.id) ?? [paths.get(note.id)!], path]);
          ambiguous.add(note.id); events.delete(note.id); validIds.delete(note.id);
          continue;
        }
        paths.set(note.id, path);
        if (ambiguous.has(note.id)) continue;
        if (note.id.startsWith('local|')) {
          const uid = note.id.slice(6);
          if (!uid || note.source || note.uid) { report('invalid', path, 'The event_id starts with local| but the note also has calendar properties, or nothing follows local|.'); continue; }
          events.set(note.id, { id: note.id, sourceId: 'local', uid, title: note.title,
            start: note.start, end: note.end, allDay: note.allDay });
        } else {
          if (!note.source || !note.uid) { report('invalid', path, 'This imported Event Note is missing its source or ical_uid property.'); continue; }
          const accepted = this.store.state.sourceCaches[note.source]?.accepted[note.id]?.event;
          if (!accepted || accepted.uid !== note.uid || accepted.recurrenceId !== note.recurrenceId) {
            // Reported after the scan, unless a listed event has its start and title.
            lost.push({ path, content: await text(), id: note.id, title: note.title, start: note.start, allDay: note.allDay, cause: 'unlisted', sourceId: note.source });
            continue;
          }
          if (accepted.status === 'removed') {
            lost.push({ path, content: await text(), id: note.id, title: note.title, start: note.start, allDay: note.allDay, cause: 'removed', sourceId: note.source });
          }
          const difference = !sameEffectiveInterval(note, accepted);
          // A changed note interval is a user override, so it keeps the editing minimum.
          if (difference) validateInterval(note.start, note.end, note.allDay);
          if (difference) overrides[note.id] = { start: note.start, end: note.end, allDay: note.allDay };
          else delete overrides[note.id];
          events.set(note.id, { ...accepted, title: note.title, start: note.start, end: note.end, allDay: note.allDay });
        }
        const valid = events.get(note.id);
        if (valid) { this.lastValid.set(path, valid); validIds.add(note.id); }
      } catch (error) {
        const remembered = this.lastValid.get(path);
        report('invalid', path, error instanceof Error ? error.message : 'Invalid Event Note.', remembered);
        if (remembered && !ambiguous.has(remembered.id)) events.set(remembered.id, remembered);
      }
    }
    for (const id of ambiguous) events.delete(id);
    for (const group of duplicates.values()) {
      problems.push({ kind: 'duplicate', paths: group, message: group.length === 2
        ? `${group[1]}: Has the same event_id as ${group[0]}, so both are skipped. Delete or merge one of them.`
        : `${group.join(', ')}: These ${group.length} notes have the same event_id, so all are skipped. Keep one and delete or merge the others.` });
    }
    const held = new Set([...paths.keys(), ...await this.reconnectOrphans(orphans, configured, problems, lost)]);
    const reconnected = await this.reconnectByTimeAndTitle(lost, configured, held, ambiguous, problems);
    this.problems = problems;
    for (const [id, currentPath] of paths) {
      const linked = this.store.state.noteLinks[id];
      if (linked && linked.eventPath !== currentPath && validIds.has(id)) {
        try { await this.handleRename({ path: currentPath, extension: 'md' }, linked.eventPath); }
        catch (error) { report('error', currentPath, error instanceof Error ? error.message : 'Could not relink renamed Event Note.'); }
      }
    }
    // An adoption during this scan already moved its override to the new event.
    for (const id of reconnected) {
      if (this.store.state.overrides[id]) overrides[id] = this.store.state.overrides[id];
      else delete overrides[id];
    }
    if (JSON.stringify(overrides) !== JSON.stringify(this.store.state.overrides)) {
      await this.store.commit([], state => { state.overrides = overrides; });
    }
    for (const event of events.values()) {
      const link = this.store.state.noteLinks[event.id];
      if (!link || link.pendingRename || !validIds.has(event.id)) continue;
      const desiredDaily = dailyNotePath(eventCalendarDate(event, this.getSettings().timeZone), this.app, this.getSettings());
      const desiredBullet = eventBullet(event, link.eventPath, this.getSettings().timeZone);
      if (pathKey(desiredDaily) !== pathKey(link.dailyPath) || desiredBullet !== link.bullet) {
        try {
          // Queue with clicks and moves: a plan made beside another write
          // would commit a link that no longer matches the Daily Note.
          await this.serialized(async () => {
            const current = this.store.state.noteLinks[event.id];
            if (!current || current.pendingRename) return;
            // A note edited since this scan read it is left to the next scan.
            const content = await this.store.io.read(current.eventPath);
            let note: ReturnType<typeof parseEventNote> = null;
            try { note = content === null ? null : parseEventNote(content, current.eventPath); }
            catch { return; }
            if (!note || note.title !== event.title || note.start !== event.start || note.end !== event.end || note.allDay !== event.allDay) return;
            const plan = await this.planEventWrites(event);
            await this.store.commit(plan.writes, state => { state.noteLinks[event.id] = plan.link; });
          });
        } catch (error) {
          report('error', link.dailyPath, error instanceof Error ? error.message : 'Could not update linked Daily Note.');
        }
      }
    }
    for (const cache of Object.values(this.store.state.sourceCaches)) {
      for (const { event } of Object.values(cache.accepted)) {
        if (!events.has(event.id) && !ambiguous.has(event.id)) {
          const override = this.store.state.overrides[event.id];
          events.set(event.id, override ? { ...event, ...override } : event);
        }
      }
    }
    return [...events.values()];
  }

  /**
   * A removed subscription's notes are reconnected when exactly one current
   * calendar lists the same iCal event; the next scan then reads them as valid.
   * Notes whose iCal event no calendar lists are added to `lost`. Returns the
   * events these notes now hold.
   */
  private async reconnectOrphans(orphans: Orphan[], configured: Set<string>, problems: EventNoteProblem[], lost: LostNote[]): Promise<string[]> {
    const holding: string[] = [];
    const groups = new Map<string, Orphan[]>();
    for (const orphan of orphans) {
      const key = JSON.stringify([orphan.uid, orphan.recurrenceId ?? null]);
      groups.set(key, [...groups.get(key) ?? [], orphan]);
    }
    const removed = 'Created by a calendar subscription that was removed';
    for (const group of groups.values()) {
      const { uid, recurrenceId } = group[0];
      const matches = Object.entries(this.store.state.sourceCaches).filter(([id]) => configured.has(id))
        .flatMap(([, cache]) => Object.values(cache.accepted).map(item => item.event))
        .filter(event => event.uid === uid && event.recurrenceId === recurrenceId);
      if (!matches.length) {
        for (const orphan of group) lost.push({ ...orphan, cause: 'orphan' });
        continue;
      }
      if (matches.length > 1) {
        for (const { path } of group) {
          problems.push({ kind: 'orphan', paths: [path], candidates: matches,
            message: `${path}: ${removed}, and more than one current calendar lists this event. Delete the note if you no longer need it.` });
        }
        continue;
      }
      holding.push(matches[0].id);
      try {
        let owner = await this.findEventPath(matches[0].id);
        if (!owner) {
          await this.serialized(() => this.adoptOrphanNote(matches[0]));
          owner = await this.findEventPath(matches[0].id);
        }
        const copies = group.map(item => item.path).filter(path => path !== owner);
        if (owner && copies.length) {
          problems.push({ kind: 'duplicate', paths: [owner, ...copies], holder: owner, message: copies.length === 1
            ? `${copies[0]}: ${removed}; ${owner} now holds this event. Delete this copy or merge it into that note.`
            : `${copies.join(', ')}: ${removed}; ${owner} now holds this event. Delete these copies or merge them into that note.` });
        }
      } catch (error) {
        problems.push({ kind: 'error', paths: group.map(item => item.path),
          message: error instanceof Error ? error.message : `${group.map(item => item.path).join(', ')}: ${removed}.` });
      }
    }
    return holding;
  }

  /**
   * A calendar that was removed and added again, or a feed that renamed its
   * events, leaves notes whose identity matches nothing. A note is given to the
   * listed event with its start and title when no other note or event could be
   * meant; the rest are reported as one problem per cause. Returns the old and
   * new event IDs of the reconnected notes.
   */
  private async reconnectByTimeAndTitle(lost: LostNote[], configured: Set<string>, held: Set<string>, ambiguous: Set<string>,
    problems: EventNoteProblem[]): Promise<string[]> {
    const reconnected: string[] = [];
    if (!lost.length) return reconnected;
    const free = Object.entries(this.store.state.sourceCaches).filter(([id]) => configured.has(id))
      .flatMap(([, cache]) => Object.values(cache.accepted).map(item => item.event))
      .filter(event => isListed(event) && !held.has(event.id));
    // Notes sharing an event_id are a duplicate to settle first.
    const pairs = matchNotesToEvents(lost.filter(note => !ambiguous.has(note.id)), free);
    const adopted = new Set<LostNote>();
    for (const { note, event } of pairs) {
      try {
        const done = await this.serialized(async () => {
          // Another note may hold the event, or this one may have changed, since they were read.
          if (await this.findEventPath(event.id) || await this.store.io.read(note.path) !== note.content) return false;
          await this.adoptNote(note, event);
          return true;
        });
        if (!done) continue;
        adopted.add(note);
        reconnected.push(note.id, event.id);
      } catch (error) {
        adopted.add(note);
        problems.push({ kind: 'error', paths: [note.path],
          message: `${note.path}: Could not reconnect this note to its calendar event. ${error instanceof Error ? error.message : ''}`.trim() });
      }
    }
    const groups = new Map<string, LostNote[]>();
    for (const note of lost) {
      if (adopted.has(note) || note.cause === 'removed') continue;
      const key = note.cause === 'orphan' ? 'orphan' : `unlisted:${note.sourceId}`;
      groups.set(key, [...groups.get(key) ?? [], note]);
    }
    for (const group of groups.values()) {
      const [{ cause, sourceId, path }] = group;
      const notePaths = group.map(note => note.path);
      if (cause === 'orphan') {
        problems.push({ kind: 'orphan', paths: notePaths, message: group.length === 1
          ? `${path}: Created by a calendar subscription that was removed, and no current calendar lists this event. Delete the note if you no longer need it.`
          : summaryMessage(notePaths, 'are not in any calendar') });
      } else {
        const name = this.getSettings().sources.find(source => source.id === sourceId)?.name ?? sourceId;
        problems.push({ kind: 'unlisted', paths: notePaths, sourceId, message: group.length === 1
          ? `${path}: Calendar "${name}" does not list this event. It may have been deleted from the calendar, or the note's event_id, ical_uid or recurrence_id was edited.`
          : summaryMessage(notePaths, `are not listed by calendar "${name}"`) });
      }
    }
    return reconnected;
  }

  async indexLocal(): Promise<CalendarEvent[]> { return (await this.scanEvents()).filter(event => event.sourceId === 'local'); }

  /** What a reviewer needs to tell the notes of one problem apart. */
  async inspectNotes(paths: string[]): Promise<NoteFacts[]> {
    const contents = new Map<string, string | null>();
    for (const path of paths) contents.set(path, await this.store.io.read(path));
    const ids = new Set<string>();
    for (const [path, content] of contents) {
      try { const id = content === null ? undefined : parseEventNote(content, path)?.id; if (id) ids.add(id); }
      catch { /* an unreadable note has no event to look up */ }
    }
    const keys = new Set(paths.map(pathKey));
    const links = Object.entries(this.store.state.noteLinks).filter(([id, link]) => ids.has(id) || keys.has(pathKey(link.eventPath)));
    const settings = this.getSettings();
    const events = new Map(paths.map(path => [path, contents.get(path) ? noteEvent(contents.get(path)!, path) : undefined]));
    // The tracked Daily Note, and the one for the date the note itself gives.
    const dailyPaths = new Set(links.map(([, link]) => link.dailyPath));
    for (const event of events.values()) {
      if (!event?.start) continue;
      try { dailyPaths.add(dailyNotePath(eventCalendarDate({ start: event.start, allDay: event.allDay }, settings.timeZone), this.app, settings)); }
      catch { /* an unreadable start has no Daily Note */ }
    }
    const dailies = new Map<string, string>();
    for (const dailyPath of dailyPaths) {
      const daily = await this.store.io.read(dailyPath);
      if (daily !== null) dailies.set(dailyPath, daily);
    }
    const resolved = (this.app.metadataCache as { resolvedLinks?: Record<string, Record<string, number>> } | undefined)?.resolvedLinks ?? {};
    return paths.map(path => {
      const entry = this.app.vault.getAbstractFileByPath(path);
      const file = isFile(entry) ? entry : null;
      const references: NoteReference[] = [];
      for (const [dailyPath, daily] of dailies) {
        for (const line of eventBulletText(daily, [path])) references.push({ path: dailyPath, kind: 'daily', line });
      }
      for (const [source, targets] of Object.entries(resolved)) {
        if (targets[path] && !keys.has(pathKey(source)) && !references.some(reference => reference.path === source)) {
          references.push({ path: source, kind: 'link' });
        }
      }
      return { path, content: contents.get(path) ?? null, mtime: file?.stat?.mtime, event: events.get(path), references,
        linked: links.some(([, link]) => pathKey(link.eventPath) === pathKey(path)),
        listed: references.some(reference => reference.kind === 'daily') };
    });
  }

  /** Current content, refused when it differs from what the user reviewed. */
  private async reviewed(path: string, seen?: Record<string, string | null>): Promise<string> {
    const content = await this.store.io.read(path);
    if (content === null) throw new Error(`${path} no longer exists. Review the problems again.`);
    if (seen && path in seen && seen[path] !== content) throw new Error(`${path} changed after you reviewed it. Review it again.`);
    return content;
  }

  /** Turns a note back into an ordinary one; its claim as an Event Note is released in the same commit. */
  private detachWrite(path: string, before: string): PlannedWrite {
    const claim = this.store.state.pathTypes[pathKey(path)];
    return { path, before, after: detachEventFrontmatter(before), type: claim?.type ?? 'event', ownerId: claim?.type === 'event' ? claim.ownerId : undefined };
  }

  private releaseClaims(state: CalendarStore['state'], paths: string[]): void {
    for (const path of paths) if (state.pathTypes[pathKey(path)]?.type === 'event') delete state.pathTypes[pathKey(path)];
  }

  private async trash(paths: string[]): Promise<void> {
    for (const path of paths) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file) await this.app.fileManager.trashFile(file);
    }
  }

  /**
   * Resolve notes that claim one event: `keep` holds it; every other note
   * loses its event properties, and is then left as an ordinary note, moved to
   * trash, or first has its own text appended to `keep`. Notes are written only
   * if they still read as `seen`, the version the user compared.
   */
  async resolveDuplicate(keep: string, others: { path: string; action: NoteDisposition }[], seen?: Record<string, string | null>): Promise<void> {
    const trash = await this.serialized(async () => {
      const keptBefore = await this.reviewed(keep, seen);
      const kept = parseEventNote(keptBefore, keep);
      if (!kept) throw new Error(`${keep} is no longer an Event Note.`);
      const rest = others.filter(other => pathKey(other.path) !== pathKey(keep));
      const writes: PlannedWrite[] = [];
      let keptAfter = keptBefore;
      for (const { path, action } of rest) {
        const before = await this.reviewed(path, seen);
        if (action === 'merge') keptAfter = mergeNoteText(keptAfter, before, path);
        writes.push(this.detachWrite(path, before));
      }
      if (keptAfter !== keptBefore) writes.push({ path: keep, before: keptBefore, after: keptAfter, type: 'event', ownerId: kept.id });
      const released = rest.map(other => other.path);
      await this.store.commit(writes, state => this.releaseClaims(state, released));
      for (const path of released) this.lastValid.delete(path);
      // The Daily entry pointed to a note that just stopped being the Event Note.
      const link = this.store.state.noteLinks[kept.id];
      let holder: string | null = null;
      try { holder = await this.findEventPath(kept.id); }
      catch { /* copies left for later still share the event_id */ }
      if (link && !link.pendingRename && holder === keep && released.some(path => pathKey(path) === pathKey(link.eventPath))) {
        const note = parseEventNote(keptAfter, keep)!;
        const event: CalendarEvent = { id: kept.id, sourceId: note.source ?? 'local', uid: note.uid ?? kept.id.slice(6),
          recurrenceId: note.recurrenceId, title: note.title, start: note.start, end: note.end, allDay: note.allDay };
        const plan = await this.planEventWrites(event, { addMissing: true });
        await this.store.commit(plan.writes, state => { state.noteLinks[kept.id] = plan.link; });
      }
      return rest.filter(other => other.action !== 'detach').map(other => other.path);
    });
    await this.trash(trash);
  }

  /** Stop treating a note as an Event Note, keeping its text; optionally move it to trash. */
  async releaseNote(path: string, action: 'detach' | 'trash', seen?: Record<string, string | null>): Promise<void> {
    await this.serialized(async () => {
      const before = await this.reviewed(path, seen);
      const write = this.detachWrite(path, before);
      const ids = Object.entries(this.store.state.noteLinks).filter(([, link]) => pathKey(link.eventPath) === pathKey(path)).map(([id]) => id);
      await this.store.commit(write.after === before ? [] : [write], state => {
        this.releaseClaims(state, [path]);
        for (const id of ids) delete state.noteLinks[id];
      });
      this.lastValid.delete(path);
    });
    if (action === 'trash') await this.trash([path]);
  }

  /** Write the event properties last read from this note back into it. */
  async restoreNote(path: string, seen?: Record<string, string | null>): Promise<void> {
    await this.serialized(async () => {
      const remembered = this.lastValid.get(path);
      if (!remembered) throw new Error('The last valid version of this note is no longer known. Open the note to fix it.');
      const before = await this.reviewed(path, seen);
      const after = restoreEventFrontmatter(before, remembered);
      await this.store.commit([{ path, before, after, type: 'event', ownerId: remembered.id }], () => undefined);
    });
  }

  /** Give a removed subscription's note to the chosen current calendar's event. */
  async reconnectNote(path: string, eventId: string, seen?: Record<string, string | null>): Promise<void> {
    await this.serialized(async () => {
      await this.reviewed(path, seen);
      const configured = new Set(this.getSettings().sources.map(source => source.id));
      const event = Object.entries(this.store.state.sourceCaches).filter(([id]) => configured.has(id))
        .map(([, cache]) => cache.accepted[eventId]?.event).find(item => item);
      if (!event) throw new Error('That calendar no longer lists this event. Refresh the calendars, then review again.');
      const holder = await this.findEventPath(event.id);
      if (holder) throw new Error(`${holder} already holds that event.`);
      await this.adoptOrphanNote(event, undefined, path);
    });
  }

  async removeDuplicateTitle(path: string): Promise<boolean> {
    return this.serialized(async () => {
      if (!/\.md$/i.test(path)) return false;
      const before = await this.store.io.read(path);
      if (before === null) return false;
      let note: ReturnType<typeof parseEventNote>;
      try { note = parseEventNote(before, path); }
      catch { return false; }
      if (!note) return false;
      const after = removeDuplicateEventNoteTitle(before, path);
      if (after === before) return false;
      if (await this.findEventPath(note.id) !== path) return false;
      await this.store.commit([{ path, before, after, type: 'event', ownerId: note.id }], () => undefined);
      return true;
    });
  }

  /** `properties` are extra frontmatter for the new note, such as a Project task link. */
  async createLocal(input: { title: string; start: string; end: string; allDay?: boolean; properties?: Record<string, string> }): Promise<CalendarEvent> {
    return this.serialized(async () => {
      validateInterval(input.start, input.end, input.allDay);
      const title = input.title.trim();
      if (!title) throw new Error('Enter an event title.');
      const uid = crypto.randomUUID();
      const event: CalendarEvent = { id: `local|${uid}`, sourceId: 'local', uid, title,
        start: input.start, end: input.end, allDay: input.allDay ?? false };
      const path = await this.availableEventPath(event);
      await this.store.commit([{ path, before: null, after: newEventNote(event, path, input.properties), type: 'event', ownerId: event.id }], () => undefined);
      try {
        const plan = await this.planEventWrites(event, { addMissing: true });
        await this.store.commit(plan.writes, state => { state.noteLinks[event.id] = plan.link; });
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Unknown Daily Note error.';
        throw new Error(`Event Note was created at ${path}, but its Daily Note link could not be added: ${reason}`);
      }
      return event;
    });
  }

  async planEventWrites(event: CalendarEvent, options: { addMissing?: boolean } = {}): Promise<EventWritePlan> {
    return this.planWithLookup(event, options);
  }

  private async planWithLookup(event: CalendarEvent, options: { addMissing?: boolean }, found?: string | null): Promise<EventWritePlan> {
    validateEventInterval(event);
    const settings = this.getSettings();
    const notePath = await this.availableEventPath(event, found);
    await this.assertPathType(notePath, 'event', event.id);
    const noteBefore = await this.store.io.read(notePath);
    let parsed: ReturnType<typeof parseEventNote> = null;
    if (noteBefore) {
      parsed = parseEventNote(noteBefore, notePath);
      if (!parsed || parsed.id !== event.id) throw new Error('Event Note identity changed; relink it before writing.');
      if (event.sourceId === 'local') {
        if (parsed.source || parsed.uid || parsed.recurrenceId) throw new Error('Event Note source identity conflicts with this local event.');
      } else if (parsed.source !== event.sourceId || parsed.uid !== event.uid || parsed.recurrenceId !== event.recurrenceId) {
        throw new Error('Event Note source identity changed; review the link before writing.');
      }
    }
    const noteAfter = noteBefore === null ? newEventNote(event, notePath) : writeEventFrontmatter(noteBefore, event);
    const date = eventCalendarDate(event, settings.timeZone);
    const dailyPath = dailyNotePath(date, this.app, settings);
    const dailyBefore = await this.assertPathType(dailyPath, 'daily');
    if (pathKey(notePath) === pathKey(dailyPath)) throw new Error('Event and Daily Note paths conflict.');
    const dailyBase = dailyBefore ?? await this.initialDaily(date);
    const bullet = eventBullet(event, notePath, settings.timeZone);
    const previous: NoteLink | undefined = this.store.state.noteLinks[event.id];
    const writes: PlannedWrite[] = [];
    // An entry is this event's when it keeps the generated form and links to
    // its Event Note, so a stale alias, time or position is rewritten in place.
    const notePaths = previous ? [notePath, previous.eventPath] : [notePath];
    if (previous) {
      if (previous.pendingRename) throw new Error('Event Note rename is still settling; retry after its links update.');
      // The link is stale when no note at its path carries this event_id,
      // e.g. it was deleted or Obsidian recreated an empty note from a link.
      const linkedContent = previous.eventPath === notePath ? noteBefore : await this.store.io.read(previous.eventPath);
      let eventDeleted = linkedContent === null;
      if (!eventDeleted) {
        try { eventDeleted = parseEventNote(linkedContent!, previous.eventPath)?.id !== event.id; }
        catch { throw new Error(`Linked Event Note is invalid; fix it before opening: ${previous.eventPath}`); }
      }
      const sameDaily = pathKey(previous.dailyPath) === pathKey(dailyPath);
      const previousContent = sameDaily ? dailyBefore : await this.store.io.read(previous.dailyPath);
      // Background updates leave a missing or rewritten entry for the user;
      // anything the user does adds a fresh one. A deleted note restarts the link.
      if (!options.addMissing && !eventDeleted && previousContent !== null && !hasEventBullet(previousContent, notePaths)) {
        throw new Error('The Daily Note entry for this event was edited or removed. Open the event from the calendar to add it again.');
      }
      if (!sameDaily && previousContent !== null) {
        const cleaned = removeEventBullets(previousContent, notePaths);
        if (cleaned !== previousContent) writes.push({ path: previous.dailyPath, before: previousContent, after: cleaned, type: 'daily' });
      }
    }
    const dailyAfter = upsertEventBullet(dailyBase, bullet, notePaths);
    if (noteAfter !== noteBefore) writes.push({ path: notePath, before: noteBefore, after: noteAfter, type: 'event', ownerId: event.id });
    if (dailyAfter !== dailyBefore) writes.push({ path: dailyPath, before: dailyBefore, after: dailyAfter, type: 'daily' });
    const link: NoteLink = { eventPath: notePath, dailyPath, bullet, placedAt: { start: event.start, allDay: event.allDay } };
    const moveTo = this.plannedMove(event, notePath, previous, parsed);
    if (moveTo) link.moveTo = moveTo;
    return { writes, notePath, dailyPath, bullet, link };
  }

  /**
   * Where the Event Note goes when the event's new time puts it in another
   * folder of the pattern, as `{daily}` or date tokens do. Only a note still
   * where the pattern placed it moves; the move itself happens in settleMoves,
   * after the commit, so Obsidian can update links to the note.
   */
  private plannedMove(event: CalendarEvent, notePath: string, previous: NoteLink | undefined,
    parsed: ReturnType<typeof parseEventNote>): string | undefined {
    if (!this.getSettings().moveEventNotes) return undefined;
    // A newly created or newly chosen note stays where it is.
    if (!previous || previous.pendingRename || pathKey(previous.eventPath) !== pathKey(notePath)) return undefined;
    const placedAt = previous.placedAt ?? (parsed ? { start: parsed.start, allDay: parsed.allDay } : undefined);
    if (!placedAt) return undefined;
    // A move not carried out yet already put the note on its way there.
    const current = previous.moveTo ?? notePath;
    let target: string | undefined;
    try {
      target = followPatternPath(current, { ...event, start: placedAt.start, allDay: placedAt.allDay }, event,
        this.sourceName(event), this.app, this.getSettings());
    } catch { return undefined; }
    return target && pathKey(target) !== pathKey(notePath) ? target : undefined;
  }

  /**
   * Move Event Notes whose date change gave them a new pattern path. Not
   * serialized: the rename's link update reaches handleRename and
   * finalizePendingRenames, which queue behind any running work. Returns a
   * message for each note that could not move; it stays where it was.
   */
  async settleMoves(): Promise<string[]> {
    const failures: string[] = [];
    for (const [id, link] of Object.entries(this.store.state.noteLinks)) {
      const target = link.moveTo;
      if (!target || link.pendingRename) continue;
      const from = link.eventPath;
      try {
        // Turning the setting off cancels moves not carried out yet.
        if (this.getSettings().moveEventNotes) await this.moveEventNote(id, from, target);
      } catch (error) {
        failures.push(`Could not move ${from} to ${target}: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
      // A completed rename already cleared it; anything else is not retried.
      await this.serialized(async () => {
        if (this.store.state.noteLinks[id]?.moveTo !== target) return;
        await this.store.commit([], state => { delete state.noteLinks[id].moveTo; });
      });
    }
    return failures;
  }

  /**
   * Move the Event Note of `id` from `from` to `target`, or to `target (2)` when
   * a namesake holds it, so Obsidian updates links to the note. Returns where it
   * went; undefined when `from` no longer holds this event's note.
   */
  async moveEventNote(id: string, from: string, target: string): Promise<string | undefined> {
    const file = this.app.vault.getAbstractFileByPath(from);
    const content = await this.store.io.read(from);
    let holds = false;
    try { holds = content !== null && parseEventNote(content, from)?.id === id; }
    catch { /* an invalid note is reported by the scan */ }
    if (!file || !holds) return undefined;
    const destination = await this.freeEventPath(target, id);
    await this.ensureFolder(destination);
    await this.app.fileManager.renameFile(file, destination);
    return destination;
  }

  private async ensureFolder(path: string): Promise<void> {
    let folder = '';
    for (const part of path.split('/').slice(0, -1)) {
      folder = folder ? `${folder}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    }
  }

  /**
   * Removing a subscription and adding it again gives its events new IDs, so
   * their Event Notes no longer match. Take over the note the removed calendar
   * left for the same iCal event instead of creating a duplicate beside it.
   */
  private async adoptOrphanNote(event: CalendarEvent, choose?: ChooseNote, only?: string,
    progress?: (done: number, total: number) => void): Promise<{ event: CalendarEvent; path: string | null }> {
    const configured = new Set(this.getSettings().sources.map(source => source.id));
    const candidates: string[] = [];
    const path = await this.findEventPath(event.id, (path, note) => {
      if (event.sourceId !== 'local' && note.source && !configured.has(note.source) &&
          note.uid === event.uid && note.recurrenceId === event.recurrenceId) candidates.push(path);
    }, progress);
    if (path || !candidates.length) return { event, path };
    const orphans: { path: string; content: string; id: string }[] = [];
    for (const path of candidates) {
      const content = await this.store.io.read(path);
      if (content === null || !content.includes('ical_uid:') || (only && pathKey(path) !== pathKey(only))) continue;
      let note: ReturnType<typeof parseEventNote>;
      try { note = parseEventNote(content, path); }
      catch { continue; }
      if (note?.source && !configured.has(note.source) && note.uid === event.uid && note.recurrenceId === event.recurrenceId) {
        orphans.push({ path, content, id: note.id });
      }
    }
    if (!orphans.length) return { event, path: null };
    const chosen = orphans.length === 1 ? orphans[0] : await this.preferredOrphan(event, orphans, choose);
    if (!chosen) {
      throw new Error(`Several Event Notes from a removed calendar match this event: ${orphans.map(orphan => orphan.path).join(', ')}. Delete or merge the extra notes, then open the event again.`);
    }
    return { event: await this.adoptNote(chosen, event), path: chosen.path };
  }

  /** Hand a note, with its link, path claim and own times, from the event it named to `event`. */
  private async adoptNote(chosen: { path: string; content: string; id: string }, event: CalendarEvent): Promise<CalendarEvent> {
    // Keep the user's own times; otherwise the note follows the new source.
    const override = this.store.state.overrides[chosen.id];
    const adopted = override ? { ...event, ...override, allDay: override.allDay ?? event.allDay } : event;
    // Hand over the path claim and link first: the note write below must be
    // owned by the new ID. An interrupted adoption is redone on the next open.
    await this.store.commit([], state => {
      const link = state.noteLinks[chosen.id] ?? state.noteLinks[event.id];
      delete state.noteLinks[chosen.id];
      if (link) state.noteLinks[event.id] = link;
      if (override) state.overrides[event.id] = override;
      delete state.overrides[chosen.id];
      state.pathTypes[pathKey(chosen.path)] = { type: 'event', ownerId: event.id };
    });
    await this.store.commit([{ path: chosen.path, before: chosen.content, after: adoptEventFrontmatter(chosen.content, adopted),
      type: 'event', ownerId: event.id }], () => undefined);
    return adopted;
  }

  /** The copy the old link or a Daily entry points to; otherwise the one the user picks. */
  private async preferredOrphan<T extends { path: string; id: string }>(event: CalendarEvent, orphans: T[], choose?: ChooseNote): Promise<T | undefined> {
    const linked = orphans.filter(orphan => this.store.state.noteLinks[orphan.id]?.eventPath === orphan.path);
    if (linked.length === 1) return linked[0];
    const settings = this.getSettings();
    const dailyPaths = new Set([dailyNotePath(eventCalendarDate(event, settings.timeZone), this.app, settings),
      ...orphans.map(orphan => this.store.state.noteLinks[orphan.id]?.dailyPath).filter((path): path is string => !!path)]);
    const listed = new Set<T>();
    for (const dailyPath of dailyPaths) {
      const content = await this.store.io.read(dailyPath);
      if (content !== null) for (const orphan of orphans) if (hasEventBullet(content, [orphan.path])) listed.add(orphan);
    }
    if (listed.size === 1) return [...listed][0];
    if (!choose) return undefined;
    const path = await choose(orphans.map(orphan => orphan.path));
    if (path === undefined) throw new Error('No Event Note was chosen, so the event was not opened.');
    return orphans.find(orphan => orphan.path === path);
  }

  /**
   * Open the event's note, creating it when missing. The note is shown as soon
   * as it exists; the Daily Note entry and the link follow, since those take
   * several more file operations, each slow on a scanned disk.
   */
  async openEvent(clicked: CalendarEvent, choose?: ChooseNote, target?: () => WorkspaceLeaf, progress: OpenProgress = () => undefined): Promise<string> {
    progress('queue');
    return this.serialized(async () => {
      progress('search');
      const ask: ChooseNote | undefined = choose && (paths => { progress('choose'); return choose(paths); });
      const { event, path } = await this.adoptOrphanNote(clicked, ask, undefined, (done, total) => progress('search', { done, total }));
      const shown = await this.openBeforeLinking(event, path, target, progress);
      progress('link');
      try {
        const plan = await this.planWithLookup(event, { addMissing: true }, shown?.path ?? path);
        // Renamed or deleted since it was shown: do not bring it back. The next open links it.
        if (shown && plan.writes.some(write => write.path === shown.path && write.before === null)) return shown.path;
        if (plan.writes.length || JSON.stringify(this.store.state.noteLinks[event.id]) !== JSON.stringify(plan.link)) {
          await this.store.commit(plan.writes, state => {
            if (shown?.created) claimPath(state, shown.path, 'event', event.id);
            state.noteLinks[event.id] = plan.link;
          });
        }
        if (!shown) {
          progress('open', { path: plan.notePath });
          await this.openPath(plan.notePath, target);
        }
        return plan.notePath;
      } catch (error) {
        if (!shown) throw error;
        throw new Error(`The Event Note is at ${shown.path}, but its Daily Note link could not be updated: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    });
  }

  /**
   * Create the note if needed and show it. An interruption before the link is
   * saved is harmless: the note carries its event_id, so the next open finds it.
   * Undefined when the link must be checked or the note rewritten first.
   */
  private async openBeforeLinking(event: CalendarEvent, found: string | null, target: (() => WorkspaceLeaf) | undefined,
    progress: OpenProgress): Promise<{ path: string; created: boolean } | undefined> {
    if (this.store.recoveryConflict) return undefined;
    validateEventInterval(event);
    const path = await this.availableEventPath(event, found);
    const previous: NoteLink | undefined = this.store.state.noteLinks[event.id];
    if (previous?.pendingRename) return undefined;
    // A linked note that is still there may be this event's with its properties damaged.
    if (previous && previous.eventPath !== path && await this.store.io.read(previous.eventPath) !== null) return undefined;
    const settings = this.getSettings();
    const dailyPath = dailyNotePath(eventCalendarDate(event, settings.timeZone), this.app, settings);
    const dailyClaim = this.store.state.pathTypes[pathKey(dailyPath)];
    if (pathKey(dailyPath) === pathKey(path) || (dailyClaim && dailyClaim.type !== 'daily')) return undefined;
    await this.assertPathType(path, 'event', event.id);
    const content = await this.store.io.read(path);
    if (content === null) {
      progress('create', { path });
      await this.store.io.write(path, null, newEventNote(event, path));
    } else if (writeEventFrontmatter(content, event) !== content) return undefined;
    progress('open', { path });
    await this.openPath(path, target);
    return { path, created: content === null };
  }

  /**
   * Make the note at `target` this event's Event Note, creating it when
   * missing. The previous Event Note keeps its body and other properties but
   * loses the managed ones, so exactly one note carries the event_id.
   */
  async linkNote(clicked: CalendarEvent, target: string, choose?: ChooseNote): Promise<string> {
    return this.serialized(async () => {
      if (!/\.md$/i.test(target)) throw new Error('Choose a Markdown note.');
      const { event, path: current } = await this.adoptOrphanNote(clicked, choose);
      const previous: NoteLink | undefined = this.store.state.noteLinks[event.id];
      if (previous?.pendingRename) throw new Error('Event Note rename is still settling; retry after its links update.');
      if (current && pathKey(current) === pathKey(target)) return current;
      const key = pathKey(target);
      const claim = this.store.state.pathTypes[key];
      if (claim && claim.type !== 'event') throw new Error(`${target} is a ${claim.type} Note and cannot hold an event.`);
      if (Object.values(this.store.state.noteLinks).some(link => pathKey(link.dailyPath) === key)) throw new Error(`${target} is a Daily Note and cannot hold an event.`);
      const otherOwner = claim?.ownerId !== event.id ? claim?.ownerId : undefined;
      if (otherOwner && pathKey(this.store.state.noteLinks[otherOwner]?.eventPath ?? '') === key) {
        throw new Error(`${target} is linked to another event.`);
      }
      const before = await this.store.io.read(target);
      if (before !== null) {
        assertValidFrontmatter(before, target);
        if (parseEventNote(before, target)) throw new Error(`${target} is already the Event Note of another event.`);
        const used = managedEventKeys(before);
        if (used.length) throw new Error(`${target} already has the ${used.join(', ')} ${used.length > 1 ? 'properties' : 'property'}. Rename or remove ${used.length > 1 ? 'them' : 'it'} first.`);
      }
      const after = before === null ? newEventNote(event, target) : writeEventFrontmatter(before, event);
      // The note's own heading or filename becomes the event title, as for any Event Note.
      const linked = { ...event, title: parseEventNote(after, target)!.title };
      const settings = this.getSettings();
      const date = eventCalendarDate(linked, settings.timeZone);
      const dailyPath = dailyNotePath(date, this.app, settings);
      await this.assertPathType(dailyPath, 'daily');
      if (pathKey(dailyPath) === key) throw new Error('Event and Daily Note paths conflict.');
      const writes: PlannedWrite[] = [{ path: target, before, after, type: 'event', ownerId: event.id }];
      if (current) {
        const currentBefore = await this.store.io.read(current);
        writes.push({ path: current, before: currentBefore, after: detachEventFrontmatter(currentBefore!), type: 'event', ownerId: event.id });
      }
      const notePaths = [...new Set([target, ...current ? [current] : [], ...previous ? [previous.eventPath] : []])];
      if (previous && pathKey(previous.dailyPath) !== pathKey(dailyPath)) {
        const stale = await this.store.io.read(previous.dailyPath);
        const cleaned = stale === null ? stale : removeEventBullets(stale, notePaths);
        if (cleaned !== stale) writes.push({ path: previous.dailyPath, before: stale, after: cleaned, type: 'daily' });
      }
      const dailyBefore = await this.store.io.read(dailyPath);
      const bullet = eventBullet(linked, target, settings.timeZone);
      const dailyAfter = upsertEventBullet(dailyBefore ?? await this.initialDaily(date), bullet, notePaths);
      if (dailyAfter !== dailyBefore) writes.push({ path: dailyPath, before: dailyBefore, after: dailyAfter, type: 'daily' });
      // A claim left by an event whose note is gone no longer holds the path.
      if (otherOwner) await this.store.commit([], state => { delete state.pathTypes[key]; });
      await this.store.commit(writes, state => {
        state.noteLinks[event.id] = { eventPath: target, dailyPath, bullet };
        if (current) delete state.pathTypes[pathKey(current)];
      });
      if (current) this.lastValid.delete(current);
      return target;
    });
  }

  /**
   * Notes the event could be bound to: its current Event Note and the notes
   * beside it whose names start the same way, such as `Standup (2).md` or
   * `Standup draft.md` next to `Standup.md`. Daily and Weekly Notes and notes
   * held by another event are left out.
   */
  async noteCandidates(event: CalendarEvent): Promise<string[]> {
    const current = this.store.state.noteLinks[event.id]?.eventPath;
    const stems = new Set([eventNotePath(event, this.sourceName(event), this.app, this.getSettings()), ...current ? [current] : []]
      .map(path => pathKey(path).replace(/\.md$/, '').replace(/ \(\d+\)$/, '')));
    const linkedDaily = new Set(Object.values(this.store.state.noteLinks).map(link => pathKey(link.dailyPath)));
    const candidates = (await this.store.io.listMarkdown()).filter(path => {
      const key = pathKey(path);
      if (current && key === pathKey(current)) return true;
      const claim = this.store.state.pathTypes[key];
      if (claim && (claim.type !== 'event' || claim.ownerId !== event.id)) return false;
      if (linkedDaily.has(key)) return false;
      const folder = (value: string) => value.slice(0, Math.max(value.lastIndexOf('/'), 0));
      return [...stems].some(stem => folder(key) === folder(stem) && key.startsWith(stem));
    });
    if (current && !candidates.some(path => pathKey(path) === pathKey(current))) candidates.push(current);
    return candidates.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  /** `target` picks the leaf to open in; a new tab otherwise. */
  async openDaily(date: string, target?: () => WorkspaceLeaf): Promise<string> {
    return this.serialized(async () => {
      const settings = this.getSettings();
      const day = dateAt(date, settings.timeZone).format('YYYY-MM-DD');
      const path = dailyNotePath(day, this.app, settings);
      const existing = await this.assertPathType(path, 'daily');
      const writes: PlannedWrite[] = existing === null ? [{ path, before: null, after: await this.initialDaily(day), type: 'daily' }] : [];
      await this.store.commit(writes, state => { state.pathTypes[pathKey(path)] = { type: 'daily' }; });
      await this.openPath(path, target);
      return path;
    });
  }

  async openWeekly(date: string, target?: () => WorkspaceLeaf): Promise<string> {
    return this.serialized(async () => {
      const settings = this.getSettings();
      const path = weeklyNotePath(date, this.app, settings);
      const existing = await this.assertPathType(path, 'weekly');
      const writes: PlannedWrite[] = existing === null ? [{ path, before: null, after: await this.initialWeekly(date), type: 'weekly' }] : [];
      await this.store.commit(writes, state => { state.pathTypes[pathKey(path)] = { type: 'weekly' }; });
      await this.openPath(path, target);
      return path;
    });
  }

  async updateLinkedInterval(event: CalendarEvent, interval: Interval): Promise<IntervalWritePlan> {
    const updated = { ...event, ...interval, allDay: interval.allDay ?? event.allDay };
    validateEventInterval(updated);
    const link = this.store.state.noteLinks[event.id];
    // A deleted Event Note stays deleted until the user opens the event again.
    if (!link || (!link.pendingRename && await this.store.io.read(link.eventPath) === null)) return { writes: [], event: updated };
    const plan = await this.planEventWrites(updated);
    return { writes: plan.writes, link: plan.link, event: updated };
  }

  async reschedule(event: CalendarEvent, interval: Interval): Promise<CalendarEvent> {
    return this.serialized(async () => {
      const { event: adopted, path } = await this.adoptOrphanNote(event);
      const updated = { ...adopted, ...interval, allDay: interval.allDay ?? adopted.allDay };
      validateInterval(updated.start, updated.end, updated.allDay);
      const plan = await this.planWithLookup(updated, { addMissing: true }, path);
      await this.store.commit(plan.writes, state => {
        state.noteLinks[event.id] = plan.link;
        if (event.sourceId !== 'local') state.overrides[event.id] = { start: updated.start, end: updated.end, allDay: updated.allDay };
      });
      return updated;
    });
  }

  async handleRename(file: Pick<TFile, 'path' | 'extension'>, oldPath: string): Promise<void> {
    return this.serialized(async () => {
      if (file.extension !== 'md') return;
      const remembered = this.lastValid.get(oldPath);
      if (remembered) {
        this.lastValid.delete(oldPath);
        this.lastValid.set(file.path, remembered);
      }
      const content = await this.store.io.read(file.path);
      if (content === null) return;
      const note = parseEventNote(content, file.path);
      if (note && this.store.state.noteLinks[note.id]?.eventPath === oldPath) {
        await this.assertPathType(file.path, 'event', note.id);
        // fileManager.renameFile rewrites wikilinks after the Vault rename
        // event. Writing the Daily file here races that rewrite's offsets.
        await this.store.commit([], state => {
          const link = state.noteLinks[note.id];
          link.eventPath = file.path;
          link.pendingRename = { oldPath, newPath: file.path };
          // Any rename, ours or the user's, settles where the note lives.
          delete link.moveTo;
          state.pathTypes[pathKey(file.path)] = { type: 'event', ownerId: note.id };
          delete state.pathTypes[pathKey(oldPath)];
        });
      } else {
        const entries = Object.entries(this.store.state.noteLinks).filter(([, link]) => link.dailyPath === oldPath);
        if (entries.length) await this.store.commit([], state => {
          for (const [id] of entries) state.noteLinks[id].dailyPath = file.path;
          state.pathTypes[pathKey(file.path)] = { type: 'daily' };
          delete state.pathTypes[pathKey(oldPath)];
        });
      }
    });
  }

  /** Called only after fileManager.renameFile resolves, or during startup recovery. */
  async finalizePendingRenames(newPath?: string): Promise<void> {
    return this.serialized(async () => {
      for (const [id, link] of Object.entries(this.store.state.noteLinks)) {
        const pending = link.pendingRename;
        if (!pending || (newPath && pathKey(pending.newPath) !== pathKey(newPath))) continue;
        const noteContent = await this.store.io.read(pending.newPath);
        const dailyBefore = await this.store.io.read(link.dailyPath);
        if (noteContent === null) throw new Error('Renamed Event Note is missing; relink this event.');
        const note = parseEventNote(noteContent, pending.newPath);
        if (!note || note.id !== id) throw new Error('Renamed Event Note identity changed; relink it before updating its Daily Note.');
        const event: CalendarEvent = { id, sourceId: note.source ?? 'local', uid: note.uid ?? id.slice(6),
          title: note.title, start: note.start, end: note.end, allDay: note.allDay };
        const bullet = eventBullet(event, pending.newPath, this.getSettings().timeZone);
        // Settle even when the entry is gone; the next open re-adds it.
        const notePaths = [pending.newPath, pending.oldPath];
        const dailyAfter = dailyBefore !== null && hasEventBullet(dailyBefore, notePaths) ? upsertEventBullet(dailyBefore, bullet, notePaths) : dailyBefore;
        const writes: PlannedWrite[] = dailyAfter === dailyBefore ? [] : [{ path: link.dailyPath, before: dailyBefore, after: dailyAfter, type: 'daily' }];
        await this.store.commit(writes, state => {
          const settled = state.noteLinks[id];
          settled.bullet = bullet;
          delete settled.pendingRename;
        });
      }
    });
  }
}
