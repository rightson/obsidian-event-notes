import type { CalendarEvent } from './types';

/** What happens by itself when an event starts. */
export type StartAction = 'none' | 'open' | 'record';

/** A start missed by more than this, such as while the computer slept, is let go: a microphone turned on late surprises people. */
export const LATE_MS = 10 * 60_000;

/** Kept on this device: with synced settings, every computer would open and record the same meeting. */
export interface StartState {
  action: StartAction;
  /** When the action was chosen. Events already under way then are left alone. */
  since: number;
  /** Starts already acted on, by event and start time, with the event's end. */
  handled: Record<string, number>;
  /** Starts whose recording the user called off, likewise. */
  declined: Record<string, number>;
}

export type StartingEvent = Pick<CalendarEvent, 'id' | 'start' | 'end' | 'allDay' | 'status'>;

export interface EventStartHost<E extends StartingEvent> {
  now(): number;
  load(): unknown;
  save(state: StartState): void;
  events(): readonly E[];
  start(event: E, record: boolean): void;
}

export const isStartAction = (value: unknown): value is StartAction => value === 'none' || value === 'open' || value === 'record';

function ends(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, number] => Number.isFinite(entry[1])));
}

export function readStartState(raw: unknown): StartState {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<StartState>;
  return {
    action: isStartAction(input.action) ? input.action : 'none',
    since: Number.isFinite(input.since) ? input.since! : 0,
    handled: ends(input.handled),
    declined: ends(input.declined),
  };
}

// A rescheduled event starts anew; a longer or renamed one does not.
const startKey = (event: Pick<StartingEvent, 'id' | 'start'>): string => `${Date.parse(event.start)}|${event.id}`;

/** Acts once on the start of each timed event. Compares with the clock on every `tick`, so a late timer still acts. */
export class EventStarter<E extends StartingEvent> {
  private state: StartState;

  constructor(private readonly host: EventStartHost<E>) { this.state = readStartState(host.load()); }

  get action(): StartAction { return this.state.action; }

  setAction(action: StartAction): void {
    if (action === this.state.action) return;
    this.state.action = action;
    this.state.since = this.host.now();
    this.host.save(this.state);
  }

  /** The user called off this event's recording; its note still opens. */
  decline(event: Pick<StartingEvent, 'id' | 'start' | 'end'>): void {
    this.state.declined[startKey(event)] = Date.parse(event.end);
    this.host.save(this.state);
  }

  tick(): void {
    if (this.state.action === 'none') return;
    const now = this.host.now();
    const due = this.host.events().filter(event => {
      const start = Date.parse(event.start);
      return !event.allDay && event.status !== 'cancelled' && event.status !== 'removed'
        && start >= this.state.since && start <= now && now - start <= LATE_MS && Date.parse(event.end) > now
        && !Object.hasOwn(this.state.handled, startKey(event));
    });
    if (!due.length) return;
    for (const list of [this.state.handled, this.state.declined]) {
      // An event can be shortened and then lengthened again, so a start is remembered until it is too late to act on.
      for (const [key, end] of Object.entries(list)) if (Math.max(end, parseInt(key, 10) + LATE_MS) < now) delete list[key];
    }
    for (const event of due) this.state.handled[startKey(event)] = Date.parse(event.end);
    // Saved before acting, so a crash while acting does not repeat it at every restart.
    this.host.save(this.state);
    for (const event of due) this.host.start(event, this.state.action === 'record' && !Object.hasOwn(this.state.declined, startKey(event)));
  }
}
