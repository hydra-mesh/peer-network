export const FRAME_MS = 20;
export const PCM_RATE = 16_000;

export function makeToneFrame() {
  const samples = new DataView(new ArrayBuffer(PCM_RATE * FRAME_MS / 1000 * 2));
  for (let index = 0; index < samples.byteLength / 2; index++) {
    // Five complete periods per frame give a continuous 250 Hz test signal.
    samples.setInt16(index * 2, Math.round(1600 * Math.sin(2 * Math.PI * 250 * index / PCM_RATE)), true);
  }
  return new Uint8Array(samples.buffer);
}

export async function makeTestTrack() {
  const context = new AudioContext();
  try {
    await context.resume();
    const output = context.createMediaStreamDestination();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = 250;
    gain.gain.value = 0.045;
    oscillator.connect(gain).connect(output);
    oscillator.start();
    return {
      track: output.stream.getAudioTracks()[0],
      stop: () => { oscillator.stop(); void context.close(); },
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}
