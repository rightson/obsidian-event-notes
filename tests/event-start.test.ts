import test from 'node:test';
import assert from 'node:assert/strict';
import { EventStarter, readStartState, type StartingEvent, type StartState } from '../src/event-start';

const at = (time: string) => Date.parse(`2026-10-22T${time}:00Z`);
const meeting = (id = 'a', start = '09:00', end = '10:00', patch: Partial<StartingEvent> = {}): StartingEvent => ({
  id, start: `2026-10-22T${start}:00Z`, end: `2026-10-22T${end}:00Z`, allDay: false, ...patch,
});

function harness(events: StartingEvent[], action: StartState['action'] = 'record') {
  const h = {
    now: at('08:00'), events, saved: undefined as unknown, log: [] as string[],
    starter: undefined as unknown as EventStarter<StartingEvent>,
    restart() {
      h.starter = new EventStarter({
        now: () => h.now, load: () => h.saved, save: state => { h.saved = structuredClone(state); },
        events: () => h.events, start: (event, record) => { h.log.push(`${event.id} ${record ? 'record' : 'open'}`); },
      });
    },
    go(time: string) { h.now = at(time); h.starter.tick(); },
  };
  h.restart();
  h.starter.setAction(action);
  return h;
}

test('nothing happens by default or from unreadable data', () => {
  assert.equal(readStartState(null).action, 'none');
  assert.deepEqual(readStartState({ action: 'x', since: 'y', handled: { a: 'z' } }), { action: 'none', since: 0, handled: {}, declined: {} });
  const h = harness([meeting()], 'none');
  h.go('09:00');
  assert.deepEqual(h.log, []);
});

test('an event is acted on once at its start, also across a restart', () => {
  const h = harness([meeting()]);
  h.go('08:59');
  assert.deepEqual(h.log, []);
  h.go('09:00'); h.go('09:01'); h.restart(); h.go('09:02');
  assert.deepEqual(h.log, ['a record']);
});

test('opening alone does not record, and neither does a recording that was called off', () => {
  const open = harness([meeting()], 'open');
  open.go('09:00');
  assert.deepEqual(open.log, ['a open']);
  const declined = harness([meeting(), meeting('b')]);
  declined.starter.decline(meeting());
  declined.go('09:00');
  assert.deepEqual(declined.log, ['a open', 'b record']);
});

test('all-day, cancelled, removed, and ended events are left alone', () => {
  const h = harness([meeting('day', '09:00', '10:00', { allDay: true }), meeting('off', '09:00', '10:00', { status: 'cancelled' }),
    meeting('gone', '09:00', '10:00', { status: 'removed' }), meeting('short', '09:00', '09:01'), meeting('none', '09:01', '09:01')]);
  h.go('09:01');
  assert.deepEqual(h.log, []);
});

test('a start missed by up to ten minutes is caught up', () => {
  const soon = harness([meeting()]);
  soon.go('09:10');
  assert.deepEqual(soon.log, ['a record']);
  const late = harness([meeting()]);
  late.go('09:11');
  assert.deepEqual(late.log, []);
});

test('turning it on leaves an event already under way alone', () => {
  const h = harness([meeting(), meeting('b', '09:06')], 'none');
  h.now = at('09:05');
  h.starter.setAction('record');
  h.go('09:06');
  assert.deepEqual(h.log, ['b record']);
});

test('a longer event does not start again, but one moved later does', () => {
  const h = harness([meeting()]);
  h.go('09:00');
  h.events = [meeting('a', '09:00', '11:00')];
  h.go('09:05');
  assert.deepEqual(h.log, ['a record']);
  h.events = [meeting('a', '09:30', '11:00')];
  h.go('09:30');
  assert.deepEqual(h.log, ['a record', 'a record']);
});

test('past starts are forgotten', () => {
  const h = harness([meeting(), meeting('b', '11:00', '12:00')]);
  h.go('09:00'); h.go('11:00');
  assert.deepEqual(Object.keys((h.saved as StartState).handled), [`${at('11:00')}|b`]);
});
