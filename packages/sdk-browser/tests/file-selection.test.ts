import { describe, expect, it } from "vitest";
import {
  acceptsFileSelection,
  isFileSelectionSetting,
} from "@insightflare/sdk-config/file-selection";
import { FILE_SELECTION_EVENT } from "@insightflare/sdk-core/file-selection";
import { defaultConfig, load } from "./harness";
import { assembleTracker } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";

function fixture(
  rule: {
    key: string;
    formKey?: string;
    drop?: boolean;
    sizeBucket?: boolean;
  } = { key: "attachment" },
) {
  const t = load(["fileSelection"], {
    config: { fileSelection: { rules: [rule] } },
  });
  const input = t.doc.createElement("input");
  input.type = "file";
  input.setAttribute("data-insightflare-file-input", "attachment");
  t.doc.body.append(input);
  function change(files: unknown[], trusted = true) {
    Object.defineProperty(input, "files", {
      configurable: true,
      get: () => files,
    });
    const e = new t.win.Event("change", { bubbles: true });
    Object.defineProperty(e, "isTrusted", { value: trusted });
    input.dispatchEvent(e);
  }
  return { t, input, change };
}
describe("file selection observation", () => {
  it("uses coarse MIME without opening bytes, name, or sizes by default", async () => {
    const { t, change } = fixture({ key: "attachment", formKey: "profile" });
    const trap = () => {
      throw Error("private getter touched");
    };
    change([
      {
        type: "application/pdf",
        get size() {
          return trap();
        },
        get name() {
          return trap();
        },
        arrayBuffer: trap,
        slice: trap,
        text: trap,
      },
    ]);
    const records = await t.records();
    expect(records.map((r) => r.properties)).toEqual([
      {
        inputKey: "attachment",
        formKey: "profile",
        count: 1,
        category: "document",
      },
    ]);
    expect(records[0].context.pathname).toBe("/__insightflare_path_withheld__");
    expect(t.sent[0].init?.referrerPolicy).toBe("no-referrer");
  });
  it("does not observe synthetic, empty, private, unmarked or disabled input", async () => {
    const { t, input, change } = fixture();
    const trap = {
      get type() {
        throw Error("private getter touched");
      },
    };
    change([trap], false);
    change([]);
    input.setAttribute("data-insightflare-private", "");
    change([trap]);
    input.removeAttribute("data-insightflare-private");
    input.removeAttribute("data-insightflare-file-input");
    change([trap]);
    input.setAttribute("data-insightflare-file-input", "attachment");
    t.api().setMode("disabled");
    change([trap]);
    expect(await t.records()).toEqual([]);
  });
  it("uses decimal boundaries, caps counts and omits size and category details after a cap", async () => {
    const { t, change } = fixture({ key: "attachment", sizeBucket: true });
    change([{ type: "image/png", size: 99_999 }]);
    await t.settle();
    change([
      { type: "image/png", size: 99_999 },
      { type: "video/mp4", size: 1 },
    ]);
    await t.settle();
    change(
      Array.from({ length: 101 }, () => ({
        get type() {
          throw Error("cap must not inspect");
        },
      })),
    );
    expect((await t.records()).map((r) => r.properties)).toEqual([
      {
        inputKey: "attachment",
        count: 1,
        category: "image",
        sizeBucket: "under_100kb",
      },
      {
        inputKey: "attachment",
        count: 2,
        category: "mixed",
        sizeBucket: "100kb_1mb",
      },
      {
        inputKey: "attachment",
        count: 100,
        category: "unknown",
        countCapped: true,
      },
    ]);
  });
  it("requires application call plus configured drop permission and de-duplicates the trusted event", async () => {
    const { t } = fixture({ key: "attachment", drop: true });
    const zone = t.doc.createElement("div");
    zone.setAttribute("data-insightflare-file-input", "attachment");
    t.doc.body.append(zone);
    const e = new t.win.DragEvent("drop", { bubbles: true });
    Object.defineProperties(e, {
      isTrusted: { value: true },
      dataTransfer: { value: { files: [{ type: "" }] } },
    });
    zone.dispatchEvent(e);
    expect(await t.records()).toEqual([]);
    zone.addEventListener("drop", () => {
      expect(t.api().reportFileDrop(zone, e)).toBe(true);
      expect(t.api().reportFileDrop(zone, e)).toBe(false);
    });
    zone.dispatchEvent(e);
    expect((await t.records()).map((r) => r.properties)).toEqual([
      { inputKey: "attachment", count: 1, category: "unknown" },
    ]);
  });
  it("omits the disabled fragment, marker, hook and config from assembly", () => {
    const script = assembleTracker(TRACKER_FRAGMENTS, [], {
      ...defaultConfig([]),
      fileSelection: { rules: [{ key: "attachment" }] },
    });
    expect(script).not.toMatch(
      /fileSelection|reportFileDrop|#file_select|attachment/,
    );
  });
  it("only permits declared keys, known category and optional configured buckets", () => {
    const cfg = { rules: [{ key: "attachment", formKey: "profile" }] };
    expect(isFileSelectionSetting(cfg)).toBe(true);
    expect(
      isFileSelectionSetting({ rules: [...cfg.rules, ...cfg.rules] }),
    ).toBe(false);
    expect(FILE_SELECTION_EVENT.allowedSources).toEqual(["browser"]);
    expect(FILE_SELECTION_EVENT.id).toBe(-127);
    const p = {
      inputKey: "attachment",
      formKey: "profile",
      count: 1,
      category: "archive",
    };
    expect(acceptsFileSelection(cfg, p)).toBe(true);
    for (const q of [
      { ...p, filename: "private.txt" },
      { ...p, mime: "text/plain" },
      { ...p, formKey: "different" },
      { ...p, count: 101 },
      { ...p, countCapped: true },
      { ...p, sizeBucket: "under_100kb" },
      { ...p, category: "text/plain" },
    ])
      expect(acceptsFileSelection(cfg, q)).toBe(false);
  });
});
