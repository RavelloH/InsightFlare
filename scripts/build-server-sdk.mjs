/**
 * Builds the publishable files of @insightflare/server into its dist/.
 *
 * The private @insightflare/sdk-core is compiled into the JavaScript. The
 * declarations expose none of its types, and the build fails if the output
 * ever refers to a private package.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import ts from "typescript";

const root = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../packages/sdk-server",
);
const entry = path.join(root, "src/index.ts");
const outDir = path.join(root, "dist");
const manifest = JSON.parse(
  await readFile(path.join(root, "package.json"), "utf8"),
);

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir);

const config = ts.readConfigFile(
  path.join(root, "tsconfig.build.json"),
  ts.sys.readFile,
);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
const program = ts.createProgram([entry], {
  ...parsed.options,
  noEmit: false,
  declaration: true,
  emitDeclarationOnly: true,
});
let declarations;
const emitted = program.emit(
  program.getSourceFile(entry.replaceAll("\\", "/")),
  (_fileName, text) => (declarations = text),
  undefined,
  true,
);
const diagnostics = [
  ...ts.getPreEmitDiagnostics(program),
  ...emitted.diagnostics,
];
if (diagnostics.length || !declarations)
  throw new Error(
    "Declaration build failed.\n" +
      ts.formatDiagnostics(diagnostics, {
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: () => root,
        getNewLine: () => "\n",
      }),
  );
await writeFile(path.join(outDir, "index.d.ts"), declarations);

const dependencies = Object.keys(manifest.dependencies ?? {});
const bundle = await build({
  absWorkingDir: root,
  entryPoints: [entry],
  outfile: path.join(outDir, "index.js"),
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  external: dependencies.flatMap((name) => [name, name + "/*"]),
  metafile: true,
});

// Only declared runtime dependencies may remain as imports.
const imports = Object.values(bundle.metafile.outputs)
  .flatMap((output) => output.imports)
  .map((item) => item.path);
const undeclared = imports.filter(
  (specifier) =>
    !dependencies.some(
      (name) => specifier === name || specifier.startsWith(name + "/"),
    ),
);
const output = await readFile(path.join(outDir, "index.js"), "utf8");
if (undeclared.length || /@insightflare\//.test(output + declarations))
  throw new Error(
    "The server SDK build refers to a private or undeclared package. " +
      undeclared.join(", "),
  );
console.log("Built " + manifest.name + "@" + manifest.version);
