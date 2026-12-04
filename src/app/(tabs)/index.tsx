import { processRecording } from "@/src/scripts/processRecording";
import { DEFAULT_SILENCE_TRIM } from "@/src/scripts/silenceTrim";
import CustomSlider from "@/src/components/customSlider";
import SaveButton from "@/src/components/SaveButton";
import AudioPlayer from "@/src/components/audioPlayer";
import ErrorModal from "@/src/components/ErrorModal";
import VideoPlayer from "@/src/components/videoPlayer";
import * as theme from "@/src/constants/theme";
import { importToDocuments, cleanupTempCache } from "@/src/scripts/denoiseCache";
import { AppSettings, getSettings } from "@/src/scripts/settings";
import { prepareExport, exportFileNameFor } from "@/src/scripts/audioExport";
import { saveToDevice } from "@/src/scripts/formatHandler";
import { getSaveDirectoryName, chooseSaveDirectory } from "@/src/scripts/saveDestinations";
import {
  isSupportedMediaFile,
  isVideoFile,
  SUPPORTED_PICKER_MIME_TYPES,
} from "@/src/scripts/mediaFormats";
import Feather from "@expo/vector-icons/Feather";

import * as DocumentPicker from "expo-document-picker";
import * as fs from "expo-file-system";
import { useRouter } from "expo-router";
import ModelPicker from "@/src/components/ModelPicker";
import SettingsSidebar from "@/src/components/SettingsSidebar";
import { isModelAvailable, setSelectedModel } from "@/src/scripts/models/storage";
import { MODEL_IDS, getModel, type ModelId } from "@/src/scripts/models/registry";
import { useIncomingShare } from "expo-sharing";
import { Host, LoadingIndicator } from "@expo/ui/jetpack-compose";
import React, { useEffect, useRef, useState } from "react";
import {
  ScrollView,
  TextInput,
  useWindowDimensions,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTheme } from "@/src/context/ThemeContext";
import { useStyles } from "@/src/hooks/useStyles";

const MIME_ALLOWLIST = SUPPORTED_PICKER_MIME_TYPES;

export default function HomeScreen() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const [library, setLibrary] = useState<{uri: string; name: string; type: "Audio" | "Video"}[]>(() => {
    try {
      const dir = new fs.Directory(fs.Paths.document, "imports");
      return dir.exists ? dir.list().filter((entry): entry is fs.File => entry instanceof fs.File && isSupportedMediaFile(entry.name)).map(entry => ({uri: entry.uri, name: entry.name, type: isVideoFile(entry.name) ? "Video" : "Audio"})) : [];
    } catch (err) {
      console.warn("Unable to load recording library", err);
      return [];
    }
  });
  const [search, setSearch] = useState("");
  const [batchMode, setBatchMode] = useState(false);
  const [batchPreview, setBatchPreview] = useState<{uri: string; original: boolean} | null>(null);
  const [selectedUris, setSelectedUris] = useState<string[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportSummary, setExportSummary] = useState("");
  const exportLock = useRef(false);
  const batchLock = useRef(false);
  const stopBatch = useRef(false);
  const batchAbort = useRef<AbortController | null>(null);
  const [batchResults, setBatchResults] = useState<Record<string, {status: string; progress: number; output?: fs.File; engine?: ModelId | "auto"; strength?: number; actualModel?: ModelId}>>({});
  const [singleAuto, setSingleAuto] = useState(true);
  const [singleStrength, setSingleStrength] = useState(100);
  const [singleOriginal, setSingleOriginal] = useState<Record<string, boolean>>({});
  const [singleRunning, setSingleRunning] = useState(false);
  const singleLock = useRef(false);
  const [batchAuto, setBatchAuto] = useState(true);
  const [batchStrength, setBatchStrength] = useState(100);
  const [showModels, setShowModels] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [tempFile, setTempFile] = useState<{
    uri: string;
    name: string;
    type: "Audio" | "Video";
  } | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [isErrorModalVisible, setIsErrorModalVisible] = useState(false);
  const [unsupportedMessage, setUnsupportedMessage] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const { colorScheme } = useTheme();
  const styles = useStyles(makeStyles);

  const refreshState = async () => {
    try {
      setSettings(await getSettings());
    } catch (err) {
      console.error("Failed to load settings:", err);
    }
  };

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial load
    void refreshState();
  }, []);

  const {
    resolvedSharedPayloads,
    isResolving: isShareResolving,
    clearSharedPayloads,
    error: shareError,
  } = useIncomingShare();
  const shareHandledRef = useRef(false);

  useEffect(() => {
    if (shareHandledRef.current || isShareResolving) return;
    if (resolvedSharedPayloads.length === 0 && !shareError) return;

    if (shareError) {
      console.error("Error resolving shared payload:", shareError);
      shareHandledRef.current = true;
      return;
    }

    shareHandledRef.current = true;
    (async () => {
      try {
        setIsLoading(true);
        for (const payload of resolvedSharedPayloads) {
          if (!payload.contentUri) continue;
          const name = payload.originalName ?? "shared_file";
          const imported = await importToDocuments(payload.contentUri, name, payload.value);
          const item = {uri: imported.uri, name: imported.name, type: isVideoFile(name) ? "Video" as const : "Audio" as const};
          setLibrary(previous => Array.from(new Map([...previous, item].map(entry => [entry.uri, entry])).values()));
          setTempFile(item);
        }
      } catch (copyErr) {
        setError(copyErr instanceof Error ? copyErr : new Error(String(copyErr)));
        setIsErrorModalVisible(true);
      } finally {
        setIsLoading(false);
        clearSharedPayloads();
        shareHandledRef.current = false;
      }
    })();
  }, [resolvedSharedPayloads, isShareResolving, shareError, clearSharedPayloads, router]);

  useEffect(() => {
    cleanupTempCache();
  }, []);

  const handleImportFile = async () => {
    try {
      // Filtering on audio/* and video/* hides otherwise decodable files, so the
      // picker has to stay unfiltered and the choice is validated below. The
      // filter is still offered as a starting point via `type` on the dialog's
      // MIME allow-list, which Android applies as a hint rather than a hard
      // restriction on every provider.
      const result = await DocumentPicker.getDocumentAsync({
        type: MIME_ALLOWLIST,
        copyToCacheDirectory: true,
        multiple: true,
      });

      if (result.canceled) return;

      if (result.assets && result.assets.length > 0) {
        const added: typeof library = [];
        for (const asset of result.assets) {
        if (!isSupportedMediaFile(asset.name)) {
          setUnsupportedMessage(
            `${asset.name} is not an audio or video format Android can decode.\n\nSupported: MP3, M4A, WAV, FLAC, Ogg, AAC, AMR, MP4, MOV, 3GP, WebM, MKV, TS, AVI, MPEG.`,
          );
          continue;
        }
        setIsLoading(true);
        const imported = await importToDocuments(asset.uri, asset.name);
        try {
          new fs.File(asset.uri).delete();
        } catch {
          // ignore
        }
        const item = {
          uri: imported.uri,
          name: imported.name,
          type: isVideoFile(asset.name, asset.mimeType) ? "Video" as const : "Audio" as const,
        };
        added.push(item);
        setLibrary(previous => Array.from(new Map([...previous, item].map(entry => [entry.uri, entry])).values()));
        }
        setLibrary(previous => Array.from(new Map([...previous, ...added].map(item => [item.uri, item])).values()));
        if (added.length) setTempFile(added[0]);
        setIsLoading(false);
      }
    } catch (err) {
      setIsLoading(false);
      const e = err instanceof Error ? err : new Error(String(err));
      setError(e);
      setIsErrorModalVisible(true);
    }
  };

  const chooseEngine = async (id: ModelId) => {
    try {
      if (!(await isModelAvailable(id))) {
        setShowModels(true);
        return;
      }
      await setSelectedModel(id);
      setSingleAuto(false);
      await refreshState();
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      setIsErrorModalVisible(true);
    }
  };

  // Queue removal is deliberately non-destructive: originals and completed
  // outputs remain in the library and can be selected again later.
  const removeFromQueue = (uris: readonly string[]) => {
    if (batchLock.current || singleLock.current || exportLock.current) return;
    const removed = new Set(uris);
    setSelectedUris(previous => previous.filter(uri => !removed.has(uri)));
    setBatchPreview(previous => previous && removed.has(previous.uri) ? null : previous);
    setExportSummary("");
  };

  const runBatch = async () => {
    if (batchLock.current || exportLock.current || !selectedUris.length) return;
    batchLock.current = true;
    setBatchPreview(null);
    stopBatch.current = false;
    const controller = new AbortController();
    batchAbort.current = controller;
    setBatchRunning(true);
    try {
      const current = await getSettings();
      const model = getModel(current.selectedModel);
      if (!batchAuto && !(await isModelAvailable(model.id))) throw new Error("Download the selected AI model before processing.");
      for (const item of library.filter(recording => selectedUris.includes(recording.uri))) {
        if (stopBatch.current) break;
        setBatchResults(previous => ({...previous, [item.uri]: {status: "Starting", progress: 0}}));
        const update = (change: {status?: string; progress?: number}) =>
          setBatchResults(previous => ({...previous, [item.uri]: {...previous[item.uri], ...change}}));
        try {
          const result = await processRecording(new fs.File(item.uri), item.name, {
            selectedModelId: batchAuto ? "auto" : model.id, strength: batchStrength,
            silenceTrim: DEFAULT_SILENCE_TRIM,
            normalize: {toggle: false, targetRMS: -14, maxPeakDb: -1},
          }, {signal: controller.signal, onProgress: progress => update({progress}), onStage: status => { if (status) update({status}); }});
          setBatchResults(previous => ({...previous, [item.uri]: {status: "Cleaned · " + getModel(result.modelId).name, progress: 100, output: result.file, engine: batchAuto ? "auto" : model.id, strength: batchStrength, actualModel: result.modelId}}));
        } catch (err) {
          update({status: controller.signal.aborted ? "Cancelled" : err instanceof Error ? err.message : String(err)});
          if (controller.signal.aborted) break;
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      setIsErrorModalVisible(true);
    } finally {
      batchLock.current = false;
      batchAbort.current = null;
      setBatchRunning(false);
    }
  };

  const exportBatch = async () => {
    if (batchLock.current || exportLock.current) return;
    const items = library.filter(item => selectedUris.includes(item.uri) && batchResults[item.uri]?.output);
    if (!items.length) return;
    exportLock.current = true;
    setExporting(true);
    setExportSummary("");
    let saved = 0;
    const failures: string[] = [];
    try {
      let current = await getSettings();
      if (!current.saveDirectoryUri) {
        if (!(await chooseSaveDirectory())) return;
        current = await getSettings();
        await refreshState();
      }
      for (const item of items) {
        let tempDirectory: fs.Directory | undefined;
        try {
          const source = batchResults[item.uri].output!;
          if (!source.exists) throw new Error("Cleaned file is no longer available; denoise again.");
          const prepared = await prepareExport(source, current);
          let target = prepared;
          if (prepared.uri !== source.uri) {
            tempDirectory = new fs.Directory(fs.Paths.cache, "batch_export_" + Date.now() + "_" + saved + "_" + failures.length);
            tempDirectory.create();
            target = new fs.File(tempDirectory, exportFileNameFor(source, current.exportFormat));
            await new fs.File(prepared.uri).copy(target);
          }
          await saveToDevice(target, undefined, {kind: "Denoised", media: item.type});
          saved++;
        } catch (err) {
          failures.push(item.name + ": " + (err instanceof Error ? err.message : String(err)));
        } finally {
          try { if (tempDirectory?.exists) tempDirectory.delete(); } catch { /* cache cleanup */ }
        }
        setExportSummary(`Saved ${saved} of ${items.length} · ${failures.length} failed`);
      }
      if (failures.length) {
        setError(new Error(failures.join("\n")));
        setIsErrorModalVisible(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      setIsErrorModalVisible(true);
    } finally {
      exportLock.current = false;
      setExporting(false);
    }
  };

  const singleEngine: ModelId | "auto" = singleAuto ? "auto" : getModel(settings?.selectedModel).id;
  const currentResult = tempFile ? batchResults[tempFile.uri] : undefined;
  const outdated = !!currentResult?.output && (currentResult.engine !== singleEngine || currentResult.strength !== singleStrength);
  const previewCleaned = !!currentResult?.output && !!tempFile && !singleOriginal[tempFile.uri];
  const handleProceed = async () => {
    if (!tempFile || singleLock.current || batchLock.current || exportLock.current) return;
    const item = tempFile;
    const engine = singleEngine;
    const strength = singleStrength;
    singleLock.current = true;
    setSingleRunning(true);
    setBatchResults(previous => ({...previous, [item.uri]: {...previous[item.uri], status: "Preparing...", progress: 0}}));
    try {
      const result = await processRecording(new fs.File(item.uri), item.name, {
        selectedModelId: engine, strength, silenceTrim: DEFAULT_SILENCE_TRIM,
        normalize: {toggle: false, targetRMS: -14, maxPeakDb: -1},
      }, {
        onProgress: progress => setBatchResults(previous => ({...previous, [item.uri]: {...previous[item.uri], progress}})),
        onStage: status => {if (status) setBatchResults(previous => ({...previous, [item.uri]: {...previous[item.uri], status}}));},
      });
      setBatchResults(previous => ({...previous, [item.uri]: {status: "Cleaned · " + getModel(result.modelId).name, progress: 100, output: result.file, engine, strength, actualModel: result.modelId}}));
      setSingleOriginal(previous => ({...previous, [item.uri]: false}));
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      setBatchResults(previous => ({...previous, [item.uri]: {...previous[item.uri], status: "Processing failed"}}));
      setError(error);
      setIsErrorModalVisible(true);
    } finally {
      singleLock.current = false;
      setSingleRunning(false);
    }
  };

  const saveDirName = settings ? getSaveDirectoryName(settings.saveDirectoryUri) : null;
  const audioFormatLabel = settings?.exportFormat === "mp3"
    ? `MP3 (${settings.mp3Bitrate ?? 128}k)`
    : settings?.exportFormat === "m4a"
      ? `M4A (${settings.m4aBitrate ?? 192}k)`
      : "WAV (Lossless)";
  const videoFormatLabel = (settings?.videoExportFormat ?? "original") === "compressed"
    ? "Compressed MP4"
    : "Original Video";

  return (
    <SafeAreaView style={styles.safeArea}>
      {/* Clean Top Bar: Title */}
      <View style={styles.topAppBar}>
        <Text style={styles.appTitle}>DeepDenoiser</Text>
        <TouchableOpacity accessibilityLabel="Settings" disabled={batchRunning || exporting || singleRunning} onPress={() => setShowSettings(true)}><Feather name="settings" size={24} color={theme.COLORS.text}/></TouchableOpacity>
      </View>

      <View style={{flex: 1, flexDirection: width >= 800 ? "row" : "column"}}>
      <View style={{width: width >= 800 ? Math.min(360, width * 0.32) : "100%", maxHeight: width >= 800 ? undefined : 300, padding: 12, gap: 8, borderRightWidth: width >= 800 ? 1 : 0, borderColor: theme.COLORS.border}}>
        <TouchableOpacity style={styles.card} onPress={handleImportFile} disabled={isLoading || batchRunning || exporting || singleRunning}><Text style={styles.cardTitle}>+ Import recordings</Text></TouchableOpacity>
        <TouchableOpacity style={styles.card} disabled={batchRunning || exporting || singleRunning} onPress={() => router.push("/recording")}><Feather name="mic" size={18} color={theme.COLORS.primary}/><Text style={styles.cardTitle}>Record audio</Text></TouchableOpacity>
        <Text style={styles.cardSubtitle}>Share audio or video to DeepDenoiser from any app.</Text>
        <TextInput value={search} onChangeText={setSearch} placeholder="Search recordings" placeholderTextColor={theme.COLORS.subtext} style={{color: theme.COLORS.text, padding: 10, backgroundColor: theme.COLORS.surfaceContainer, borderRadius: 12}} />
        <Text style={styles.cardSubtitle}>{library.length} recordings</Text>
        <TouchableOpacity disabled={batchRunning || exporting || singleRunning} onPress={() => {setBatchPreview(null); setBatchMode(value => !value);}} style={styles.card}>
          <Feather name="layers" size={18} color={theme.COLORS.primary}/>
          <Text style={styles.cardTitle}>{batchMode ? "Single recording mode" : "Batch mode"}</Text>
        </TouchableOpacity>
        <ScrollView contentContainerStyle={{paddingBottom: 80}}>
          {library.filter(item => item.name.toLowerCase().includes(search.toLowerCase())).map(item => {
            const selected = batchMode ? selectedUris.includes(item.uri) : tempFile?.uri === item.uri;
            return <TouchableOpacity key={item.uri} disabled={batchRunning || exporting || singleRunning} accessibilityState={{selected}}
              onPress={() => batchMode ? setSelectedUris(previous => previous.includes(item.uri) ? previous.filter(uri => uri !== item.uri) : [...previous, item.uri]) : setTempFile(item)}
              style={[styles.card, {marginBottom: 6, borderColor: selected ? theme.COLORS.primary : theme.COLORS.border}]}>
              <Feather name={batchMode ? selected ? "check-square" : "square" : item.type === "Video" ? "video" : "headphones"} size={22} color={theme.COLORS.primary}/>
              <View style={{flex: 1, gap: 4}}><Text numberOfLines={1} style={styles.cardTitle}>{item.name}</Text>
              <Text style={styles.cardSubtitle}>{batchResults[item.uri]?.status || item.type + " · Original"}</Text></View>
            </TouchableOpacity>;
          })}
        </ScrollView>
      </View>
      <ScrollView style={{flex: 1}}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.mainContent}>
          {batchMode ? (
            <View style={styles.actionGroup}>
              <Text style={styles.appTitle}>Batch denoise · {selectedUris.length} selected</Text>
              <TouchableOpacity disabled={batchRunning || exporting || singleRunning} style={styles.card} onPress={() => setSelectedUris(library.map(item => item.uri))}><Text style={styles.cardTitle}>Select all recordings</Text></TouchableOpacity>
              <TouchableOpacity disabled={batchRunning || exporting || singleRunning || !selectedUris.length} style={[styles.card, {opacity: !selectedUris.length ? 0.45 : 1}]} accessibilityRole="button" accessibilityLabel={`Remove ${selectedUris.length} recordings from batch queue`} onPress={() => removeFromQueue(selectedUris)}>
                <Feather name="trash-2" size={20} color={theme.COLORS.primary}/>
                <Text style={styles.cardTitle}>Remove selected from queue ({selectedUris.length})</Text>
              </TouchableOpacity>
              <Text style={styles.cardSubtitle}>Removing from the queue keeps your original and cleaned recordings in the library.</Text>
              <Text style={styles.cardSubtitle}>Engine: {batchAuto ? "AI Auto" : getModel(settings?.selectedModel).name}. Files are processed one at a time.</Text>
              <TouchableOpacity disabled={batchRunning || exporting || singleRunning} style={styles.card} onPress={() => setBatchAuto(value => !value)}><Text style={styles.cardTitle}>AI Auto · {batchAuto ? "On" : "Off"}</Text></TouchableOpacity>
              {!batchAuto && <TouchableOpacity disabled={batchRunning || exporting || singleRunning} style={styles.card} onPress={() => setShowModels(true)}><Text style={styles.cardTitle}>Choose model</Text></TouchableOpacity>}
              <View style={{flexDirection: "row", gap: 8}}>{[25, 50, 100].map(value => <TouchableOpacity key={value} disabled={batchRunning || exporting || singleRunning} onPress={() => setBatchStrength(value)} style={[styles.engineCard, {flex: 1, borderColor: value === batchStrength ? theme.COLORS.primary : theme.COLORS.border}]}><Text style={styles.cardTitle}>{value === 25 ? "Weak" : value === 50 ? "Medium" : "Strong"}</Text></TouchableOpacity>)}</View>
              <TouchableOpacity disabled={batchRunning || exporting || !selectedUris.length} style={[styles.proceedButton, {opacity: batchRunning || !selectedUris.length ? 0.5 : 1}]} onPress={() => void runBatch()}><Text style={styles.proceedButtonText}>{batchRunning ? "Processing queue..." : "Denoise selected / retry"}</Text></TouchableOpacity>
              <TouchableOpacity style={styles.card} disabled={batchRunning || exporting || !selectedUris.some(uri => !!batchResults[uri]?.output)} onPress={() => void exportBatch()}><Feather name="download" size={20} color={theme.COLORS.primary}/><Text style={styles.cardTitle}>{exporting ? "Exporting..." : "Export all selected cleaned files"}</Text></TouchableOpacity>
              {!!exportSummary && <Text style={styles.cardSubtitle}>{exportSummary}</Text>}
              {batchRunning && <TouchableOpacity style={styles.card} onPress={() => {stopBatch.current = true;}}><Text style={styles.cardTitle}>Stop after current file</Text></TouchableOpacity>}
              {batchRunning && <TouchableOpacity style={styles.card} onPress={() => {stopBatch.current = true; batchAbort.current?.abort();}}><Text style={styles.cardTitle}>Cancel current processing</Text></TouchableOpacity>}
              {library.filter(item => selectedUris.includes(item.uri)).map(item => {
                const result = batchResults[item.uri];
                return <View key={item.uri} style={styles.configCard}>
                  <View style={{flexDirection: "row", alignItems: "center", gap: 10}}>
                    <Text style={[styles.cardTitle, {flex: 1}]} numberOfLines={1}>{item.name}</Text>
                    <TouchableOpacity accessibilityRole="button" accessibilityLabel={`Remove ${item.name} from queue`} disabled={batchRunning || exporting || singleRunning} onPress={() => removeFromQueue([item.uri])} style={{padding: 10, opacity: batchRunning || exporting || singleRunning ? 0.35 : 1}}>
                      <Feather name="trash-2" size={20} color={theme.COLORS.primary}/>
                    </TouchableOpacity>
                  </View>
                  <Text style={styles.cardSubtitle}>{result ? result.status + " · " + result.progress + "%" : "Queued"}</Text>
                  {!batchRunning && <View style={{gap: 10}}>
                    <View style={{flexDirection: "row", gap: 8}}>
                      {([true, false] as const).map(original => {
                        const active = batchPreview?.uri === item.uri && batchPreview.original === original;
                        return <TouchableOpacity key={String(original)}
                          accessibilityRole="button"
                          accessibilityState={{selected: active, disabled: !original && !result?.output}}
                          disabled={!original && !result?.output}
                          onPress={() => setBatchPreview(active ? null : {uri: item.uri, original})}
                          style={{flex: 1, padding: 12, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, borderRadius: 12, borderWidth: 1, borderColor: active ? theme.COLORS.primary : theme.COLORS.border, backgroundColor: active ? theme.COLORS.primaryContainer : theme.COLORS.surface, opacity: !original && !result?.output ? 0.45 : 1}}>
                          <Feather name={active ? "headphones" : "play"} size={16} color={active ? theme.COLORS.onPrimaryContainer : theme.COLORS.primary}/>
                          <Text style={{color: active ? theme.COLORS.onPrimaryContainer : theme.COLORS.text, fontWeight: "600"}}>{original ? "Original" : "Cleaned"}</Text>
                        </TouchableOpacity>;
                      })}
                    </View>
                    {batchPreview?.uri === item.uri && (() => {
                      const file = batchPreview.original ? new fs.File(item.uri) : result?.output;
                      if (!file) return null;
                      return item.type === "Video"
                        ? <VideoPlayer key={file.uri} uri={file.uri} name={file.name}/>
                        : <AudioPlayer key={file.uri} uri={file.uri} name={file.name}/>;
                    })()}
                  </View>}
                  {result?.output && !batchRunning && !exporting && <SaveButton file={result.output} label="Save cleaned" style={styles.proceedButton} saveCategory={{kind: "Denoised", media: item.type}} onError={err => {setError(err); setIsErrorModalVisible(true);}}/>}
                </View>;
              })}
            </View>
          ) : !tempFile ? (
            <View style={styles.actionGroup}>
              {/* Option 1: Choose File */}
              <TouchableOpacity
                style={styles.card}
                onPress={handleImportFile}
                activeOpacity={0.7}
              >
                <View style={styles.iconCircle}>
                  <Feather name="folder" size={24} color={theme.COLORS.primary} />
                </View>
                <View style={styles.cardBody}>
                  <Text style={styles.cardTitle}>Choose audio or video</Text>
                  <Text style={styles.cardSubtitle}>
                    Select a recording, voice note, podcast, or video from your device
                  </Text>
                </View>
                <Feather name="arrow-right" size={20} color={theme.COLORS.subtext} />
              </TouchableOpacity>

              {/* Option 2: Record Audio */}
              <TouchableOpacity
                style={styles.card}
                onPress={() => router.push("/recording")}
                activeOpacity={0.7}
              >
                <View style={[styles.iconCircle, styles.micCircle]}>
                  <Feather name="mic" size={24} color={theme.COLORS.primary} />
                </View>
                <View style={styles.cardBody}>
                  <Text style={styles.cardTitle}>Record audio</Text>
                  <Text style={styles.cardSubtitle}>
                    Capture voice with live neural background noise suppression
                  </Text>
                </View>
                <Feather name="arrow-right" size={20} color={theme.COLORS.subtext} />
              </TouchableOpacity>

              {/* Active Pipeline Configuration Summary */}
              <View style={styles.configCard}>
                <Text style={styles.configHeaderTitle}>Export & Output Settings</Text>
                <View style={styles.configRowsContainer}>
                  <View style={styles.configRow}>
                    <Text style={styles.configLabel}>Audio Format</Text>
                    <Text style={styles.configValue}>{audioFormatLabel}</Text>
                  </View>
                  <View style={styles.configDivider} />
                  <View style={styles.configRow}>
                    <Text style={styles.configLabel}>Video Format</Text>
                    <Text style={styles.configValue}>{videoFormatLabel}</Text>
                  </View>
                  <View style={styles.configDivider} />
                  <View style={styles.configRow}>
                    <Text style={styles.configLabel}>Destination</Text>
                    <Text style={styles.configValue} numberOfLines={1}>
                      {saveDirName ?? "System Media Gallery"}
                    </Text>
                  </View>
                </View>
              </View>
            </View>
          ) : (
            <View style={styles.previewContainer}>
              <View style={styles.previewHeader}>
                <Text style={styles.previewTitle} numberOfLines={1}>{tempFile.name}</Text>
                <TouchableOpacity
                  disabled={singleRunning} onPress={() => setTempFile(null)}
                  style={styles.changeBtn}
                >
                  <Text style={styles.changeBtnText}>Change</Text>
                </TouchableOpacity>
              </View>

              <View style={styles.previewCard}>
                {(() => {
                  const file = previewCleaned ? currentResult?.output : new fs.File(tempFile.uri);
                  if (!file || singleRunning) return <Text style={styles.cardSubtitle}>{singleRunning ? "Processing audio…" : "Preview unavailable"}</Text>;
                  return tempFile.type === "Video" ? <VideoPlayer key={file.uri} uri={file.uri} name={file.name}/> : <AudioPlayer key={file.uri} uri={file.uri} name={file.name}/>;
                })()}
                <View style={{flexDirection: "row", gap: 8}}>
                  {([true, false] as const).map(original => {
                    const selected = original ? !previewCleaned : previewCleaned;
                    return <TouchableOpacity key={String(original)} disabled={singleRunning || (!original && !currentResult?.output)} accessibilityRole="button" accessibilityState={{selected, disabled: singleRunning || (!original && !currentResult?.output)}} onPress={() => setSingleOriginal(previous => ({...previous, [tempFile.uri]: original}))} style={{flex: 1, padding: 14, borderRadius: 12, alignItems: "center", backgroundColor: selected ? theme.COLORS.primary : theme.COLORS.surfaceContainerHigh, opacity: !original && !currentResult?.output ? 0.5 : 1}}>
                      <Text style={{fontWeight: "700", color: selected ? theme.COLORS.background : theme.COLORS.text}}>{original ? "Original" : "Cleaned"}</Text>
                    </TouchableOpacity>;
                  })}
                </View>
                {currentResult?.actualModel && <Text style={styles.cardSubtitle}>Cleaned using {getModel(currentResult.actualModel).name}{outdated ? " · Settings changed — re-denoise to apply" : ""}</Text>}
              </View>
              <View style={styles.configCard}>
                <Text style={styles.configHeaderTitle}>Processing engine</Text>
                <View style={{flexDirection: "row", flexWrap: "wrap", gap: 8}}>
                  <TouchableOpacity disabled={singleRunning} accessibilityRole="button" accessibilityState={{selected: singleAuto}} onPress={() => setSingleAuto(true)} style={[styles.engineCard, {width: width >= 1100 ? "23.5%" : "47%", borderColor: singleAuto ? theme.COLORS.primary : theme.COLORS.border}]}><Feather name="zap" size={20} color={theme.COLORS.primary}/><Text style={styles.cardTitle}>AI Auto</Text><Text style={styles.cardSubtitle}>Automatic engine</Text></TouchableOpacity>
                  {MODEL_IDS.map(id => {
                    const model = getModel(id);
                    const selected = !singleAuto && singleEngine === id;
                    return (
                      <TouchableOpacity key={id} accessibilityRole="button" accessibilityState={{selected}} disabled={isLoading || singleRunning}
                        onPress={() => void chooseEngine(id)}
                        style={[styles.engineCard, {width: width >= 1100 ? "23.5%" : "47%", borderColor: selected ? theme.COLORS.primary : theme.COLORS.border}]}>
                        <Feather name={selected ? "check-circle" : "cpu"} size={20} color={theme.COLORS.primary}/>
                        <Text style={styles.cardTitle}>{model.name}</Text>
                        <Text style={styles.cardSubtitle}>{model.sampleRate / 1000} kHz · {model.cost}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
                <CustomSlider label="Denoise strength" value={singleStrength} min={0} max={100} decimalPlaces={0} onValueChange={value => {if (!singleRunning) setSingleStrength(value);}}/>
                {singleRunning && <Text style={styles.cardSubtitle}>{currentResult?.status} · {currentResult?.progress ?? 0}%</Text>}
                <TouchableOpacity style={styles.card} disabled={singleRunning} onPress={() => setShowModels(true)}>
                  <Feather name="download" size={20} color={theme.COLORS.primary}/>
                  <Text style={styles.cardTitle}>Manage AI models</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.card} disabled={singleRunning} onPress={() => setShowSettings(true)}>
                  <Feather name="sliders" size={20} color={theme.COLORS.primary}/>
                  <View style={styles.cardBody}><Text style={styles.cardTitle}>Export options</Text><Text style={styles.cardSubtitle}>{audioFormatLabel} · {saveDirName ?? "System Media Gallery"}</Text></View>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {isLoading && (
            <View style={styles.loaderContainer}>
              <Host matchContents colorScheme={colorScheme}>
                <LoadingIndicator color={theme.COLORS.primary} />
              </Host>
              <Text style={styles.loaderText}>Opening file...</Text>
            </View>
          )}
        </View>
      </ScrollView>
      </View>

      {tempFile && !batchMode && (
        <View style={styles.bottomBar}>
          <View style={{flexDirection: "row", gap: 10}}>
            <TouchableOpacity style={[styles.proceedButton, {flex: 1, opacity: singleRunning ? 0.6 : 1}]} onPress={() => void handleProceed()} disabled={isLoading || singleRunning}>
              <Text style={styles.proceedButtonText}>{singleRunning ? "Denoising…" : currentResult?.output ? "Re-denoise" : "Denoise"}</Text>
            </TouchableOpacity>
            {currentResult?.output && !outdated && !singleRunning && <SaveButton file={currentResult.output} label="Export cleaned" style={[styles.proceedButton, {flex: 1}]} saveCategory={{kind: "Denoised", media: tempFile.type}} onError={err => {setError(err); setIsErrorModalVisible(true);}}/>}
          </View>
          {outdated && !singleRunning && <Text style={[styles.cardSubtitle, {marginTop: 8}]}>Model or strength changed. Re-denoise before exporting the new settings.</Text>}
        </View>
      )}

      <ModelPicker visible={showModels} onClose={() => { setShowModels(false); void refreshState(); }}/>
      <SettingsSidebar visible={showSettings} onClose={() => { setShowSettings(false); void refreshState(); }}/>
      <ErrorModal
        visible={isErrorModalVisible}
        error={error}
        onClose={() => setIsErrorModalVisible(false)}
      />

      <ErrorModal
        visible={unsupportedMessage !== null}
        error={
          unsupportedMessage
            ? new Error(unsupportedMessage, { cause: "unsupported-format" })
            : null
        }
        onClose={() => setUnsupportedMessage(null)}
      />
    </SafeAreaView>
  );
}

const makeStyles = () => StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: theme.COLORS.background,
  },
  topAppBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.COLORS.border,
    backgroundColor: theme.COLORS.background,
  },
  appTitle: {
    fontSize: 22,
    fontWeight: "700",
    color: theme.COLORS.text,
    letterSpacing: -0.3,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 100,
  },
  mainContent: {
    flex: 1,
  },
  actionGroup: {
    gap: 14,
  },
  card: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.COLORS.surfaceContainer,
    borderRadius: 20,
    padding: 18,
    gap: 14,
    borderWidth: 1,
    borderColor: theme.COLORS.border,
  },
  engineCard: {
    padding: 12,
    gap: 6,
    borderRadius: 14,
    borderWidth: 1,
    backgroundColor: theme.COLORS.surface,
  },
  iconCircle: {
    width: 46,
    height: 46,
    borderRadius: 14,
    backgroundColor: theme.COLORS.surfaceContainerHigh,
    alignItems: "center",
    justifyContent: "center",
  },
  micCircle: {
    backgroundColor: theme.COLORS.surfaceContainerHigh,
  },
  cardBody: {
    flex: 1,
    gap: 3,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: theme.COLORS.text,
  },
  cardSubtitle: {
    fontSize: 13,
    color: theme.COLORS.subtext,
    lineHeight: 18,
  },
  configCard: {
    backgroundColor: theme.COLORS.surfaceContainer,
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: theme.COLORS.border,
    gap: 12,
  },
  configHeaderTitle: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.COLORS.subtext,
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  configRowsContainer: {
    backgroundColor: theme.COLORS.surface,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  configRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 8,
  },
  configLabel: {
    fontSize: 13,
    color: theme.COLORS.subtext,
  },
  configValue: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.COLORS.text,
  },
  configDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: theme.COLORS.border,
  },
  previewContainer: {
    gap: 12,
  },
  previewHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  previewTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.COLORS.subtext,
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  changeBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: theme.RADIUS.full,
    backgroundColor: theme.COLORS.surfaceContainerHigh,
  },
  changeBtnText: {
    fontSize: 13,
    color: theme.COLORS.primary,
    fontWeight: "600",
  },
  previewCard: {
    backgroundColor: theme.COLORS.surfaceContainer,
    borderRadius: 20,
    padding: 16,
    borderWidth: 1,
    borderColor: theme.COLORS.border,
  },
  loaderContainer: {
    alignItems: "center",
    marginTop: 40,
    gap: 12,
  },
  loaderText: {
    fontSize: 14,
    color: theme.COLORS.subtext,
  },
  bottomBar: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    padding: 16,
    backgroundColor: theme.COLORS.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.COLORS.border,
  },
  proceedButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: theme.COLORS.primary,
    height: 52,
    borderRadius: 16,
  },
  proceedButtonText: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.COLORS.background,
  },
});
