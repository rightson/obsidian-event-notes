import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DEFAULT_SETTINGS } from '../src/settings';
import { emptySourceCache } from '../src/history';
import {
  agendaSummary, clickingSummary, diagnosticsSummary, displaySummary, eventNotesSummary, ganttSummary, monthsSummary, periodicNotesSummary, providerLabel, recordingSummary, ribbonSummary,
  readOpenSections, revealOnLookup, sectionHeading, sourceSectionKey, sourceSummary, startsOpen, subscriptionsSummary, withSectionOpen,
} from '../src/settings-sections';
import type { CalendarSource, PluginSettings } from '../src/types';

const url = 'https://example.test/calendar.ics';
const feed = (id: string, patch: Partial<CalendarSource> = {}): CalendarSource => ({ id, name: id, url, color: '#5885d8', enabled: true, ...patch });
const settings = (patch: Partial<PluginSettings> = {}): PluginSettings => ({ ...DEFAULT_SETTINGS, ...patch });
const failed = { ...emptySourceCache(), error: 'The calendar server returned HTTP 404.' };
const fresh = { ...emptySourceCache(), lastSuccess: '2026-10-23T01:00:00.000Z' };

test('a section starts open when the user left it open or it needs attention', () => {
  assert.equal(startsOpen(false, false), false);
  assert.equal(startsOpen(true, false), true);
  assert.equal(startsOpen(false, true), true);
});

test('remembered open sections survive bad stored data', () => {
  assert.deepEqual(readOpenSections(['gantt', 'source:a']), ['gantt', 'source:a']);
  assert.deepEqual(readOpenSections(['gantt', 3, null, 'gantt']), ['gantt']);
  for (const bad of [null, undefined, 'gantt', { gantt: true }, 7]) assert.deepEqual(readOpenSections(bad), []);
});

test('the old Note paths section is forgotten when it was left open', () => {
  assert.deepEqual(readOpenSections(['paths', 'daily-notes', 'source:a']), ['daily-notes', 'source:a']);
  assert.deepEqual(readOpenSections(['paths']), []);
});

test('opening and closing a section updates the remembered list and forgets removed calendars', () => {
  assert.deepEqual(withSectionOpen([], 'gantt', true, []), ['gantt']);
  assert.deepEqual(withSectionOpen(['gantt'], 'gantt', true, []), ['gantt']);
  assert.deepEqual(withSectionOpen(['event-notes', 'gantt'], 'event-notes', false, []), ['gantt']);
  assert.deepEqual(withSectionOpen(['source:gone', 'source:a', 'gantt'], sourceSectionKey('b'), true, ['a', 'b']), ['source:a', 'gantt', 'source:b']);
});

test('Event Notes shows the Event Note pattern', () => {
  assert.deepEqual(eventNotesSummary(settings()), { text: '{daily}/{title}', attention: false });
  assert.equal(eventNotesSummary(settings({ eventPattern: 'Events/{title}' })).text, 'Events/{title}');
});

test('a provider is named the same way in its row and in the summary', () => {
  assert.equal(providerLabel('calendar-note'), 'this plugin');
  assert.equal(providerLabel('daily-notes'), 'daily-notes');
  assert.equal(providerLabel('periodic-notes'), 'periodic-notes');
});

test('Daily Notes and Weekly Notes show the sample path and where it comes from', () => {
  assert.deepEqual(periodicNotesSummary(() => ({ path: 'Journal/2026-10-23.md', provider: 'daily-notes' })), { text: 'Journal/2026-10-23.md · daily-notes', attention: false });
  assert.equal(periodicNotesSummary(() => ({ path: 'Weekly/2026-W43.md', provider: 'calendar-note' })).text, 'Weekly/2026-W43.md · this plugin');
});

test('a path that cannot be worked out shows why, without forcing the section open', () => {
  const broken = () => { throw new Error('Note paths cannot contain empty or dot segments.'); };
  assert.deepEqual(periodicNotesSummary(broken), { text: 'Note paths cannot contain empty or dot segments.', attention: false });
  assert.equal(periodicNotesSummary(() => { throw 'no'; }).text, 'Path unavailable');
});

test('Calendar display shows the time zone, week start, and snap interval', () => {
  assert.equal(displaySummary(settings()).text, 'Asia/Taipei · week starts by locale · 15-minute snap');
  assert.equal(displaySummary(settings({ weekStart: 'monday', snapMinutes: 30, timeZone: 'Europe/Paris' })).text, 'Europe/Paris · week starts Monday · 30-minute snap');
});

test('Clicking shows what an event and an empty slot do', () => {
  assert.equal(clickingSummary(settings()).text, 'Event: details · Empty slot: by view');
  assert.equal(clickingSummary(settings({ eventClickAction: 'tab', mainDateClickAction: 'none' })).text, 'Event: note in new tab · Empty slot: nothing');
  assert.equal(clickingSummary(settings({ eventClickAction: 'split', mainDateClickAction: 'event' })).text, 'Event: note beside · Empty slot: new event');
});

test('Month calendar shows the minimum months and whether it opens at startup', () => {
  assert.equal(monthsSummary(settings()).text, 'At least 3 months · added at startup');
  assert.equal(monthsSummary(settings({ monthsMinimum: 1, monthsOnStartup: false })).text, 'At least 1 month · not added at startup');
});

test('Recording shows how a recording ends', () => {
  assert.equal(recordingSummary(settings()).text, 'Stops at the end without asking');
  assert.equal(recordingSummary(settings({ recordingStop: 'ask', recordingStopMinutes: 10 })).text, 'Asks near the end · stops 10 minutes after the end without an answer');
  assert.equal(recordingSummary(settings({ recordingStop: 'never' })).text, 'Records until you stop it');
});

test('Ribbon icons lists the icons that are shown', () => {
  assert.equal(ribbonSummary(settings()).text, 'Calendar, events sidebar, month calendar');
  assert.equal(ribbonSummary(settings({ ribbonMonths: false })).text, 'Calendar, events sidebar');
  assert.equal(ribbonSummary(settings({ ribbonCalendar: false })).text, 'Events sidebar, month calendar');
  assert.equal(ribbonSummary(settings({ ribbonCalendar: false, ribbonAgenda: false, ribbonMonths: false })).text, 'None');
});

test('Events sidebar and Gantt show their current choices', () => {
  assert.equal(agendaSummary(settings()).text, 'Keeps the time of day');
  assert.equal(agendaSummary(settings({ agendaKeepTime: false })).text, 'Opens each date at its first event');
  assert.equal(ganttSummary(settings()).text, 'People in People · previews first change');
  assert.equal(ganttSummary(settings({ ganttPeopleFolder: '', ganttConfirmWrites: false })).text, 'People in the Vault root · no preview');
});

test('Subscriptions counts calendars and the ones that failed to refresh', () => {
  assert.deepEqual(subscriptionsSummary(settings(), {}), { text: 'No calendars · refresh every 15 minutes', attention: false });
  assert.deepEqual(subscriptionsSummary(settings({ sources: [feed('a')], syncIntervalMinutes: 1 }), { a: fresh }),
    { text: '1 calendar · refresh every minute', attention: false });
  assert.deepEqual(subscriptionsSummary(settings({ sources: [feed('a'), feed('b'), feed('c')] }), { a: fresh, b: failed }),
    { text: '3 calendars, 1 failed to refresh · refresh every 15 minutes', attention: true });
});

test('a failure of a disabled or blank subscription is not counted', () => {
  const sources = [feed('a', { enabled: false }), feed('b', { url: ' ' })];
  assert.deepEqual(subscriptionsSummary(settings({ sources }), { a: failed, b: failed }),
    { text: '2 calendars · refresh every 15 minutes', attention: false });
});

test('a calendar shows its type and refresh status', () => {
  assert.deepEqual(sourceSummary(feed('a'), fresh), { text: 'Events · Refreshed', attention: false });
  assert.deepEqual(sourceSummary(feed('a', { kind: 'holidays' }), undefined), { text: 'Holidays · Not refreshed yet', attention: false });
  assert.deepEqual(sourceSummary(feed('a'), failed), { text: 'Events · Last refresh failed', attention: true });
  assert.deepEqual(sourceSummary(feed('a', { enabled: false }), failed), { text: 'Events · Disabled', attention: false });
  assert.deepEqual(sourceSummary(feed('a', { url: '' }), undefined), { text: 'Events · Inactive, no URL', attention: false });
});

test('a calendar with skipped events says so without asking for attention', () => {
  assert.deepEqual(sourceSummary(feed('a'), fresh, 1), { text: 'Events · Refreshed, 1 event skipped', attention: false });
  assert.deepEqual(sourceSummary(feed('a'), failed, 2), { text: 'Events · Last refresh failed, 2 events skipped', attention: true });
});

test('Event Note diagnostics counts problems', () => {
  assert.deepEqual(diagnosticsSummary(0), { text: 'No problems', attention: false });
  assert.deepEqual(diagnosticsSummary(1), { text: '1 problem found', attention: true });
  assert.deepEqual(diagnosticsSummary(4), { text: '4 problems found', attention: true });
});

// The children Obsidian gives a setting group: the heading row only while there is a heading, then its search box, then the rows.
const child = (...classes: string[]) => ({ classList: { contains: (name: string) => classes.includes(name) } });

test('the toggle goes on the group heading, not on the search box before the rows', () => {
  const heading = child('setting-item', 'setting-item-heading');
  const search = child('setting-group-search');
  const rows = child('setting-items');
  assert.equal(sectionHeading([heading, search, rows]), heading);
});

test('a group without a heading has nothing to fold under', () => {
  assert.equal(sectionHeading([child('setting-group-search'), child('setting-items')]), null);
  assert.equal(sectionHeading([]), null);
});

test('a summary that is cut short when folded wraps once its section is open, and always on a phone', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const wrap = css.split('\n').find(line => line.includes('.cn-section-summary') && /white-space:\s*normal/.test(line)) ?? '';
  assert.match(wrap, /\.cn-section-header\[aria-expanded="true"\] \.cn-section-summary/);
  assert.match(wrap, /\.is-phone \.cn-section-summary/);
});

test('a row that settings search asks for is unfolded before it is handed back', () => {
  const seen: string[] = [];
  const find = revealOnLookup((name: string) => (name === 'Snap interval' ? 'row' : undefined), row => { seen.push(row); });
  assert.equal(find('Snap interval'), 'row');
  assert.deepEqual(seen, ['row']);
  assert.equal(find('Unknown'), undefined);
  assert.deepEqual(seen, ['row']);
});

test('without Obsidian\'s row lookup nothing is found and nothing is unfolded', () => {
  const find = revealOnLookup<string, string>(undefined, () => { assert.fail('nothing to reveal'); });
  assert.equal(find('Snap interval'), undefined);
});
