import { TFile, type App } from 'obsidian';
import type { Capture } from './meeting-recorder';

// Speech stays clear at this rate, and an hour takes about 21 MB.
const BITS_PER_SECOND = 48_000;
// Audio goes to disk this often, so a crash loses seconds and memory use stays flat.
const CHUNK_MS = 10_000;
const FORMATS: Array<[mime: string, extension: string]> = [
  ['audio/webm;codecs=opus', 'webm'], ['audio/mp4', 'm4a'],
];

async function openMicrophone(): Promise<MediaStream> {
  try {
    // Echo cancellation can remove the voices a call plays through the speakers.
    return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false } });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotAllowedError') throw new Error('Obsidian may not use the microphone. Allow it in your system’s privacy settings, then try again.');
    if (name === 'NotFoundError') throw new Error('No microphone was found.');
    throw new Error(`The microphone could not be opened: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const release = (stream: MediaStream): void => { for (const track of stream.getTracks()) track.stop(); };

export async function checkMicrophone(): Promise<void> { release(await openMicrophone()); }

/** Record the microphone into a new attachment of `notePath`, named `name`. */
export async function captureMicrophone(app: App, name: string, notePath: string, ended: (reason: string) => void): Promise<Capture> {
  const format = FORMATS.find(([mime]) => MediaRecorder.isTypeSupported(mime));
  if (!format) throw new Error('This version of Obsidian cannot record audio.');
  const [mimeType, extension] = format;
  const stream = await openMicrophone();
  let created: TFile | undefined;
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: BITS_PER_SECOND });
    const path = await app.fileManager.getAvailablePathForAttachment(`${name}.${extension}`, notePath);
    created = await app.vault.createBinary(path, new ArrayBuffer(0));
    recorder.start(CHUNK_MS);
  } catch (error) {
    release(stream);
    if (created) await app.fileManager.trashFile(created).catch(() => undefined);
    throw error;
  }
  const file = created;

  let writing: Promise<void> = Promise.resolve();
  let failure: unknown;
  let stopping = false;
  const stopped = new Promise<void>(resolve => { recorder.addEventListener('stop', () => resolve(), { once: true }); });
  const stopRecorder = () => { if (recorder.state !== 'inactive') recorder.stop(); };
  recorder.addEventListener('dataavailable', ({ data }) => {
    if (!data.size) return;
    writing = writing.then(async () => {
      // A gap would leave the rest of the file unreadable.
      if (failure) return;
      try { await app.vault.appendBinary(file, await data.arrayBuffer()); }
      catch (error) {
        failure = error;
        if (!stopping) ended('The recording could not be written to disk.');
      }
    });
  });
  // The recorder stops by itself when the microphone goes away.
  recorder.addEventListener('stop', () => { release(stream); if (!stopping) ended('The microphone was disconnected.'); });
  return {
    path: () => file.path,
    async stop() {
      stopping = true;
      stopRecorder();
      await stopped;
      await writing;
      if (failure) throw failure instanceof Error ? failure : new Error('The recording could not be written to disk.');
    },
  };
}
