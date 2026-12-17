import { useState } from "react";
import Ionicons from "@expo/vector-icons/Ionicons";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MenuLink, Workspace } from "./protocol";

const primary: Record<string, string[]> = {
  "/rider": ["tasks", "cod"],
  "/transport-driver": ["tasks", "reports"],
  "/staff": ["inventory", "transfers"],
  "/warehouse": ["operations", "deliveries"],
  "/vendor": ["bookings", "billing"],
  "/customer": ["tickets", "billing"],
  "/finance": ["invoices", "remittances"],
  "/support": ["tickets", "incidents"],
};

const tabs: Record<string, [string, React.ComponentProps<typeof Ionicons>["name"]]> = {
  home: ["Home", "home-outline"],
  tasks: ["Tasks", "checkbox-outline"],
  cod: ["COD", "wallet-outline"],
  reports: ["Reports", "stats-chart-outline"],
  inventory: ["Inventory", "cube-outline"],
  operations: ["Receive", "scan-outline"],
  transfers: ["Transfers", "swap-horizontal-outline"],
  deliveries: ["Deliveries", "bicycle-outline"],
  bookings: ["Bookings", "cube-outline"],
  billing: ["Billing", "receipt-outline"],
  invoices: ["Invoices", "document-text-outline"],
  remittances: ["COD", "cash-outline"],
  tickets: ["Tickets", "chatbubbles-outline"],
  incidents: ["Incidents", "alert-circle-outline"],
  "live-operations": ["Live map", "map-outline"],
  more: ["More", "grid-outline"],
};

export function Navigation({ workspace, navigate }: {
  workspace: Workspace;
  navigate: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const insets = useSafeAreaInsets();
  const { home, links, workspaces, pathname } = workspace;
  const accent = ({ "/rider": "#1259e4", "/staff": "#5741c8", "/vendor": "#087d5f", "/transport-driver": "#046070", "/customer": "#1259e4" } as Record<string, string>)[home] ?? "#4938cf";
  const shortcuts = (primary[home] ?? ["bookings", "live-operations"])
    .filter((key) => links.some((item) => item.href === home + "/" + key));

  function open(path: string) {
    setExpanded(false);
    navigate(path);
  }

  function row(item: MenuLink) {
    const active = item.href === pathname;
    return (
      <Pressable key={item.href} accessibilityRole="button" onPress={() => open(item.href)}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
        <Text style={[styles.link, active && styles.active]}>{item.label}</Text>
        <Ionicons name={active ? "checkmark-circle" : "chevron-forward"} size={20}
          color={active ? "#5146d8" : "#94a3b8"} />
      </Pressable>
    );
  }

  return (
    <View style={styles.bar}>
      {["home", ...shortcuts, "more"].map((key) => {
        const [label, icon] = tabs[key];
        const path = key === "home" ? home : home + "/" + key;
        const active = pathname === path || (key !== "home" && pathname.startsWith(path + "/"));
        const color = active ? accent : "#536079";
        return (
          <Pressable key={key} accessibilityRole="tab" accessibilityState={{ selected: active }}
            style={({ pressed }) => [styles.tab, pressed && styles.pressed]}
            onPress={() => key === "more" ? setExpanded(true) : open(path)}>
            <View style={[styles.pill, active && { backgroundColor: accent + "12" }]}>
              <Ionicons name={icon} color={color} size={22} />
            </View>
            <Text numberOfLines={1} style={[styles.caption, { color }]}>{label}</Text>
          </Pressable>
        );
      })}
      <Modal visible={expanded} animationType="slide" transparent onRequestClose={() => setExpanded(false)}>
        <View style={styles.overlay}>
          <Pressable style={StyleSheet.absoluteFill} accessibilityLabel="Close menu" onPress={() => setExpanded(false)} />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + 8 }]}>
            <View style={styles.heading}>
              <Text style={styles.title}>{workspace.title}</Text>
              <Pressable accessibilityLabel="Close menu" onPress={() => setExpanded(false)} hitSlop={12}>
                <Ionicons name="close-circle" size={31} color="#64748b" />
              </Pressable>
            </View>
            <ScrollView>
              {workspaces.length > 1 && <>
                <Text style={styles.section}>Switch workspace</Text>
                {workspaces.filter((item) => item.href !== home).map(row)}
                <Text style={styles.section}>This workspace</Text>
              </>}
              {links.map(row)}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: "row", borderTopWidth: 1, borderColor: "#e2e8f0", backgroundColor: "white" },
  tab: { flex: 1, alignItems: "center", paddingVertical: 8, gap: 3 },
  pill: { paddingHorizontal: 16, paddingVertical: 3, borderRadius: 20 },
  pressed: { backgroundColor: "#eeecff" },
  caption: { fontSize: 12, fontWeight: "600" },
  overlay: { flex: 1, backgroundColor: "#0e163966", justifyContent: "flex-end" },
  sheet: { backgroundColor: "white", maxHeight: "86%", borderTopLeftRadius: 26, borderTopRightRadius: 26, paddingHorizontal: 20 },
  heading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 18 },
  title: { fontWeight: "700", fontSize: 21, color: "#121a35", flexShrink: 1 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 52, borderBottomWidth: 1, borderColor: "#edf0f5" },
  link: { fontSize: 16, color: "#1e293b", flexShrink: 1 },
  section: { fontSize: 13, fontWeight: "600", color: "#64748b", marginTop: 16 },
  active: { color: "#4938cf", fontWeight: "600" },
});
