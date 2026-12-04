export const EQ_FREQUENCIES = [100, 300, 1000, 3000, 8000] as const;
export const FLAT_EQ = [0, 0, 0, 0, 0] as const;
export function createEqualizer(sampleRate: number, gains: readonly number[]) {
  const filters = EQ_FREQUENCIES.flatMap((frequency, i) => {
    const gain = Math.max(-12, Math.min(12, gains[i] || 0));
    if (!gain || frequency >= sampleRate * 0.48) return [];
    const a = Math.pow(10, gain / 40);
    const w = 2 * Math.PI * frequency / sampleRate;
    const alpha = Math.sin(w) / (2 * 0.9);
    const a0 = 1 + alpha / a;
    return [{b0: (1 + alpha * a) / a0, b1: -2 * Math.cos(w) / a0,
      b2: (1 - alpha * a) / a0, a1: -2 * Math.cos(w) / a0,
      a2: (1 - alpha / a) / a0, z1: 0, z2: 0}];
  });
  return (samples: Float32Array) => {
    for (const f of filters) {
      for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        const y = f.b0 * x + f.z1;
        f.z1 = f.b1 * x - f.a1 * y + f.z2;
        f.z2 = f.b2 * x - f.a2 * y;
        samples[i] = y;
      }
    }
    return samples;
  };
}
