export const pwaNames = [
  "#pwa_install_prompt",
  "#pwa_install",
  "#pwa_launch",
] as const;
export const isPwaEvent = (name: unknown) => pwaNames.some((n) => n === name);
export const pwaDefinitions = pwaNames.map((name, i) => ({
  name,
  id: -116 - i,
  browserProducers: ["pwa"] as const,
  kind: "observation" as const,
  allowedSources: ["browser"] as const,
  schemaVersion: 1 as const,
  fields: {
    outcome: "fact",
    source: "fact",
    displayMode: "fact",
    detection: "fact",
  } as const,
  validate: (p: Record<string, unknown>) => {
    const exact = (n: number) => Object.keys(p).length === n;
    const one = (v: unknown, ...values: string[]) =>
      values.some((x) => v === x);
    switch (name) {
      case "#pwa_install_prompt":
        return (
          exact(2) &&
          one(p.outcome, "shown", "accepted", "dismissed") &&
          one(p.source, "app", "supported_browser")
        );
      case "#pwa_install":
        return exact(1) && one(p.source, "browser_event", "app_confirmed");
      case "#pwa_launch":
        return (
          exact(2) &&
          one(p.displayMode, "standalone", "fullscreen", "minimal_ui") &&
          one(p.detection, "media_query", "platform")
        );
    }
  },
}));
