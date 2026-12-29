import {
  ADTS, AdtsOutputFormat, BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink, Input,
  MATROSKA, MP3, MP4, Mp3OutputFormat, Mp4OutputFormat, OGG, OggOutputFormat, Output, QTFF, WAVE, WEBM, WavOutputFormat, WebMOutputFormat, type InputAudioTrack, type OutputFormat,
} from 'mediabunny';

// Named one by one, so the bundle leaves out readers for streaming playlists and video containers.
const INPUTS = [WEBM, MATROSKA, MP4, QTFF, MP3, WAVE, OGG, ADTS];
// FLAC is left out: its frames carry their own position, so a copied part would seek to the wrong place.
const OUTPUTS: Record<string, () => OutputFormat> = {
  webm: () => new WebMOutputFormat(), m4a: () => new Mp4OutputFormat(), mp3: () => new Mp3OutputFormat(), 
  // The default WAV tags cannot hold Chinese titles.
  wav: () => new WavOutputFormat({ metadataFormat: 'id3' }),
  ogg: () => new OggOutputFormat(), oga: () => new OggOutputFormat(), opus: () => new OggOutputFormat(),
  aac: () => new AdtsOutputFormat(),
};

export const canTrim = (extension: string): boolean => Object.hasOwn(OUTPUTS, extension.toLowerCase());

async function withAudio<T>(audio: Blob, use: (track: InputAudioTrack) => Promise<T>): Promise<T> {
  const input = new Input({ formats: INPUTS, source: new BlobSource(audio) });
  try {
    if (await input.getPrimaryVideoTrack()) throw new Error('This file contains video, so it cannot be trimmed as audio.');
    if ((await input.getAudioTracks()).length > 1) throw new Error('This file has more than one audio track, so it cannot be trimmed.');
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error('No audio was found in this file.');
    return await use(track);
  } finally { input.dispose(); }
}

/** Seconds; read from the audio itself, because a live recording's file does not state its length. */
export function audioDuration(audio: Blob): Promise<number> {
  return withAudio(audio, async track => await track.computeDuration() - Math.max(0, await track.getFirstTimestamp()));
}

/**
 * Keep the audio between `start` and `end`, in seconds from the beginning. The
 * encoded audio is copied, not encoded again, so nothing is lost and an hour
 * takes moments; the cuts fall on the nearest packet, a fraction of a second.
 */
export function trimAudio(audio: Blob, extension: string, start: number, end: number): Promise<ArrayBuffer> {
  const format = OUTPUTS[extension.toLowerCase()];
  if (!format) throw new Error(`.${extension} files cannot be trimmed.`);
  if (!(start >= 0 && end > start)) throw new Error('The end of the part to keep must be after its start.');
  return withAudio(audio, async track => {
    const [codec, decoderConfig] = await Promise.all([track.getCodec(), track.getDecoderConfig()]);
    if (!codec || !decoderConfig) throw new Error('The audio in this file is in a format that cannot be trimmed.');
    const target = new BufferTarget();
    const output = new Output({ format: format(), target });
    const source = new EncodedAudioPacketSource(codec);
    output.addAudioTrack(source);
    const tags = await track.input.getMetadataTags();
    delete tags.raw;
    output.setMetadataTags(tags);
    await output.start();
    const origin = Math.max(0, await track.getFirstTimestamp());
    let offset: number | undefined;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      const middle = packet.timestamp - origin + packet.duration / 2;
      if (middle < start) continue;
      if (middle > end) break;
      offset ??= packet.timestamp;
      await source.add(packet.clone({ timestamp: packet.timestamp - offset }), { decoderConfig });
    }
    if (offset === undefined) { await output.cancel(); throw new Error('There is no audio in the part to keep.'); }
    await output.finalize();
    if (!target.buffer) throw new Error('The trimmed audio could not be written.');
    return target.buffer;
  });
}

/** A live WebM recording states neither its length nor where to seek; copying all its audio into a new file adds both. */
export const repairAudio = (audio: Blob, extension: string): Promise<ArrayBuffer> => trimAudio(audio, extension, 0, Infinity);

/** `75` as `1:15.0`, and `3675` as `1:01:15.0`. */
export function formatSeconds(value: number): string {
  const tenths = Math.max(0, Math.round(value * 10));
  const hours = Math.floor(tenths / 36_000);
  const minutes = Math.floor(tenths / 600) % 60;
  const seconds = ((tenths % 600) / 10).toFixed(1).padStart(4, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

/** Reads `90`, `1:30`, and `1:01:30.5`; undefined when it is none of these. */
export function parseSeconds(text: string): number | undefined {
  const match = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!match) return undefined;
  const [, hours, minutes, seconds] = match;
  if ((minutes !== undefined && Number(seconds) >= 60) || (hours !== undefined && Number(minutes) >= 60)) return undefined;
  return Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds);
}
