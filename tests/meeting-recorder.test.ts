import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingRecorder, readSavedRecordings, type Answer, type Question, type RecordedEvent, type SavedRecording, type StopRule } from '../src/meeting-recorder';

const at = (time: string) => Date.parse(`2026-10-22T${time}:00Z`);
const meeting = (id = 'local|a', start = '09:00', end = '10:00'): RecordedEvent => ({
  id, sourceId: 'local', title: 'Standup', start: `2026-10-22T${start}:00Z`, end: `2026-10-22T${end}:00Z`, allDay: false,
});
const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });

function harness(time: string, saved: SavedRecording[] = []) {
  const h = {
    now: at(time), saved, calendar: new Map<string, RecordedEvent | null>(), log: [] as string[], notices: [] as string[],
    question: undefined as Question | undefined, answer: undefined as ((answer: Answer) => void) | undefined,
    ended: undefined as ((reason: string) => void) | undefined, microphone: true,
    rule: { mode: 'ask', afterMinutes: 10 } as StopRule,
    recorder: undefined as unknown as MeetingRecorder,
    async go(next: string) { h.now = at(next); h.recorder.tick(); await settle(); },
  };
  h.recorder = new MeetingRecorder({
    now: () => h.now,
    stopRule: () => h.rule,
    load: () => h.saved,
    save: list => { h.saved = structuredClone(list); },
    lookup: event => h.calendar.get(event.id),
    checkMicrophone: async () => { if (!h.microphone) throw new Error('No microphone'); },
    capture: async (event, _note, ended) => {
      if (!h.microphone) throw new Error('No microphone');
      h.log.push(`start ${event.id}`); h.ended = ended;
      return { path: () => `${event.id}.webm`, stop: async () => { h.log.push(`stop ${event.id}`); } };
    },
    link: async (note, audio) => { h.log.push(`link ${note} ${audio}`); },
    hasAudio: () => true,
    ask: (question, answer) => { h.question = question; h.answer = answer; return () => { h.question = undefined; }; },
    notify: message => { h.notices.push(message); },
    formatTime: String,
    changed: () => undefined,
  });
  return h;
}
const done = ['start local|a', 'stop local|a', 'link Note.md local|a.webm'];

test('a recording waits for the start, asks before the end, and stops ten minutes after an unanswered end', async () => {
  const h = harness('08:00');
  await h.recorder.arm(meeting(), 'Note.md');
  await h.go('08:59');
  assert.deepEqual(h.log, []);
  await h.go('09:00');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
  await h.go('09:57');
  assert.equal(!!h.question, false);
  await h.go('09:58');
  assert.equal(h.question?.end, at('10:00'));
  await h.go('10:09');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
  await h.go('10:10');
  assert.deepEqual(h.log, done);
  assert.equal(h.question, undefined);
  assert.deepEqual(h.saved, []);
});

test('during the event a recording starts at once; an ended or all-day event is refused', async () => {
  const h = harness('09:30');
  await h.recorder.arm(meeting(), 'Note.md');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
  await assert.rejects(h.recorder.arm(meeting('local|b', '08:00', '09:00'), 'Note.md'), /already ended/);
  await assert.rejects(h.recorder.arm({ ...meeting('local|c'), allDay: true }, 'Note.md'), /all-day/);
});

test('answers stop now, stop at the end, or keep recording and ask again', async () => {
  const now = harness('09:58');
  await now.recorder.arm(meeting(), 'Note.md');
  now.answer?.('stop'); await settle();
  assert.deepEqual(now.log, done);

  const atEnd = harness('09:58');
  await atEnd.recorder.arm(meeting(), 'Note.md');
  atEnd.answer?.('at-end');
  await atEnd.go('09:59');
  assert.equal(!!atEnd.question, false);
  await atEnd.go('10:00');
  assert.deepEqual(atEnd.log, done);

  const longer = harness('09:58');
  await longer.recorder.arm(meeting(), 'Note.md');
  await longer.go('10:05');
  longer.recorder.ask('local|a');
  longer.answer?.('extend');
  await longer.go('10:15');
  assert.equal(longer.recorder.stateOf('local|a'), 'recording');
  await longer.go('10:18');
  assert.equal(longer.question?.end, at('10:20'));
  await longer.go('10:30');
  assert.deepEqual(longer.log, done);
});

test('the time an unanswered recording stops can be set', async () => {
  const h = harness('09:58');
  h.rule = { mode: 'ask', afterMinutes: 30 };
  await h.recorder.arm(meeting(), 'Note.md');
  assert.equal(h.question?.stopsAt, at('10:30'));
  await h.go('10:29');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
  await h.go('10:30');
  assert.deepEqual(h.log, done);
});

test('a recording that needs a confirmation goes on until it gets one', async () => {
  const h = harness('09:58');
  h.rule = { mode: 'confirm', afterMinutes: 10 };
  await h.recorder.arm(meeting(), 'Note.md');
  assert.equal(h.question?.stopsAt, undefined);
  await h.go('15:00');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
  h.answer?.('stop'); await settle();
  assert.deepEqual(h.log, done);
});

test('a recording can stop without a question, or later when asked to', async () => {
  const h = harness('09:30');
  h.rule = { mode: 'auto', afterMinutes: 5 };
  await h.recorder.arm(meeting(), 'Note.md');
  await h.go('10:04');
  assert.equal(h.question, undefined);
  await h.go('10:05');
  assert.deepEqual(h.log, done);

  const longer = harness('09:30');
  longer.rule = { mode: 'auto', afterMinutes: 30 };
  await longer.recorder.arm(meeting(), 'Note.md');
  longer.recorder.ask('local|a');
  // Fifteen minutes past the time it would have stopped, not past the end of the event.
  assert.equal(longer.question?.extended, at('10:45'));
  longer.answer?.('extend');
  await longer.go('10:44');
  assert.equal(longer.recorder.stateOf('local|a'), 'recording');
  await longer.go('10:45');
  assert.deepEqual(longer.log, done);
});

test('with stopping turned off, only the user ends a recording', async () => {
  const h = harness('09:30');
  h.rule = { mode: 'never', afterMinutes: 0 };
  await h.recorder.arm(meeting(), 'Note.md');
  await h.go('18:00');
  assert.equal(h.question, undefined);
  h.recorder.ask('local|a');
  assert.equal(h.question!.extended, undefined);
  h.answer?.('extend');
  await h.go('19:00');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
  h.recorder.ask('local|a');
  h.answer?.('stop'); await settle();
  assert.deepEqual(h.log, done);
});

test('a rescheduled event moves its recording, and a new end is asked about again', async () => {
  const h = harness('08:00');
  await h.recorder.arm(meeting(), 'Note.md');
  h.calendar.set('local|a', meeting('local|a', '09:30', '10:30'));
  await h.go('09:00');
  assert.deepEqual(h.log, []);
  await h.go('10:28');
  assert.equal(h.question?.end, at('10:30'));
  h.answer?.('at-end');
  h.calendar.set('local|a', meeting('local|a', '09:30', '11:00'));
  await h.go('10:30');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
  // Moving the event to later in the day does not keep the microphone on until then.
  h.calendar.set('local|a', meeting('local|a', '20:00', '21:00'));
  await h.go('11:10');
  assert.deepEqual(h.log, done);
});

test('a deleted event, a missed event, and a refused microphone record nothing', async () => {
  const deleted = harness('08:00');
  await deleted.recorder.arm(meeting(), 'Note.md');
  deleted.calendar.set('local|a', null);
  await deleted.go('09:00');
  const missed = harness('08:00');
  await missed.recorder.arm(meeting(), 'Note.md');
  await missed.go('12:00');
  const refused = harness('08:00');
  refused.microphone = false;
  await assert.rejects(refused.recorder.arm(meeting(), 'Note.md'), /No microphone/);
  for (const h of [deleted, missed, refused]) {
    assert.deepEqual(h.log, []);
    assert.equal(h.recorder.stateOf('local|a'), undefined);
    assert.deepEqual(h.saved, []);
  }
});

test('an end changed to the past is still asked about before the recording stops', async () => {
  const h = harness('09:00');
  await h.recorder.arm(meeting(), 'Note.md');
  h.calendar.set('local|a', meeting('local|a', '09:00', '09:30'));
  await h.go('09:45');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
  await h.go('09:58');
  assert.equal(h.question?.end, at('10:00'));
});

test('an automatic start is tried again while the event lasts, and an event without length is refused', async () => {
  const h = harness('08:00');
  await assert.rejects(h.recorder.arm(meeting('local|b', '09:00', '09:00'), 'Note.md'), /no length/);
  await h.recorder.arm(meeting(), 'Note.md');
  h.microphone = false;
  await h.go('09:00');
  assert.equal(h.recorder.stateOf('local|a'), 'armed');
  assert.equal(h.saved.length, 1);
  await h.go('09:01');
  assert.equal(h.notices.filter(text => /not being recorded yet/.test(text)).length, 1);
  h.microphone = true;
  await h.go('09:02');
  assert.equal(h.recorder.stateOf('local|a'), 'recording');
});

test('a failed start is reported again after the event moves to a later time', async () => {
  const h = harness('08:00');
  await h.recorder.arm(meeting(), 'Note.md');
  h.microphone = false;
  await h.go('09:00');
  h.calendar.set('local|a', meeting('local|a', '14:00', '15:00'));
  await h.go('09:01');
  await h.go('14:00');
  assert.equal(h.notices.filter(text => /not being recorded yet/.test(text)).length, 2);
});

test('quitting waits for a recording that is already being saved', async () => {
  const h = harness('09:58');
  await h.recorder.arm(meeting(), 'Note.md');
  h.answer?.('stop');
  await h.recorder.dispose();
  assert.deepEqual(h.log, done);
  assert.deepEqual(h.saved, []);
});

test('back-to-back events are recorded separately', async () => {
  const h = harness('09:30');
  await h.recorder.arm(meeting(), 'Note.md');
  await h.recorder.arm(meeting('local|b', '10:00', '11:00'), 'Note.md');
  await h.go('10:00');
  assert.deepEqual([h.recorder.stateOf('local|a'), h.recorder.stateOf('local|b')], ['recording', 'recording']);
  await h.go('10:10');
  assert.deepEqual([h.recorder.stateOf('local|a'), h.recorder.stateOf('local|b')], [undefined, 'recording']);
});

test('a capture that ends by itself is saved', async () => {
  const h = harness('09:30');
  await h.recorder.arm(meeting(), 'Note.md');
  h.ended?.('The microphone was disconnected.'); await settle();
  assert.deepEqual(h.log, done);
  assert.match(h.notices.at(-1) ?? '', /disconnected/);
});

test('a restart keeps waiting recordings and links the audio of one that was cut off', async () => {
  const h = harness('08:00', [
    { event: meeting(), notePath: 'Note.md' }, { event: meeting('local|b'), notePath: 'B.md', audioPath: 'b.webm' },
  ]);
  await h.recorder.restore();
  assert.deepEqual(h.log, ['link B.md b.webm']);
  h.recorder.renamed('Note.md', 'Moved.md');
  assert.deepEqual(h.saved, [{ event: meeting(), notePath: 'Moved.md' }]);
  await h.go('09:00');
  assert.equal(h.saved[0].audioPath, 'local|a.webm');
  await h.recorder.dispose();
  assert.deepEqual(h.log.slice(1), ['start local|a', 'stop local|a', 'link Moved.md local|a.webm']);
  assert.deepEqual(readSavedRecordings([null, {}, { event: { id: 'x', title: 'x', start: 'no', end: 'no' }, notePath: 'x' }]), []);
});
