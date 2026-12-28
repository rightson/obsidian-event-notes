import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from 'obsidian';
import { DEFAULT_SETTINGS, resolveDailySettings, resolveWeekRules, resolveWeeklySettings } from '../src/settings';

test('Calendar system locale comes from the host Moment setting', () => {
  const host = globalThis as unknown as Record<string, unknown>;
  // Obsidian exposes its Moment instance as window.moment.
  const previous = host.window;
  host.window = { moment: { locale: () => 'en-gb' } };
  try {
    const app = { plugins: { enabledPlugins: new Set(['calendar']), plugins: {
      calendar: { settings: { localeOverride: 'system-default', weekStart: 0 } },
    } } } as unknown as App;
    assert.deepEqual(resolveWeekRules(app, DEFAULT_SETTINGS), { locale: 'en-gb', weekMode: 'calendar', weekStart: 'sunday' });
  } finally { host.window = previous; }
});

test('enabled note providers override fallbacks without changing their blank root folder', () => {
  const app = { internalPlugins: { plugins: { 'daily-notes': { enabled: true, instance: { options: {
    folder: '', format: 'YYYY/MM/DD', template: 'Templates/Day',
  } } } } }, plugins: { enabledPlugins: new Set(['periodic-notes', 'calendar']), plugins: {
    'periodic-notes': { settings: { weekly: { enabled: true, folder: '', format: 'GGGG-[W]WW', template: '' } } },
    calendar: { settings: { weeklyNoteFolder: 'Calendar weeks', weeklyNoteFormat: 'gggg-[W]ww' } },
  } } } as unknown as App;
  assert.deepEqual(resolveDailySettings(app, DEFAULT_SETTINGS), { folder: '', format: 'YYYY/MM/DD', template: 'Templates/Day', provider: 'daily-notes' });
  assert.deepEqual(resolveWeeklySettings(app, DEFAULT_SETTINGS), { folder: '', format: 'GGGG-[W]WW', template: '', provider: 'periodic-notes' });
});

test('the month calendar is added at startup unless turned off', async () => {
  const { normalizePluginSettings } = await import('../src/settings');
  assert.equal(normalizePluginSettings({}).monthsOnStartup, true);
  assert.equal(normalizePluginSettings({ monthsOnStartup: false }).monthsOnStartup, false);
  assert.equal(normalizePluginSettings({ monthsOnStartup: 'no' }).monthsOnStartup, true);
});

test('all three ribbon icons are on until turned off', async () => {
  const { normalizePluginSettings } = await import('../src/settings');
  const defaults = normalizePluginSettings({});
  assert.deepEqual([defaults.ribbonCalendar, defaults.ribbonAgenda, defaults.ribbonMonths], [true, true, true]);
  const changed = normalizePluginSettings({ ribbonCalendar: false, ribbonAgenda: true, ribbonMonths: false });
  assert.deepEqual([changed.ribbonCalendar, changed.ribbonAgenda, changed.ribbonMonths], [false, true, false]);
  const invalid = normalizePluginSettings({ ribbonCalendar: 'no', ribbonAgenda: 0, ribbonMonths: null });
  assert.deepEqual([invalid.ribbonCalendar, invalid.ribbonAgenda, invalid.ribbonMonths], [true, true, true]);
});

test('the minimum month count is a whole number from 1 to 12, else 3', async () => {
  const { normalizePluginSettings } = await import('../src/settings');
  assert.equal(normalizePluginSettings({}).monthsMinimum, 3);
  assert.equal(normalizePluginSettings({ monthsMinimum: 1 }).monthsMinimum, 1);
  assert.equal(normalizePluginSettings({ monthsMinimum: 12 }).monthsMinimum, 12);
  for (const bad of [0, 13, 2.5, '4', null]) assert.equal(normalizePluginSettings({ monthsMinimum: bad }).monthsMinimum, 3);
});

test('the events sidebar keeps the time of day by default', async () => {
  const { normalizePluginSettings } = await import('../src/settings');
  assert.equal(normalizePluginSettings({}).agendaKeepTime, true);
  assert.equal(normalizePluginSettings({ agendaKeepTime: false }).agendaKeepTime, false);
  assert.equal(normalizePluginSettings({ agendaKeepTime: 'no' }).agendaKeepTime, true);
});

test('recordings ask and stop ten minutes after the end unless set otherwise', async () => {
  const { normalizePluginSettings } = await import('../src/settings');
  const read = (raw: unknown) => { const { recordingStop, recordingStopMinutes } = normalizePluginSettings(raw); return [recordingStop, recordingStopMinutes]; };
  assert.deepEqual(read({}), ['ask', 10]);
  assert.deepEqual(read({ recordingStop: 'never', recordingStopMinutes: 0 }), ['never', 0]);
  for (const bad of [-1, 721, 1.5, '5', null]) assert.deepEqual(read({ recordingStop: 'later', recordingStopMinutes: bad }), ['ask', 10]);
});
