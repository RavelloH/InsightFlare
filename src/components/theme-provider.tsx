import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";

import {
  type DisplayPreferences,
  normalizeDisplayPreferences,
} from "@/lib/display-preferences";

export type Theme = "light" | "dark" | "system";

interface ThemeContextValue extends DisplayPreferences {
  resolvedContrast: "standard" | "high";
  setDisplayPreferences: (value: DisplayPreferences) => void;
  theme: Theme;
  resolvedTheme: "light" | "dark";
  setTheme: (theme: Theme) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const STORAGE_KEY = "insightflare-theme";
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

function storedTheme(): Theme {
  if (typeof window === "undefined") return "system";
  // ?theme=light|dark 临时覆盖主题（用于官网嵌入与截图），不写入本地存储。
  const override = new URLSearchParams(window.location.search).get("theme");
  if (override === "light" || override === "dark") return override;
  const value = window.localStorage.getItem(STORAGE_KEY);
  return value === "light" || value === "dark" || value === "system"
    ? value
    : "system";
}

interface ThemeProviderProps {
  children: ReactNode;
}

export function ThemeProvider({ children }: ThemeProviderProps) {
  const [theme, setThemeState] = useState<Theme>("system");
  const [system, setSystem] = useState<"light" | "dark">("light");
  const [hydrated, setHydrated] = useState(false);
  const [displayPreferences, setDisplayPreferencesState] = useState(() =>
    normalizeDisplayPreferences(),
  );
  const [systemContrast, setSystemContrast] = useState(false);
  const resolvedContrast =
    displayPreferences.contrastPreference === "system"
      ? systemContrast
        ? "high"
        : "standard"
      : displayPreferences.contrastPreference;
  const setDisplayPreferences = useCallback((next: DisplayPreferences) => {
    setDisplayPreferencesState((current) =>
      current.contrastPreference === next.contrastPreference &&
      current.colorVisionPreference === next.colorVisionPreference
        ? current
        : next,
    );
  }, []);
  const resolvedTheme = theme === "system" ? system : theme;

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystem(media.matches ? "dark" : "light");
    const contrast = window.matchMedia("(prefers-contrast: more)");
    const updateContrast = () => setSystemContrast(contrast.matches);
    setThemeState(storedTheme());
    update();
    updateContrast();
    contrast.addEventListener("change", updateContrast);
    media.addEventListener("change", update);
    setHydrated(true);
    return () => {
      media.removeEventListener("change", update);
      contrast.removeEventListener("change", updateContrast);
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!hydrated) return;
    document.documentElement.classList.toggle("dark", resolvedTheme === "dark");
    document.documentElement.style.colorScheme = resolvedTheme;
  }, [hydrated, resolvedTheme]);

  useIsomorphicLayoutEffect(() => {
    document.documentElement.dataset.contrast =
      displayPreferences.contrastPreference;
    document.documentElement.dataset.colorVision =
      displayPreferences.colorVisionPreference;
  }, [displayPreferences]);

  const setTheme = useCallback((nextTheme: Theme) => {
    window.localStorage.setItem(STORAGE_KEY, nextTheme);
    setThemeState(nextTheme);
  }, []);

  const value = useMemo(
    () => ({
      theme,
      resolvedTheme,
      setTheme,
      ...displayPreferences,
      resolvedContrast,
      setDisplayPreferences,
    }),
    [
      resolvedTheme,
      setTheme,
      theme,
      displayPreferences,
      resolvedContrast,
      setDisplayPreferences,
    ],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be used within ThemeProvider");
  return value;
}

/** Authenticated shell supplies the server-owned preferences; clear them on logout. */
export function useAccountDisplayPreferences(
  userId: string,
  contrastPreference: unknown,
  colorVisionPreference: unknown,
) {
  const { setDisplayPreferences } = useTheme();
  useIsomorphicLayoutEffect(() => {
    setDisplayPreferences(
      normalizeDisplayPreferences({
        contrastPreference,
        colorVisionPreference,
      }),
    );
  }, [
    userId,
    contrastPreference,
    colorVisionPreference,
    setDisplayPreferences,
  ]);
  useIsomorphicLayoutEffect(
    () => () => setDisplayPreferences(normalizeDisplayPreferences()),
    [setDisplayPreferences],
  );
}
