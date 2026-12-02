/** Build-time, presentation-only preview. Never changes authorization or configuration. */
export function onboardingPreview(feature: "workspace" | "resources"): boolean {
  const modes = (import.meta.env.VITE_ONBOARDING_PREVIEW ?? "")
    .split(",")
    .map((mode) => mode.trim());
  return modes.includes("all") || modes.includes(feature);
}

export type AeSetupReason =
  "reader_not_configured" | "writer_not_bound" | "disabled";
export function aeOnboardingPreview(): AeSetupReason | null {
  const modes = (import.meta.env.VITE_ONBOARDING_PREVIEW ?? "")
    .split(",")
    .map((mode) => mode.trim());
  if (modes.includes("ae-disabled")) return "disabled";
  if (modes.includes("ae-binding")) return "writer_not_bound";
  if (modes.includes("all") || modes.includes("ae-reader"))
    return "reader_not_configured";
  return null;
}
