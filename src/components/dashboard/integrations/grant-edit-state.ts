import type { Selection } from "./grant-selection-editor";

type Access = Selection["access"];
type TeamForSite = (id: string) => string | undefined;

function accessIncludes(
  allowed: Access,
  desired: Access,
  teamForSite: TeamForSite,
) {
  if (allowed.mode === "all") return true;
  if (desired.mode === "all") return false;
  if (desired.mode === allowed.mode)
    return desired.ids.every((id) => allowed.ids.includes(id));
  if (desired.mode === "teams") return false;
  return desired.ids.every((id) => allowed.ids.includes(teamForSite(id) ?? ""));
}

export function grantSelectionExpands(
  before: Selection,
  after: Selection,
  teamForSite: TeamForSite,
) {
  const beforeScopes = new Set(before.scope.split(" "));
  return (
    after.scope.split(" ").some((key) => key && !beforeScopes.has(key)) ||
    !accessIncludes(before.access, after.access, teamForSite)
  );
}
