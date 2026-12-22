import { Notice } from 'obsidian';
import { OpenTracker, type OpenDetail, type OpenStep } from './open-progress';

/** An open faster than this shows nothing, so quick opens do not flash a notice. */
const DELAY_MS = 120;
const TICK_MS = 200;
const DONE_MS = 1500;
const MARKS = { done: '✓', running: '…', failed: '✕' };

/**
 * A notice that lists what opening an Event Note is doing, with a running time
 * for each step. It closes by itself after a success and stays after a failure.
 */
export class OpenNotice {
  private readonly tracker = new OpenTracker();
  private notice?: Notice;
  private titleEl?: HTMLElement;
  private stepsEl?: HTMLElement;
  private errorEl?: HTMLElement;
  private readonly delay = window.setTimeout(() => this.show(), DELAY_MS);
  // Redrawing on a timer keeps the seconds moving and bounds the work while many notes are read.
  private readonly tick = window.setInterval(() => this.render(), TICK_MS);

  get opened(): boolean { return this.tracker.opened; }

  readonly step = (step: OpenStep, detail?: OpenDetail): void => { this.tracker.step(step, detail); };

  /** Show the notice now, bringing it back if it was dismissed. */
  show(): void {
    if (this.notice?.messageEl.isConnected) return;
    this.notice = new Notice('', 0);
    const root = this.notice.messageEl;
    root.empty();
    root.addClass('cn-refresh-notice', 'cn-open-notice');
    // Only the title is announced; the seconds would be read out on every tick.
    this.titleEl = root.createDiv({ cls: 'cn-refresh-title', attr: { role: 'status' } });
    this.stepsEl = root.createEl('ol', { cls: 'cn-open-steps' });
    this.errorEl = root.createDiv({ cls: 'cn-refresh-detail', attr: { role: 'alert' } });
    this.render();
  }

  private render(): void {
    if (!this.notice || !this.titleEl || !this.stepsEl || !this.errorEl) return;
    const view = this.tracker.view();
    this.notice.messageEl.toggleClass('is-failed', view.state === 'failed');
    if (this.titleEl.textContent !== view.title) this.titleEl.setText(view.title);
    this.stepsEl.empty();
    for (const row of view.rows) {
      const item = this.stepsEl.createEl('li', { cls: `is-${row.state}` });
      item.createSpan({ cls: 'cn-open-mark', text: MARKS[row.state], attr: { 'aria-hidden': 'true' } });
      const text = item.createDiv({ cls: 'cn-open-step' });
      text.createDiv({ text: row.label });
      if (row.detail) text.createDiv({ cls: 'cn-refresh-detail', text: row.detail });
      item.createSpan({ cls: 'cn-open-seconds', text: row.seconds });
    }
    if (this.errorEl.textContent !== view.error) this.errorEl.setText(view.error);
    this.errorEl.hidden = !view.error;
  }

  private stop(): void {
    window.clearTimeout(this.delay);
    window.clearInterval(this.tick);
  }

  finish(): void {
    this.stop();
    this.tracker.finish();
    this.render();
    const notice = this.notice;
    if (notice) window.setTimeout(() => notice.hide(), DONE_MS);
  }

  fail(error: unknown): void {
    this.stop();
    this.tracker.fail(error);
    this.show();
    this.render();
  }
}
