/** What opening an Event Note is doing, in the words the notice shows. */
export type OpenStep = 'queue' | 'search' | 'choose' | 'create' | 'open' | 'link';

export interface OpenDetail { path?: string; done?: number; total?: number }

/** Called when a step starts, and again with new details while it runs. */
export type OpenProgress = (step: OpenStep, detail?: OpenDetail) => void;

const LABELS: Record<OpenStep, string> = {
  queue: 'Waiting for other calendar work',
  search: 'Looking for an existing note',
  choose: 'Waiting for you to choose a note',
  create: 'Creating the note',
  open: 'Opening the note',
  link: 'Updating the Daily Note',
};

export interface OpenRow { label: string; detail: string; seconds: string; state: 'done' | 'running' | 'failed' }

export interface OpenView { title: string; state: 'running' | 'done' | 'failed'; rows: OpenRow[]; error: string }

interface StepRecord { step: OpenStep; detail: OpenDetail; startedAt: number; endedAt?: number }

/** Records the steps of one open and how long each took. Free of Obsidian so it can be tested. */
export class OpenTracker {
  private readonly steps: StepRecord[] = [];
  private state: OpenView['state'] = 'running';
  private error = '';

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** The note is on screen; what still runs only updates the Daily Note and the plugin's data. */
  get opened(): boolean { return this.steps.some(record => record.step === 'open' && record.endedAt !== undefined); }

  step(step: OpenStep, detail: OpenDetail = {}): void {
    if (this.state !== 'running') return;
    const last = this.steps.at(-1);
    if (last?.step === step) { last.detail = { ...last.detail, ...detail }; return; }
    this.end();
    this.steps.push({ step, detail, startedAt: this.now() });
  }

  finish(): void { this.end(); this.state = 'done'; }

  fail(error: unknown): void {
    // The failed step keeps no end, so a failed open does not count as opened.
    this.state = 'failed';
    this.failedAt = this.now();
    this.error = error instanceof Error ? error.message : 'The action failed.';
  }

  private failedAt = 0;

  private end(): void {
    const last = this.steps.at(-1);
    if (last && last.endedAt === undefined) last.endedAt = this.now();
  }

  view(): OpenView {
    const title = this.state === 'failed'
      ? this.opened ? 'Event Note opened, but not linked' : 'Could not open the Event Note'
      : this.state === 'done' ? 'Event Note opened'
        : this.opened ? 'Event Note opened, finishing up…' : 'Opening Event Note…';
    const rows = this.steps.map((record): OpenRow => {
      const { path, done, total } = record.detail;
      const until = record.endedAt ?? (this.state === 'failed' ? this.failedAt : this.now());
      return {
        label: LABELS[record.step],
        detail: path ?? (total ? `Read ${done ?? 0} of ${total} notes` : ''),
        seconds: `${(Math.max(0, until - record.startedAt) / 1000).toFixed(1)} s`,
        state: record.endedAt !== undefined ? 'done' : this.state === 'failed' ? 'failed' : 'running',
      };
    });
    return { title, state: this.state, rows, error: this.error };
  }
}
