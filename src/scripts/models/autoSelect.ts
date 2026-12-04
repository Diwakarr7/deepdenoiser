import type { ModelId } from "./registry";

/** Prefer preserving source bandwidth. Never select an uninstalled model. */
export function chooseAutoModel(sampleRate: number, installed: readonly ModelId[]): ModelId {
  const priority: ModelId[] = sampleRate > 16000
    ? ["deepfilternet3", "dpdfnet8", "dpdfnet4", "dpdfnet2", "gtcrn"]
    : ["dpdfnet8", "dpdfnet4", "dpdfnet2", "gtcrn", "deepfilternet3"];
  const selected = priority.find(id => installed.includes(id));
  if (!selected) throw new Error("No AI denoising engine is available.");
  return selected;
}
