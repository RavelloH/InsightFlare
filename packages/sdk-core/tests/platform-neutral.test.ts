// @vitest-environment node

import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const packages = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

async function bundle(contents: string) {
  const result = await build({
    stdin: { contents, resolveDir: path.join(packages, "sdk-config") },
    absWorkingDir: packages,
    bundle: true,
    metafile: true,
    write: false,
    platform: "neutral",
    format: "iife",
    globalName: "sdk",
  });
  return {
    code: result.outputFiles[0]!.text,
    inputs: Object.keys(result.metafile.inputs).filter(
      (file) => file !== "<stdin>",
    ),
  };
}

const entries = (name: string) =>
  readdirSync(path.join(packages, name, "src"))
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"))
    .map((file) => `@insightflare/${name}/${file.slice(0, -3)}`);

/** Only what every target provides: no DOM, Node.js or Worker globals. */
const run = (code: string, expression: string): unknown =>
  vm.runInNewContext(`${code};${expression}`, { URL, TextEncoder });

describe("platform-neutral packages", () => {
  it("loads every core module without a browser or Node.js", async () => {
    const { code, inputs } = await bundle(
      entries("sdk-core")
        .map((entry, i) => `export * as m${i} from "${entry}";`)
        .join(""),
    );
    expect(inputs.every((file) => file.startsWith("sdk-core/src/"))).toBe(true);
    expect(run(code, "Object.keys(sdk).length")).toBe(
      entries("sdk-core").length,
    );
  });

  it("loads every config module with core as its only dependency", async () => {
    const { code, inputs } = await bundle(
      entries("sdk-config")
        .map((entry, i) => `export * as m${i} from "${entry}";`)
        .join(""),
    );
    expect(
      inputs.every((file) => /^sdk-(?:core|config)\/src\//u.test(file)),
    ).toBe(true);
    expect(run(code, "Object.keys(sdk).length")).toBe(
      entries("sdk-config").length,
    );
  });

  it("validates an event outside a browser", async () => {
    const { code } = await bundle(
      'export { systemEventRegistry } from "@insightflare/sdk-core/registry";',
    );
    expect(
      run(
        code,
        'sdk.systemEventRegistry.definitions.some((d) => d.name === "#engagement")',
      ),
    ).toBe(true);
  });
});
