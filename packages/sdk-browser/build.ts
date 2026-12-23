/**
 * One esbuild scope assigns cross-fragment symbols and private properties.
 * Terser minifies the checked slices with a shared name cache. The Worker
 * only concatenates the selected fragments in dependency order.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import {
  OUTBOUND_URL_HOOK_DEPENDENCIES,
  TRACKER_FEATURE_DEPENDENCIES,
  TRACKER_FEATURES,
  TRACKER_MODULES,
  URL_TARGET_CONSUMERS,
} from "@insightflare/sdk-config/plugins";
import * as esbuild from "esbuild";
import { minify } from "terser";
import ts from "typescript";

import { assembleTracker, trackerModules } from "./src/assemble";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const outFile = path.join(
  root,
  "packages/sdk-browser/src/fragments.generated.ts",
);

type Fragment = (typeof TRACKER_MODULES)[number];

const forwardSlashes = (input: string) => input.replace(/\\/g, "/");
const fileFor = (name: Fragment) =>
  name === "urlParameters"
    ? "packages/sdk-config/src/url-parameter-projection.ts"
    : `packages/sdk-browser/src/${name === "kernel" || name === "boot" ? "" : "features/"}${name}.ts`;
const files = TRACKER_MODULES.map(fileFor);
/** Platform-neutral code shared with other SDKs, compiled into the kernel. */
const KERNEL_HELPER = "packages/sdk-core/src/hook-record.ts";
const sources = files.flatMap((file) =>
  file === fileFor("kernel") ? [KERNEL_HELPER, file] : [file],
);
const asFeature = (name: Fragment) =>
  (TRACKER_FEATURES as readonly string[]).includes(name)
    ? (name as TrackerFeature)
    : undefined;

// A slice is named after everything it refers to: dependencies come first.
const COMMON: readonly Fragment[] = [
  "kernel",
  "privacySignals",
  "hide",
  "delegate",
  "listen",
  "visitor",
  "hints",
  "pageview",
  "spa",
  "lifecycle",
  "vitals",
  "click",
  "form",
  "outbound",
  "debug",
  "deferred",
  "queue",
];
const NAMING_ORDER = [
  ...COMMON,
  ...TRACKER_MODULES.filter(
    (name) => name !== "urlParameters" && !COMMON.includes(name),
  ),
  "urlParameters" as const,
];

function checkImports(meta: esbuild.Metafile) {
  const entries = new Map(
    Object.entries(meta.inputs).map(([file, value]) => [
      forwardSlashes(file),
      value,
    ]),
  );
  if (entries.size !== sources.length + 1 || !entries.has("tracker-entry.ts"))
    throw Error("unexpected tracker build inputs");
  if (entries.get(KERNEL_HELPER)?.imports.length !== 0)
    throw Error("kernel helper must not import anything");
  for (const name of TRACKER_MODULES) {
    const file = fileFor(name);
    const feature = asFeature(name);
    const allows = new Set(
      (feature
        ? [
            "kernel",
            ...TRACKER_FEATURE_DEPENDENCIES[feature],
            ...(feature === "outbound" ? OUTBOUND_URL_HOOK_DEPENDENCIES : []),
          ]
        : name === "kernel"
          ? ["urlParameters"]
          : name === "urlParameters"
            ? []
            : ["kernel"]
      ).map((dependency) => fileFor(dependency as Fragment)),
    );
    if (name === "kernel") allows.add(KERNEL_HELPER);
    const input = entries.get(file);
    if (!input) throw Error(`missing tracker input: ${file}`);
    for (const dependency of input.imports) {
      const imported = forwardSlashes(dependency.path);
      if (
        dependency.external ||
        !allows.has(imported) ||
        sources.indexOf(imported) >= sources.indexOf(file)
      ) {
        throw Error(`invalid fragment dependency: ${file} -> ${imported}`);
      }
    }
  }
  for (const feature of TRACKER_FEATURES) {
    const goal = TRACKER_MODULES.indexOf(feature);
    for (const dependency of [
      ...TRACKER_FEATURE_DEPENDENCIES[feature],
      ...(feature === "outbound" ? OUTBOUND_URL_HOOK_DEPENDENCIES : []),
    ]) {
      if (
        TRACKER_MODULES.indexOf(dependency) === -1 ||
        TRACKER_MODULES.indexOf(dependency) >= goal
      )
        throw Error(
          `fragment dependency must precede its consumer: ${feature} -> ${dependency}`,
        );
    }
  }
}

function splitBundle(code: string): string[] {
  // esbuild emits a path marker before each module in unminified bundles.
  // Compare the full marker sequence, not just basenames; fail closed if
  // paths/order change, a marker repeats, or a module tree-shakes away.
  const parts = code.split(/^\/\/ ([^\r\n]+\.ts)\r?$/gm);
  if (parts[0]?.trim() || parts.length !== 1 + 2 * sources.length)
    throw Error("unexpected tracker source markers");
  let helper = "";
  return sources.flatMap((file, i) => {
    const actual = parts[1 + i * 2];
    const source = parts[2 + i * 2];
    if (forwardSlashes(actual) !== file || !source.trim())
      throw Error(
        `unexpected tracker source marker: expected ${file}, got ${actual}`,
      );
    if (file === KERNEL_HELPER) {
      helper = source;
      return [];
    }
    return file === fileFor("kernel") ? helper + source : source;
  });
}

const sdkOptions: ts.CompilerOptions = {
  noEmit: true,
  target: ts.ScriptTarget.ES2020,
  lib: ["lib.es2020.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  types: [],
  skipLibCheck: true,
};

function checkSources() {
  const options: ts.CompilerOptions = {
    ...sdkOptions,
    strict: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram(
    [...files, "packages/sdk-browser/src/assemble.ts"].map((file) =>
      path.resolve(root, file),
    ),
    options,
    host,
  );
  const errors = ts.getPreEmitDiagnostics(program);
  if (errors.length)
    throw Error(ts.formatDiagnosticsWithColorAndContext(errors, host));
}

function checkFragments(
  fragments: Readonly<Record<Fragment, string>>,
  strictOutbound = false,
  urlParameters = false,
) {
  // TypeScript's JS binder validates post-minification names in each minimal
  // dependency closure. This catches wrong free-name mappings that wouldn't
  // show up in a full bundle with all optional symbols available.
  const bodies = [
    trackerModules([], false, strictOutbound, urlParameters),
    trackerModules([], true, strictOutbound, urlParameters),
    ...TRACKER_FEATURES.map((name) =>
      trackerModules([name], false, strictOutbound, urlParameters),
    ),
  ].map(
    (mods) =>
      `(function(cfg){${mods.map((name) => fragments[name]).join("")}})({});`,
  );
  const file = forwardSlashes(path.join(root, "tracker-fragment-check.js"));
  const source = ts.createSourceFile(
    file,
    bodies.join("\n"),
    ts.ScriptTarget.ES2020,
    true,
    ts.ScriptKind.JS,
  );
  const opts: ts.CompilerOptions = {
    ...sdkOptions,
    allowJs: true,
    checkJs: true,
  };
  const host = ts.createCompilerHost(opts);
  const getSourceFile = host.getSourceFile;
  host.getSourceFile = (name, ...args) =>
    forwardSlashes(name) === file ? source : getSourceFile(name, ...args);
  const program = ts.createProgram([file], opts, host);
  // JS type inference can report unrelated checker errors on minified code.
  // Typed sources have a separate SDK type check; here verify name resolution.
  const lexical = new Set([2304, 2448, 2451, 2552, 2580, 2591]);
  const errors = [
    ...program.getSyntacticDiagnostics(source),
    ...program
      .getSemanticDiagnostics(source)
      .filter((diagnostic) => lexical.has(diagnostic.code)),
  ];
  if (errors.length)
    throw Error(ts.formatDiagnosticsWithColorAndContext(errors, host));

  // Duplicate var/function declarations are valid JS but would clobber a
  // fragment's short name when enabled together. Check them across all slices.
  const owners = new Map<string, Fragment>();
  const claim = (symbol: ts.BindingName, fragment: Fragment): void => {
    if (!ts.isIdentifier(symbol)) {
      for (const element of symbol.elements)
        if (!ts.isOmittedExpression(element)) claim(element.name, fragment);
      return;
    }
    const previous = owners.get(symbol.text);
    if (
      symbol.text === "cfg" ||
      (previous !== undefined && previous !== fragment)
    )
      throw Error(
        `tracker fragment name collision: ${symbol.text} in ${previous ?? "wrapper"} and ${fragment}`,
      );
    owners.set(symbol.text, fragment);
  };
  for (const name of TRACKER_MODULES) {
    const slice = ts.createSourceFile(
      `${name}.js`,
      fragments[name],
      ts.ScriptTarget.ES2020,
      true,
      ts.ScriptKind.JS,
    );
    for (const statement of slice.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const variable of statement.declarationList.declarations)
          claim(variable.name, name);
      } else if (
        (ts.isFunctionDeclaration(statement) ||
          ts.isClassDeclaration(statement)) &&
        statement.name
      ) {
        claim(statement.name, name);
      }
    }
  }
}

async function build() {
  checkSources();
  if (process.argv[2] === "--typecheck") return;
  const bundle = await esbuild.build({
    stdin: {
      contents: files
        .map((file) => `import ${JSON.stringify(`./${file}`)};`)
        .join("\n"),
      resolveDir: root,
      sourcefile: "tracker-entry.ts",
      loader: "ts",
    },
    absWorkingDir: root,
    bundle: true,
    metafile: true,
    format: "esm",
    target: "es2020",
    write: false,
    legalComments: "none",
    minifySyntax: true,
    // Quoted API and wire keys stay unchanged. Only authored private names
    // ending in "_" can be shortened, in the one esbuild scope.
    mangleProps: /_$/,
    mangleQuoted: false,
  });
  checkImports(bundle.metafile);

  const raw = splitBundle(bundle.outputFiles[0].text);
  const nameCache: Record<string, unknown> = {};
  const fragments = {} as Record<Fragment, string>;
  async function compile(
    name: Fragment,
    allowPage = false,
    allowTarget = false,
    cache = nameCache,
    allowOutbound = false,
    allowUrlParameters = false,
    observation = true,
    cmp = false,
  ) {
    const result = await minify(raw[TRACKER_MODULES.indexOf(name)], {
      ecma: 2020,
      module: false,
      compress: {
        passes: 3,
        keep_fargs: false,
        toplevel: false,
        unsafe_arrows: true,
        global_defs: {
          IF_PAGE_URL_HOOK: allowPage,
          IF_TARGET_URL_HOOK: allowTarget,
          IF_OUTBOUND_URL_HOOK: allowOutbound,
          IF_URL_PARAMETER_POLICY: allowUrlParameters,
          IF_OBSERVATION: observation,
          IF_CMP: cmp,
        },
      },
      mangle: { toplevel: true, reserved: ["cfg"] },
      nameCache: cache,
      format: { comments: false },
    });
    if (!result.code) throw Error(`terser failed: ${name}`);
    if (
      /IF_(?:(?:PAGE|TARGET|OUTBOUND)_URL_HOOK|URL_PARAMETER_POLICY|OBSERVATION|CMP)/.test(
        result.code,
      )
    )
      throw Error(`unresolved URL build constant in ${name}`);
    return result.code;
  }
  // Names are handed out first come, first served, so the shortest go to the
  // slices ordinary sites receive. Only this order changes, not evaluation.
  for (const name of NAMING_ORDER) fragments[name] = await compile(name);
  checkFragments(fragments);

  // Sites without an observation plugin get a kernel with the projection
  // gate compiled out. The assembler pairs it only with such closures.
  const kernelPlain = await compile(
    "kernel",
    false,
    false,
    structuredClone(nameCache),
    false,
    false,
    false,
  );
  checkFragments({ ...fragments, kernel: kernelPlain });
  const vitalsCmp = await compile(
    "vitals",
    false,
    false,
    structuredClone(nameCache),
    false,
    false,
    true,
    true,
  );
  checkFragments({ ...fragments, vitals: vitalsCmp });

  // Reuse the base scope's exported short names. A page-only build pays no
  // target hook glue, and only selected target consumers get their variant.
  const kernelUrlHook = await compile(
    "kernel",
    true,
    false,
    structuredClone(nameCache),
  );
  checkFragments({ ...fragments, kernel: kernelUrlHook });
  const targetCache = structuredClone(nameCache);
  const kernelUrlTargets = await compile("kernel", true, true, targetCache);
  const kernelOutboundUrlHook = await compile(
    "kernel",
    true,
    true,
    targetCache,
    true,
  );
  const targets = {} as Record<(typeof URL_TARGET_CONSUMERS)[number], string>;
  const variants: Record<string, string> = {
    ...fragments,
    kernelPlain,
    vitalsCmp,
    kernelUrlHook,
    kernelUrlTargets,
    kernelOutboundUrlHook,
  };
  for (const name of URL_TARGET_CONSUMERS) {
    targets[name] = await compile(
      name,
      true,
      true,
      targetCache,
      name === "outbound",
    );
    variants[name + "UrlHook"] = targets[name];
  }
  checkFragments({
    ...fragments,
    ...targets,
    outbound: fragments.outbound,
    kernel: kernelUrlTargets,
  });
  checkFragments(
    { ...fragments, ...targets, kernel: kernelOutboundUrlHook },
    true,
  );

  for (const [key, page, target, outbound] of [
    ["kernelParameters", false, false, false],
    ["kernelUrlHookParameters", true, false, false],
    ["kernelUrlTargetsParameters", true, true, false],
    ["kernelOutboundUrlHookParameters", true, true, true],
  ] as const) {
    const kernel = await compile(
      "kernel",
      page,
      target,
      structuredClone(target ? targetCache : nameCache),
      outbound,
      true,
    );
    variants[key] = kernel;
    checkFragments(
      target
        ? {
            ...fragments,
            ...targets,
            outbound: outbound ? targets.outbound : fragments.outbound,
            kernel,
          }
        : { ...fragments, kernel },
      outbound,
      true,
    );
  }

  const wrapper = assembleTracker(variants, [], {
    site: "",
    token: "",
    query: false,
    hash: false,
    window: 1,
    respectPrivacySignals: true,
  });
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        wrapper,
        TRACKER_MODULES,
        TRACKER_FEATURE_DEPENDENCIES,
        variants,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  writeFileSync(
    outFile,
    [
      "// Auto-generated by packages/sdk-browser/build.ts — DO NOT EDIT",
      `export const TRACKER_BUILD = ${JSON.stringify(digest)};`,
      `export const TRACKER_FRAGMENTS = ${JSON.stringify(variants, null, 1)} as const;`,
      "",
    ].join("\n"),
    "utf-8",
  );
  // Ship only numbers to the settings UI, never the SDK fragments themselves.
  const bytes = Object.fromEntries(
    Object.entries(variants).map(([name, code]) => [
      name,
      Buffer.byteLength(code),
    ]),
  );
  writeFileSync(
    path.join(path.dirname(outFile), "plugin-sizes.generated.ts"),
    `// Auto-generated by packages/sdk-browser/build.ts. Do not edit.\nexport const TRACKER_FRAGMENT_BYTES: Readonly<Record<string, number>> = ${JSON.stringify(bytes)};\n`,
    "utf-8",
  );
  for (const name of TRACKER_MODULES)
    console.log(`  ${name.padEnd(9)} ${Buffer.byteLength(fragments[name])} B`);
  console.log(`tracker fragments ${digest} written`);
}

build().catch((error) => {
  console.error("Failed to build tracker fragments:", error);
  process.exitCode = 1;
});
