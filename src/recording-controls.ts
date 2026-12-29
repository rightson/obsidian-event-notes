import { MarkdownView, Menu, Notice, TFile, setIcon, type App } from 'obsidian';
import { captureMicrophone, checkMicrophone } from './audio-capture';
import { MeetingRecorder, readSavedRecordings, type Answer, type Question, type RecordedEvent, type RecordingState, type StopRule } from './meeting-recorder';

// Waiting recordings belong to this device's microphone, so they stay out of the synced plugin data.
const STORAGE_KEY = 'event-notes-recordings';

/** What the record button of a note is about. */
export type RecordingTarget = { kind: 'event'; eventId: string } | { kind: 'daily'; date: string };

export interface RecordingHost {
  app: App;
  target(file: TFile): RecordingTarget | undefined;
  /** The events the button of this note can record: its own, or those of its day. */
  events(file: TFile, target: RecordingTarget): Promise<RecordedEvent[]>;
  lookup(event: RecordedEvent): RecordedEvent | null | undefined;
  /** The “Open as Gantt” button, which the record button sits to the left of. */
  ganttAction(view: MarkdownView): HTMLElement | undefined;
  /** The note's open editor, if any. */
  editorFor(path: string): MarkdownView | undefined;
  format(time: number, format: string): string;
  stopRule(): StopRule;
  statusBar: HTMLElement;
}

const LOOK: Record<RecordingState | 'idle', [icon: string, title: string]> = {
  idle: ['mic', 'Record meeting'],
  armed: ['alarm-clock', 'Recording starts with the event. Click to cancel'],
  starting: ['loader', 'Starting the recording'],
  recording: ['circle-stop', 'Recording. Click to stop or to change when it stops'],
  saving: ['loader', 'Saving the recording'],
};
const ORDER: RecordingState[] = ['recording', 'saving', 'starting', 'armed'];

/** File names lose what file systems and Obsidian links cannot hold. */
export const audioName = (title: string, stamp: string): string =>
  `${stamp} ${title.replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)}`.trim();

/** The record button of Event Notes and Daily Notes, the status bar timer, and the question near the end. */
export class RecordingControls {
  readonly recorder: MeetingRecorder;
  private disposed = false;
  private buttons = new Map<MarkdownView, { el: HTMLElement; shown: string }>();

  constructor(private readonly host: RecordingHost) {
    const { app } = host;
    this.recorder = new MeetingRecorder({
      now: () => Date.now(),
      stopRule: () => host.stopRule(),
      load: () => readSavedRecordings(app.loadLocalStorage(STORAGE_KEY)),
      save: list => app.saveLocalStorage(STORAGE_KEY, list.length ? list : null),
      lookup: event => host.lookup(event),
      checkMicrophone,
      capture: (event, notePath, ended) => captureMicrophone(app, audioName(event.title, host.format(Date.now(), 'YYYY-MM-DD HHmm')), notePath, ended),
      link: (notePath, audioPath) => this.link(notePath, audioPath),
      hasAudio: path => { const file = app.vault.getAbstractFileByPath(path); return file instanceof TFile && file.stat.size > 0; },
      ask: (question, answer) => this.ask(question, answer),
      notify: message => { new Notice(message, 8000); },
      formatTime: time => host.format(time, 'MM-DD HH:mm'),
      changed: () => { this.sync(); },
    });
    host.statusBar.addClass('cn-recording-status', 'mod-clickable');
    host.statusBar.hide();
    host.statusBar.addEventListener('click', event => {
      const running = this.recorder.active.filter(session => session.state === 'recording');
      if (running.length === 1) this.recorder.ask(running[0].event.id);
      else this.menu(running.map(session => session.event), '', event);
    });
  }

  tick(): void {
    this.recorder.tick();
    this.showStatus();
  }

  /** Add, move on, or hide the button of every open note. */
  sync(): void {
    // Saving the last recording still reports changes after the buttons are gone.
    if (this.disposed) return;
    const views = new Set<MarkdownView>();
    this.host.app.workspace.iterateAllLeaves(({ view }) => {
      if (!(view instanceof MarkdownView)) return;
      views.add(view);
      const target = view.file ? this.host.target(view.file) : undefined;
      let button = this.buttons.get(view);
      if (!button) {
        if (!target) return;
        button = { el: view.addAction('mic', LOOK.idle[1], event => { void this.click(view, event); }), shown: '' };
        this.buttons.set(view, button);
        this.host.ganttAction(view)?.before(button.el);
      }
      button.el.toggle(!!target);
      const state = target && this.stateFor(target, view.file?.path);
      const shown = state ?? 'idle';
      if (button.shown === shown) return;
      button.shown = shown;
      const [icon, title] = LOOK[shown];
      setIcon(button.el, icon);
      button.el.setAttr('aria-label', title);
      button.el.toggleClass('cn-is-recording', shown === 'recording');
      button.el.toggleClass('cn-is-armed', shown === 'armed');
    });
    for (const view of this.buttons.keys()) if (!views.has(view)) this.buttons.delete(view);
    this.showStatus();
  }

  dispose(): void {
    this.disposed = true;
    for (const { el } of this.buttons.values()) el.remove();
    this.buttons.clear();
    void this.recorder.dispose();
  }

  private stateFor(target: RecordingTarget, path?: string): RecordingState | undefined {
    const states = this.sessionsOf(target, path).map(session => session.state);
    return ORDER.find(state => states.includes(state));
  }

  private sessionsOf(target: RecordingTarget, path?: string) {
    return this.recorder.active.filter(({ event, notePath }) => target.kind === 'event' ? event.id === target.eventId
      : notePath === path || this.host.format(Date.parse(event.start), 'YYYY-MM-DD') === target.date);
  }

  private async click(view: MarkdownView, event: MouseEvent): Promise<void> {
    const { file } = view;
    const target = file && this.host.target(file);
    if (!file || !target) return;
    try {
      const found = await this.host.events(file, target);
      // A recording started here can still be stopped here after its event left this day.
      const events = [...new Map([...found, ...this.sessionsOf(target, file.path).map(session => session.event)].map(item => [item.id, item])).values()];
      if (!events.length) throw new Error('No event of this day is left to record.');
      if (events.length === 1) await this.act(events[0], file.path);
      else this.menu(events, file.path, event);
    } catch (error) { this.fail(error); }
  }

  private menu(events: RecordedEvent[], notePath: string, at: MouseEvent): void {
    const menu = new Menu();
    for (const event of events) {
      const state = this.recorder.stateOf(event.id);
      const verb = state === 'recording' ? 'Stop recording' : state === 'armed' ? 'Do not record' : 'Record';
      const times = `${this.host.format(Date.parse(event.start), 'HH:mm')}–${this.host.format(Date.parse(event.end), 'HH:mm')}`;
      menu.addItem(item => item.setTitle(`${verb}: ${times} ${event.title}`).setIcon(LOOK[state ?? 'idle'][0])
        .setDisabled(state === 'starting' || state === 'saving')
        .onClick(() => { this.act(event, notePath).catch(error => this.fail(error)); }));
    }
    menu.showAtMouseEvent(at);
  }

  private async act(event: RecordedEvent, notePath: string): Promise<void> {
    const state = this.recorder.stateOf(event.id);
    if (state === 'recording') this.recorder.ask(event.id);
    else if (state === 'armed') this.recorder.cancel(event.id);
    else if (!state) await this.recorder.arm(event, notePath);
  }

  private fail(error: unknown): void { new Notice(error instanceof Error ? error.message : 'Could not record this event.'); }

  private showStatus(): void {
    const running = this.recorder.active.filter(session => session.state === 'recording');
    const { statusBar } = this.host;
    statusBar.toggle(running.length > 0);
    if (!running.length) return;
    const seconds = Math.max(0, Math.floor((Date.now() - (running[0].startedAt ?? Date.now())) / 1000));
    const two = (value: number) => String(value).padStart(2, '0');
    const elapsed = `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
    statusBar.setText(running.length === 1 ? `● ${elapsed} ${running[0].event.title}` : `● ${running.length} recordings`);
    statusBar.setAttr('aria-label', 'Recording. Click to stop or to change when it stops');
  }

  /** A notice does not take the focus from someone typing notes; a system notification reaches them in another app. */
  private ask({ title, end, ends, later, keep, stopsAt }: Question, answer: (answer: Answer) => void): () => void {
    const time = (value: number) => this.host.format(value, 'HH:mm');
    const over = Date.now() >= end;
    const text = `“${title}” ${over ? 'ended' : 'ends'} at ${time(end)}. Stop recording?`;
    const notice = new Notice(createFragment(fragment => {
      fragment.createDiv({ text });
      fragment.createDiv({ cls: 'cn-recording-hint', text: stopsAt === undefined ? 'Without an answer it keeps recording.' : `Without an answer it stops at ${time(stopsAt)}.` });
      const buttons = fragment.createDiv({ cls: 'cn-recording-answers' });
      const button = (label: string, value: Answer, cls = '') => {
        buttons.createEl('button', { text: label, cls }).addEventListener('click', () => { answer(value); });
      };
      button('Stop now', 'stop', 'mod-cta');
      for (const stopAt of ends) button(`Stop at ${time(stopAt)}`, { stopAt });
      if (keep) button('Keep recording', 'keep');
      for (const until of later) button(`Until ${time(until)}`, { until });
    }), 0);
    let system: Notification | undefined;
    if (!activeDocument.hasFocus()) {
      try {
        system = new Notification('Event Notes', { body: text });
        system.onclick = () => { window.focus(); };
      } catch { /* the notice still asks */ }
    }
    return () => { notice.hide(); system?.close(); };
  }

  private async link(notePath: string, audioPath: string): Promise<void> {
    const { app } = this.host;
    const note = app.vault.getAbstractFileByPath(notePath);
    const audio = app.vault.getAbstractFileByPath(audioPath);
    if (!(note instanceof TFile)) throw new Error(`${notePath} no longer exists.`);
    if (!(audio instanceof TFile)) throw new Error(`${audioPath} no longer exists.`);
    const link = app.fileManager.generateMarkdownLink(audio, notePath).replace(/^!?/, '!');
    const added = (content: string) => `${!content || content.endsWith('\n') ? '' : '\n'}\n${link}\n`;
    const editor = this.host.editorFor(notePath)?.editor;
    if (editor) editor.replaceRange(added(editor.getValue()), editor.offsetToPos(editor.getValue().length));
    else await app.vault.process(note, content => content + added(content));
  }
}
