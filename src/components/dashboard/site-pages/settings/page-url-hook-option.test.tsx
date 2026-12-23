import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { getMessages } from "@/lib/i18n/messages";

import {
  PageUrlHookOption,
  pageUrlHookPatch,
  readPageUrlHookSettings,
} from "./page-url-hook-option";

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("site page URL hook setting", () => {
  it("defaults off and writes only explicit valid changes", () => {
    const initial = readPageUrlHookSettings({});
    expect(initial).toEqual({
      hasQueryRules: false,
      pageUrlHookEnabled: false,
      pageUrlHookAllowed: true,
    });
    expect(pageUrlHookPatch(false, initial)).toEqual({});
    expect(pageUrlHookPatch(true, initial)).toEqual({
      pageUrlHookEnabled: true,
    });
    expect(
      readPageUrlHookSettings({ pageUrlHookEnabled: "true" })
        .pageUrlHookEnabled,
    ).toBe(false);
    expect(
      pageUrlHookPatch(
        false,
        readPageUrlHookSettings({ pageUrlHookEnabled: true }),
      ),
    ).toEqual({ pageUrlHookEnabled: false });
    for (const data of [
      { paths: ["/private"] },
      { queryParameters: ["token"] },
      { referrers: ["partner.example.com"] },
    ]) {
      const blocked = readPageUrlHookSettings({
        blockingRules: [{ version: 2, data }],
      });
      expect(blocked.pageUrlHookAllowed).toBe(false);
      expect(blocked.hasQueryRules).toBe("queryParameters" in data);
      expect(pageUrlHookPatch(true, blocked)).toEqual({});
      expect(
        pageUrlHookPatch(false, { ...blocked, pageUrlHookEnabled: true }),
      ).toEqual({ pageUrlHookEnabled: false });
    }
    expect(
      readPageUrlHookSettings({
        blockingRules: [{ version: 2, data: { domains: ["example.com"] } }],
      }).pageUrlHookAllowed,
    ).toBe(true);
  });

  it("uses the project switch and keeps a vetoed enabled preference reversible", async () => {
    const copy = getMessages("en").siteSettings;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    function Fixture({
      allowed,
      initial,
      locked = false,
    }: {
      allowed: boolean;
      initial: boolean;
      locked?: boolean;
    }) {
      const [checked, setChecked] = useState(initial);
      return (
        <PageUrlHookOption
          checked={checked}
          allowed={allowed}
          locked={locked}
          onCheckedChange={setChecked}
          copy={copy}
        />
      );
    }
    const input = () =>
      container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    try {
      await act(async () =>
        root.render(<Fixture key="available" allowed initial={false} />),
      );
      expect(input().getAttribute("aria-checked")).toBe("false");
      expect(container.textContent).toContain(copy.pageUrlHookPolicy);
      await act(async () => input().click());
      expect(input().getAttribute("aria-checked")).toBe("true");
      await act(async () =>
        root.render(<Fixture key="veto" allowed={false} initial />),
      );
      expect(input().disabled).toBe(false);
      expect(container.textContent).toContain(copy.pageUrlHookBlocked);
      await act(async () => input().click());
      expect(input().disabled).toBe(true);
      expect(input().getAttribute("aria-checked")).toBe("false");
      await act(async () =>
        root.render(<Fixture key="locked" locked allowed initial={false} />),
      );
      expect(input().disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
