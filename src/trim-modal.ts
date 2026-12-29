import { Modal, Notice, type App, type TFile } from 'obsidian';
import { audioDuration, formatSeconds, parseSeconds, repairAudio, trimAudio } from './audio-trim';

const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** Listen to an audio file, choose the part to keep, and replace the file with that part. */
export class TrimAudioModal extends Modal {
  private audio?: Blob;
  private stopAt?: number;
  private saving = false;
  private closed = false;
  /** The file as it was when its audio was read. */
  private opened = { size: 0, mtime: 0 };

  constructor(app: App, private readonly file: TFile) { super(app); }

  onOpen(): void {
    this.titleEl.setText(`Trim ${this.file.name}`);
    this.modalEl.addClass('cn-trim-modal');
    const loading = this.contentEl.createEl('p', { text: 'Reading the audio…' });
    void (async () => {
      try {
        const { size, mtime } = this.file.stat;
        this.opened = { size, mtime };
        const audio = new Blob([await this.app.vault.readBinary(this.file)]);
        const duration = await audioDuration(audio);
        if (!(duration > 0)) throw new Error('This file has no audio yet.');
        if (this.closed) return;
        this.audio = audio;
        loading.remove();
        this.build(duration);
      } catch (error) { loading.setText(error instanceof Error ? error.message : 'This file could not be read.'); }
    })();
  }

  onClose(): void { this.closed = true; this.contentEl.empty(); }

  private build(duration: number): void {
    const { contentEl } = this;
    const range = { start: 0, end: duration };
    const player = contentEl.createEl('audio', { cls: 'cn-trim-player', attr: { controls: '', preload: 'metadata' } });
    player.src = this.app.vault.getResourcePath(this.file);
    player.addEventListener('timeupdate', () => {
      if (this.stopAt === undefined || player.currentTime < this.stopAt) return;
      this.stopAt = undefined;
      player.pause();
    });
    player.addEventListener('pause', () => { this.stopAt = undefined; });

    contentEl.createEl('p', { text: 'Choose the part to keep. Everything outside it is removed.' });
    const track = contentEl.createDiv({ cls: 'cn-trim-track' });
    const kept = track.createDiv({ cls: 'cn-trim-kept' });
    const updates: Array<() => void> = [];
    const set = (key: 'start' | 'end', value: number) => {
      const time = Math.min(duration, Math.max(0, value));
      range[key] = time;
      // The other edge gives way, so the part to keep is never inside out.
      if (range.start > range.end) range[key === 'start' ? 'end' : 'start'] = time;
      for (const update of updates) update();
    };
    const edge = (key: 'start' | 'end', label: string) => {
      const row = contentEl.createDiv({ cls: 'cn-trim-row' });
      row.createSpan({ text: label });
      const slider = row.createEl('input', { type: 'range', attr: { min: '0', max: String(duration), step: '0.1', 'aria-label': label } });
      const text = row.createEl('input', { type: 'text', attr: { 'aria-label': `${label} (h:mm:ss)` } });
      const here = row.createEl('button', { text: 'Use player position' });
      slider.addEventListener('input', () => { set(key, Number(slider.value)); });
      text.addEventListener('change', () => {
        const value = parseSeconds(text.value);
        if (value === undefined) {
          new Notice('Enter a time such as 1:30 or 1:05:00.');
          // Leaving the field by clicking Trim must not trim to a time that was not entered.
          trim.disabled = true;
          return;
        }
        set(key, value);
      });
      here.addEventListener('click', () => { set(key, player.currentTime); });
      updates.push(() => { slider.value = String(range[key]); text.value = formatSeconds(range[key]); });
    };
    edge('start', 'Keep from');
    edge('end', 'Keep until');

    const summary = contentEl.createEl('p', { cls: 'cn-trim-summary' });
    contentEl.createEl('p', { cls: 'cn-trim-hint', text: 'The trimmed audio takes the place of this file, so links to it keep working. The original is deleted the way Obsidian’s “Deleted files” setting says: to the trash, unless you chose permanent deletion.' });
    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
    const preview = buttons.createEl('button', { text: 'Play part to keep' });
    preview.addEventListener('click', () => {
      player.currentTime = range.start;
      this.stopAt = range.end;
      void player.play();
    });
    buttons.createEl('button', { text: 'Cancel' }).addEventListener('click', () => { this.close(); });
    const trim = buttons.createEl('button', { text: 'Trim', cls: 'mod-cta' });
    trim.addEventListener('click', () => {
      if (this.saving) return;
      this.saving = trim.disabled = true;
      trim.setText('Trimming…');
      player.pause();
      this.save(range.start, range.end).then(() => { this.close(); }, (error: unknown) => {
        new Notice(error instanceof Error ? error.message : 'The audio could not be trimmed.', 0);
        this.saving = trim.disabled = false;
        trim.setText('Trim');
      });
    });
    updates.push(() => {
      const length = range.end - range.start;
      kept.setCssProps({ '--cn-trim-start': `${range.start / duration * 100}%`, '--cn-trim-width': `${length / duration * 100}%` });
      summary.setText(`Keeps ${formatSeconds(length)} of ${formatSeconds(duration)}, about ${megabytes(this.file.stat.size * length / duration)} of ${megabytes(this.file.stat.size)}.`);
      trim.disabled = this.saving || length <= 0 || length >= duration;
    });
    set('end', duration);
  }

  private async save(start: number, end: number): Promise<void> {
    if (!this.audio) return;
    const { app, file, opened } = this;
    const { path } = file;
    const trimmed = await trimAudio(this.audio, file.extension, start, end);
    if (!await replaceAudio(app, file, opened, trimmed, 'trimmed', () => this.closed)) return;
    new Notice(`Trimmed ${path} from ${megabytes(opened.size)} to ${megabytes(trimmed.byteLength)}.`);
  }
}

/** Give a recording that shows no length and cannot be dragged both, keeping all its audio and the links to it. */
export async function repairAudioFile(app: App, file: TFile): Promise<void> {
  const { size, mtime } = file.stat;
  const { path } = file;
  const repaired = await repairAudio(new Blob([await app.vault.readBinary(file)]), file.extension);
  await replaceAudio(app, file, { size, mtime }, repaired, 'repaired');
  new Notice(`Repaired ${path}. If its player still shows no length, close and reopen the note.`, 8000);
}

/** The new copy is complete on disk before the original goes. False when cancelled, with the original untouched. */
async function replaceAudio(app: App, file: TFile, opened: { size: number; mtime: number }, data: ArrayBuffer, done: string,
  cancelled: () => boolean = () => false): Promise<boolean> {
  const { path } = file;
  if (app.vault.getAbstractFileByPath(path) !== file || file.stat.size !== opened.size || file.stat.mtime !== opened.mtime) {
    throw new Error(`${path} changed in the meantime, so it was not ${done}. Try again.`);
  }
  if (cancelled()) return false;
  const folder = path.slice(0, path.length - file.name.length);
  let beside = `${folder}${file.basename} (${done}).${file.extension}`;
  for (let number = 2; app.vault.getAbstractFileByPath(beside); number++) beside = `${folder}${file.basename} (${done} ${number}).${file.extension}`;
  const copy = await app.vault.createBinary(beside, data);
  // Cancelled in the meantime: the original has not been touched yet.
  if (cancelled()) { await app.vault.delete(copy); return false; }
  try {
    await app.fileManager.trashFile(file);
    // Not the file manager's rename: links already name the original path.
    await app.vault.rename(copy, path);
  } catch (error) {
    throw new Error(`The ${done} audio is in ${copy.path}, but it could not take the place of the original: ${error instanceof Error ? error.message : String(error)}`);
  }
  return true;
}
