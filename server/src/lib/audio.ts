import { spawn } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';

// The package's types disagree with its ESM default export; it is the path to the binary.
const ffmpegPath = ffmpegStatic as unknown as string | null;

/** What WhatsApp accepts as an audio message. Browsers record WebM, which it rejects. */
const ACCEPTED = new Set(['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr']);

export const needsConversion = (mime: string) => !ACCEPTED.has(mime.split(';')[0]!.trim());

/** Convert any recording to OGG/Opus, which shows as a voice note in WhatsApp. */
export function toOggOpus(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error('ffmpeg is not available'));
    const p = spawn(ffmpegPath, ['-v', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'libopus', '-b:a', '32k', '-ac', '1', '-ar', '16000', '-f', 'ogg', 'pipe:1']);
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 && out.length ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg failed (${code}): ${err.slice(0, 200)}`))));
    p.stdin.on('error', () => undefined); // ffmpeg may close the pipe early on bad input
    p.stdin.end(input);
  });
}

export async function forWhatsApp(data: Buffer, mime: string): Promise<{ data: Buffer; mime: string }> {
  return needsConversion(mime) ? { data: await toOggOpus(data), mime: 'audio/ogg' } : { data, mime: mime.split(';')[0]! };
}

/** Bitrate of the copy kept for playback; constant, so length can be read from the size. */
const PLAYBACK_KBPS = 48;

/**
 * The parent's voice note as MP3, which every browser plays (WhatsApp sends OGG/Opus, which
 * older Safari can't). Also returns its length in seconds.
 */
export function toPlayback(input: Buffer): Promise<{ data: Buffer; mime: string; seconds: number }> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error('ffmpeg is not available'));
    const p = spawn(ffmpegPath, ['-v', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'libmp3lame', '-b:a', `${PLAYBACK_KBPS}k`, '-ac', '1', '-ar', '22050', '-f', 'mp3', 'pipe:1']);
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0 || !out.length) return reject(new Error(`ffmpeg failed (${code}): ${err.slice(0, 200)}`));
      const data = Buffer.concat(out);
      resolve({ data, mime: 'audio/mpeg', seconds: Math.max(1, Math.round((data.length * 8) / (PLAYBACK_KBPS * 1000))) });
    });
    p.stdin.on('error', () => undefined);
    p.stdin.end(input);
  });
}
