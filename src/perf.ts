import type { StoreIO } from './store';

/** Calls, summed time and slowest call of one I/O operation. Concurrent calls overlap, so the sum can exceed the wall time. */
export interface IoStat { count: number; totalMs: number; maxMs: number }

/** One timed operation. It holds numbers only: no paths, names or note text. */
export interface PerfEntry {
  kind: 'open' | 'scan';
  at: string;
  totalMs: number;
  failed?: true;
  /** Another timed operation ran at the same time, so `io` and `counts` include its work. */
  overlapped?: true;
  phases: Record<string, number>;
  io: Record<string, IoStat>;
  counts: Record<string, number>;
  markdownFiles: number;
}

export interface PerfTrace {
  /** Attribute the time since the previous mark, or the start, to `phase`. */
  mark(phase: string): void;
  end(failed?: boolean): void;
}

const TIMED = ['read', 'write', 'listMarkdown', 'loadData', 'saveData', 'loadJournal', 'saveJournal', 'clearJournal'] as const;
const round = (ms: number): number => Math.round(ms * 10) / 10;

/** Keeps the timings of the latest operations in memory for the user to copy out. */
export class PerfLog {
  readonly entries: PerfEntry[] = [];
  private markdownFiles = 0;
  // Every running trace receives each call, so its numbers are its own window.
  private active = new Set<{ overlapped: boolean; io: Record<string, IoStat>; counts: Record<string, number> }>();

  constructor(private readonly limit = 50, private readonly now: () => number = () => performance.now()) {}

  count(name: string, by = 1): void {
    for (const trace of this.active) trace.counts[name] = (trace.counts[name] ?? 0) + by;
  }

  /** The same adapter, with every asynchronous call timed. */
  wrap(io: StoreIO): StoreIO {
    const wrapped: StoreIO = { ...io };
    if (io.markdownRevision) wrapped.markdownRevision = io.markdownRevision.bind(io);
    for (const name of TIMED) {
      const call = (io[name] as (...args: unknown[]) => Promise<unknown>).bind(io);
      (wrapped as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
        const started = this.now();
        try {
          const result = await call(...args);
          if (name === 'listMarkdown') this.markdownFiles = (result as string[]).length;
          return result;
        } finally {
          const ms = this.now() - started;
          for (const trace of this.active) {
            const stat = trace.io[name] ??= { count: 0, totalMs: 0, maxMs: 0 };
            stat.count++; stat.totalMs += ms; stat.maxMs = Math.max(stat.maxMs, ms);
          }
        }
      };
    }
    return wrapped;
  }

  start(kind: PerfEntry['kind']): PerfTrace {
    const started = this.now();
    let last = started;
    const phases: Record<string, number> = {};
    const self = { overlapped: this.active.size > 0, io: {} as Record<string, IoStat>, counts: {} as Record<string, number> };
    for (const other of this.active) other.overlapped = true;
    this.active.add(self);
    return {
      mark: phase => {
        const now = this.now();
        phases[phase] = round((phases[phase] ?? 0) + now - last);
        last = now;
      },
      end: failed => {
        if (!this.active.delete(self)) return;
        for (const stat of Object.values(self.io)) { stat.totalMs = round(stat.totalMs); stat.maxMs = round(stat.maxMs); }
        const entry: PerfEntry = { kind, at: new Date().toISOString(), totalMs: round(this.now() - started), phases, io: self.io, counts: self.counts, markdownFiles: this.markdownFiles };
        if (failed) entry.failed = true;
        if (self.overlapped) entry.overlapped = true;
        this.entries.push(entry);
        if (this.entries.length > this.limit) this.entries.shift();
      },
    };
  }

  report(environment: Record<string, string>): string {
    return JSON.stringify({ ...environment, entries: this.entries }, null, 2);
  }
}
