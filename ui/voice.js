// The Voice to text page: set it up, then drop in a file or record. Recordings are turned into plain WAV here in
// the browser when it can read them; anything else is sent as it is and FFmpeg has a go at it.

const RATE = 16000;

/** 16-bit mono WAV of a recording, or null when the browser cannot read it. */
export async function toWav(blob) {
  if (blob.size > 400 * 1024 ** 2) return null; // decoding needs several times this in memory
  let audio;
  try {
    audio = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await blob.arrayBuffer());
  } catch {
    return null;
  }
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  const out = new DataView(new ArrayBuffer(44 + audio.length * 2));
  const text = (at, s) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  out.setUint32(4, 36 + audio.length * 2, true);
  text(8, 'WAVEfmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, RATE, true);
  out.setUint32(28, RATE * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  text(36, 'data');
  out.setUint32(40, audio.length * 2, true);
  for (let i = 0; i < audio.length; i++) {
    let v = 0;
    for (const c of channels) v += c[i];
    v = Math.max(-1, Math.min(1, v / channels.length));
    out.setInt16(44 + i * 2, v * 0x7fff, true);
  }
  return new Blob([out], { type: 'audio/wav' });
}

/** Sentences to paragraphs: a new one after a pause, so a long recording is not one block. */
export function paragraphs(segments) {
  const out = [];
  let last = null;
  for (const s of segments) {
    if (last && s.start - last.end < 1.5) out[out.length - 1] += ` ${s.text}`;
    else out.push(s.text);
    last = s;
  }
  return out;
}

export const clock = (s) => [s / 3600, (s / 60) % 60, s % 60].map((n) => String(Math.floor(n)).padStart(2, '0')).join(':').replace(/^00:/, '');

export function subtitles(segments) {
  const at = (s) => {
    const ms = Math.round(s * 1000);
    const two = (n) => String(Math.floor(n)).padStart(2, '0');
    return `${two(ms / 3600000)}:${two((ms / 60000) % 60)}:${two((ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;
  };
  return segments.map((s, i) => `${i + 1}\n${at(s.start)} --> ${at(s.end)}\n${s.text}\n`).join('\n');
}

/** Start recording; `stop()` gives the recording, `cancel()` throws it away. */
export async function record() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    throw new Error(e.name === 'NotFoundError' ? 'No microphone was found.' : 'The browser did not allow VibeKey to use the microphone.');
  }
  const recorder = new MediaRecorder(stream);
  const parts = [];
  recorder.addEventListener('dataavailable', (e) => parts.push(e.data));
  const release = () => stream.getTracks().forEach((t) => t.stop());
  recorder.start();
  return {
    since: Date.now(),
    stop: () =>
      new Promise((resolve) => {
        recorder.addEventListener('stop', () => resolve(new Blob(parts, { type: recorder.mimeType })));
        recorder.stop();
        release();
      }),
    cancel: () => {
      recorder.stop();
      release();
    },
  };
}
