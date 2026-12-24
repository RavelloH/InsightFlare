import { act } from "react";
import { createRoot } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { describe, expect, it } from "vitest";

import { requestCategoryLabel } from "@/components/dashboard/admin/request-observation/helpers";
import { DEFAULT_EXPORT_LABELS } from "@/components/dashboard/common/tabbed-data-table-card/utils";
import { ManualClientRegistrationDialog } from "@/components/dashboard/system-settings/manual-client-registration-dialog";
import { SUPPORTED_LOCALES } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

describe("Finding 1: i18n lookup and fallback regressions", () => {
  it("resolves requestCategoryLabel from copy.uiLabels across all locales with fallback for unknown categories", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const messages = getMessages(locale);
      const copy = messages.requestObservation;

      expect(requestCategoryLabel(copy, "normal")).toBe(
        copy.uiLabels.normalRequests,
      );
      expect(requestCategoryLabel(copy, "suspected_bot")).toBe(
        copy.uiLabels.suspectedBotRequests,
      );
      expect(requestCategoryLabel(copy, "bot")).toBe(copy.uiLabels.botRequests);
      expect(requestCategoryLabel(copy, "custom_block")).toBe(
        copy.uiLabels.customBlockedRequests,
      );

      expect(requestCategoryLabel(copy, "normal")).not.toBe("normal");
      expect(requestCategoryLabel(copy, "suspected_bot")).not.toBe(
        "suspected_bot",
      );
      expect(requestCategoryLabel(copy, "bot")).not.toBe("bot");
      expect(requestCategoryLabel(copy, "custom_block")).not.toBe(
        "custom_block",
      );

      expect(requestCategoryLabel(copy, "custom_unknown_reason")).toBe(
        "custom unknown reason",
      );
    }
  });

  it("maintains full key parity between common.tableExport and DEFAULT_EXPORT_LABELS across all locales", () => {
    const requiredKeys = Object.keys(DEFAULT_EXPORT_LABELS).sort();

    for (const locale of SUPPORTED_LOCALES) {
      const tableExport = getMessages(locale).common.tableExport as Record<
        string,
        string
      >;
      for (const key of requiredKeys) {
        expect(
          tableExport[key],
          `${locale}.common.tableExport.${key}`,
        ).toBeTruthy();
      }
    }
  });

  it("provides localized fallback keys for integrations.clientId, errorPage defaults, and versionUpdates.unknownError", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const messages = getMessages(locale);
      expect(messages.integrations.clientId.trim().length).toBeGreaterThan(0);
      expect(messages.errorPage.defaultErrorName.trim().length).toBeGreaterThan(
        0,
      );
      expect(
        messages.errorPage.defaultErrorMessage.trim().length,
      ).toBeGreaterThan(0);
      expect(
        messages.managementPages.versionUpdates.unknownError.trim().length,
      ).toBeGreaterThan(0);
    }

    for (const locale of ["zh", "zh-tw", "ja"] as const) {
      const messages = getMessages(locale);
      expect(messages.errorPage.defaultErrorName).not.toBe("Error");
      expect(messages.errorPage.defaultErrorMessage).not.toBe(
        "Unexpected application error",
      );
      expect(messages.managementPages.versionUpdates.unknownError).not.toBe(
        "Unknown error",
      );
    }
  });

  it("renders localized Client ID label in ManualClientRegistrationDialog", () => {
    const messages = getMessages("ja");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          <LayerManagerProvider>
            <ManualClientRegistrationDialog
              open
              locale="ja"
              messages={messages}
              busy={false}
              onClose={() => {}}
              onRegister={async () => true}
            />
          </LayerManagerProvider>,
        );
      });
      expect(document.body.textContent).toContain(
        messages.integrations.clientId,
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
