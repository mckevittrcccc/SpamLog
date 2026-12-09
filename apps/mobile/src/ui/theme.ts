import { useColorScheme } from "react-native";

export type Theme = {
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  text: string;
  textMuted: string;
  accent: string;
  accentText: string;
  danger: string;
  warn: string;
  good: string;
  info: string;
  /** Developer tools. */
  dev: string;
  devText: string;
};

const light: Theme = {
  bg: "#F4F3EF",
  surface: "#FFFFFF",
  surfaceAlt: "#ECEAE4",
  border: "#D9D6CE",
  text: "#1B1A17",
  textMuted: "#6B6860",
  accent: "#B3261E",
  accentText: "#FFFFFF",
  danger: "#B3261E",
  warn: "#9A5B00",
  good: "#2E6B3A",
  info: "#2F5A8A",
  dev: "#7FFF00",
  devText: "#1B1A17",
};

const dark: Theme = {
  bg: "#141412",
  surface: "#1E1D1B",
  surfaceAlt: "#2A2926",
  border: "#3A3935",
  text: "#EDEBE6",
  textMuted: "#A3A097",
  accent: "#E5544B",
  accentText: "#FFFFFF",
  danger: "#F07A72",
  warn: "#E0A44A",
  good: "#7DBB89",
  info: "#8AB4E0",
  dev: "#7FFF00",
  devText: "#1B1A17",
};

export function useTheme(): Theme {
  return useColorScheme() === "dark" ? dark : light;
}

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const radius = { sm: 6, md: 10, lg: 14 } as const;
export const font = {
  title: 22,
  heading: 17,
  body: 15,
  small: 13,
  mono: "monospace",
} as const;
