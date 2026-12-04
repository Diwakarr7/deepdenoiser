import { createNoiseGate } from "./classicalNoise";
import { createEqualizer, FLAT_EQ } from "./equalizer";
import * as fs from "expo-file-system";
import { acquireBackgroundProcessing, type BackgroundRelease } from "@/src/scripts/backgroundProcessing";
import { trackAppEvent } from "@/src/scripts/analytics";
import { getEngine } from "@/src/scripts/models/runtime";
import { chooseAutoModel } from "./models/autoSelect";
import { isModelAvailable } from "./models/storage";
import { MODEL_IDS, getModel, type ModelId } from "@/src/scripts/models/registry";
import { isVideoFile } from "@/src/scripts/mediaFormats";
import { buildCacheKey, buildDecodeKey, buildDenoiseKey, lookupCachedOutput, lookupDecodedPCM, lookupDenoisedPCM, placeOutput, stagePcmPath, storeCachedOutput, storeDecodedPCM, storeDenoisedPCM } from "@/src/scripts/denoiseCache";
import { alignFloatPCMToSampleCount, convertFloatPCMToInt16PCM, decodeToPCMFile, mergeAudioVideo, PCMtoWav, readPCMChunks, sanitizeFileName, writeFloatPCMChunk } from "@/src/scripts/formatHandler";
import type { SilenceTrimSettings } from "@/src/scripts/silenceTrim";
export interface ProcessingOptions {
  selectedModelId: ModelId | "auto";
  strength: number;
  equalizer?: readonly number[];
  classicalNoiseRms?: number;
  silenceTrim: SilenceTrimSettings;
  normalize: {toggle: boolean; targetRMS: number; maxPeakDb: number};
}
export interface ProcessingCallbacks {
  onProgress?: (value: number) => void;
  onStage?: (value: string) => void;
  onEta?: (value: string | null) => void;
  signal?: AbortSignal;
  onModelSelected?: (id: ModelId) => void;
}
const AV_SYNC_CACHE_TAG = ":avsync5-strength";
const PCM_CHUNK_SECONDS = 2;
function timeHandler(seconds: number) {
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60), sec = Math.floor(seconds % 60);
  return h ? `${h}h:${m}m:${sec}s` : m ? `${m}m:${sec}s` : `${sec}s`;
}
export async function processRecording(originalFile: fs.File, filename: string, options: ProcessingOptions, callbacks: ProcessingCallbacks = {}): Promise<{file: fs.File; seconds: number; modelId: ModelId}> {
    const checkCancelled = () => {
      if (callbacks.signal?.aborted) {
        const error = new Error("Processing cancelled");
        error.name = "AbortError";
        throw error;
      }
    };
    checkCancelled();
    const { strength, silenceTrim, normalize } = options;
    const eq = options.equalizer ?? FLAT_EQ;
    const eqKey = ":eq:" + eq.join(",") + ":gate:" + (options.classicalNoiseRms ?? 0);
    const isFileTypeVideo = isVideoFile(filename, originalFile.type);
    const setProgress = callbacks.onProgress ?? (() => {});
    const setProgressText = callbacks.onStage ?? (() => {});
    const setEta = callbacks.onEta ?? (() => {});

    // Silence trim is not available for video files (internal cuts would
    // desync the video track), so it is forcibly disabled for them.
    const effectiveSilenceTrim: SilenceTrimSettings = isFileTypeVideo
      ? { ...silenceTrim, enabled: false }
      : silenceTrim;

    checkCancelled();
    setProgress(0);
    setProgressText("Initializing...");
    setEta(null);
    // One shared foreground service for every in-flight pass. Released in the
    // finally block below, so leaving the app mid-denoise keeps the JS thread
    // alive until the output is cached and written.
    let releaseBackground: BackgroundRelease | null = null;
    const temporary: fs.File[] = [];
    try {
      releaseBackground = await acquireBackgroundProcessing();
      const startTime = Date.now();

      // ---- Layer 1: decoded PCM (input identity only) ----
      // Re-denosing the same file reuses the extracted+decoded PCM instead of
      // re-running the native decode (expensive MediaCodec pass).
      const decodeKey = buildDecodeKey(originalFile);
      let pcmFile: fs.File;
      let sampleRate: number;
      let sourceAudioOffsetUs = 0;
      const cachedDecode = await lookupDecodedPCM(decodeKey);
      if (cachedDecode) {
        pcmFile = cachedDecode.file;
        sampleRate = cachedDecode.sampleRate;
        sourceAudioOffsetUs = cachedDecode.audioOffsetUs;
        setProgressText("Reusing cached audio...");
      } else {
        setProgressText("Extracting audio...");
        const decoded = await decodeToPCMFile(
          originalFile,
          new fs.File(fs.Paths.cache, stagePcmPath("stage_dec")).uri,
        );
        pcmFile = decoded.file;
        sampleRate = decoded.sampleRate;
        sourceAudioOffsetUs = decoded.audioOffsetUs;
        try {
          await storeDecodedPCM(decodeKey, pcmFile, sampleRate, sourceAudioOffsetUs);
        } catch (err) {
          console.warn("Failed to store decoded PCM cache:", err);
        }
      }
      checkCancelled();
      let selectedModelId: ModelId;
      if (options.selectedModelId === "auto") {
        setProgressText("Selecting AI engine...");
        const installed: ModelId[] = [];
        for (const id of MODEL_IDS) {
          checkCancelled();
          if (await isModelAvailable(id)) installed.push(id);
        }
        selectedModelId = chooseAutoModel(sampleRate, installed);
      } else {
        selectedModelId = options.selectedModelId;
      }
      checkCancelled();
      callbacks.onModelSelected?.(selectedModelId);
      // Reuse a previously denoised result for the same input + settings
      // instead of re-running the whole pipeline from scratch.
      const cacheKey =
        buildCacheKey(originalFile, {
          strength,
          modelId: selectedModelId,
          normalize,
          silenceTrim: effectiveSilenceTrim,
        }) + AV_SYNC_CACHE_TAG + eqKey;
      try {
        const cached = await lookupCachedOutput(cacheKey);
        if (cached) {
          return {file: cached, seconds: 0, modelId: selectedModelId};
        }
      } catch (err) {
        console.warn("Denoise cache lookup failed, proceeding fresh:", err);
      }


      checkCancelled();
      const totalSamples = pcmFile.size / 2;

      let globalGain = 1.0;
      if (normalize.toggle) {
        setProgressText("Analyzing loudness...");
        let maxPeak = 0;
        let sumSquares = 0;
        let analyzedSamples = 0;
        await readPCMChunks(
          pcmFile,
          sampleRate * PCM_CHUNK_SECONDS,
          async (chunk, inputSamples) => {
            checkCancelled();
            for (let i = 0; i < chunk.length; i++) {
              const val = chunk[i];
              sumSquares += val * val;
              const abs = Math.abs(val);
              if (abs > maxPeak) maxPeak = abs;
            }
            analyzedSamples += inputSamples;
            setProgress(
              Math.min(Math.round((analyzedSamples / totalSamples) * 100), 100),
            );
          },
        );

        const currentRms = Math.sqrt(sumSquares / totalSamples);
        const targetRms = Math.pow(10, normalize.targetRMS / 20);
        const targetPeak = Math.pow(10, normalize.maxPeakDb / 20);

        const rmsGain = currentRms > 1e-8 ? targetRms / currentRms : 1.0;
        const peakGain = maxPeak > 1e-8 ? targetPeak / maxPeak : 1.0;

        globalGain = Math.min(rmsGain, peakGain);
        if (globalGain > 5.0) globalGain = 5.0;
      }

      // ---- Layer 2: denoised PCM (input + denoise settings) ----
      // Only the silence-trim settings changed? Reuse the previously denoised
      // PCM and just re-apply the (cheap) WAV wrap + trim — no ONNX pass at
      // all. Trim off = re-wrap the denoised audio at full length.
      const denoiseKey =
        buildDenoiseKey(originalFile, {
          strength,
          modelId: selectedModelId,
          normalize,
        }) + AV_SYNC_CACHE_TAG + eqKey;
      let denoisedPcmFile: fs.File;
      let denoisedPcmIsFloat = false;
      // Rate of the denoised PCM. Equals the model's native rate, which is not
      // always 48 kHz (the 16 kHz model would otherwise be written as a 3x
      // fast WAV).
      let denoisedRate = getModel(selectedModelId).sampleRate;
      const cachedDenoise = await lookupDenoisedPCM(denoiseKey);
      if (cachedDenoise) {
        denoisedPcmFile = cachedDenoise;
        setProgressText("Reusing denoised audio...");
      } else {
        denoisedPcmIsFloat = true;
        setProgressText("Optimizing AI model...");
        const engine = await getEngine(selectedModelId);
        const model = getModel(selectedModelId);
        // Engines are cached process-wide. Clear recurrent/overlap state so a
        // new file never inherits the tail of the previous one.
        engine.resetStream?.();

        setProgressText("Removing noise...");
        setProgress(0);
        const model_startTime = Date.now();

        // Resample to the selected model's native rate; a 16 kHz model must not
        // be fed 48 kHz audio, and the reverse would silently lose bandwidth.
        const targetRate = engine.sampleRate;
        denoisedRate = targetRate;
        const applyEQ = createEqualizer(targetRate, eq);
        const gate = options.classicalNoiseRms ? createNoiseGate(targetRate, options.classicalNoiseRms, strength) : (samples: Float32Array) => samples;
        // Models impose an algorithmic delay; trim it once so the written PCM
        // lines up with the source instead of drifting ahead of the video.
        const alignmentDelay = engine.alignmentDelaySamples;

        denoisedPcmFile = new fs.File(
          fs.Paths.cache,
          stagePcmPath("stage_dn").replace(".pcm", ".f32"),
        );

        temporary.push(new fs.File(denoisedPcmFile.uri));
        // Recurrent models need real input silence to absorb their delay;
        // a streaming STFT carries its own leading zeros in the output.
        let inputBuffer: Float32Array = new Float32Array(
          engine.alignmentPrefixSamples ?? alignmentDelay,
        );
        let processedInputSamples = 0;
        // `totalSamples` above counts SOURCE-rate samples; this counts samples
        // at the model rate, i.e. exactly what the source becomes after the
        // per-chunk resampling below.
        let expectedSamplesAtModelRate = 0;
        let firstWrite = true;
        let outputSamplesSkipped = 0;
        let gainPending = normalize.toggle;
        const samplesPerChunk = sampleRate * PCM_CHUNK_SECONDS;

        await readPCMChunks(
          pcmFile,
          samplesPerChunk,
          async (chunk, inputSamples) => {
            checkCancelled();
            if (gainPending) {
              for (let i = 0; i < chunk.length; i++) chunk[i] *= globalGain;
            }

            const combined: Float32Array = new Float32Array(
              inputBuffer.length + chunk.length,
            );
            combined.set(inputBuffer);
            combined.set(chunk, inputBuffer.length);

            // The engine consumes whole model chunks and returns exactly as
            // many samples as it was given, so the leftover tail carries over.
            const streamStep = await engine.denoiseStream(combined, { strength });
            expectedSamplesAtModelRate += chunk.length;
            inputBuffer = streamStep.rest;

            let finalOutputChunk = streamStep.pcm;
            if (outputSamplesSkipped < alignmentDelay) {
              const skip = Math.min(
                alignmentDelay - outputSamplesSkipped,
                finalOutputChunk.length,
              );
              finalOutputChunk = finalOutputChunk.subarray(skip);
              outputSamplesSkipped += skip;
            }

            if (finalOutputChunk.length > 0) {
              await writeFloatPCMChunk(denoisedPcmFile, applyEQ(gate(finalOutputChunk)), !firstWrite);
              firstWrite = false;
            }

            processedInputSamples += inputSamples;
            const p = Math.min(
              Math.round((processedInputSamples / totalSamples) * 100),
              100,
            );
            setProgress(p);

            if (p > 0 && Number.isFinite(p)) {
              const elapsed = (Date.now() - model_startTime) / 1000;
              const remaining = elapsed / (p / 100) - elapsed;
              if (remaining > 0 && Number.isFinite(remaining)) {
                setEta(`${timeHandler(Math.ceil(remaining))} left`);
              }
            }
          },
          sampleRate,
          targetRate,
        );

        // Always flush, even with no carry-over: a one-hop-delayed model still
        // owes the last hop's output before the PCM file is complete.
        checkCancelled();
        const finalStep = await engine.denoiseFinal(inputBuffer, { strength });
        let finalFrame = finalStep.pcm;
        if (outputSamplesSkipped < alignmentDelay) {
          const skip = Math.min(alignmentDelay - outputSamplesSkipped, finalFrame.length);
          finalFrame = finalFrame.subarray(skip);
        }
        if (finalFrame.length > 0) {
          await writeFloatPCMChunk(denoisedPcmFile, applyEQ(gate(finalFrame)), !firstWrite);
        }

        // Startup latency has already been removed above. Keep the stream head
        // intact, trim any surplus from the tail, or pad a short tail with silence.
        // This preserves the source timeline instead of shifting all audio earlier.
        await alignFloatPCMToSampleCount(denoisedPcmFile, expectedSamplesAtModelRate);

        void model;

      }

      setEta(null);
      checkCancelled();
      setProgressText("Finalizing media...");

      const originalBase = filename.split(".").slice(0, -1).join(".");
      let pcmFileForWav = denoisedPcmFile;
      const pcm16File = new fs.File(
        fs.Paths.cache,
        "denoised_pcm16_" + Date.now() + ".pcm",
      );
      let wavResult: Awaited<ReturnType<typeof PCMtoWav>>;
      try {
        if (denoisedPcmIsFloat) {
          // Keep Float32 data only during processing, then preserve the safe,
          // globally peak-adjusted 16-bit result in the reusable denoise cache.
          await convertFloatPCMToInt16PCM(denoisedPcmFile, pcm16File, -2.0);
          pcmFileForWav = pcm16File;
          try {
            await storeDenoisedPCM(denoiseKey, pcm16File);
          } catch (err) {
            console.warn("Failed to store peak-safe denoised PCM cache:", err);
          }
        }
        wavResult = await PCMtoWav(
          pcmFileForWav,
          denoisedRate,
          effectiveSilenceTrim,
        );
      } finally {
        if (pcm16File.exists) {
          try {
            pcm16File.delete();
          } catch (err) {
            console.warn("Failed to delete temporary 16-bit PCM:", err);
          }
        }
        if (denoisedPcmIsFloat && denoisedPcmFile.exists) {
          try {
            denoisedPcmFile.delete();
          } catch (err) {
            console.warn("Failed to delete temporary Float32 PCM:", err);
          }
        }
      }
      temporary.push(new fs.File(wavResult.file.uri));
      checkCancelled();
      let outputFile: fs.File;
      if (isFileTypeVideo) {
        // Mux against the cache temp WAV, then discard it — only the final MP4
        // is worth keeping in persistent storage (indexed by the cache).
        // The silence-trim offsets are passed through so the video track is
        // cut by the same window and stays in sync with the trimmed audio.
        setProgressText("Merging audio with video...");
        const finalVideoFile = await mergeAudioVideo(originalFile, wavResult.file, {
          startUs: wavResult.trimStartUs,
          endUs: wavResult.trimEndUs,
          trimmed: wavResult.trimmed,
        }, sourceAudioOffsetUs);
        try {
          if (wavResult.file.exists) wavResult.file.delete();
        } catch (err) {
          console.warn("Failed to delete intermediate WAV:", err);
        }
        outputFile = await placeOutput(
          finalVideoFile,
          `${sanitizeFileName(originalBase)}_denoised.mp4`,
        );
      } else {
        outputFile = await placeOutput(
          wavResult.file,
          `${sanitizeFileName(originalBase)}_denoised.wav`,
        );
      }

      // Persist the result so re-denoising the same file is instant.
      try {
        await storeCachedOutput(cacheKey, outputFile);
      } catch (err) {
        console.warn("Failed to store denoise cache entry:", err);
      }

      const duration = (Date.now() - startTime) / 1000;

      trackAppEvent("denoise_complete", {
        duration: duration,
        file_type: isFileTypeVideo ? "video" : "audio",
      });
      return {file: outputFile, seconds: duration, modelId: selectedModelId};
    } finally {
      for (const file of temporary) {
        try { if (file.exists) file.delete(); } catch { /* temporary cleanup */ }
      }
      await releaseBackground?.();
      setProgressText("");
      setEta(null);
    }
}
