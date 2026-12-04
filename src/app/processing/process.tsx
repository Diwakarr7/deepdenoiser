import { EQ_FREQUENCIES, FLAT_EQ } from "@/src/scripts/equalizer";
import CustomSlider from "@/src/components/customSlider";
import AdvanceSettings from "@/src/components/advanceSettings";
import ModelSelector from "@/src/components/ModelSelector";
import AudioPlayer from "@/src/components/audioPlayer";
import DonationModal from "@/src/components/DonationModal";
import DonationReminderModal from "@/src/components/DonationReminderModal";
import ErrorModal from "@/src/components/ErrorModal";
import SaveButton from "@/src/components/SaveButton";
import ShareBtn from "@/src/components/shareBtn";
import VideoPlayer from "@/src/components/videoPlayer";
import * as theme from "@/src/constants/theme";
import { MODELS } from "@/src/scripts/models/registry";
import { isVideoFile } from "@/src/scripts/mediaFormats";
import { DEFAULT_STRENGTH } from "@/src/scripts/models/strength";
import {
  DEFAULT_MODEL_ID,
  type ModelId,
} from "@/src/scripts/models/registry";
import {
  getSettings,
  incrementDenoiseCount,
  markDonationPromptShown,
  shouldShowDonationReminder,
} from "@/src/scripts/settings";
import {
  DEFAULT_SILENCE_TRIM,
  SilenceTrimSettings,
} from "@/src/scripts/silenceTrim";
import Feather from "@expo/vector-icons/Feather";
import * as fs from "expo-file-system";
import { useLocalSearchParams, useRouter } from "expo-router";
import { Host, LoadingIndicator } from "@expo/ui/jetpack-compose";
import React, { useEffect, useState } from "react";
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import {
  SafeAreaView,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { useTheme } from "@/src/context/ThemeContext";
import { useStyles } from "@/src/hooks/useStyles";

import { processRecording } from "@/src/scripts/processRecording";

export default function ProcessScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { fileuri: rawFileUri, filename: rawFilename } = useLocalSearchParams<{
    fileuri: string;
    filename: string;
  }>();
  const fileuri = decodeURIComponent(rawFileUri || "");
  const filename = decodeURIComponent(rawFilename || "");

  const [originalFile, setOriginalFile] = useState<fs.File | null>(null);
  const [isFileTypeVideo, setIsFileTypeVideo] = useState(false);

  const [isLoading, setIsLoading] = useState(true);
  const [denoising, setDenoising] = useState(false);
  const [progress, setProgress] = useState(0);
  const [progressText, setProgressText] = useState("");
  const [denoisedFile, setDenoisedFile] = useState<fs.File | null>(null);
  const [listenOriginal, setListenOriginal] = useState(false);
  const [eta, setEta] = useState<string | null>(null);
  const [processingTime, setProcessingTime] = useState(0);
  const [noiseGate, setNoiseGate] = useState(false);
  const [noiseFloorDb, setNoiseFloorDb] = useState(-45);
  const [equalizer, setEqualizer] = useState<number[]>([...FLAT_EQ]);
  const [strength, setStrength] = useState(DEFAULT_STRENGTH);
  const [silenceTrim, setSilenceTrim] =
    useState<SilenceTrimSettings>(DEFAULT_SILENCE_TRIM);
  const [normalize, setNormalize] = useState<{
    toggle: boolean;
    targetRMS: number;
    maxPeakDb: number;
  }>({
    toggle: false,
    targetRMS: -14.0,
    maxPeakDb: -1.0,
  });

  const [error, setError] = useState<Error | null>(null);
  const [isErrorModalVisible, setIsErrorModalVisible] = useState(false);
  const [isDonationReminderVisible, setIsDonationReminderVisible] =
    useState(false);
  const [isDonationModalVisible, setIsDonationModalVisible] = useState(false);
  // Model chosen in Settings; both screens read the same persisted value.
  const [autoMode, setAutoMode] = useState(true);
  const [actualModel, setActualModel] = useState<ModelId | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<ModelId>(DEFAULT_MODEL_ID);
  const { colorScheme } = useTheme();
  const styles = useStyles(makeStyles);

  const timeHandler = (totalSeconds: number) => {
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = Math.floor(totalSeconds % 60);

    if (h > 0) return `${h}h:${m}m:${s}s`;
    if (m > 0) return `${m}m:${s}s`;
    return `${s}s`;
  };

  useEffect(() => {
    let cancelled = false;
    getSettings()
      .then((settings) => {
        if (cancelled) return;
        const stored = settings.selectedModel as ModelId;
        setSelectedModelId(stored in MODELS ? stored : DEFAULT_MODEL_ID);
      })
      .catch(() => {
        // Fall back to the bundled default; processing must never be blocked
        // by a settings read failure.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!fileuri) {
      router.navigate("/");
      return;
    }

    const processFile = () => {
      try {
        setIsLoading(true);
        const inputFile = new fs.File(fileuri);
        setOriginalFile(inputFile);
        setIsFileTypeVideo(isVideoFile(filename, inputFile.type));
      } catch (error) {
        console.error("Error preparing file:", error);
        setError(error instanceof Error ? error : new Error(String(error)));
        setIsErrorModalVisible(true);
      } finally {
        setIsLoading(false);
      }
    };

    processFile();
  }, [fileuri, filename, router]);

  const handleDenoise = async () => {
    if (!originalFile || denoising) return;
    setDenoising(true);
    setDenoisedFile(null);
    setActualModel(null);
    setListenOriginal(false);
    try {
      const result = await processRecording(originalFile, filename, { selectedModelId: autoMode ? "auto" : selectedModelId, strength, silenceTrim, normalize, equalizer, classicalNoiseRms: noiseGate ? Math.pow(10, noiseFloorDb / 20) : undefined }, { onProgress: setProgress, onStage: setProgressText, onEta: setEta, onModelSelected: setActualModel });
      setDenoisedFile(result.file);
      setProcessingTime(result.seconds);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      setIsErrorModalVisible(true);
    } finally {
      setDenoising(false);
      setProgressText("");
      setEta(null);
    }
  };

  useEffect(() => {
    if (!denoisedFile) return;
    (async () => {
      await incrementDenoiseCount();
      const shouldShow = await shouldShowDonationReminder();
      if (shouldShow) {
        await markDonationPromptShown();
        setIsDonationReminderVisible(true);
      }
    })();
  }, [denoisedFile]);

  if (isLoading) {
    return (
      <SafeAreaView style={[theme.Styles.container, theme.Styles.centered]}>
        <Host matchContents colorScheme={colorScheme}>
          <LoadingIndicator color={theme.COLORS.primary} />
        </Host>
        <Text style={styles.loadingText}>Loading media...</Text>
      </SafeAreaView>
    );
  }

  return (
    // <SafeAreaView>
    <SafeAreaView style={theme.Styles.container}>
      <View style={styles.headerContainer}>
        <TouchableOpacity
          style={styles.backButton}
          onPress={() => router.navigate("/(tabs)")}
          disabled={denoising}
        >
          <Feather name="arrow-left" size={24} color={theme.COLORS.text} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>
          Denoise {isFileTypeVideo ? "Video" : "Audio"}
        </Text>
      </View>

      <ScrollView
        style={styles.content}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: 150 }}
      >
        <View style={styles.sectionCard}>
          <View style={styles.sectionHeader}>
            <Feather name="headphones" size={16} color={theme.COLORS.subtext} />
            <Text style={styles.sectionTitle}>Compare recordings</Text>
          </View>
          <View style={{flexDirection: "row", gap: 8, marginBottom: 12}}>
            {([true, false] as const).map(original => {
              const selected = original ? !denoisedFile || listenOriginal : !!denoisedFile && !listenOriginal;
              return <TouchableOpacity key={String(original)} accessibilityRole="button"
                accessibilityState={{selected, disabled: !original && !denoisedFile}}
                disabled={!original && !denoisedFile}
                onPress={() => setListenOriginal(original)}
                style={{flex: 1, padding: 12, alignItems: "center", borderRadius: 12, borderWidth: 1,
                  borderColor: selected ? theme.COLORS.primary : theme.COLORS.border,
                  backgroundColor: selected ? theme.COLORS.primaryContainer : theme.COLORS.surfaceContainer,
                  opacity: !original && !denoisedFile ? 0.5 : 1}}>
                <Text style={{color: selected ? theme.COLORS.onPrimaryContainer : theme.COLORS.text, fontWeight: "700"}}>{original ? "Original" : "Cleaned"}</Text>
              </TouchableOpacity>;
            })}
          </View>
          <View style={styles.playerWrapper}>
            {(() => {
              const file = denoisedFile && !listenOriginal ? denoisedFile : originalFile;
              if (!file) return null;
              return isFileTypeVideo
                ? <VideoPlayer key={file.uri} uri={file.uri} name={file.name} />
                : <AudioPlayer key={file.uri} uri={file.uri} name={file.name} />;
            })()}
          </View>
        </View>

        <TouchableOpacity style={styles.sectionCard} disabled={denoising} accessibilityRole="switch" accessibilityState={{checked: autoMode}} onPress={() => setAutoMode(value => !value)}>
          <Text style={{color: theme.COLORS.text, fontWeight: "700"}}>AI Auto · {autoMode ? "On" : "Off"}</Text>
          <Text style={{color: theme.COLORS.subtext}}>Automatically choose an installed engine based on source sample rate.</Text>
          {actualModel && <Text style={{color: theme.COLORS.primary}}>Engine used: {MODELS[actualModel].name}</Text>}
        </TouchableOpacity>
        {!autoMode && (        <ModelSelector
          value={selectedModelId}
          onChange={setSelectedModelId}
          disabled={denoising}
        />
)}

        <View style={styles.sectionCard}>
          <TouchableOpacity disabled={denoising} onPress={() => setNoiseGate(value => !value)} accessibilityRole="switch" accessibilityState={{checked: noiseGate}}>
            <Text style={{color: theme.COLORS.text, fontWeight: "700"}}>Classical noise gate · {noiseGate ? "On" : "Off"}</Text>
          </TouchableOpacity>
          {noiseGate && <CustomSlider label="Noise floor (dBFS RMS)" value={noiseFloorDb} min={-70} max={-20} decimalPlaces={0} onValueChange={value => {if (!denoising) setNoiseFloorDb(value);}}/>}
          <Text style={{color: theme.COLORS.subtext}}>Suppresses quiet residual noise after AI processing. Not a voice restoration or spectral subtraction model.</Text>
        </View>

        <AdvanceSettings
          strength={strength}
          onStrengthChange={setStrength}
          normalize={normalize}
          onNormalizeChange={setNormalize}
          silenceTrim={silenceTrim}
          onSilenceTrimChange={setSilenceTrim}
          showSilenceTrim={!isFileTypeVideo}
        />

        <View style={styles.sectionCard}>
          <Text style={styles.sectionTitle}>Five-band equalizer · dB</Text>
          {EQ_FREQUENCIES.map((frequency, i) => <CustomSlider key={frequency} label={`${frequency} Hz`} value={equalizer[i]} min={-12} max={12} decimalPlaces={0} onValueChange={value => { if (!denoising) setEqualizer(previous => previous.map((gain, index) => index === i ? value : gain)); }}/>) }
          <TouchableOpacity disabled={denoising} onPress={() => setEqualizer([...FLAT_EQ])}><Text style={{color: theme.COLORS.primary, padding: 12}}>Reset EQ</Text></TouchableOpacity>
          <Text style={{color: theme.COLORS.subtext}}>Bands above the selected model’s usable bandwidth are skipped.</Text>
        </View>

        {denoising && (
          <View style={[theme.Styles.card, styles.progressCard]}>
            <View style={styles.progressHeader}>
              <Text style={styles.progressLabel}>{progressText}</Text>
              {eta && <Text style={styles.etaText}>{eta}</Text>}
            </View>
            <View style={styles.progressBarWrapper}>
              <View style={styles.progressBarBg}>
                <View
                  style={[
                    styles.progressBarFill,
                    { width: `${progress}%` },
                  ]}
                />
              </View>
              <Text style={styles.progressPercent}>{progress}%</Text>
            </View>
          </View>
        )}

        {denoisedFile && (
          <View style={styles.resultCard}>
            <View style={styles.resultHeader}>
              <View style={styles.resultBadge}>
                <Feather name="check" size={12} color={theme.COLORS.background} />
                <Text style={styles.resultBadgeText}>Cleaned</Text>
              </View>
              <View style={styles.timeStats}>
                <Feather name="clock" size={14} color={theme.COLORS.subtext} />
                <Text style={styles.timeText}>
                  {timeHandler(processingTime)}
                </Text>
              </View>
            </View>

            <View style={styles.resultActions}>
              <SaveButton
                file={denoisedFile}
                label="Save cleaned"
                saveCategory={{
                  kind: "Denoised",
                  media: isFileTypeVideo ? "Video" : "Audio",
                }}
                style={styles.saveBtn}
                onError={(err) => {
                  setError(err);
                  setIsErrorModalVisible(true);
                }}
              />
              <ShareBtn uri={denoisedFile?.uri || ""} />
            </View>
          </View>
        )}
      </ScrollView>

      <View style={[styles.footer, { bottom: insets.bottom }]}>
        {!denoisedFile ? (
          <TouchableOpacity
            style={[
              theme.Styles.button,
              styles.mainActionBtn,
              denoising && styles.processingActionBtn,
            ]}
            onPress={handleDenoise}
            disabled={denoising}
            accessibilityRole="button"
            accessibilityLabel={
              denoising ? `Processing, ${progress}% complete` : "Start Deep Denoising"
            }
            accessibilityState={{ disabled: denoising, busy: denoising }}
          >
            {denoising && (
              <View
                pointerEvents="none"
                style={[styles.processingFill, { width: `${progress}%` }]}
              />
            )}
            <View style={styles.mainActionContent}>
            {denoising ? (
              <Host
                matchContents
                style={styles.processingIndicator}
                colorScheme={colorScheme}
              >
                <LoadingIndicator
                  color={theme.COLORS.background}
                />
              </Host>
            ) : (
              <Feather
                name="zap"
                size={20}
                color={theme.COLORS.background}
                style={{ marginRight: 10 }}
              />
            )}
            <Text style={theme.Styles.buttonText}>
              {denoising ? `${progressText || "Processing..."}  ${progress}%` : "Start Deep Denoising"}
            </Text>
            </View>
          </TouchableOpacity>
        ) : (
          <View style={styles.postProcessActions}>
            <TouchableOpacity
              style={styles.resetBtn}
              onPress={() => {
                setDenoisedFile(null);
                handleDenoise();
              }}
            >
              <Feather
                name="refresh-cw"
                size={20}
                color={theme.COLORS.primary}
                style={{ marginRight: 10 }}
              />
              <Text
                style={[
                  theme.Styles.buttonText,
                  { color: theme.COLORS.primary },
                ]}
              >
                Try Again
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[theme.Styles.button, styles.mainActionBtn, { flex: 1.2 }]}
              onPress={() => router.replace("/")}
            >
              <Feather
                name="plus"
                size={20}
                color={theme.COLORS.background}
                style={{ marginRight: 10 }}
              />
              <Text style={theme.Styles.buttonText}>New File</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>
      <DonationReminderModal
        visible={isDonationReminderVisible}
        onClose={() => setIsDonationReminderVisible(false)}
        onOpenDonation={() => setIsDonationModalVisible(true)}
      />
      <DonationModal
        visible={isDonationModalVisible}
        onClose={() => setIsDonationModalVisible(false)}
      />
      <ErrorModal
        visible={isErrorModalVisible}
        error={error}
        onClose={() => setIsErrorModalVisible(false)}
      />
    </SafeAreaView>
  );
}

const makeStyles = () => StyleSheet.create({
  headerContainer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 10,
    marginBottom: 10,
  },
  backButton: {
    position: "absolute",
    left: 0,
    padding: 8,
  },
  headerTitle: {
    color: theme.COLORS.text,
    fontSize: theme.FONT_SIZE.heading,
    fontWeight: "800",
  },
  content: {
    flex: 1,
  },
  sectionCard: {
    backgroundColor: theme.COLORS.surface,
    borderRadius: 24,
    padding: 20,
    marginBottom: 20,
    borderWidth: 1,
    borderColor: theme.COLORS.border,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 16,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "800",
    color: theme.COLORS.subtext,
    textTransform: "uppercase",
    letterSpacing: 1,
  },
  loadingText: {
    marginTop: 16,
    fontSize: theme.FONT_SIZE.body,
    color: theme.COLORS.subtext,
    fontWeight: "600",
  },
  playerWrapper: {
    padding: 0,
  },
  progressCard: {
    marginTop: 20,
    padding: 20,
    borderColor: `${theme.COLORS.primary}4D`,
    backgroundColor: theme.COLORS.surface,
  },
  progressHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 12,
  },
  progressLabel: {
    color: theme.COLORS.text,
    fontSize: theme.FONT_SIZE.body,
    fontWeight: "700",
  },
  progressBarWrapper: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  progressBarBg: {
    flex: 1,
    height: 10,
    backgroundColor: theme.COLORS.border,
    borderRadius: 5,
    overflow: "hidden",
  },
  progressBarFill: {
    height: "100%",
    backgroundColor: theme.COLORS.primary,
  },
  progressPercent: {
    color: theme.COLORS.primary,
    fontSize: 14,
    fontWeight: "800",
    width: 45,
    textAlign: "right",
  },
  etaText: {
    color: theme.COLORS.primary,
    fontSize: 12,
    fontWeight: "600",
  },
  resultCard: {
    backgroundColor: theme.COLORS.surface,
    borderRadius: 24,
    padding: 20,
    marginTop: 20,
    borderWidth: 1,
    borderColor: theme.COLORS.success,
    shadowColor: theme.COLORS.success,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.1,
    shadowRadius: 10,
    elevation: 4,
  },
  resultHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 20,
  },
  resultBadge: {
    flexDirection: "row",
    backgroundColor: theme.COLORS.success,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 20,
    alignItems: "center",
    gap: 6,
  },
  resultBadgeText: {
    color: theme.COLORS.background,
    fontSize: 12,
    fontWeight: "800",
    textTransform: "uppercase",
  },
  resultActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 24,
    gap: 12,
  },
  saveBtn: {
    backgroundColor: theme.COLORS.primary,
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderRadius: 16,
    flex: 1,
  },
  timeStats: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  timeText: {
    color: theme.COLORS.subtext,
    fontSize: 12,
    fontWeight: "600",
  },
  footer: {
    position: "absolute",
    // bottom: insets.bottom,
    left: 0,
    right: 0,
    padding: theme.SPACING.medium,
    paddingBottom: theme.SPACING.xlarge,
    backgroundColor: theme.COLORS.background,
    borderTopWidth: 1,
    borderTopColor: theme.COLORS.outlineVariant,
  },
  mainActionBtn: {
    borderRadius: 20,
    height: 60,
    overflow: "hidden",
    position: "relative",
  },
  processingActionBtn: {
    backgroundColor: theme.COLORS.border,
  },
  processingFill: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    backgroundColor: theme.COLORS.primary,
  },
  mainActionContent: {
    zIndex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
  },
  processingIndicator: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 10,
  },
  postProcessActions: {
    flexDirection: "row",
    gap: 10,
  },
  resetBtn: {
    flex: 1,
    backgroundColor: "transparent",
    borderWidth: 2,
    borderColor: theme.COLORS.primary,
    borderRadius: 20,
    height: 60,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
  },
});
