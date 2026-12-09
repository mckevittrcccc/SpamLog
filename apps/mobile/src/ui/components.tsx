import type { ReactNode } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { font, radius, space, useTheme } from "./theme";

export function Screen(props: {
  title: string;
  onBack?: () => void;
  right?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const t = useTheme();
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: t.bg }} edges={["top", "bottom", "left", "right"]}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <View style={[styles.header, { borderBottomColor: t.border }]}>
          {props.onBack ? (
            <Pressable onPress={props.onBack} hitSlop={12} accessibilityRole="button" accessibilityLabel="Back">
              <Text style={{ color: t.text, fontSize: 22, paddingRight: space.md }}>‹</Text>
            </Pressable>
          ) : null}
          <Text style={[styles.headerTitle, { color: t.text }]} numberOfLines={1}>
            {props.title}
          </Text>
          {props.right}
        </View>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: space.lg, gap: space.lg, paddingBottom: space.xxl }}
          keyboardShouldPersistTaps="handled"
        >
          {props.children}
        </ScrollView>
        {props.footer ? (
          <View style={[styles.footer, { borderTopColor: t.border, backgroundColor: t.surface }]}>{props.footer}</View>
        ) : null}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export function Loading() {
  const t = useTheme();
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: t.bg }}>
      <ActivityIndicator color={t.textMuted} />
    </View>
  );
}

type ButtonKind = "primary" | "secondary" | "ghost" | "danger" | "dev";

export function Button(props: {
  label: string;
  onPress: () => void;
  kind?: ButtonKind;
  disabled?: boolean;
  big?: boolean;
  style?: ViewStyle;
}) {
  const t = useTheme();
  const kind = props.kind ?? "secondary";
  const bg =
    kind === "primary" ? t.accent : kind === "dev" ? t.dev : kind === "ghost" ? "transparent" : t.surface;
  const fg = kind === "primary" ? t.accentText : kind === "dev" ? t.devText : kind === "danger" ? t.danger : t.text;
  const border =
    kind === "ghost" || kind === "primary" || kind === "dev" ? "transparent" : kind === "danger" ? t.danger : t.border;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityRole="button"
      style={({ pressed }) => [
        styles.button,
        props.big && styles.buttonBig,
        { backgroundColor: bg, borderColor: border, opacity: props.disabled ? 0.45 : pressed ? 0.8 : 1 },
        props.style,
      ]}
    >
      <Text style={{ color: fg, fontSize: props.big ? 20 : font.body, fontWeight: "600" }}>{props.label}</Text>
    </Pressable>
  );
}

export function Card(props: { children: ReactNode; onPress?: () => void; style?: ViewStyle }) {
  const t = useTheme();
  const base = [styles.card, { backgroundColor: t.surface, borderColor: t.border }, props.style];
  if (!props.onPress) return <View style={base}>{props.children}</View>;
  return (
    <Pressable onPress={props.onPress} style={({ pressed }) => [...base, { opacity: pressed ? 0.75 : 1 }]}>
      {props.children}
    </Pressable>
  );
}

export function Section(props: { title: string; children: ReactNode; aside?: string }) {
  const t = useTheme();
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" }}>
        <Text style={{ color: t.textMuted, fontSize: font.small, fontWeight: "700", letterSpacing: 0.6 }}>
          {props.title.toUpperCase()}
        </Text>
        {props.aside ? <Text style={{ color: t.textMuted, fontSize: font.small }}>{props.aside}</Text> : null}
      </View>
      {props.children}
    </View>
  );
}

export function T(props: {
  children: ReactNode;
  muted?: boolean;
  size?: number;
  bold?: boolean;
  mono?: boolean;
  color?: string;
  accessibilityLabel?: string;
}) {
  const t = useTheme();
  return (
    <Text
      accessibilityLabel={props.accessibilityLabel}
      style={{
        color: props.color ?? (props.muted ? t.textMuted : t.text),
        fontSize: props.size ?? font.body,
        fontWeight: props.bold ? "600" : "400",
        fontFamily: props.mono ? font.mono : undefined,
        lineHeight: (props.size ?? font.body) * 1.4,
      }}
    >
      {props.children}
    </Text>
  );
}

export function Question(props: { title: string; hint?: string }) {
  return (
    <View style={{ gap: space.xs }}>
      <T size={font.title} bold>
        {props.title}
      </T>
      {props.hint ? <T muted>{props.hint}</T> : null}
    </View>
  );
}

export function Choice<V extends string>(props: {
  options: readonly { value: V; label: string }[];
  value: V | null;
  onChange: (v: V) => void;
}) {
  const t = useTheme();
  return (
    <View style={{ gap: space.sm }}>
      {props.options.map((o) => {
        const selected = o.value === props.value;
        return (
          <Pressable
            key={o.value}
            onPress={() => props.onChange(o.value)}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            style={[
              styles.choice,
              { borderColor: selected ? t.accent : t.border, backgroundColor: selected ? t.surfaceAlt : t.surface },
            ]}
          >
            <View style={[styles.radio, { borderColor: selected ? t.accent : t.border }]}>
              {selected ? <View style={[styles.radioDot, { backgroundColor: t.accent }]} /> : null}
            </View>
            <Text style={{ color: t.text, fontSize: font.body, flex: 1 }}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Toggle(props: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  const t = useTheme();
  return (
    <Pressable
      onPress={() => props.onChange(!props.value)}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: props.value }}
      style={[
        styles.choice,
        { borderColor: props.value ? t.accent : t.border, backgroundColor: props.value ? t.surfaceAlt : t.surface },
      ]}
    >
      <View style={[styles.check, { borderColor: props.value ? t.accent : t.border, backgroundColor: props.value ? t.accent : "transparent" }]}>
        {props.value ? <Text style={{ color: t.accentText, fontSize: 13, fontWeight: "700" }}>✓</Text> : null}
      </View>
      <Text style={{ color: t.text, fontSize: font.body, flex: 1 }}>{props.label}</Text>
    </Pressable>
  );
}

export function Field(props: TextInputProps & { label?: string }) {
  const t = useTheme();
  const { label, style, ...rest } = props;
  return (
    <View style={{ gap: space.xs }}>
      {label ? <T muted size={font.small}>{label}</T> : null}
      <TextInput
        placeholderTextColor={t.textMuted}
        {...rest}
        style={[
          styles.input,
          { color: t.text, borderColor: t.border, backgroundColor: t.surface },
          props.multiline && { minHeight: 96, textAlignVertical: "top" },
          style,
        ]}
      />
    </View>
  );
}

export type BadgeTone = "neutral" | "good" | "warn" | "danger" | "info";

export function Badge(props: { label: string; tone?: BadgeTone }) {
  const t = useTheme();
  const color =
    props.tone === "good" ? t.good : props.tone === "warn" ? t.warn : props.tone === "danger" ? t.danger : props.tone === "info" ? t.info : t.textMuted;
  return (
    <View style={[styles.badge, { borderColor: color }]}>
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{props.label}</Text>
    </View>
  );
}

export function Row(props: { children: ReactNode; style?: ViewStyle }) {
  return <View style={[{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }, props.style]}>{props.children}</View>;
}

export function KeyValue(props: { label: string; value: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", gap: space.md }}>
      <View style={{ width: 110 }}>
        <T muted size={font.small}>
          {props.label}
        </T>
      </View>
      <View style={{ flex: 1 }}>{typeof props.value === "string" ? <T>{props.value}</T> : props.value}</View>
    </View>
  );
}

export function Empty(props: { text: string }) {
  return <T muted>{props.text}</T>;
}

const styles = StyleSheet.create({
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: space.sm,
  },
  headerTitle: { fontSize: font.heading, fontWeight: "700", flex: 1 },
  footer: {
    flexDirection: "row",
    gap: space.sm,
    padding: space.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  button: {
    minHeight: 44,
    paddingHorizontal: space.lg,
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonBig: { minHeight: 96, borderRadius: radius.lg },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: space.md, gap: space.xs },
  choice: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    minHeight: 48,
  },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  radioDot: { width: 10, height: 10, borderRadius: 5 },
  check: { width: 20, height: 20, borderRadius: 4, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  input: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    fontSize: font.body,
    minHeight: 44,
  },
  badge: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, alignSelf: "flex-start" },
});
