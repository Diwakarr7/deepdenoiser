import { File, Paths } from "expo-file-system";
import { decodeToPCMFile, readPCMChunks } from "./formatHandler";
import { stagePcmPath } from "./denoiseCache";

export async function loadWaveform(uri: string, count = 64, signal?: AbortSignal): Promise<number[]> {
  const temporary = new File(Paths.cache, stagePcmPath("waveform"));
  try {
    const {file, sampleRate} = await decodeToPCMFile(new File(uri), temporary.uri);
    const samples = Math.floor(file.size / 2);
    if (!samples) throw new Error("No audio samples");
    const peaks = new Array<number>(count).fill(0);
    let offset = 0;
    await readPCMChunks(file, sampleRate, async chunk => {
      if (signal?.aborted) throw new Error("Waveform cancelled");
      for (let i = 0; i < chunk.length; i++) {
        const bin = Math.min(count - 1, Math.floor((offset + i) * count / samples));
        peaks[bin] = Math.max(peaks[bin], Math.abs(chunk[i]));
      }
      offset += chunk.length;
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    });
    return peaks;
  } finally {
    try { if (temporary.exists) temporary.delete(); } catch { /* cache cleanup */ }
  }
}
