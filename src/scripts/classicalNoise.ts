// Stateful time-domain noise gate with a measured noise floor.
// Not a spectral subtraction engine; intentionally conservative for speech.
export function createNoiseGate(sampleRate: number, noiseRms: number, strength: number) {
  const threshold = Math.max(1e-6, noiseRms * 2);
  const mix = Math.max(0, Math.min(1, strength / 100));
  const attack = Math.exp(-1 / (sampleRate * 0.005));
  const release = Math.exp(-1 / (sampleRate * 0.12));
  let energy = 0, gain = 1;
  return (samples: Float32Array) => {
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i];
      const power = x * x;
      const smoothing = power > energy ? attack : release;
      energy = smoothing * energy + (1 - smoothing) * power;
      const rms = Math.sqrt(energy);
      const desired = 1 - mix * Math.max(0, 1 - rms / threshold);
      const coefficient = desired > gain ? attack : release;
      gain = coefficient * gain + (1 - coefficient) * desired;
      samples[i] = x * gain;
    }
    return samples;
  };
}
