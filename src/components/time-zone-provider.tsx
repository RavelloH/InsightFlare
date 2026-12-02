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
  type AccountPreferences,
  readAccountPreferences,
} from "@/lib/account-preferences";
import {
  normalizeTimeZone,
  resolveReportingTimeZone,
} from "@/lib/analytics/time-zone";
import {
  browserTimeZone as detectBrowserTimeZone,
  writeReportingTimeZoneCookie,
} from "@/lib/dashboard/time-zone";
interface AccountPreferencesContextValue {
  preferences: AccountPreferences;
  setAccountPreferences: (preferences: AccountPreferences) => void;
  timeZone: string;
  timeZonePreference: string;
  browserTimeZone: string;
  setTimeZonePreference: (timeZone: string) => void;
}
const TimeZoneContext = createContext<AccountPreferencesContextValue | null>(
  null,
);
const useClientLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;
export function AccountPreferencesProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [preferences, setPreferences] = useState<AccountPreferences>(() =>
    readAccountPreferences(null),
  );
  const timeZonePreference = preferences.timeZone;
  const setAccountPreferences = useCallback((next: AccountPreferences) => {
    setPreferences((current) =>
      current.timeZone === next.timeZone &&
      current.preferredLocale === next.preferredLocale &&
      current.contrastPreference === next.contrastPreference &&
      current.colorVisionPreference === next.colorVisionPreference &&
      current.adaptiveIconInversion === next.adaptiveIconInversion
        ? current
        : next,
    );
  }, []);
  // Read the browser zone during the first client render so API consumers do
  // not briefly construct their initial windows with the UTC server fallback.
  const [browserTimeZone, setBrowserTimeZone] = useState(() =>
    typeof window === "undefined" ? "" : detectBrowserTimeZone(),
  );
  const refreshBrowserTimeZone = useCallback(() => {
    setBrowserTimeZone(detectBrowserTimeZone());
  }, []);

  useClientLayoutEffect(() => {
    refreshBrowserTimeZone();
    const refreshOnVisible = () => {
      if (document.visibilityState === "visible") refreshBrowserTimeZone();
    };
    window.addEventListener("focus", refreshBrowserTimeZone);
    document.addEventListener("visibilitychange", refreshOnVisible);
    return () => {
      window.removeEventListener("focus", refreshBrowserTimeZone);
      document.removeEventListener("visibilitychange", refreshOnVisible);
    };
  }, [refreshBrowserTimeZone]);

  const timeZone = resolveReportingTimeZone(
    timeZonePreference,
    browserTimeZone,
  );

  useEffect(() => {
    writeReportingTimeZoneCookie(timeZone);
  }, [timeZone]);

  const setTimeZonePreference = useCallback((next: string) => {
    const normalized = normalizeTimeZone(next);
    setPreferences((current) =>
      current.timeZone === normalized
        ? current
        : { ...current, timeZone: normalized },
    );
  }, []);

  const value = useMemo<AccountPreferencesContextValue>(
    () => ({
      preferences,
      setAccountPreferences,
      timeZone,
      timeZonePreference,
      browserTimeZone,
      setTimeZonePreference,
    }),
    [
      browserTimeZone,
      preferences,
      setAccountPreferences,
      setTimeZonePreference,
      timeZone,
      timeZonePreference,
    ],
  );

  return (
    <TimeZoneContext.Provider value={value}>
      {children}
    </TimeZoneContext.Provider>
  );
}
export function useAccountPreferences(): AccountPreferencesContextValue {
  const context = useContext(TimeZoneContext);
  if (!context) {
    throw new Error(
      "useAccountPreferences must be used within AccountPreferencesProvider",
    );
  }
  return context;
}
// Compatibility for existing reporting consumers; there is only one provider.
export const TimeZoneProvider = AccountPreferencesProvider;
export const useReportingTimeZone = useAccountPreferences;

/** Connects authenticated profile preferences to the global manager. */
export function useAccountPreferencesFromUser(user: {
  id: string;
  preferences?: AccountPreferences;
  timeZone?: string;
  preferredLocale?: string;
}) {
  const { setAccountPreferences } = useAccountPreferences();
  const userId = user.id;
  const {
    timeZone,
    preferredLocale,
    contrastPreference,
    colorVisionPreference,
    adaptiveIconInversion,
  } = readAccountPreferences(user.preferences, user);
  useClientLayoutEffect(() => {
    if (!userId) return;
    setAccountPreferences({
      timeZone,
      preferredLocale,
      contrastPreference,
      colorVisionPreference,
      adaptiveIconInversion,
    });
    return () => setAccountPreferences(readAccountPreferences(null));
  }, [
    setAccountPreferences,
    timeZone,
    preferredLocale,
    contrastPreference,
    colorVisionPreference,
    adaptiveIconInversion,
    userId,
  ]);
}

/** Compatibility for callers that supply only a reporting zone. */
export function useAccountTimeZonePreference(
  timeZone: string | null | undefined,
) {
  const { setTimeZonePreference } = useReportingTimeZone();
  useClientLayoutEffect(() => {
    setTimeZonePreference(timeZone || "");
    return () => setTimeZonePreference("");
  }, [setTimeZonePreference, timeZone]);
}
