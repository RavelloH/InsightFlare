import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  excludesEu,
  VisitorIdentityNotice,
  withoutEuVisitors,
} from "@/components/dashboard/common/visitor-identity-notice";
import { EMPTY_DASHBOARD_FILTER_DOCUMENT } from "@/lib/dashboard/filter-state";
import type { VisitorIdentity } from "@/lib/dashboard/visitor-identity";
import type { FilterDocument } from "@/lib/filter-contract";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

const render = (identity: VisitorIdentity, filters: FilterDocument) =>
  act(async () => {
    root.render(
      <VisitorIdentityNotice
        key={`${identity}:${filters.root?.kind}`}
        identity={identity}
        daily="all rotate"
        dailyEu="EU rotate"
        excludeLabel="Exclude"
        filters={filters}
        pathname="/revenue"
      />,
    );
  });

describe("VisitorIdentityNotice", () => {
  const without = withoutEuVisitors(EMPTY_DASHBOARD_FILTER_DOCUMENT);

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.history.replaceState(null, "", "/");
  });

  it("warns only about IDs that still rotate", async () => {
    await render("persistent", EMPTY_DASHBOARD_FILTER_DOCUMENT);
    expect(container.textContent).toBe("");
    await render("daily", without);
    expect(container.textContent).toBe("all rotate");
    await render("dailyEu", without);
    expect(container.textContent).toBe("");
    await render("dailyEu", EMPTY_DASHBOARD_FILTER_DOCUMENT);
    expect(container.textContent).toBe("EU rotateExclude");
  });

  it("adds the exclusion to the filters already set", () => {
    const twice = withoutEuVisitors(without);
    expect(excludesEu(without)).toBe(true);
    expect(excludesEu(twice)).toBe(true);
    expect(twice.root?.kind).toBe("and");
    expect(excludesEu(EMPTY_DASHBOARD_FILTER_DOCUMENT)).toBe(false);
  });
});
