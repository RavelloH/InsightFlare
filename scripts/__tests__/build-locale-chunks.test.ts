import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { verifyClientLocaleChunks } from "../build";

const tempDirs: string[] = [];

function createTempAssetsDir(files: string[]): string {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), "insightflare-locale-chunks-"),
  );
  tempDirs.push(dir);
  for (const file of files) {
    writeFileSync(path.join(dir, file), "export default {};\n");
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("verifyClientLocaleChunks", () => {
  it("passes when all supported locale chunks are emitted", () => {
    const dir = createTempAssetsDir([
      "index-Abc12345.js",
      "locale-en-AAA11111.js",
      "locale-ja-BBB22222.js",
      "locale-zh-CCC33333.js",
      "locale-zh-tw-DDD44444.js",
    ]);

    expect(verifyClientLocaleChunks(dir)).toEqual({
      en: "locale-en-AAA11111.js",
      zh: "locale-zh-CCC33333.js",
      "zh-tw": "locale-zh-tw-DDD44444.js",
      ja: "locale-ja-BBB22222.js",
    });
  });

  it("distinguishes locale-zh from locale-zh-tw when zh is missing", () => {
    const dir = createTempAssetsDir([
      "locale-en-AAA11111.js",
      "locale-ja-BBB22222.js",
      "locale-zh-tw-DDD44444.js",
    ]);

    expect(() => verifyClientLocaleChunks(dir)).toThrow(
      /Missing per-locale client chunks.*: zh\./,
    );
  });

  it("throws when the client assets directory does not exist", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "insightflare-missing-"));
    tempDirs.push(root);
    const missingDir = path.join(root, "dist", "client", "assets");
    mkdirSync(path.join(root, "dist"), { recursive: true });

    expect(() => verifyClientLocaleChunks(missingDir)).toThrow(
      /Client build assets directory is missing/,
    );
  });
});
