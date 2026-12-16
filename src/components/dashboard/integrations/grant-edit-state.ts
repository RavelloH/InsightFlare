import type { Selection } from "./grant-selection-editor";

export type GrantEditState = {
  effective?: Selection;
  reauthorization?: { scope: string[]; access: boolean };
};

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

export function demoGrantEditState(
  ceiling: Selection,
  desired: Selection,
  teamForSite: TeamForSite,
): GrantEditState {
  const allowedScopes = new Set(ceiling.scope.split(" "));
  const scope = desired.scope.split(" ").filter(Boolean);
  const pendingScope = scope.filter((key) => !allowedScopes.has(key));
  const pendingAccess = !accessIncludes(
    ceiling.access,
    desired.access,
    teamForSite,
  );
  let access = desired.access;
  if (pendingAccess) {
    if (desired.access.mode === "all") access = ceiling.access;
    else if (desired.access.mode === ceiling.access.mode)
      access = {
        mode: desired.access.mode,
        ids: desired.access.ids.filter((id) => ceiling.access.ids.includes(id)),
      };
    else {
      const sites =
        desired.access.mode === "sites" ? desired.access : ceiling.access;
      const teams =
        desired.access.mode === "teams" ? desired.access : ceiling.access;
      access = {
        mode: "sites",
        ids: sites.ids.filter((id) =>
          teams.ids.includes(teamForSite(id) ?? ""),
        ),
      };
    }
  }
  return {
    effective: {
      scope: scope.filter((key) => allowedScopes.has(key)).join(" "),
      access,
    },
    reauthorization: { scope: pendingScope, access: pendingAccess },
  };
}
