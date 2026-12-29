import { MarkdownView, Menu, Modal, Notice, Plugin, TFile, TFolder, getLinkpath, normalizePath, requestUrl, type WorkspaceLeaf } from 'obsidian';
import moment from 'moment-timezone';
import { CalendarNoteView, CALENDAR_VIEW_TYPE } from './calendar-view';
import { AgendaView, AGENDA_VIEW_TYPE, AGENDA_HOVER_SOURCE } from './agenda-view';
import { addDays, dayRange, eventsOnDay, unionRange } from './agenda-layout';
import { MonthsView, MONTHS_VIEW_TYPE } from './months-view';
import { calendarOpenModeForClick, ensureBelowFileExplorer, leafBelowFileExplorer, openCalendarLeaf, type CalendarOpenMode } from './calendar-open';
import { EventPropertiesController } from './event-properties';
import { ChangeHistoryModal, EventModal } from './modals';
import { EventNoteProblemsModal } from './problems-modal';
import { CalendarNoteSettingTab, validatePluginSettings } from './settings-tab';
import { AddSubscriptionModal } from './subscription-modal';
import { DEFAULT_SETTINGS, resolveDailySettings } from './settings';
import { dailyNotesShareFolder, setCoreDailyFormat } from './daily-folder-hint';
import { DailyFolderWizard } from './daily-folder-wizard';
import { retargetState, WriteHold, type TrackedEventNote } from './daily-migration';
import { eventNotePath, eventNotePathIn, usesDailyFolder } from './paths';
import { normalizeState } from './state';
import { CalendarStore, RecoveryConflict } from './store';
import { createObsidianStoreIO, ensureParentFolder } from './vault-adapter';
import { migrateLegacyData } from './migrate';
import { EventNoteService, type ChooseNote } from './events';
import { SubscriptionService, type RefreshOptions } from './subscriptions';
import { OpenNotice } from './open-notice';
import { RefreshNotice } from './refresh-notice';
import { ImportProblemsModal } from './import-problems-modal';
import { importReports, type CalendarImportReport } from './import-problems';
import { refreshSummary } from './refresh-progress';
import { SourceSyncService } from './sync';
import { SettingsUpdateQueue, newSubscription, patchSubscription } from './subscription-settings';
import { historyForReview, type ChangeHistoryEntry } from './history';
import type { CalendarEvent, CalendarSource, Interval, PluginSettings } from './types';
import type { CalendarRange } from './ical';
import { dateAt, eventCalendarDate } from './date';
import { isEventNoteFrontmatter } from './event-properties-state';
import { GanttView, GANTT_VIEW_TYPE, ganttIcon } from './gantt-view';
import { ProjectIndex } from './project-index';
import { ProjectWriter } from './project-writer';
import { replaceLine } from './project-edit';
import { ensureBlockId } from './annotation';
import type { TaskEvent } from './tasks';
import { RecordingControls, type RecordingTarget } from './recording-controls';
import type { RecordedEvent } from './meeting-recorder';
import { checkMicrophone } from './audio-capture';
import { EventStarter, type StartAction } from './event-start';
import { holidayOptions } from './holidays';
import { canTrim } from './audio-trim';
import { TrimAudioModal, repairAudioFile } from './trim-modal';
import { dailyDateOf } from './daily-migration';
import { parseEventNote } from './notes';

// Per device: with synced settings, every computer would open and record the same meeting.
const EVENT_START_KEY = 'event-notes-event-start';

export default class CalendarNotePlugin extends Plugin {
  store!: CalendarStore;
  notes!: EventNoteService;
  sync!: SourceSyncService;
  subscriptions!: SubscriptionService;
  events: CalendarEvent[] = [];
  private range?: CalendarRange;
  /** Each open calendar surface's visible range; subscriptions expand their union. */
  private ranges = new Map<object, CalendarRange>();
  private scanTimer?: number;
  private scanning?: Promise<void>;
  private scanAgain = false;
  private moving?: Promise<void>;
  private moveAgain = false;
  private disposed = false;
  /** Holds on background writes to Daily Notes, taken while the folder wizard changes the format and moves notes. */
  private writeHold = new WriteHold(() => [this.scanning, this.moving], () => {
    if (this.disposed) return;
    if (this.ready) this.subscriptions.start();
    this.scheduleMoves();
    void this.refresh(false);
  });
  private ready = false;
  /** Event Notes being opened, by event ID, with the notice following each. */
  readonly openingNotes = new Map<string, OpenNotice>();
  private lastDiagnostics = '';
  private restoreRenameFile?: () => void;
  private eventProperties?: EventPropertiesController;
  private settingTab?: CalendarNoteSettingTab;
  private settingsUpdates!: SettingsUpdateQueue<RefreshOptions>;
  private problemsModal?: EventNoteProblemsModal;
  private importModal?: ImportProblemsModal;
  projects!: ProjectIndex;
  projectWriter!: ProjectWriter;
  private ganttActionViews = new WeakMap<MarkdownView, HTMLElement>();
  private ganttActions = new Set<HTMLElement>();
  private recording?: RecordingControls;
  private starter!: EventStarter<CalendarEvent>;
  private scanned = false;
  /** The first scan is over, so waiting recordings know their events' current times. */
  private recordingReady = false;
  private ribbonIcons = new Map<string, HTMLElement>();
  private projectsScanned = false;

  /** Imports settings from Calendar Pro or Calendar-Note, this plugin's earlier IDs, once. */
  private async migrateLegacyData(): Promise<string | null> {
    const pluginsDir = `${this.app.vault.configDir}/plugins`;
    const ownDir = this.manifest.dir ?? `${pluginsDir}/${this.manifest.id}`;
    try {
      const adapter = this.app.vault.adapter;
      const result = await migrateLegacyData({
        exists: path => adapter.exists(path),
        read: path => adapter.read(path),
        write: (path, data) => adapter.write(path, data),
        mkdir: path => adapter.mkdir(path),
      }, pluginsDir, ownDir);
      return result?.name ?? null;
    } catch (error) {
      console.error('Event Notes: could not import earlier settings', error);
      return null;
    }
  }

  async onload(): Promise<void> {
    const migrated = await this.migrateLegacyData();
    const state = normalizeState(await this.loadData(), DEFAULT_SETTINGS);
    this.store = new CalendarStore(createObsidianStoreIO(this.app, this), state);
    this.settingsUpdates = new SettingsUpdateQueue<RefreshOptions>(() => this.store.state.settings, (settings, refresh) => this.persistSettings(settings, refresh));
    try { await this.store.recover(); }
    catch {
      this.store.recoveryConflict ??= new RecoveryConflict(['transaction journal']);
      new Notice('Event Notes: recovery needs attention. Open the calendar and choose Retry recovery.');
    }
    this.notes = new EventNoteService(this.app, this.store, () => this.store.state.settings);
    this.eventProperties = new EventPropertiesController(
      this.app,
      () => this.store.state.settings.eventPropertiesDefault,
      file => this.isEventNote(file),
    );
    this.eventProperties.start(this);
    this.sync = new SourceSyncService(this.store, this.notes);
    this.subscriptions = new SubscriptionService(this.store, this.sync, async (url, headers) => {
      const result = await requestUrl({ url, headers, method: 'GET', throw: false });
      return { status: result.status, text: result.text, headers: result.headers };
    });
    this.store.onChange = () => { this.updateEventsFromCache(); this.refreshViews(); this.scheduleMoves(); };
    this.registerView(CALENDAR_VIEW_TYPE, leaf => new CalendarNoteView(leaf, this));
    this.registerView(MONTHS_VIEW_TYPE, leaf => new MonthsView(leaf, this));
    this.registerView(AGENDA_VIEW_TYPE, leaf => new AgendaView(leaf, this));
    this.projectWriter = new ProjectWriter({
      app: this.app,
      settings: () => this.store.state.settings,
      updateSettings: change => this.updateSettings(change),
      written: path => { for (const view of this.getGanttViews()) if (view.file?.path === path) void view.reload(); },
    });
    this.projects = new ProjectIndex(this.app, () => this.today(), () => { for (const view of this.getViews()) view.refresh(); });
    this.registerView(GANTT_VIEW_TYPE, leaf => new GanttView(leaf, this));
    this.addCommand({ id: 'open-gantt', name: 'Open current note as Gantt', checkCallback: checking => {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      const file = view?.file ?? this.app.workspace.getActiveFile();
      if (!(file instanceof TFile) || file.extension !== 'md') return false;
      if (!checking) void this.openGantt(file, view?.leaf);
      return true;
    } });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFile && canTrim(file.extension)) {
        menu.addItem(item => item.setTitle('Trim audio…').setIcon('scissors').onClick(() => { this.trimAudio(file); }));
        // Recordings from earlier versions are WebM files without a length.
        if (file.extension.toLowerCase() === 'webm') menu.addItem(item => item.setTitle('Repair audio length').setIcon('wrench').onClick(() => { this.repairAudio(file); }));
      }
      if (!(file instanceof TFile) || file.extension !== 'md') return;
      menu.addItem(item => item.setTitle('Open as Gantt').setIcon(ganttIcon()).onClick(() => void this.openGantt(file)));
    }));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.addTitleActions()));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.addTitleActions()));
    this.registerRecording();
    this.registerEvent(this.app.metadataCache.on('changed', (file, data, cache) => this.projects.update(file, data, cache)));
    this.registerEvent(this.app.metadataCache.on('deleted', file => this.projects.remove(file.path)));
    this.registerEvent(this.app.metadataCache.on('resolved', () => {
      if (!this.ready || this.projectsScanned) return;
      this.projectsScanned = true;
      void this.projects.scanAll();
    }));
    this.registerHoverLinkSource(AGENDA_HOVER_SOURCE, { display: 'Event Notes events sidebar', defaultMod: false });
    this.syncRibbonIcons();
    this.addCommand({ id: 'open-calendar', name: 'Open calendar in new tab', callback: () => void this.openCalendar('tab') });
    this.addCommand({ id: 'open-calendar-right', name: 'Open calendar in right split', callback: () => void this.openCalendar('right-split') });
    this.addCommand({ id: 'open-months', name: 'Open month calendar in sidebar', callback: () => void this.openMonths() });
    this.addCommand({ id: 'open-months-below-explorer', name: 'Move month calendar below the file explorer', callback: () => void this.openMonths('below-explorer') });
    this.addCommand({ id: 'open-events-sidebar', name: 'Open events sidebar', callback: () => void this.openAgenda() });
    this.addCommand({ id: 'new-event', name: 'New event', callback: () => void this.openCalendar().then(view => view.newEvent()) });
    this.addCommand({ id: 'remove-duplicate-event-title', name: 'Remove duplicate Event Note title', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile();
      if (!(file instanceof TFile) || file.extension !== 'md' || !this.isEventNote(file)) return false;
      if (checking) return true;
      void this.runAction(async () => {
        const removed = await this.notes.removeDuplicateTitle(file.path);
        new Notice(removed ? 'Removed the duplicate Event Note title.' : 'This Event Note has no duplicate title to remove.');
      });
      return true;
    } });
    this.addCommand({ id: 'refresh', name: 'Refresh calendars', callback: () => void this.refresh(true) });
    this.addCommand({ id: 'change-history', name: 'Show change history', callback: () => this.showHistory() });
    this.addCommand({ id: 'add-subscription', name: 'Add calendar subscription', callback: () => this.showAddSubscription() });
    this.addCommand({ id: 'retry-recovery', name: 'Retry pending recovery', callback: () => void this.retryRecovery() });
    this.addCommand({ id: 'calendar-import-problems', name: 'Show calendar import problems', callback: () => this.showImportProblems() });
    this.addCommand({ id: 'review-event-note-problems', name: 'Review Event Note problems', callback: () => this.showProblems() });
    this.addCommand({ id: 'daily-folder-wizard', name: 'Change Daily Note folders', callback: () => this.openDailyFolderWizard() });
    this.settingTab = new CalendarNoteSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
    const changed = (file: TFile) => { if (file.extension === 'md') this.scheduleScan(); };
    this.registerEvent(this.app.vault.on('create', file => { if (file instanceof TFile) changed(file); }));
    this.registerEvent(this.app.vault.on('modify', file => { if (file instanceof TFile) changed(file); }));
    this.registerEvent(this.app.vault.on('delete', file => { if (file instanceof TFile) changed(file); }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (!(file instanceof TFile) || file.extension !== 'md') return;
      void this.projects.rename(file, oldPath);
      void this.runAction(async () => { await this.notes.handleRename(file, oldPath); this.scheduleScan(); });
    }));
    this.registerEvent(this.app.metadataCache.on('changed', file => { if (file.extension === 'md') this.scheduleScan(); }));
    // The Vault rename event fires before FileManager finishes rewriting
    // wikilinks. Complete our tracked Daily entry only after that public
    // renameFile Promise resolves, so both writers never race on offsets.
    const manager = this.app.fileManager;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Keep the exact method for restoration; invoke it with manager as this.
    const originalRename = manager.renameFile;
    const wrappedRename: typeof originalRename = async (file, newPath) => {
      const result = await originalRename.call(manager, file, newPath);
      if (!this.disposed && file instanceof TFile && file.extension === 'md') {
        await this.runAction(async () => { await this.notes.finalizePendingRenames(file.path); this.scheduleScan(); });
      }
      return result;
    };
    manager.renameFile = wrappedRename;
    this.restoreRenameFile = () => { if (manager.renameFile === wrappedRename) manager.renameFile = originalRename; };
    this.registerDomEvent(window, 'focus', () => void this.refresh(false));
    this.registerDomEvent(window, 'online', () => void this.refresh(false));
    this.app.workspace.onLayoutReady(() => {
      if (this.disposed) return;
      this.ready = true;
      this.addTitleActions();
      void this.projects.scanAll();
      void this.runAction(async () => { await this.notes.finalizePendingRenames(); }).then(() => this.rescan())
        .finally(() => { this.recordingReady = true; });
      void this.recording?.recorder.restore();
      // Feeds follow a reschedule only while some range is shown, and no calendar may be open.
      const waiting = this.recording?.recorder.active.find(({ event }) => event.sourceId !== 'local' && Date.parse(event.end) > Date.now());
      if (waiting) void this.loadRecordingDay(dateAt(waiting.event.start, this.store.state.settings.timeZone).format('YYYY-MM-DD'));
      this.scheduleMoves();
      this.subscriptions.start();
      if (this.store.state.settings.monthsOnStartup) void ensureBelowFileExplorer(this.app.workspace, MONTHS_VIEW_TYPE);
      if (this.range) void this.refresh(false);
      if (this.store.recoveryConflict) this.showRecovery();
      if (!this.store.recoveryConflict && !this.store.state.settings.dailyFolderHintDismissed) this.showDailyFolderHint();
      if (migrated) new Notice(`Event Notes imported your ${migrated} settings. Disable and remove ${migrated} so the two plugins don't edit the same notes.`, 0);
    });
  }

  onunload(): void {
    this.disposed = true;
    this.eventProperties?.dispose();
    this.restoreRenameFile?.();
    if (this.scanTimer) window.clearTimeout(this.scanTimer);
    this.subscriptions?.dispose();
    this.recording?.dispose();
    for (const action of this.ganttActions) action.remove();
  }

  private getViews(): CalendarNoteView[] {
    return this.app.workspace.getLeavesOfType(CALENDAR_VIEW_TYPE)
      .map(leaf => leaf.view).filter((view): view is CalendarNoteView => view instanceof CalendarNoteView);
  }
  private getGanttViews(): GanttView[] {
    return this.app.workspace.getLeavesOfType(GANTT_VIEW_TYPE)
      .map(leaf => leaf.view).filter((view): view is GanttView => view instanceof GanttView);
  }
  private getMonthsViews(): MonthsView[] {
    return this.app.workspace.getLeavesOfType(MONTHS_VIEW_TYPE)
      .map(leaf => leaf.view).filter((view): view is MonthsView => view instanceof MonthsView);
  }
  private getAgendaViews(): AgendaView[] {
    return this.app.workspace.getLeavesOfType(AGENDA_VIEW_TYPE)
      .map(leaf => leaf.view).filter((view): view is AgendaView => view instanceof AgendaView);
  }
  private refreshViews(): void {
    for (const view of this.getViews()) view.refresh();
    for (const view of this.getMonthsViews()) view.refresh();
    for (const view of this.getAgendaViews()) view.refresh();
    this.settingTab?.refreshSubscriptionStatus();
    this.importModal?.update();
  }
  getVisibleRange(): CalendarRange | undefined { return this.range; }
  private updateEventsFromCache(): void {
    const local = this.events.filter(event => event.sourceId === 'local');
    const imports = this.subscriptions?.getEvents(this.range);
    if (imports) {
      const noteTitles = new Map(this.events.filter(event => event.sourceId !== 'local' && this.store.state.noteLinks[event.id])
        .map(event => [event.id, event.title]));
      this.events = [...local, ...imports.map(event => ({ ...event, title: noteTitles.get(event.id) ?? event.title }))];
    }
  }
  eventById(id: string): CalendarEvent | undefined { return this.events.find(event => event.id === id); }

  private isEventNote(file: TFile): boolean {
    return isEventNoteFrontmatter(this.app.metadataCache.getFileCache(file)?.frontmatter);
  }

  async openCalendar(mode: CalendarOpenMode = 'tab'): Promise<CalendarNoteView> {
    const leaf = await openCalendarLeaf(this.app.workspace, CALENDAR_VIEW_TYPE, mode);
    return leaf.view as CalendarNoteView;
  }

  /** Show the ribbon icons the settings ask for; turning one off removes it at once. */
  private syncRibbonIcons(): void {
    const settings = this.store.state.settings;
    const icons: Array<[boolean, string, string, (evt: MouseEvent) => void]> = [
      [settings.ribbonCalendar, 'calendar-days', 'Open Event Notes calendar', evt => void this.openCalendar(calendarOpenModeForClick(evt))],
      [settings.ribbonAgenda, 'calendar-clock', 'Open Event Notes events sidebar', () => void this.openAgenda()],
      [settings.ribbonMonths, 'calendar-range', 'Open Event Notes month calendar', () => void this.openMonths()],
    ];
    for (const [shown, icon, title, click] of icons) {
      const el = this.ribbonIcons.get(icon);
      if (shown && !el) this.ribbonIcons.set(icon, this.addRibbonIcon(icon, title, click));
      else if (!shown && el) { el.remove(); this.ribbonIcons.delete(icon); }
    }
  }

  /**
   * Reveal the month calendar where it is, adding it below the file explorer the
   * first time; 'below-explorer' moves it there from wherever it is.
   */
  async openMonths(place: 'sidebar' | 'below-explorer' = 'sidebar'): Promise<void> {
    const workspace = this.app.workspace;
    const existing = workspace.getLeavesOfType(MONTHS_VIEW_TYPE);
    if (place === 'below-explorer') existing.forEach(leaf => leaf.detach());
    const reuse = place === 'sidebar' ? existing[0] : undefined;
    const leaf = reuse ?? leafBelowFileExplorer(workspace);
    if (!leaf) return;
    if (!reuse) await leaf.setViewState({ type: MONTHS_VIEW_TYPE, active: true });
    await workspace.revealLeaf(leaf);
  }

  /** Open the events sidebar in the right sidebar, or reveal the one already there. */
  async openAgenda(): Promise<void> {
    await this.app.workspace.ensureSideLeaf(AGENDA_VIEW_TYPE, 'right', { active: true, reveal: true });
  }

  /**
   * `owner` (a calendar or the events sidebar) now shows `range`. Feeds are
   * expanded over every open surface's range at once, so one surface moving
   * does not drop the events another still shows.
   */
  async onVisibleRange(range: CalendarRange, owner: object = this): Promise<void> {
    this.ranges.set(owner, range);
    const next = unionRange(this.ranges.values()) ?? range;
    const unchanged = this.range?.start === next.start && this.range?.end === next.end;
    this.range = next;
    if (!this.ready || this.store.recoveryConflict || this.writeHold.active) return;
    if (unchanged) { this.updateEventsFromCache(); this.refreshViews(); return; }
    await this.runAction(async () => {
      await this.subscriptions.setRange(next);
      await this.subscriptions.refresh(next);
      this.updateEventsFromCache(); this.refreshViews();
    });
  }

  /** `owner` closed; the remaining surfaces' ranges apply from the next refresh. */
  releaseVisibleRange(owner: object): void {
    if (!this.ranges.delete(owner)) return;
    this.range = unionRange(this.ranges.values()) ?? this.range;
  }

  /**
   * `force` is a refresh the user asked for: every subscription is fetched now
   * and a notice follows each step. Background refreshes stay silent.
   */
  async refresh(force = false): Promise<void> {
    if (!force) {
      if (!this.ready || this.store.recoveryConflict || this.writeHold.active) return;
      await this.runAction(async () => {
        await this.rescan();
        if (this.range) await this.subscriptions.refresh(this.range);
        this.updateEventsFromCache(); this.refreshViews();
      });
      return;
    }
    const progress = new RefreshNotice({ running: 'Refreshing calendars', failed: 'Calendar refresh failed' }, undefined,
      () => this.showImportProblems());
    try {
      if (!this.ready) throw new Error('Event Notes is still starting. Try again in a moment.');
      if (this.store.recoveryConflict) { this.showRecovery(); throw new Error('Resolve pending recovery before refreshing calendars.'); }
      if (this.writeHold.active) throw new Error('Finish or close the Daily Note folder wizard before refreshing calendars.');
      progress.start('scan');
      await this.rescan();
      const range = this.range;
      const outcomes = range ? await this.subscriptions.refresh(range, { force: true, onProgress: progress.onProgress }) : [];
      this.updateEventsFromCache(); this.refreshViews();
      const waiting = !range && this.store.state.settings.sources.some(source => source.enabled && !!source.url.trim());
      const summary = waiting ? 'Event Notes rescanned. Open the calendar to refresh subscriptions.' : refreshSummary(outcomes);
      progress.finish(summary, summary);
    } catch (error) { progress.fail(error); }
  }

  /**
   * Move Event Notes whose date changed once the commit that recorded the move
   * has returned; renameFile calls back into the note service's queue, so it
   * cannot run inside that queue.
   */
  private scheduleMoves(): void {
    if (!this.ready || this.disposed || this.store.recoveryConflict || this.writeHold.active) return;
    if (!Object.values(this.store.state.noteLinks).some(link => link.moveTo && !link.pendingRename)) return;
    if (this.moving) { this.moveAgain = true; return; }
    this.moving = (async () => {
      await Promise.resolve();
      do {
        this.moveAgain = false;
        try {
          const failures = await this.notes.settleMoves();
          for (const failure of failures) new Notice(failure);
        } catch (error) { new Notice(error instanceof Error ? error.message : 'Could not move Event Notes.'); }
      } while (this.moveAgain && !this.disposed);
    })().finally(() => { this.moving = undefined; });
  }

  private scheduleScan(): void {
    if (!this.ready || this.disposed || this.store.recoveryConflict || this.writeHold.active) return;
    if (this.scanTimer) window.clearTimeout(this.scanTimer);
    this.scanTimer = window.setTimeout(() => { this.scanTimer = undefined; void this.rescan(); }, 300);
  }

  /** Resolves once a scan that started after this call has finished. */
  private rescan(): Promise<void> {
    if (!this.ready || this.disposed || this.store.recoveryConflict || this.writeHold.active) return Promise.resolve();
    if (this.scanning) { this.scanAgain = true; return this.scanning; }
    this.scanning = (async () => {
      try {
        do {
          this.scanAgain = false;
          const scanned = await this.notes.scanEvents();
          this.events = scanned;
          this.scanned = true;
          this.updateEventsFromCache();
          this.refreshViews();
          const diagnostic = this.notes.diagnostics.join('\n');
          if (diagnostic && diagnostic !== this.lastDiagnostics && !this.problemsModal) this.problemNotice();
          this.lastDiagnostics = diagnostic;
          this.problemsModal?.update();
          this.settingTab?.refreshDiagnostics();
        } while (this.scanAgain && !this.disposed);
      } catch (error) { new Notice(error instanceof Error ? error.message : 'Could not scan Event Notes.'); }
    })().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  private problemNotice(): void {
    const count = this.notes.problems.length;
    const notice = new Notice(createFragment(fragment => {
      fragment.appendText(`Found ${count} Event Note ${count === 1 ? 'problem' : 'problems'}. `);
      fragment.createEl('a', { text: 'Review and fix', href: '#' });
    }), 10000);
    notice.messageEl.addEventListener('click', event => { event.preventDefault(); notice.hide(); this.showProblems(); });
  }

  get problemCount(): number { return this.notes.problems.length; }

  showProblems(): void {
    if (this.problemsModal) return;
    const changed = async (action: () => Promise<void>) => {
      if (this.store.recoveryConflict) throw new Error('Resolve pending recovery before changing notes.');
      try { await action(); }
      finally { await this.rescan(); }
    };
    const modal = new EventNoteProblemsModal(this.app, {
      problems: () => this.notes.problems,
      inspect: paths => this.notes.inspectNotes(paths),
      open: async path => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) throw new Error(`${path} no longer exists.`);
        await this.app.workspace.getLeaf(true).openFile(file);
      },
      resolveDuplicate: (keep, others, seen) => changed(() => this.notes.resolveDuplicate(keep, others, seen)),
      release: (path, action, seen) => changed(() => this.notes.releaseNote(path, action, seen)),
      restore: (path, seen) => changed(() => this.notes.restoreNote(path, seen)),
      reconnect: (path, eventId, seen) => changed(() => this.notes.reconnectNote(path, eventId, seen)),
      refreshCalendars: () => this.refresh(true),
      scan: () => this.rescan(),
      calendarName: id => {
        if (id === 'local') return 'Local';
        const current = this.store.state.settings.sources.find(source => source.id === id)?.name;
        if (current) return current;
        // A removed subscription is gone from settings; History still knows its name.
        const removed = this.store.state.history.find(entry => entry.sourceId === id)?.sourceName;
        return removed ? `${removed} (removed)` : 'a removed calendar';
      },
      timeZone: () => this.store.state.settings.timeZone,
      closed: () => { this.problemsModal = undefined; },
    });
    this.problemsModal = modal;
    modal.open();
  }

  async runAction<T>(action: () => Promise<T>): Promise<T | undefined> {
    try {
      if (this.store.recoveryConflict) { this.showRecovery(); throw new Error('Resolve pending recovery before editing notes.'); }
      return await action();
    } catch (error) {
      new Notice(error instanceof Error ? error.message : 'The action failed.');
      return undefined;
    }
  }

  async createLocal(title: string, interval: Interval, properties?: Record<string, string>): Promise<void> {
    if (this.store.recoveryConflict) throw new Error('Resolve pending recovery before creating events.');
    const event = await this.notes.createLocal({ title, ...interval, properties });
    this.events = [...this.events.filter(item => item.id !== event.id), event];
    this.refreshViews();
    this.scheduleScan();
  }
  async reschedule(event: CalendarEvent, interval: Interval): Promise<void> {
    if (this.store.recoveryConflict) throw new Error('Resolve pending recovery before editing events.');
    const updated = await this.notes.reschedule(event, interval);
    this.events = this.events.map(item => item.id === updated.id ? updated : item);
    this.refreshViews();
    this.scheduleScan();
  }

  /** Bind the event to the note at `path`, opening it unless `open` is false. */
  async linkEventNote(event: CalendarEvent, path: string, choose?: ChooseNote, open = true): Promise<string | undefined> {
    return this.runAction(async () => {
      const linked = await this.notes.linkNote(event, path, choose);
      const file = this.app.vault.getAbstractFileByPath(linked);
      if (open && file instanceof TFile) await this.app.workspace.getLeaf(true).openFile(file);
      new Notice(`Linked the event to ${linked}.`);
      this.scheduleScan();
      return linked;
    });
  }

  today(): string { return dateAt(new Date(), this.store.state.settings.timeZone).format('YYYY-MM-DD'); }

  /** Show a note as a Gantt in `leaf`, or in the active leaf. */
  async openGantt(file: TFile, leaf?: WorkspaceLeaf): Promise<void> {
    const target = leaf ?? this.app.workspace.getLeaf(false);
    await target.setViewState({ type: GANTT_VIEW_TYPE, state: { file: file.path, mode: 'table' }, active: true });
  }

  private addTitleActions(): void {
    this.addGanttActions();
    this.recording?.sync();
  }

  private registerRecording(): void {
    const { workspace, vault, metadataCache } = this.app;
    const zone = () => this.store.state.settings.timeZone;
    const recording: RecordingControls = this.recording = new RecordingControls({
      app: this.app,
      target: file => this.recordingTarget(file),
      events: async (file, target): Promise<RecordedEvent[]> => {
        if (target.kind === 'event') {
          const note = parseEventNote(await vault.read(file), file.path);
          return note ? [{ ...note, sourceId: note.source ?? 'local' }] : [];
        }
        // No open calendar may show this day, and feeds hold only the events of the days shown.
        // A slow feed download must not hold up the events already known.
        const loaded = await Promise.race([this.loadRecordingDay(target.date).then(() => true),
          new Promise<boolean>(resolve => { window.setTimeout(() => { resolve(false); }, 2000); })]);
        const known = new Map([...this.subscriptions.getEvents({ start: new Date(0).toISOString(), end: new Date(8640000000000000).toISOString() }), ...this.events]
          .map(event => [event.id, event]));
        const events = eventsOnDay([...known.values()], target.date, zone()).timed.map(placed => placed.event)
          .filter(event => Date.parse(event.end) > Date.now() || recording.recorder.stateOf(event.id));
        if (!loaded && !events.length) throw new Error('Your calendars are still loading. Try again in a moment.');
        return events;
      },
      lookup: event => this.recordedEvent(event),
      cancelled: event => { this.starter.decline(event); },
      ganttAction: view => this.ganttActionViews.get(view),
      editorFor: path => this.projectWriter.editorFor(path),
      format: (time, format) => dateAt(new Date(time), zone()).format(format),
      statusBar: this.addStatusBarItem(),
    });
    this.starter = new EventStarter<CalendarEvent>({
      now: () => Date.now(),
      load: () => this.app.loadLocalStorage(EVENT_START_KEY) as unknown,
      save: state => { this.app.saveLocalStorage(EVENT_START_KEY, state); },
      events: () => {
        const holidays = new Set(this.store.state.settings.sources.filter(source => holidayOptions(source).kind === 'holidays').map(source => source.id));
        return this.events.filter(event => !holidays.has(event.sourceId));
      },
      start: (event, record) => { void this.startEvent(event, record); },
    });
    this.registerInterval(window.setInterval(() => {
      if (!this.recordingReady) return;
      this.tickEventStart();
      recording.tick();
    }, 1000));
    this.registerEvent(workspace.on('file-open', () => { this.addTitleActions(); }));
    this.registerEvent(metadataCache.on('changed', () => { this.addTitleActions(); }));
    this.registerEvent(vault.on('rename', (file, oldPath) => { recording.recorder.renamed(oldPath, file.path); this.addTitleActions(); }));
    this.registerEvent(workspace.on('quit', tasks => { tasks.addPromise(recording.recorder.dispose()); }));
    const seen = new WeakSet<Document>();
    const embeds = (doc: Document) => {
      if (seen.has(doc)) return;
      seen.add(doc);
      this.registerDomEvent(doc, 'contextmenu', event => { this.audioEmbedMenu(event); }, { capture: true });
    };
    embeds(document);
    this.registerEvent(workspace.on('window-open', opened => { embeds(opened.doc); }));
    // Pop-out windows that were open before the plugin loaded.
    workspace.onLayoutReady(() => { workspace.iterateAllLeaves(leaf => { embeds(leaf.view.containerEl.ownerDocument); }); });
  }

  /** An event's own times are in its Event Note; a Daily Note stands for every event of its day. */
  private recordingTarget(file: TFile): RecordingTarget | undefined {
    if (file.extension !== 'md') return undefined;
    if (this.isEventNote(file)) return { kind: 'event', eventId: String(this.app.metadataCache.getFileCache(file)?.frontmatter?.event_id) };
    const settings = this.store.state.settings;
    const { locale, weekMode, weekStart, timeZone } = settings;
    try {
      const { folder, format } = resolveDailySettings(this.app, settings);
      for (const layout of [format, settings.dailyFormerFormat].filter(Boolean)) {
        const date = dailyDateOf(file.path, { folder, format: layout }, { rules: { locale, weekMode, weekStart }, zone: timeZone });
        if (date) return { kind: 'daily', date };
      }
    } catch { /* settings that name no Daily Note give it no button */ }
    return undefined;
  }

  get startAction(): StartAction { return this.starter.action; }

  setStartAction(action: StartAction): void {
    this.starter.setAction(action);
    // Asking for the microphone now shows a missing permission before the first meeting, not at its start.
    if (action === 'record') checkMicrophone().catch(error => { new Notice(error instanceof Error ? error.message : String(error)); });
  }

  private tickEventStart(): void {
    if (this.starter.action === 'none') { this.releaseVisibleRange(this.starter); return; }
    // Starts wait while notes cannot be written; they are acted on afterwards if that is soon enough.
    if (this.disposed || !this.ready || this.store.recoveryConflict || this.writeHold.active) return;
    // Feeds hold only the days shown, and no calendar may be open. Tomorrow is there for events at midnight.
    const { timeZone } = this.store.state.settings;
    const today = this.today();
    const range = dayRange(today, addDays(today, 1, timeZone), timeZone);
    const loaded = this.ranges.get(this.starter);
    if (loaded?.start !== range.start || loaded.end !== range.end) void this.loadFeeds(this.starter, range);
    this.starter.tick();
  }

  /** Open the note of an event that has just started, creating it if needed, and record. */
  private async startEvent(event: CalendarEvent, record: boolean): Promise<void> {
    let path = '';
    let waiting = record;
    // Once only: a recording stopped while the Daily Note is still being linked must not start again.
    const recordInto = (notePath: string) => {
      if (!waiting) return;
      this.recording?.recorder.begun(event, notePath);
      waiting = false;
    };
    const progress = new OpenNotice();
    this.openingNotes.set(event.id, progress);
    try {
      // Without a chooser, an event with several possible notes fails here instead of waiting for someone to pick one.
      const opened = await this.notes.openEvent(event, undefined, () => this.markdownLeaf(path) ?? this.app.workspace.getLeaf('tab'), (step, detail) => {
        progress.step(step, detail);
        if (step !== 'open' || !detail?.path) return;
        path = detail.path;
        // The note exists now. Linking it from the Daily Note can be slow, and the meeting has begun.
        recordInto(path);
      });
      recordInto(opened);
      progress.finish();
    } catch (error) {
      progress.fail(error);
      // The meeting is not lost with its note: the audio is saved, and the recorder says when it cannot be linked.
      try { recordInto(path || (this.store.state.noteLinks[event.id]?.eventPath ?? eventNotePath(event, this.notes.sourceName(event), this.app, this.store.state.settings))); }
      catch (reason) { new Notice(`“${event.title}” is not being recorded: ${reason instanceof Error ? reason.message : String(reason)}`); }
    } finally { if (this.openingNotes.get(event.id) === progress) this.openingNotes.delete(event.id); }
  }

  /** The tab that already shows the note, also one Obsidian has not loaded yet. */
  private markdownLeaf(path: string): WorkspaceLeaf | undefined {
    return this.app.workspace.getLeavesOfType('markdown').find(leaf => leaf.getViewState().state?.file === path);
  }

  /** Expand the feeds over `day` from what is cached; the network refresh follows in the background. */
  private async loadRecordingDay(day: string): Promise<void> {
    if (this.recording) await this.loadFeeds(this.recording, dayRange(day, day, this.store.state.settings.timeZone));
  }

  private async loadFeeds(owner: object, range: CalendarRange): Promise<void> {
    if (!this.store.state.settings.sources.some(source => source.enabled && source.url.trim())) return;
    if (!this.ready || this.store.recoveryConflict || this.writeHold.active) return;
    if (Date.parse(range.end) <= Date.now()) return;
    this.ranges.set(owner, range);
    const next = unionRange(this.ranges.values()) ?? range;
    const changed = this.range?.start !== next.start || this.range.end !== next.end;
    this.range = next;
    // Even an unchanged range may still be waiting for its turn to be expanded.
    await this.runAction(() => this.subscriptions.setRange(next));
    if (changed) void this.refresh(false);
  }

  private recordedEvent({ id, sourceId }: RecordedEvent): RecordedEvent | null | undefined {
    const listed = this.eventById(id);
    if (sourceId === 'local') {
      if (listed || !this.scanned) return listed;
      // A scan also skips notes that share an event_id; only an event without any note was deleted.
      const held = this.app.vault.getMarkdownFiles().some(file => this.app.metadataCache.getFileCache(file)?.frontmatter?.event_id === id);
      return held ? undefined : null;
    }
    const accepted = this.store.state.sourceCaches[sourceId]?.accepted[id]?.event;
    if (accepted?.status === 'cancelled' || accepted?.status === 'removed') return null;
    return listed ?? (accepted && this.sync.effectiveEvent(accepted));
  }

  /** Obsidian has no file menu on an embedded player, so a right-click there opens the audio file's. */
  private audioEmbedMenu(event: MouseEvent): void {
    const target = event.targetNode;
    const embed = target?.instanceOf(Element) ? target.closest('.internal-embed[src]') : null;
    if (!embed || !embed.querySelector('audio, video')) return;
    const view = this.app.workspace.getLeavesOfType('markdown').map(leaf => leaf.view).find(item => item.containerEl.contains(embed));
    const source = view instanceof MarkdownView ? view.file?.path ?? '' : '';
    // A link inside an embedded note is relative to that note.
    const resolve = (element: Element): TFile | null => {
      const outer = element.parentElement?.closest('.internal-embed[src]');
      const from = outer ? resolve(outer)?.path ?? source : source;
      return this.app.metadataCache.getFirstLinkpathDest(getLinkpath(element.getAttribute('src') ?? ''), from);
    };
    const file = resolve(embed);
    if (!file || !canTrim(file.extension)) return;
    event.preventDefault();
    event.stopPropagation();
    const menu = new Menu();
    this.app.workspace.trigger('file-menu', menu, file, 'link-context-menu');
    menu.showAtMouseEvent(event);
  }

  private trimAudio(file: TFile): void {
    if (this.recording?.recorder.isWriting(file.path)) { new Notice('Stop this recording before trimming it.'); return; }
    new TrimAudioModal(this.app, file).open();
  }

  private repairAudio(file: TFile): void {
    if (this.recording?.recorder.isWriting(file.path)) { new Notice('Stop this recording before repairing it.'); return; }
    repairAudioFile(this.app, file).catch(error => { new Notice(error instanceof Error ? error.message : 'The audio could not be repaired.', 0); });
  }

  /** A title bar button on every Markdown view. */
  private addGanttActions(): void {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || this.ganttActionViews.has(view)) continue;
      const action = view.addAction(ganttIcon(), 'Open as Gantt', () => { if (view.file) void this.openGantt(view.file, view.leaf); });
      this.ganttActionViews.set(view, action);
      this.ganttActions.add(action);
    }
  }

  /** Open a note with its line in view and the cursor on it. */
  async openNoteAt(path: string, line: number, leaf?: WorkspaceLeaf): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error(`${path} no longer exists.`);
    const target = leaf ?? this.app.workspace.getLeaf('tab');
    await target.openFile(file, { active: true, eState: { line } });
    await this.app.workspace.revealLeaf(target);
    const view = target.view;
    if (view instanceof MarkdownView) {
      const position = { line, ch: 0 };
      view.editor.setCursor(position);
      view.editor.scrollIntoView({ from: position, to: position }, true);
    }
  }

  /**
   * Schedule a Project task at a time on `day`: the usual new-event dialog,
   * then an Event Note whose `task` property links the task line's block.
   */
  scheduleTask(task: TaskEvent, day: string): void {
    const settings = this.store.state.settings;
    const start = moment.tz(`${day}T09:00:00`, 'YYYY-MM-DDTHH:mm:ss', true, settings.timeZone).toISOString();
    const end = dateAt(start, settings.timeZone).add(settings.defaultDurationMinutes, 'minutes').toISOString();
    new EventModal(this.app, settings, async value => {
      const id = await this.taskBlockId(task);
      const file = this.app.vault.getAbstractFileByPath(task.path);
      if (!(file instanceof TFile)) throw new Error(`${task.path} no longer exists.`);
      await this.createLocal(value.title, value.interval, { task: `[[${this.app.metadataCache.fileToLinktext(file, '')}#^${id}]]` });
    }, undefined, { start, end, allDay: false, title: task.title }).open();
  }

  private async taskBlockId(task: TaskEvent): Promise<string> {
    if (task.blockId) return task.blockId;
    const fresh = Math.random().toString(36).slice(2, 8);
    let id = '';
    const changed = await this.projectWriter.write(task.path, content => replaceLine(content, task.line, task.text, text => {
      const made = ensureBlockId(text, this.today(), () => fresh);
      id = made.id;
      return made.text;
    }));
    if (!id || (!changed && id === fresh)) throw new Error('The task line was not changed, so no event was created.');
    return id;
  }

  /** `refresh` applies to the subscription refresh that follows the save. */
  updateSettings(change: (settings: PluginSettings) => void, validate?: (settings: PluginSettings) => void, refresh?: RefreshOptions): Promise<void> {
    return this.settingsUpdates.update(change, validate, refresh);
  }

  /** Settings changed outside the settings tab; redraw it so it doesn't show stale subscriptions. */
  private async updateSettingsFromView(change: (settings: PluginSettings) => void): Promise<void> {
    await this.updateSettings(change, next => { validatePluginSettings(this.app, next); });
    this.settingTab?.update();
  }

  showAddSubscription(): void {
    new AddSubscriptionModal(this.app, () => this.store.state.settings.sources, async input => {
      const source = newSubscription(crypto.randomUUID(), input);
      await this.updateSettingsFromView(next => { next.sources.push(source); });
      new Notice(`Event Notes: subscribed to “${source.name}”. Its events appear after the first refresh.`);
    }, () => this.openSettings()).open();
  }

  /**
   * Turn a subscription on or off, with a notice that follows each step.
   * Turning one on fetches it at once, even when an earlier failure is still
   * waiting to be retried. `patch` carries edits saved with the switch.
   * Resolves to whether the settings were saved.
   */
  async setSubscriptionEnabled(id: string, enabled: boolean, patch: Partial<CalendarSource> = {}, redrawSettings = true): Promise<boolean> {
    const name = patch.name ?? this.store.state.settings.sources.find(source => source.id === id)?.name ?? 'calendar';
    const progress = new RefreshNotice(enabled
      ? { running: `Turning on “${name}”`, failed: `Could not refresh “${name}”` }
      : { running: `Turning off “${name}”`, failed: `Could not turn off “${name}”` }, id, () => this.showImportProblems());
    let saved = false;
    try {
      progress.start('settings');
      await this.updateSettings(next => { patchSubscription(next, id, { ...patch, enabled }); },
        next => { validatePluginSettings(this.app, next); },
        enabled ? { forceSources: [id], onProgress: progress.onProgress } : undefined);
      saved = true;
      if (redrawSettings) this.settingTab?.update();
      if (!enabled) { progress.finish(`“${name}” is turned off.`); return true; }
      if (!this.store.state.settings.sources.find(source => source.id === id)?.enabled) {
        throw new Error('Add a subscription URL before turning this calendar on.');
      }
      progress.finish(this.range ? `“${name}” is up to date.` : `“${name}” is turned on. Its events load when the calendar opens.`,
        'It stays turned on and is tried again at the next refresh.');
    } catch (error) {
      // A failed refresh after a successful save still leaves the switch saved.
      saved ||= this.store.state.settings.sources.find(source => source.id === id)?.enabled === enabled;
      if (saved && redrawSettings) this.settingTab?.update();
      progress.fail(error);
    }
    return saved;
  }

  /** Obsidian's settings window, on this plugin's tab. */
  openSettings(): void {
    if (!this.openSettingsTab(this.manifest.id)) new Notice('Open Settings → Event Notes to manage subscriptions.');
  }

  /** Obsidian's settings window on any tab. The API is undocumented, so it is feature-checked. */
  openSettingsTab(id: string): boolean {
    const setting = (this.app as unknown as { setting?: { open?: () => void; openTabById?: (id: string) => unknown } }).setting;
    if (typeof setting?.open !== 'function' || typeof setting.openTabById !== 'function') return false;
    setting.open();
    setting.openTabById(id);
    return true;
  }

  /**
   * Suggests the Daily Note folder wizard when `{daily}` files Event Notes beside Daily
   * Notes that all share one folder. Returns false when there is nothing to suggest.
   */
  showDailyFolderHint(): boolean {
    if (!dailyNotesShareFolder(this.app, this.store.state.settings)) return false;
    this.openDailyFolderWizard(true);
    return true;
  }

  /**
   * While the wizard changes the Daily Note format and moves the notes, the two
   * disagree: a scan or calendar refresh in between would write each event's entry
   * into a new Daily Note at the path the notes are about to move to. Background
   * writes wait until the returned function is called, then catch up. A scan or
   * move already running is waited for first, so none carries on under the hold.
   */
  private holdBackgroundWrites(): Promise<() => void> {
    this.subscriptions.dispose();
    return this.writeHold.take();
  }

  /** Change the Daily Note path rule and move existing Daily Notes, with their Event Notes, to match. */
  openDailyFolderWizard(suggested = false): void {
    if (this.store.recoveryConflict) { this.showRecovery(); return; }
    const settings = () => this.store.state.settings;
    const hostMoment = (window as Window & { moment?: (date: string, format: string, strict: boolean) => { format: (format: string) => string } }).moment;
    new DailyFolderWizard(this.app, {
      daily: () => resolveDailySettings(this.app, settings()),
      formerFormat: () => settings().dailyFormerFormat,
      context: () => {
        const { locale, weekMode, weekStart, timeZone } = settings();
        const host = (hostMoment as unknown as { locale?: () => string } | undefined)?.locale?.();
        return { rules: { locale, weekMode, weekStart }, zone: timeZone, locales: host ? [host] : [] };
      },
      today: () => this.today(),
      files: () => this.app.vault.getFiles().map(file => file.path),
      trackedEventNotes: () => this.trackedEventNotes(),
      eventSample: (date, dailyFolder) => eventNotePathIn({ id: 'local|sample', sourceId: 'local', uid: 'sample', title: 'Sample event',
        start: date, end: date, allDay: true }, 'Local', settings(), dailyFolder),
      // Only the core plugin names notes with Obsidian's own locale.
      obsidianName: (date, format) => {
        if (resolveDailySettings(this.app, settings()).provider !== 'daily-notes' || typeof hostMoment !== 'function') return undefined;
        try { return hostMoment(date, 'YYYY-MM-DD', true).format(format); }
        catch { return undefined; }
      },
      applyFormat: async format => {
        const { provider } = resolveDailySettings(this.app, settings());
        if (provider === 'daily-notes') return setCoreDailyFormat(this.app, settings(), format);
        if (provider !== 'calendar-note') return false;
        await this.updateSettingsFromView(next => { next.dailyFormat = format; });
        return true;
      },
      rememberFormerFormat: format => this.updateSettingsFromView(next => { next.dailyFormerFormat = format; }),
      openSettingsTab: id => this.openSettingsTab(id),
      hold: () => this.holdBackgroundWrites(),
      adapter: {
        exists: path => this.app.vault.adapter.exists(normalizePath(path)),
        move: async move => {
          if (move.kind === 'event' && move.eventId) {
            // The note service's own move: it also keeps the event's link and Daily entry right.
            if (!await this.notes.moveEventNote(move.eventId, move.from, move.to)) throw new Error('This is no longer the Event Note of its event.');
            return;
          }
          const file = this.app.vault.getAbstractFileByPath(move.from);
          if (!file) throw new Error('The file is no longer there.');
          await ensureParentFolder(this.app, move.to);
          await this.app.fileManager.renameFile(file, move.to);
        },
        record: async move => {
          const { noteLinks, pathTypes, history } = this.store.state;
          // The rename handler usually has done this already; save only what it missed.
          if (!retargetState(structuredClone({ noteLinks, pathTypes, history }), [move])) return;
          await this.store.commit([], state => { retargetState(state, [move]); });
        },
        isEmptyFolder: async path => {
          if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder)) return false;
          // Asked of the disk, so files Obsidian does not show count too.
          const listed = await this.app.vault.adapter.list(normalizePath(path));
          return listed.files.length === 0 && listed.folders.length === 0;
        },
        removeFolder: async path => {
          const folder = this.app.vault.getAbstractFileByPath(path);
          if (folder instanceof TFolder && folder.children.length === 0) await this.app.fileManager.trashFile(folder);
        },
      },
      dismiss: suggested ? () => this.updateSettingsFromView(next => { next.dailyFolderHintDismissed = true; }) : undefined,
    }).open();
  }

  /** Event Notes the pattern files in their Daily Note's folder, which a new Daily Note format therefore moves. */
  private trackedEventNotes(): TrackedEventNote[] {
    const settings = this.store.state.settings;
    if (!usesDailyFolder(settings.eventPattern)) return [];
    return Object.entries(this.store.state.noteLinks).filter(([, link]) => !link.pendingRename).map(([id, link]) => {
      const event = this.eventById(id);
      const note: TrackedEventNote = { id, path: link.eventPath, dailyPath: link.dailyPath };
      if (!event) return note;
      const name = this.notes.sourceName(event);
      return { ...note, date: eventCalendarDate(event, settings.timeZone),
        patternPath: dailyFolder => eventNotePathIn(event, name, settings, dailyFolder) };
    });
  }

  saveSettings(settings: PluginSettings): Promise<void> {
    return this.updateSettings(next => { Object.assign(next, settings); });
  }

  private async persistSettings(settings: PluginSettings, refresh?: RefreshOptions): Promise<void> {
    const previousPropertiesDefault = this.store.state.settings.eventPropertiesDefault;
    await this.store.commit([], state => { state.settings = settings; });
    if (settings.eventPropertiesDefault !== previousPropertiesDefault) this.eventProperties?.settingsChanged();
    this.syncRibbonIcons();
    for (const view of this.getViews()) view.settingsChanged();
    for (const view of this.getMonthsViews()) view.refresh();
    for (const view of this.getAgendaViews()) view.settingsChanged();
    this.subscriptions.dispose();
    this.subscriptions = new SubscriptionService(this.store, this.sync, async (url, headers) => {
      const result = await requestUrl({ url, headers, method: 'GET', throw: false });
      return { status: result.status, text: result.text, headers: result.headers };
    });
    if (this.range) await this.subscriptions.setRange(this.range);
    // A held plugin catches up when the hold is released.
    if (this.ready && !this.writeHold.active) this.subscriptions.start();
    if (this.ready && !this.writeHold.active && this.range) await this.subscriptions.refresh(this.range, refresh);
    this.scheduleScan();
  }

  /** Per subscription: why its refresh failed, and which events were skipped and why. */
  get importReports(): CalendarImportReport[] {
    return importReports(this.store.state.settings, this.store.state.sourceCaches, id => this.subscriptions?.getSkipped(id) ?? []);
  }

  showImportProblems(): void {
    if (this.importModal) return;
    this.importModal = new ImportProblemsModal(this.app, {
      reports: () => this.importReports,
      refresh: () => this.refresh(true),
      closed: () => { this.importModal = undefined; },
    });
    this.importModal.open();
  }

  showHistory(): void {
    new ChangeHistoryModal(this.app, () => this.store.state.history, () => this.store.state.settings, {
      openExisting: async entry => {
        if (!entry.notePath) return;
        const path = this.store.state.noteLinks[entry.eventId]?.eventPath ?? entry.notePath;
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) throw new Error('The linked Event Note is missing.');
        await this.app.workspace.getLeaf(true).openFile(file);
      },
      review: async entry => { await this.sync.markReviewed(entry.id); },
      retry: async entry => this.sync.retry(entry.id),
      useLatest: async entry => this.sync.useLatestSourceTimes(entry.eventId),
      canRetry: entry => this.canRetry(entry),
      canUseLatest: entry => !!this.store.state.overrides[entry.eventId] &&
        !!this.store.state.sourceCaches[entry.sourceId]?.accepted[entry.eventId],
    }).open();
  }
  get reviewCount(): number { return historyForReview(this.store.state.history).length; }
  private canRetry(entry: ChangeHistoryEntry): boolean {
    const cache = this.store.state.sourceCaches[entry.sourceId];
    const pending = cache?.pendingIncoming[entry.eventId];
    return entry.status === 'needs_attention' && !this.store.state.overrides[entry.eventId] && !!pending && pending.historyId === entry.id &&
      cache.accepted[entry.eventId]?.revision === pending.baselineRevision;
  }

  private showRecovery(): void {
    const conflict = this.store.recoveryConflict;
    if (!conflict) return;
    const modal = new Modal(this.app);
    modal.titleEl.setText('Event Notes: recovery needs attention');
    modal.contentEl.createEl('p', { text: 'These files changed during a pending transaction. Review them, then retry recovery. Calendar edits are paused until recovery succeeds.' });
    const list = modal.contentEl.createEl('ul');
    for (const path of conflict.paths) list.createEl('li', { text: path });
    const retry = modal.contentEl.createEl('button', { text: 'Retry recovery', cls: 'mod-cta' });
    retry.addEventListener('click', () => void this.retryRecovery().then(() => { if (!this.store.recoveryConflict) modal.close(); }));
    modal.open();
  }
  async retryRecovery(): Promise<void> {
    // Recovery can restore settings from disk, which is the one way subscriptions change outside the tab.
    const sourceIds = () => this.store.state.settings.sources.map(source => source.id).join();
    const before = sourceIds();
    try {
      await this.store.recover();
      this.store.recoveryConflict = null;
      new Notice('Event Notes: recovery completed.');
      await this.rescan();
      if (this.range) await this.refresh(false);
    } catch { this.showRecovery(); }
    finally { if (sourceIds() !== before) this.settingTab?.update(); }
  }
}
