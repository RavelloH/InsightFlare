// @vitest-environment node

import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { expect, it } from "vitest";

const packages = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

it("keeps the compiler and browser sources out of the Worker entry", async () => {
  const result = await build({
    entryPoints: ["sdk-browser/src/assemble.ts"],
    absWorkingDir: packages,
    bundle: true,
    metafile: true,
    write: false,
    platform: "neutral",
  });
  expect(Object.keys(result.metafile.inputs).sort()).toEqual([
    "sdk-browser/src/assemble.ts",
    "sdk-config/src/plugins.ts",
  ]);
});
