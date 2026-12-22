import { CameraView, useCameraPermissions } from "expo-camera";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useRef, useState } from "react";
import { ActivityIndicator, Linking, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { readLabel } from "./protocol";

export function LabelScanner({ onClose, onRead }: {
  onClose: () => void;
  onRead: (id: string) => void;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const [badLabel, setBadLabel] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [torch, setTorch] = useState(false);
  const consumed = useRef(false);
  const lastInvalid = useRef(0);

  async function enable() {
    try {
      if (permission?.canAskAgain) await requestPermission();
      else await Linking.openSettings();
    } catch {
      setFailed(true);
    }
  }

  return (
    <Modal animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={styles.page}>
        <View style={styles.header}>
          <Text style={styles.title}>Scan parcel label</Text>
          <Pressable onPress={onClose} accessibilityRole="button" hitSlop={12}>
            <Text style={styles.cancel}>Cancel</Text>
          </Pressable>
        </View>
        {permission?.granted && !failed ? (
          <View style={styles.center}>
            <View style={styles.frame}>
              <CameraView
                style={StyleSheet.absoluteFill}
                facing="back"
                enableTorch={torch}
                barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                onCameraReady={() => setReady(true)}
                onMountError={() => setFailed(true)}
                onBarcodeScanned={({ data }) => {
                  if (consumed.current) return;
                  const id = readLabel(data);
                  if (!id) {
                    if (Date.now() - lastInvalid.current > 1500) {
                      lastInvalid.current = Date.now();
                      setBadLabel(true);
                    }
                    return;
                  }
                  consumed.current = true;
                  onRead(id);
                }}
              />
              {!ready && <ActivityIndicator style={StyleSheet.absoluteFill} size="large" color="#4ee0be" accessibilityLabel="Starting camera" />}
            </View>
            <Text accessibilityLiveRegion="polite" style={styles.text}>
              {badLabel ? "Unrecognised QR. Try the BLA label on the parcel." : "Fit one BLA QR code inside the frame."}
            </Text>
            <Pressable accessibilityRole="button" style={styles.action} onPress={() => setTorch(!torch)}>
              <Ionicons name="flashlight-outline" size={21} color="white" />
              <Text style={styles.actionText}>{torch ? "Torch off" : "Torch on"}</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.center}>
            <Ionicons name="qr-code-outline" color="#4ee0be" size={64} />
            <Text style={styles.text}>
              {failed ? "Camera unavailable. Cancel to enter the parcel manually." :
                "Allow camera access to scan. Review before confirming."}
            </Text>
            {permission && !failed && (
              <Pressable accessibilityRole="button" style={styles.action} onPress={enable}>
                <Text style={styles.actionText}>{permission.canAskAgain ? "Allow camera" : "Open settings"}</Text>
              </Pressable>
            )}
          </View>
        )}
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#191b20" },
  header: { padding: 22, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  title: { fontSize: 21, fontWeight: "700", color: "#fff" },
  cancel: { fontSize: 16, color: "#8debd5", fontWeight: "600" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 26, gap: 24 },
  frame: { width: "100%", maxWidth: 390, aspectRatio: 1, overflow: "hidden", borderRadius: 25, borderWidth: 3, borderColor: "#4ee0be" },
  text: { fontSize: 16, lineHeight: 24, color: "#e2e8f0", textAlign: "center", maxWidth: 310 },
  action: { flexDirection: "row", gap: 8, alignItems: "center", backgroundColor: "#117c67", paddingHorizontal: 22, minHeight: 48, borderRadius: 16 },
  actionText: { color: "white", fontSize: 16, fontWeight: "600" },
});
