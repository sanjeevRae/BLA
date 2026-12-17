import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Animated, Easing, StyleSheet, View } from "react-native";

import wingAsset from "../wings.png";
import letterAsset from "../letters.png";

const seen = "bla.intro.seen";

// The workspace loads underneath. Storage or animation failures must never block entry.
export function FirstLaunch() {
  const [visible, setVisible] = useState(false);
  const [letters] = useState(() => new Animated.Value(0));
  const [wings] = useState(() => new Animated.Value(0));
  const [opacity] = useState(() => new Animated.Value(1));

  useEffect(() => {
    let disposed = false;
    let animation: Animated.CompositeAnimation | undefined;
    const timeout = setTimeout(finish, 2200);

    function finish() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timeout);
      setVisible(false);
    }

    async function start() {
      if (await AsyncStorage.getItem(seen) || disposed) return finish();
      const reduce = await AccessibilityInfo.isReduceMotionEnabled();
      if (disposed) return;
      await AsyncStorage.setItem(seen, "1");
      if (disposed || reduce) return finish();
      const enter = (value: Animated.Value) => Animated.timing(value, {
        toValue: 1, duration: 440, easing: Easing.out(Easing.cubic), useNativeDriver: true,
      });
      setVisible(true);
      animation = Animated.sequence([
        Animated.stagger(150, [enter(letters), enter(wings)]),
        Animated.delay(390),
        Animated.timing(opacity, { toValue: 0, duration: 240, useNativeDriver: true }),
      ]);
      animation.start(finish);
    }

    void start().catch(finish);
    return () => {
      disposed = true;
      clearTimeout(timeout);
      animation?.stop();
    };
  }, [letters, wings, opacity]);

  if (!visible) return null;
  return (
    <Animated.View style={[styles.screen, { opacity }]} accessibilityLabel="BLA Logistics" accessibilityViewIsModal>
      <View style={styles.mark}>
        {[letters, wings].map((value, i) => (
          <Animated.Image key={i} accessible={false}
            source={i ? wingAsset : letterAsset}
            style={[styles.layer, { opacity: value, transform: [{
              translateX: value.interpolate({ inputRange: [0, 1], outputRange: [i ? -62 : -18, 0] }),
            }] }]} />
        ))}
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  screen: { ...StyleSheet.absoluteFill, backgroundColor: "#0b203e", justifyContent: "center", alignItems: "center" },
  mark: { width: "52%", maxWidth: 300, aspectRatio: 1007 / 233 },
  layer: { position: "absolute", width: "100%", height: "100%" },
});
