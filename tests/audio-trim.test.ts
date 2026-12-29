import test from 'node:test';
import assert from 'node:assert/strict';
import { audioDuration, canTrim, formatSeconds, parseSeconds, repairAudio, trimAudio } from '../src/audio-trim';

/** Mono 16-bit WAV whose samples hold the second they belong to. */
function wav(seconds: number, rate = 8000): Blob {
  const size = seconds * rate * 2;
  const view = new DataView(new ArrayBuffer(44 + size));
  const text = (offset: number, value: string) => { [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0))); };
  text(0, 'RIFF'); view.setUint32(4, 36 + size, true); text(8, 'WAVEfmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, size, true);
  for (let i = 0; i < seconds * rate; i++) view.setInt16(44 + i * 2, Math.floor(i / rate), true);
  return new Blob([view.buffer]);
}

test('trimming keeps the chosen part and nothing else', async () => {
  const audio = wav(60);
  assert.equal(await audioDuration(audio), 60);
  const trimmed = await trimAudio(audio, 'wav', 20, 30);
  assert.ok(Math.abs(await audioDuration(new Blob([trimmed])) - 10) < 0.5);
  const view = new DataView(trimmed);
  assert.equal(view.getInt16(trimmed.byteLength * 3 / 4 & ~1, true), 27);
  assert.ok(trimmed.byteLength < audio.size / 5);
});

test('trimming refuses an empty part, an unknown format, and a file without audio', async () => {
  assert.equal(canTrim('WEBM'), true);
  assert.equal(canTrim('constructor'), false);
  assert.equal(canTrim('flac'), false);
  assert.throws(() => trimAudio(wav(1), 'wav', 1, 1), /after its start/);
  assert.throws(() => trimAudio(wav(1), 'txt', 0, 1), /cannot be trimmed/);
  await assert.rejects(trimAudio(new Blob(['no audio']), 'webm', 0, 1));
});

test('times are written and read as h:mm:ss', () => {
  assert.deepEqual([75, 3675.25, 59.97].map(formatSeconds), ['1:15.0', '1:01:15.3', '1:00.0']);
  assert.deepEqual(['90', '1:30', '1:01:30.5', '1:75', 'x', ''].map(parseSeconds), [90, 90, 3690.5, undefined, undefined, undefined]);
});

test('repairing keeps all the audio', async () => {
  assert.ok(Math.abs(await audioDuration(new Blob([await repairAudio(wav(12), 'wav')])) - 12) < 0.01);
});
