import icon from "./icon.png";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, Alert, AppState, BackHandler, Image, Linking,
  PermissionsAndroid, Platform, Pressable, StatusBar, StyleSheet, Text, View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { enableAppSwitcherProtectionAsync, usePreventScreenCapture } from "expo-screen-capture";
import { FirstLaunch } from "./src/FirstLaunch";
import { Navigation } from "./src/Navigation";
import { LabelScanner } from "./src/LabelScanner";
import {
  canScan, dispatchScript, externalAction, internalUrl, origin, parseMessage,
  type ScanRequest, type Workspace,
} from "./src/protocol";

const entry = { uri: origin + "/go" };

function externalLink(url: string) {
  const action = externalAction(url);
  if (!action) return;
  Alert.alert(action === "Call" ? "Call " + url.slice(4) + "?" : "Open " + action + "?", undefined, [
    { text: "Cancel", style: "cancel" },
    {
      text: "Continue",
      onPress: () => {
        Linking.openURL(url).catch(() => Alert.alert("Unable to open " + action));
      },
    },
  ]);
}

function MobileApp() {
  usePreventScreenCapture();
  const browser = useRef<WebView<unknown>>(null);
  const navigating = useRef(true);
  const opening = useRef(true);
  const [attempt, setAttempt] = useState(0);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [scan, setScan] = useState<ScanRequest | null>(null);
  const [generation, setGeneration] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(true);

  const clearWorkspace = useCallback(() => {
    setWorkspace(null);
    setScan(null);
  }, []);

  const reconnect = useCallback(() => {
    clearWorkspace();
    opening.current = true;
    navigating.current = true;
    setFailed(false);
    setLoading(true);
    setGeneration((value) => value + 1);
  }, [clearWorkspace]);

  const connectionLost = useCallback(() => {
    clearWorkspace();
    setFailed(true);
  }, [clearWorkspace]);

  useEffect(() => {
    if (Platform.OS === "ios") {
      void enableAppSwitcherProtectionAsync().catch(() => {
        // AppState also covers the view while inactive.
      });
    }
    let hiddenAt = 0;
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "background") hiddenAt = Date.now();
      if (state === "active" && hiddenAt) {
        // Re-enter through the server's access gates after a long absence.
        if (Date.now() - hiddenAt > 5 * 60_000) reconnect();
        hiddenAt = 0;
      }
      setActive(state === "active");
    });
    return () => listener.remove();
  }, [reconnect]);

  // Only retry a failed initial GET, never replay a form or resume a field
  // workflow. Pause in the background and stop after three attempts.
  useEffect(() => {
    if (!failed || !active || !opening.current || attempt >= 3) return;
    const timer = setTimeout(() => {
      setAttempt(n => n + 1);
      reconnect();
    }, 3000 * 2 ** attempt);
    return () => clearTimeout(timer);
  }, [failed, active, attempt, reconnect]);

  // Bound the cold-start spinner even when the network silently stalls.
  useEffect(() => {
    if (!loading || failed) return;
    const timeout = setTimeout(() => {
      browser.current?.stopLoading();
      connectionLost();
    }, 30_000);
    return () => clearTimeout(timeout);
  }, [loading, failed, generation, connectionLost]);

  function navigate(href: string) {
    if (workspace) browser.current?.injectJavaScript(dispatchScript(workspace.pathname, "navigate", href));
  }

  useEffect(() => {
    // Never restore a login form or the previous user's cached page from history.
    const listener = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!workspace || workspace.pathname === workspace.home) return false;
      browser.current?.injectJavaScript(dispatchScript(workspace.pathname, "navigate", workspace.home));
      return true;
    });
    return () => listener.remove();
  }, [workspace]);

  const locationEnabled = !!workspace && (
    ["/rider", "/transport-driver"].includes(workspace.home) ||
    /^\/(?:admin|super-admin|vendor|warehouse|staff)\/bookings\/(?:new|[a-f0-9-]{36})\/?$/.test(workspace.pathname)
  );

  async function prepareLocation(pathname: string, requestId: string) {
    const { ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION } = PermissionsAndroid.PERMISSIONS;
    let granted = false;
    try {
      const result = await PermissionsAndroid.requestMultiple([ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION]);
      granted = result[ACCESS_FINE_LOCATION] === PermissionsAndroid.RESULTS.GRANTED ||
        (pathname.includes("/bookings/") && result[ACCESS_COARSE_LOCATION] === PermissionsAndroid.RESULTS.GRANTED);
    } finally {
      browser.current?.injectJavaScript(dispatchScript(pathname, "location", { requestId, granted }));
    }
  }

  function message(event: WebViewMessageEvent) {
    const { url, data } = event.nativeEvent;
    const value = parseMessage(url, data);
    if (!value) return;
    if (value.type === "leave") clearWorkspace();
    if (value.type === "workspace") {
      opening.current = false;
      setAttempt(0);
      setWorkspace(value);
      setScan(null);
    }
    if (value.type === "location" && Platform.OS === "android" &&
        workspace?.pathname === value.pathname && locationEnabled) {
      void prepareLocation(value.pathname, value.requestId).catch(() => Alert.alert("Location unavailable"));
    }
    if (value.type === "scan" && workspace && canScan(workspace, value)) setScan(value);
  }

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="dark-content" />
      {!failed && (
        <WebView<unknown>
          ref={browser}
          key={generation}
          source={entry}
          applicationNameForUserAgent="BLAMobile/1"
          // WebView automatically opens non-whitelisted schemes in other apps.
          // Intercept all of them here and permit only specific destinations.
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={({ url }) => {
            if (internalUrl(url)) return true;
            externalLink(url);
            return false;
          }}
          onOpenWindow={({ nativeEvent: { targetUrl } }) => {
            if (internalUrl(targetUrl)) {
              browser.current?.injectJavaScript(`location.assign(${JSON.stringify(targetUrl)}); true;`);
            } else externalLink(targetUrl);
          }}
          onMessage={message}
          javaScriptCanOpenWindowsAutomatically={false}
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          webviewDebuggingEnabled={false}
          allowsBackForwardNavigationGestures={false}
          allowsLinkPreview={false}
          geolocationEnabled={locationEnabled}
          mediaCapturePermissionGrantType="prompt"
          onLoadStart={({ nativeEvent }) => {
            if (nativeEvent.url !== entry.uri) opening.current = false;
            navigating.current = true;
            if (!internalUrl(nativeEvent.url)) {
              browser.current?.stopLoading();
              connectionLost();
            }
          }}
          onLoadEnd={() => {
            navigating.current = false;
            setLoading(false);
          }}
          onError={connectionLost}
          onHttpError={({ nativeEvent }) => {
            // A failed background request must not unmount a filled booking form.
            if (navigating.current && nativeEvent.statusCode >= 500 &&
                internalUrl(nativeEvent.url) && !nativeEvent.url.includes("/_next/")) connectionLost();
          }}
          onContentProcessDidTerminate={connectionLost}
          onRenderProcessGone={connectionLost}
        />
      )}
      {workspace && <Navigation workspace={workspace} navigate={navigate} />}
      {scan && active && (
        <LabelScanner onClose={() => setScan(null)} onRead={(trackingId) => {
          browser.current?.injectJavaScript(dispatchScript(scan.pathname, "label", {
            requestId: scan.requestId, trackingId,
          }));
          setScan(null);
        }} />
      )}
      {(failed || loading || !active) && (
        <View style={styles.cover}>
          {(failed || !active) && <>
            <Image alt="" style={styles.logo} source={icon} />
            <Text style={styles.brand}>BLA Logistics</Text>
          </>}
          {active && (failed ? <>
            <Text style={styles.copy}>{opening.current && attempt < 3
                ? "Can’t reach BLA. Retrying automatically…"
                : "Connection lost. Check your last update before retrying."}</Text>
            <Pressable style={styles.button} accessibilityRole="button" onPress={() => { setAttempt(0); reconnect(); }}>
              <Text style={styles.buttonText}>Reconnect</Text>
            </Pressable>
          </> : <>
            <ActivityIndicator color="#148571" size="large" />
            <Text accessibilityLiveRegion="polite" style={styles.copy}>{generation ? "Reconnecting…" : "Opening BLA…"}</Text>
          </>)}
        </View>
      )}
    </SafeAreaView>
  );
}

export default function App() {
  return <SafeAreaProvider><MobileApp /><FirstLaunch /></SafeAreaProvider>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "white" },
  cover: { ...StyleSheet.absoluteFill, backgroundColor: "#f8f8f8", alignItems: "center", justifyContent: "center", gap: 18, padding: 32 },
  logo: { width: 74, height: 74, borderRadius: 20 },
  brand: { color: "#282c34", fontWeight: "700", fontSize: 24 },
  copy: { textAlign: "center", maxWidth: 315, color: "#475569", fontSize: 16, lineHeight: 23 },
  button: { paddingVertical: 14, paddingHorizontal: 25, backgroundColor: "#292f3b", borderRadius: 14 },
  buttonText: { fontWeight: "600", color: "white", fontSize: 16 },
});
