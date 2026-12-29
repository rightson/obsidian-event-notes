import { TFile, type App } from 'obsidian';
import type { Capture } from './meeting-recorder';

// Audio goes to disk this often, so a crash loses seconds and memory use stays flat.
const CHUNK_MS = 10_000;
// Always M4A. Players know AAC best, but some systems, such as Linux, can only encode Opus.
// Windows encodes AAC at 96 kbps or more and refuses lower rates; an hour takes about 43 MB.
const FORMATS: Array<{ mimeType: string; audioBitsPerSecond: number }> = [
  { mimeType: 'audio/mp4;codecs=mp4a.40.2', audioBitsPerSecond: 96_000 },
  { mimeType: 'audio/mp4;codecs=opus', audioBitsPerSecond: 48_000 },
];

function recordingFormat() {
  const format = FORMATS.find(({ mimeType }) => MediaRecorder.isTypeSupported(mimeType));
  if (!format) throw new Error('This version of Obsidian cannot record M4A audio. Install Obsidian again with the latest installer from obsidian.md.');
  return format;
}

async function openMicrophone(): Promise<MediaStream> {
  try {
    // Echo cancellation can remove the voices a call plays through the speakers.
    // AAC encoders take 48 kHz, which a headset may not offer unless asked.
    return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, sampleRate: 48_000 } });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotAllowedError') throw new Error('Obsidian may not use the microphone. Allow it in your system’s privacy settings, then try again.');
    if (name === 'NotFoundError') throw new Error('No microphone was found.');
    throw new Error(`The microphone could not be opened: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const release = (stream: MediaStream): void => { for (const track of stream.getTracks()) track.stop(); };

export async function checkMicrophone(): Promise<void> {
  recordingFormat();
  release(await openMicrophone());
}

/** Record the microphone into a new attachment of `notePath`, named `name`. */
export async function captureMicrophone(app: App, name: string, notePath: string, ended: (reason: string) => void): Promise<Capture> {
  const format = recordingFormat();
  const stream = await openMicrophone();
  let created: TFile | undefined;
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, format);
    const path = await app.fileManager.getAvailablePathForAttachment(`${name}.m4a`, notePath);
    created = await app.vault.createBinary(path, new ArrayBuffer(0));
    recorder.start(CHUNK_MS);
  } catch (error) {
    release(stream);
    if (created) await app.vault.delete(created).catch(() => undefined);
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
