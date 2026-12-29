import type { CalendarEvent, RecordingStopMode } from './types';

/** How long before the end the question whether to stop appears. */
export const ASK_BEFORE_MS = 2 * 60_000;
/** How much longer a recording can be made to go on, in one answer. */
export const EXTEND_MS = [5, 15, 30, 60].map(minutes => minutes * 60_000);
/** How long to wait before trying again to open a microphone that failed at the start. */
export const RETRY_MS = 30_000;

export type RecordedEvent = Pick<CalendarEvent, 'id' | 'sourceId' | 'title' | 'start' | 'end' | 'allDay'>;

/** What survives a restart: a recording waiting for its event, or one cut off (`audioPath`). */
export interface SavedRecording { event: RecordedEvent; notePath: string; audioPath?: string }

export type RecordingState = 'armed' | 'starting' | 'recording' | 'saving';

/** One running microphone capture, writing to `path()` as it goes. */
export interface Capture {
  path(): string;
  /** Resolves once the last audio is written. */
  stop(): Promise<void>;
}

export interface Question {
  title: string;
  /** When the event, with any extension, ends. */
  end: number;
  /** Ends still ahead at which it can be told to stop, other than the one it stops at anyway. */
  ends: number[];
  /** Later ends to choose from. */
  later: number[];
  /** Whether it can go on until someone stops it. */
  keep: boolean;
  /** When recording stops without an answer, if it does. */
  stopsAt?: number;
}
/** How a recording ends, read on every tick so that a change applies to one already running. */
export interface StopRule { mode: RecordingStopMode; afterMinutes: number }
/** `until` records on to that time, and then follows the stop rule; `stopAt` stops there. */
export type Answer = 'stop' | 'keep' | { stopAt: number } | { until: number };

export interface RecorderHost {
  now(): number;
  stopRule(): StopRule;
  load(): SavedRecording[];
  save(recordings: SavedRecording[]): void;
  /** The event as the calendar has it now; null when it was cancelled or deleted, undefined when unknown. */
  lookup(event: RecordedEvent): RecordedEvent | null | undefined;
  /** Rejects when there is no usable microphone. */
  checkMicrophone(): Promise<void>;
  /** `ended` is called when the capture stops by itself, such as an unplugged microphone or a full disk. */
  capture(event: RecordedEvent, notePath: string, ended: (reason: string) => void): Promise<Capture>;
  /** Embed the audio in the note. */
  link(notePath: string, audioPath: string): Promise<void>;
  hasAudio(path: string): boolean;
  /** Show the question; the returned function takes it away. */
  ask(question: Question, answer: (answer: Answer) => void): () => void;
  notify(message: string): void;
  formatTime(time: number): string;
  changed(): void;
}

interface Session {
  event: RecordedEvent;
  notePath: string;
  state: RecordingState;
  capture?: Capture;
  startedAt?: number;
  /** End set by an answer, later than the event's. */
  until?: number;
  /** The end the question was asked for; a new end asks again. */
  askedFor?: number;
  /** The end at which the user chose to stop. */
  stopAt?: number;
  hideQuestion?: () => void;
  /** The end and stop rule the question on screen was made for. */
  shownFor?: string;
  /** The stop rule at the last tick. */
  rule?: string;
  /** The start or save under way. */
  work?: Promise<void>;
  /** Why an automatic start failed, and when to try again. */
  failure?: string;
  retryAt?: number;
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const snapshot = ({ id, sourceId, title, start, end, allDay }: RecordedEvent): RecordedEvent => ({ id, sourceId, title, start, end, allDay });

export function readSavedRecordings(raw: unknown): SavedRecording[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item: Partial<SavedRecording> | null): item is SavedRecording => typeof item?.notePath === 'string'
    && (item.audioPath === undefined || typeof item.audioPath === 'string')
    && typeof item.event?.id === 'string' && typeof item.event.title === 'string'
    && Number.isFinite(Date.parse(item.event.start)) && Number.isFinite(Date.parse(item.event.end)));
}

/**
 * Records events the user asked to record. A recording waits for its event's
 * start; whether it then asks near the end, stops by itself, or goes on until
 * the user stops it is the host's `stopRule`. Times are compared with the clock on every `tick`, so a computer
 * that slept through a deadline acts on it when it wakes.
 */
export class MeetingRecorder {
  private sessions = new Map<string, Session>();
  private disposed = false;

  constructor(private readonly host: RecorderHost) {}

  stateOf(eventId: string): RecordingState | undefined { return this.sessions.get(eventId)?.state; }

  get active(): Array<{ event: RecordedEvent; notePath: string; state: RecordingState; startedAt?: number }> { return [...this.sessions.values()]; }

  isWriting(audioPath: string): boolean {
    return [...this.sessions.values()].some(session => session.capture?.path() === audioPath);
  }

  /** Take up what an earlier run of the app left behind. */
  async restore(): Promise<void> {
    const saved = this.host.load();
    for (const { event, notePath, audioPath } of saved) {
      if (audioPath === undefined && !this.sessions.has(event.id)) this.sessions.set(event.id, { event, notePath, state: 'armed' });
    }
    this.changed();
    for (const { event, notePath, audioPath } of saved) {
      if (audioPath === undefined || !this.host.hasAudio(audioPath)) continue;
      const linked = await this.link(notePath, audioPath);
      this.host.notify(`The recording of “${event.title}” was cut off when Obsidian closed. What was recorded is in ${audioPath}.${linked}`);
    }
  }

  /** Record `event` from its start, or from now when it has already started. */
  async arm(event: RecordedEvent, notePath: string): Promise<void> {
    if (this.sessions.has(event.id)) return;
    if (event.allDay) throw new Error('An all-day event has no start and end time to record between.');
    if (Date.parse(event.end) <= Date.parse(event.start)) throw new Error(`“${event.title}” has no length, so there is nothing to record between its start and end.`);
    const now = this.host.now();
    if (now >= Date.parse(event.end)) throw new Error(`“${event.title}” has already ended.`);
    const session: Session = { event: snapshot(event), notePath, state: 'starting' };
    this.sessions.set(event.id, session);
    this.host.changed();
    if (now >= Date.parse(event.start)) {
      try { await this.begin(session); }
      catch (error) { this.drop(session); throw error; }
      return;
    }
    // Asking for the microphone now shows a missing permission before the meeting, not at its start.
    try { await this.host.checkMicrophone(); }
    catch (error) { this.drop(session); throw error; }
    if (this.disposed) return;
    session.state = 'armed';
    this.changed();
    this.host.notify(`“${event.title}” will be recorded from ${this.host.formatTime(Date.parse(event.start))}. Keep Obsidian open.`);
  }

  /** Call off a recording that has not started. */
  cancel(eventId: string): void {
    const session = this.sessions.get(eventId);
    if (session?.state !== 'armed') return;
    this.drop(session);
    this.host.notify(`“${session.event.title}” will not be recorded.`);
  }

  /** Ask now whether to stop. */
  ask(eventId: string): void {
    const session = this.sessions.get(eventId);
    if (session?.state !== 'recording') return;
    const end = this.endOf(session);
    const { mode } = this.host.stopRule();
    const stopsAt = session.stopAt === end ? end : this.stopsAt(end);
    const now = this.host.now();
    const from = Math.max(stopsAt ?? end, now);
    const later = EXTEND_MS.map(length => from + length);
    // An extension can be taken back while the event's own end is still ahead.
    const ends = [...new Set([Date.parse(session.event.end), end])].filter(time => time > now && time !== stopsAt);
    session.hideQuestion?.();
    session.shownFor = `${end} ${this.ruleKey()}`;
    session.hideQuestion = this.host.ask({ title: session.event.title, end, ends, later, keep: mode === 'never', stopsAt }, answer => {
      if (session.state !== 'recording') return;
      session.hideQuestion?.();
      session.hideQuestion = undefined;
      if (answer === 'stop') { void this.finish(session); return; }
      if (answer === 'keep') session.stopAt = undefined;
      else {
        const time = 'stopAt' in answer ? answer.stopAt : answer.until;
        session.until = time;
        // Without a question to follow, the new end is when the recording stops.
        const stops = 'stopAt' in answer || mode === 'auto' || mode === 'never';
        session.stopAt = stops ? time : undefined;
        if (stops) {
          session.askedFor = time;
          this.host.notify(`Recording “${session.event.title}” until ${this.host.formatTime(time)}.`);
        }
      }
      this.tick();
    });
  }

  tick(): void {
    if (this.disposed) return;
    for (const session of [...this.sessions.values()]) {
      if (session.state === 'armed') this.tickArmed(session);
      else if (session.state === 'recording') this.tickRecording(session);
    }
  }

  private tickArmed(session: Session): void {
    const current = this.host.lookup(session.event);
    if (current === null || current?.allDay) {
      this.drop(session);
      this.host.notify(`“${session.event.title}” ${current ? 'is now an all-day event' : 'is no longer in the calendar'}, so it will not be recorded.`);
      return;
    }
    if (current && (current.start !== session.event.start || current.end !== session.event.end || current.title !== session.event.title)) {
      // A start still ahead is a new attempt, so its failure is reported again.
      if (Date.parse(current.start) > this.host.now()) session.failure = session.retryAt = undefined;
      session.event = snapshot(current);
      this.changed();
    }
    const now = this.host.now();
    if (now >= Date.parse(session.event.end)) {
      this.drop(session);
      this.host.notify(`“${session.event.title}” was not recorded: ${session.failure ?? 'Obsidian was closed or the computer was asleep until it ended.'}`);
    } else if (now >= Date.parse(session.event.start) && now >= (session.retryAt ?? 0)) {
      this.begin(session).catch(error => {
        // A microphone may still be reconnecting, and most of the meeting may be ahead.
        const first = !session.failure;
        session.failure = message(error);
        session.retryAt = this.host.now() + RETRY_MS;
        session.state = 'armed';
        this.changed();
        if (first) this.host.notify(`“${session.event.title}” is not being recorded yet: ${session.failure} Trying again until it ends.`);
      });
    }
  }

  private tickRecording(session: Session): void {
    const now = this.host.now();
    const current = this.host.lookup(session.event);
    // An event moved to another time no longer says when this meeting ends, and an end already past would stop it unasked.
    if (current && !current.allDay && Date.parse(current.start) <= now && Date.parse(current.end) > now) session.event = snapshot(current);
    const rule = this.ruleKey();
    const changed = session.rule !== undefined && session.rule !== rule;
    session.rule = rule;
    let end = this.endOf(session);
    if (changed && session.stopAt !== end && now >= (this.stopsAt(end) ?? Infinity)) {
      // The new rule's time passed before it was chosen, so nobody has been told that recording stops.
      end = session.until = now + ASK_BEFORE_MS;
      session.askedFor = end;
      this.ask(session.event.id);
    } else if (session.hideQuestion && session.shownFor !== `${end} ${rule}`) this.ask(session.event.id);
    const { mode } = this.host.stopRule();
    const asks = mode === 'ask' || mode === 'confirm';
    if (now >= end && session.stopAt === end) void this.finish(session);
    else if (now >= (this.stopsAt(end) ?? Infinity)) void this.finish(session, mode === 'ask' ? 'Nobody answered, so the recording was stopped.' : '');
    else if (asks && now >= end - ASK_BEFORE_MS && session.askedFor !== end) {
      session.askedFor = end;
      this.ask(session.event.id);
    }
  }

  private ruleKey(): string {
    const { mode, afterMinutes } = this.host.stopRule();
    return `${mode} ${afterMinutes}`;
  }

  /** When a recording whose event ends at `end` stops with nobody there. */
  private stopsAt(end: number): number | undefined {
    const { mode, afterMinutes } = this.host.stopRule();
    return mode === 'ask' || mode === 'auto' ? end + afterMinutes * 60_000 : undefined;
  }

  private endOf(session: Session): number { return Math.max(Date.parse(session.event.end), session.until ?? 0); }

  private begin(session: Session): Promise<void> { return session.work = this.start(session); }

  private async start(session: Session): Promise<void> {
    session.state = 'starting';
    this.host.changed();
    let endedEarly: string | undefined;
    session.capture = await this.host.capture(session.event, session.notePath, reason => {
      endedEarly = reason;
      if (session.state === 'recording') void this.finish(session, reason);
    });
    session.state = 'recording';
    session.startedAt = this.host.now();
    this.changed();
    if (this.disposed || endedEarly) { await this.finish(session, endedEarly); return; }
    this.host.notify(`Recording “${session.event.title}”.`);
    this.tick();
  }

  private finish(session: Session, reason = ''): Promise<void> {
    if (session.state !== 'recording' || !session.capture) return session.work ?? Promise.resolve();
    session.state = 'saving';
    return session.work = this.saveAudio(session, session.capture, reason);
  }

  private async saveAudio(session: Session, capture: Capture, reason: string): Promise<void> {
    session.hideQuestion?.();
    session.hideQuestion = undefined;
    this.host.changed();
    let problem = '';
    try { await capture.stop(); }
    catch (error) { problem = ` The end may be missing: ${message(error)}`; }
    const path = capture.path();
    const linked = await this.link(session.notePath, path);
    this.drop(session);
    this.host.notify(`${reason ? `${reason} ` : ''}Saved the recording of “${session.event.title}” to ${path}.${problem}${linked}`);
  }

  /** Empty when the link was added, otherwise why not. */
  private async link(notePath: string, audioPath: string): Promise<string> {
    try { await this.host.link(notePath, audioPath); return ''; }
    catch (error) { return ` It could not be linked from the note: ${message(error)}`; }
  }

  /** Follow a renamed note or audio file. */
  renamed(from: string, to: string): void {
    let found = false;
    for (const session of this.sessions.values()) {
      if (session.notePath === from) { session.notePath = to; found = true; }
      if (session.capture?.path() === to) found = true;
    }
    if (found) this.changed();
  }

  /** Stop and save running recordings; those still waiting are kept for the next start. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await Promise.allSettled([...this.sessions.values()].map(session => session.state === 'recording' ? this.finish(session) : session.work));
  }

  private drop(session: Session): void {
    session.hideQuestion?.();
    this.sessions.delete(session.event.id);
    this.changed();
  }

  private changed(): void {
    this.host.save([...this.sessions.values()].filter(session => session.state !== 'starting' || session.capture)
      .map(({ event, notePath, capture }) => ({ event, notePath, ...capture ? { audioPath: capture.path() } : {} })));
    this.host.changed();
  }
}
