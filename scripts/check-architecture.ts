import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import ts from "typescript";

export interface ArchitectureViolation {
  readonly rule: string;
  readonly source: string;
  readonly specifier: string;
  readonly target: string;
  readonly line: number;
  readonly message: string;
}

interface ImportReference {
  readonly specifier: string;
  readonly line: number;
  readonly kind: "static" | "dynamic";
  readonly isTypeOnly: boolean;
}

interface LegacyAllowlistEntry {
  readonly rule: string;
  readonly source: string;
  readonly specifier: string;
  readonly reason: string;
  readonly todo: string;
}

interface DemoDynamicImportEntry {
  readonly source: string;
  readonly specifier: string;
  readonly reason: string;
}

interface UnsafeDatabaseImportEntry {
  readonly source: string;
  readonly specifier: string;
  readonly reason: string;
}

// Keep this list exact: each exception identifies one existing import and has
// a removal task. New imports cannot inherit an exception from the same file.
const LEGACY_ALLOWLIST: readonly LegacyAllowlistEntry[] = [
  {
    rule: "edge-ui-isolation",
    source: "src/lib/notifications/edge/email-renderer.tsx",
    specifier: "react",
    reason:
      "Notification delivery currently uses React to preserve its existing email markup.",
    todo: "Replace email SSR with behavior-equivalent Edge-safe rendering.",
  },
  {
    rule: "edge-ui-isolation",
    source: "src/lib/notifications/edge/email-renderer.tsx",
    specifier: "react-dom/server",
    reason:
      "Notification delivery currently uses React to preserve its existing email markup.",
    todo: "Replace email SSR with behavior-equivalent Edge-safe rendering.",
  },
  {
    rule: "edge-ui-isolation",
    source: "src/lib/notifications/edge/email-renderer.tsx",
    specifier: "@/components/email/notification-email",
    reason:
      "Notification delivery currently uses React to preserve its existing email markup.",
    todo: "Replace email SSR with behavior-equivalent Edge-safe rendering.",
  },
];

// These imports are reached only from explicit demo-build branches. Keep the
// exception exact so new Edge-to-Demo dependencies still fail the check.
const DEMO_DYNAMIC_IMPORT_ALLOWLIST: readonly DemoDynamicImportEntry[] = [
  {
    source: "src/lib/edge/auth/site-access.ts",
    specifier: "@/lib/demo/data/site-profiles",
    reason: "Private-site lookup is selected only in the demo build branch.",
  },
  {
    source: "src/lib/edge/admin/service/index.ts",
    specifier: "@/lib/demo/admin/service",
    reason:
      "Admin service dispatches to Demo only when VITE_DEMO_MODE is enabled.",
  },
];

// Add only exact operational adapters here. Application services and request
// handlers must use the typed database client instead of the raw escape hatch.
const UNSAFE_DATABASE_IMPORT_ALLOWLIST: readonly UnsafeDatabaseImportEntry[] =
  [];

const FORBIDDEN_TOP_LEVEL_FILE_PREFIXES = [
  "admin-",
  "ingest-",
  "client-",
  "filter-",
  "demo-",
] as const;

const LEGACY_PREFIX_FILES = new Set<string>();

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"];
const RUNTIME_BOUNDARY_PACKAGES = [
  "react",
  "react-dom",
  "hono",
  "@tanstack/react-router",
  "@tanstack/router-core",
] as const;
const ANALYTICS_PHYSICAL_PACKAGES = [
  "cloudflare:workers",
  "@cloudflare/workers-types",
  "@cloudflare/workers-types/experimental",
] as const;

function slash(value: string): string {
  return value.replaceAll("\\", "/");
}

function isWithin(file: string, directory: string): boolean {
  return file === directory || file.startsWith(`${directory}/`);
}

function runtimeBoundaryPackageTarget(specifier: string): string | null {
  const physicalPackage = ANALYTICS_PHYSICAL_PACKAGES.find(
    (candidate) =>
      specifier === candidate || specifier.startsWith(`${candidate}/`),
  );
  if (physicalPackage) return `__package__:${physicalPackage}`;
  const packageName = RUNTIME_BOUNDARY_PACKAGES.find(
    (candidate) =>
      specifier === candidate || specifier.startsWith(`${candidate}/`),
  );
  return packageName ? `__package__:${packageName}` : null;
}

const WORKSPACE_PACKAGES = {
  "@insightflare/ui": "packages/ui",
  "@insightflare/product-ui": "packages/product-ui",
  "@insightflare/sdk-core": "packages/sdk-core",
  "@insightflare/sdk-config": "packages/sdk-config",
  "@insightflare/sdk-browser": "packages/sdk-browser",
  "@insightflare/web": "packages/web",
  "@insightflare/server": "packages/sdk-server",
} as const;

// SDK packages in dependency order. Each may use only the packages it lists,
// so platform-neutral code can never reach the browser SDK or the application.
const SDK_PACKAGES: ReadonlyArray<{
  directory: string;
  allows: readonly string[];
}> = [
  { directory: "packages/sdk-core", allows: [] },
  { directory: "packages/sdk-config", allows: ["packages/sdk-core"] },
  {
    directory: "packages/sdk-browser",
    allows: ["packages/sdk-config", "packages/sdk-core"],
  },
  { directory: "packages/web", allows: ["packages/sdk-browser"] },
  { directory: "packages/sdk-server", allows: ["packages/sdk-core"] },
];

type WorkspacePackageName = keyof typeof WORKSPACE_PACKAGES;

interface WorkspaceImportTarget {
  packageName: WorkspacePackageName;
  target: string;
  publicSubpath: boolean;
}

function workspacePackageForSpecifier(
  specifier: string,
): { packageName: WorkspacePackageName; subpath: string } | null {
  for (const packageName of Object.keys(
    WORKSPACE_PACKAGES,
  ) as WorkspacePackageName[]) {
    if (specifier === packageName) return { packageName, subpath: "." };
    if (specifier.startsWith(`${packageName}/`))
      return {
        packageName,
        subpath: `./${specifier.slice(packageName.length + 1)}`,
      };
  }
  return null;
}

function exportTargetPaths(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargetPaths);
  if (!value || typeof value !== "object") return [];
  const conditions = value as Record<string, unknown>;
  const order = ["types", "import", "browser", "default", "require", "node"];
  return [
    ...order.flatMap((condition) => exportTargetPaths(conditions[condition])),
    ...Object.entries(conditions)
      .filter(([condition]) => !order.includes(condition))
      .flatMap(([, target]) => exportTargetPaths(target)),
  ];
}

function resolveExportPath(
  root: string,
  packageName: WorkspacePackageName,
  subpath: string,
): WorkspaceImportTarget {
  const packageDirectory = path.join(root, WORKSPACE_PACKAGES[packageName]);
  const packageManifest = path.join(packageDirectory, "package.json");
  const fallback = path.join(
    WORKSPACE_PACKAGES[packageName],
    "src",
    subpath === "." ? "index" : subpath.slice(2),
  );
  let targetPatterns: string[] = [];
  try {
    const manifest = JSON.parse(readFileSync(packageManifest, "utf8")) as {
      exports?: unknown;
    };
    const exportsField = manifest.exports;
    if (typeof exportsField === "string" || Array.isArray(exportsField)) {
      if (subpath === ".") targetPatterns = exportTargetPaths(exportsField);
    } else if (exportsField && typeof exportsField === "object") {
      const exportsMap = exportsField as Record<string, unknown>;
      const hasSubpathKeys = Object.keys(exportsMap).some((key) =>
        key.startsWith("."),
      );
      if (!hasSubpathKeys && subpath === ".") {
        targetPatterns = exportTargetPaths(exportsField);
      } else if (hasSubpathKeys) {
        if (subpath in exportsMap) {
          targetPatterns = exportTargetPaths(exportsMap[subpath]);
        } else {
          const matchingPatterns = Object.entries(exportsMap)
            .map(([pattern, value]) => ({
              pattern,
              value,
              specificity: pattern.replaceAll("*", "").length,
            }))
            .filter(({ pattern }) => pattern.includes("*"))
            .sort((left, right) => right.specificity - left.specificity);
          for (const { pattern, value } of matchingPatterns) {
            const star = pattern.indexOf("*");
            if (star < 0) continue;
            const prefix = pattern.slice(0, star);
            const suffix = pattern.slice(star + 1);
            if (
              subpath.startsWith(prefix) &&
              subpath.endsWith(suffix) &&
              subpath.length >= prefix.length + suffix.length
            ) {
              const matched = subpath.slice(
                prefix.length,
                subpath.length - suffix.length,
              );
              targetPatterns.push(
                ...exportTargetPaths(value).map((target) =>
                  target.replaceAll("*", matched),
                ),
              );
            }
          }
        }
      }
    }
  } catch {
    // A missing or malformed manifest leaves the import without a public export.
  }

  for (const targetPattern of targetPatterns) {
    if (!targetPattern.startsWith("./")) continue;
    const absolute = path.resolve(packageDirectory, targetPattern);
    const resolved = resolveFileCandidate(absolute);
    return {
      packageName,
      target: slash(path.relative(root, resolved ?? absolute)),
      publicSubpath: true,
    };
  }
  return {
    packageName,
    target: slash(fallback),
    publicSubpath: false,
  };
}

function resolveFileCandidate(base: string): string | null {
  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...SOURCE_EXTENSIONS.map((extension) =>
      path.join(base, `index${extension}`),
    ),
  ];
  const resolved = candidates.find((candidate) =>
    statSync(candidate, { throwIfNoEntry: false })?.isFile(),
  );
  return resolved ? slash(resolved) : null;
}

function walk(directory: string): string[] {
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(absolute));
    else if (
      entry.isFile() &&
      SOURCE_EXTENSIONS.includes(path.extname(entry.name))
    )
      files.push(absolute);
  }
  return files;
}

export function isGeneratedFile(
  relativePath: string,
  sourceText: string,
): boolean {
  const normalized = slash(relativePath).toLowerCase();
  if (
    normalized.split("/").includes("generated") ||
    /(?:^|[.-])(?:generated|gen)\.[^.]+$/.test(normalized)
  )
    return true;
  return /(?:@generated|automatically generated|generated file|generated (?:from|by)|do not edit.*generated)/i.test(
    sourceText.slice(0, 1200),
  );
}

function typedDalConvergenceViolations(
  relativePath: string,
  sourceText: string,
): ArchitectureViolation[] {
  if (
    !isWithin(relativePath, "src/lib/notifications/edge") &&
    relativePath !==
      "src/lib/edge/analytics/interfaces/dashboard/saved-filters.ts"
  )
    return [];

  const source = ts.createSourceFile(
    relativePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    relativePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: ArchitectureViolation[] = [];
  const forbidden = new Set(["createDatabaseRuntime", "DatabaseStatement"]);
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && forbidden.has(node.text)) {
      const line =
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      violations.push({
        rule: "typed-dal-runtime-forbidden",
        source: relativePath,
        specifier: node.text,
        target: relativePath,
        line,
        message:
          "This module must use the typed D1 client and must not reference createDatabaseRuntime or DatabaseStatement.",
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

function isTypeOnlyModuleStatement(
  statement: ts.ImportDeclaration | ts.ExportDeclaration,
): boolean {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    return (
      !clause.name &&
      clause.namedBindings !== undefined &&
      ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.length > 0 &&
      clause.namedBindings.elements.every((element) => element.isTypeOnly)
    );
  }
  if (statement.isTypeOnly) return true;
  return (
    statement.exportClause !== undefined &&
    ts.isNamedExports(statement.exportClause) &&
    statement.exportClause.elements.length > 0 &&
    statement.exportClause.elements.every((element) => element.isTypeOnly)
  );
}

function importsIn(sourceText: string, fileName: string): ImportReference[] {
  const source = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const imports: ImportReference[] = [];
  const push = (
    specifier: ts.Expression,
    node: ts.Node,
    kind: ImportReference["kind"],
    isTypeOnly: boolean,
  ) => {
    if (ts.isStringLiteralLike(specifier)) {
      imports.push({
        specifier: specifier.text,
        line:
          source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        kind,
        isTypeOnly,
      });
    }
  };

  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) ||
      ts.isExportDeclaration(statement)
    ) {
      if (statement.moduleSpecifier)
        push(
          statement.moduleSpecifier,
          statement,
          "static",
          isTypeOnlyModuleStatement(statement),
        );
    }
  }
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    )
      push(node.arguments[0]!, node, "dynamic", false);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports;
}

function resolveInternalImport(
  root: string,
  sourceAbsolute: string,
  specifier: string,
): string | null {
  const workspaceImport = workspacePackageForSpecifier(specifier);
  if (workspaceImport) {
    const resolution = resolveExportPath(
      root,
      workspaceImport.packageName,
      workspaceImport.subpath,
    );
    return resolution.publicSubpath ? resolution.target : null;
  }

  const sourceSpecifier = specifier.split(/[?#]/u, 1)[0]!;

  let base: string;
  if (sourceSpecifier.startsWith("@/")) {
    base = path.join(root, "src", sourceSpecifier.slice(2));
  } else if (sourceSpecifier.startsWith(".")) {
    base = path.resolve(path.dirname(sourceAbsolute), sourceSpecifier);
  } else {
    return null;
  }

  const resolved = resolveFileCandidate(base);
  if (resolved) return slash(path.relative(root, resolved));

  // Only report an unresolved project alias. Relative imports to non-source
  // assets (CSS, JSON, images) are outside this check's scope.
  return sourceSpecifier.startsWith("@/")
    ? `__unresolved__/${sourceSpecifier.slice(2)}`
    : null;
}

function importedProjectPath(
  root: string,
  sourceAbsolute: string,
  specifier: string,
): string | null {
  const workspaceImport = workspacePackageForSpecifier(specifier);
  if (workspaceImport) {
    return resolveExportPath(
      root,
      workspaceImport.packageName,
      workspaceImport.subpath,
    ).target;
  }
  if (specifier.startsWith("@/"))
    return slash(
      path.relative(root, path.join(root, "src", specifier.slice(2))),
    );
  if (specifier.startsWith(".")) {
    const target = path.resolve(path.dirname(sourceAbsolute), specifier);
    const relative = slash(path.relative(root, target));
    return relative === ".." || relative.startsWith("../") ? null : relative;
  }
  return null;
}

function isTanStackRouterOrQuery(specifier: string): boolean {
  return /^@tanstack\/(?:react-)?(?:router|query)(?:-[^/]+)?(?:\/|$)/u.test(
    specifier,
  );
}

function hasPathToken(target: string, tokens: readonly string[]): boolean {
  const normalized = slash(target).toLowerCase();
  return tokens.some((token) =>
    new RegExp(`(?:^|[/_.-])${token}(?:$|[/_.-])`, "u").test(normalized),
  );
}

function workspaceBoundaryViolations(
  root: string,
  source: string,
  sourceAbsolute: string,
  imported: ImportReference,
  resolved: string | null,
): ArchitectureViolation[] {
  const isUiSource = isWithin(source, "packages/ui/src");
  const isProductUiSource = isWithin(source, "packages/product-ui/src");
  const isApplicationSource = isWithin(source, "src");
  if (!isUiSource && !isProductUiSource && !isApplicationSource) return [];

  const workspaceImport = workspacePackageForSpecifier(imported.specifier);
  const projectTarget =
    resolved && !resolved.startsWith("__unresolved__/")
      ? resolved
      : importedProjectPath(root, sourceAbsolute, imported.specifier);
  const targetIsRootSource =
    projectTarget !== null && isWithin(projectTarget, "src");
  const targetIsUiSource =
    projectTarget !== null && isWithin(projectTarget, "packages/ui/src");
  const targetIsProductUiSource =
    projectTarget !== null &&
    isWithin(projectTarget, "packages/product-ui/src");
  const findings: ArchitectureViolation[] = [];

  const add = (rule: string, message: string, target = projectTarget) => {
    findings.push({
      rule,
      source,
      specifier: imported.specifier,
      target: target ?? imported.specifier,
      line: imported.line,
      message,
    });
  };

  if (isUiSource) {
    if (imported.specifier.startsWith("@/") || targetIsRootSource)
      add(
        "ui-package-app-import",
        "The shared UI package must not depend on root application source or its @/ alias.",
      );
    if (
      workspaceImport?.packageName === "@insightflare/product-ui" ||
      targetIsProductUiSource
    )
      add(
        "ui-package-product-ui-import",
        "The shared UI package must not depend on Product UI.",
      );
    if (isTanStackRouterOrQuery(imported.specifier))
      add(
        "ui-package-router-query-import",
        "The shared UI package must not depend on TanStack Router or Query.",
        `__package__:${imported.specifier.split("/").slice(0, 2).join("/")}`,
      );
    if (
      !targetIsRootSource &&
      projectTarget !== null &&
      hasPathToken(projectTarget, [
        "dashboard",
        "api",
        "route",
        "routes",
        "server",
      ])
    )
      add(
        "ui-package-app-feature-import",
        "The shared UI package must not depend on Dashboard, API, route, or server code.",
      );
  }

  if (isProductUiSource) {
    if (imported.specifier.startsWith("@/") || targetIsRootSource)
      add(
        "product-ui-package-app-import",
        "Product UI must not depend on root application source or its @/ alias.",
      );
    if (isTanStackRouterOrQuery(imported.specifier))
      add(
        "product-ui-package-router-query-import",
        "Product UI must not depend on TanStack Router or Query.",
        `__package__:${imported.specifier.split("/").slice(0, 2).join("/")}`,
      );
    if (
      !targetIsRootSource &&
      projectTarget !== null &&
      hasPathToken(projectTarget, [
        "api",
        "query",
        "queries",
        "client",
        "runtime",
      ])
    )
      add(
        "product-ui-package-app-feature-import",
        "Product UI must not depend on API, query, client, or runtime code.",
      );
    if (targetIsUiSource && workspaceImport?.packageName !== "@insightflare/ui")
      add(
        "product-ui-package-private-ui-import",
        "Product UI may depend on UI only through a public @insightflare/ui/* subpath.",
      );
    if (
      targetIsUiSource &&
      (!workspaceImport ||
        workspaceImport.packageName !== "@insightflare/ui" ||
        workspaceImport.subpath === "." ||
        !resolveExportPath(root, "@insightflare/ui", workspaceImport.subpath)
          .publicSubpath)
    )
      add(
        "product-ui-package-public-ui-subpath",
        "Product UI must import an exported @insightflare/ui/* public subpath.",
      );
  }

  if (
    isApplicationSource &&
    workspaceImport &&
    (targetIsUiSource || targetIsProductUiSource)
  ) {
    if (workspaceImport.subpath === ".")
      add(
        "app-package-public-subpath",
        "Root application imports must use public @insightflare/ui/* or @insightflare/product-ui/* subpaths.",
      );
    else if (
      !resolveExportPath(
        root,
        workspaceImport.packageName,
        workspaceImport.subpath,
      ).publicSubpath
    )
      add(
        "app-package-public-subpath",
        "Root application imports must use an exported public package subpath.",
      );
  }

  if (
    isApplicationSource &&
    !workspaceImport &&
    projectTarget !== null &&
    /^packages\/[^/]+\/src(?:\/|$)/u.test(projectTarget)
  )
    add(
      "app-package-source-import",
      "Root application code must import workspace packages through their public package subpaths, not packages/*/src.",
    );

  return findings;
}

function ruleViolations(
  source: string,
  target: string,
): Array<Pick<ArchitectureViolation, "rule" | "message">> {
  const findings: Array<Pick<ArchitectureViolation, "rule" | "message">> = [];
  const analytics = "src/lib/edge/analytics";
  const analyticsLayer = (layer: string) =>
    isWithin(target, `${analytics}/${layer}`);
  const targetDashboard =
    isWithin(target, "src/lib/dashboard") ||
    isWithin(target, "src/components/dashboard");
  const sourceDashboard =
    isWithin(source, "src/lib/dashboard") ||
    isWithin(source, "src/components/dashboard");
  const apiV1 = isWithin(target, "src/lib/api-v1");
  const edgeImplementation =
    isWithin(target, "src/lib/edge") &&
    !isWithin(target, `${analytics}/contract`) &&
    !isWithin(target, `${analytics}/application`);
  const provider = isWithin(target, `${analytics}/providers`);
  const interfaceLayer = isWithin(target, `${analytics}/interfaces`);
  const composition = isWithin(target, `${analytics}/composition`);
  const hono = isWithin(target, "src/lib/hono");
  const ui = isWithin(target, "src/components");
  const reactRuntime =
    target === "__package__:react" || target === "__package__:react-dom";
  const routerRuntime =
    target === "__package__:@tanstack/react-router" ||
    target === "__package__:@tanstack/router-core";
  const honoRuntime = target === "__package__:hono";
  const trackerRuntime =
    isWithin(target, "packages/sdk-browser") ||
    isWithin(target, "packages/web");
  const databaseFoundation = [
    "src/lib/db/schema",
    "src/lib/db/query",
    "src/lib/db/mutation",
    "src/lib/db/sql",
  ].some((directory) => isWithin(source, directory));
  const analyticsEngine = isWithin(source, `${analytics}/engine`);
  const analyticsPhysicalDependency =
    isWithin(target, "src/lib/db") ||
    isWithin(target, `${analytics}/providers/d1`) ||
    /(?:^|\/)(?:archive|r2)(?:\/|\.|$)/iu.test(target) ||
    ANALYTICS_PHYSICAL_PACKAGES.some(
      (packageName) => target === `__package__:${packageName}`,
    );

  if (analyticsEngine && analyticsPhysicalDependency)
    findings.push({
      rule: "analytics-engine-physical-isolation",
      message:
        "Analytics engine must remain independent of database, D1 provider, Cloudflare D1, Archive, and R2 implementations.",
    });

  if (
    databaseFoundation &&
    (isWithin(target, "src/lib/edge") ||
      isWithin(target, "src/lib/analytics") ||
      isWithin(target, "src/lib/dashboard") ||
      isWithin(target, "src/lib/hono") ||
      isWithin(target, "src/components") ||
      honoRuntime ||
      reactRuntime ||
      routerRuntime)
  )
    findings.push({
      rule: "database-foundation-isolation",
      message:
        "Database schema, query, mutation, and SQL compiler modules must remain independent of Edge, Analytics, Dashboard, Hono, and React runtime modules.",
    });

  if (isWithin(source, `${analytics}/contract`)) {
    if (
      analyticsLayer("application") ||
      provider ||
      interfaceLayer ||
      composition ||
      targetDashboard ||
      apiV1 ||
      hono ||
      ui ||
      reactRuntime ||
      routerRuntime ||
      honoRuntime ||
      edgeImplementation ||
      trackerRuntime
    )
      findings.push({
        rule: "analytics-contract-direction",
        message:
          "Analytics contract must stay independent of application, interfaces, providers, composition, API v1, Dashboard, HTTP, and UI.",
      });
  }

  if (isWithin(source, `${analytics}/application`)) {
    if (
      interfaceLayer ||
      composition ||
      provider ||
      apiV1 ||
      hono ||
      targetDashboard ||
      ui ||
      reactRuntime ||
      routerRuntime ||
      honoRuntime ||
      edgeImplementation ||
      trackerRuntime
    )
      findings.push({
        rule: "analytics-application-direction",
        message:
          "Analytics application may depend on the contract, not interfaces, composition, API v1, Hono, Dashboard, UI, or concrete providers.",
      });
  }

  if (isWithin(source, `${analytics}/providers`)) {
    if (
      targetDashboard ||
      apiV1 ||
      interfaceLayer ||
      composition ||
      hono ||
      ui ||
      reactRuntime ||
      routerRuntime ||
      honoRuntime ||
      trackerRuntime
    )
      findings.push({
        rule: "analytics-provider-direction",
        message:
          "Analytics providers must not depend on Dashboard, API v1, inbound interfaces, UI, or Tracker.",
      });
  }

  if (
    isWithin(source, "src/lib/api-v1/analytics") ||
    isWithin(source, "src/lib/api-v1")
  ) {
    if (isWithin(target, `${analytics}/application/provider-registry`))
      findings.push({
        rule: "api-v1-provider-registry",
        message:
          "API v1 must execute canonical queries through the Analytics runtime instead of importing its provider registry.",
      });
    if (provider)
      findings.push({
        rule: "api-v1-concrete-provider",
        message:
          "API v1 must use Analytics composition/application boundaries instead of concrete provider modules.",
      });
  }

  if (isWithin(source, `${analytics}/interfaces`) && provider)
    findings.push({
      rule: "analytics-interface-concrete-provider",
      message:
        "Analytics interfaces must use the runtime boundary; concrete source selection belongs in composition.",
    });

  if (sourceDashboard && provider)
    findings.push({
      rule: "dashboard-concrete-provider",
      message:
        "Dashboard must use the Analytics runtime boundary instead of concrete providers.",
    });

  if (SDK_PACKAGES.some(({ directory }) => isWithin(source, directory))) {
    if (isWithin(target, "src") || reactRuntime || routerRuntime || honoRuntime)
      findings.push({
        rule: "tracker-runtime-isolation",
        message:
          "SDK packages must not depend on application source or a UI, router, or HTTP runtime.",
      });
  }

  const sdkPackage = SDK_PACKAGES.find(({ directory }) =>
    isWithin(source, directory),
  );
  if (
    sdkPackage &&
    isWithin(target, "packages") &&
    ![sdkPackage.directory, ...sdkPackage.allows].some((directory) =>
      isWithin(target, directory),
    )
  )
    findings.push({
      rule: "sdk-package-direction",
      message:
        "SDK packages may depend only on lower layers: core, then config, then browser, then web.",
    });

  const sharedDomainRoots = [
    "src/lib/auth",
    "src/lib/blocking",
    "src/lib/filter-contract",
    "src/lib/notifications",
  ];
  const sourceSharedDomain = sharedDomainRoots.some(
    (directory) =>
      isWithin(source, directory) &&
      !(
        directory === "src/lib/notifications" &&
        isWithin(source, "src/lib/notifications/edge")
      ),
  );
  if (
    sourceSharedDomain &&
    (isWithin(target, "src/lib/edge") ||
      ui ||
      reactRuntime ||
      routerRuntime ||
      honoRuntime)
  )
    findings.push({
      rule: "shared-domain-runtime-isolation",
      message:
        "Shared domain modules must remain independent of Edge, React UI, Router, and Hono runtime implementations.",
    });

  if (
    isWithin(source, "src/lib/edge") ||
    isWithin(source, "src/lib/notifications/edge")
  ) {
    if (ui || reactRuntime || routerRuntime)
      findings.push({
        rule: "edge-ui-isolation",
        message: "Edge implementation must not depend on React UI.",
      });
    if (
      isWithin(source, "src/lib/edge") &&
      !isWithin(source, `${analytics}/providers/mock`) &&
      isWithin(target, "src/lib/demo")
    )
      findings.push({
        rule: "production-demo-isolation",
        message:
          "Production Edge code must not depend on Demo or mock implementations.",
      });
  }

  return findings;
}

function isAllowlisted(violation: ArchitectureViolation): boolean {
  return LEGACY_ALLOWLIST.some(
    (entry) =>
      entry.rule === violation.rule &&
      entry.source === violation.source &&
      entry.specifier === violation.specifier &&
      entry.reason.trim().length > 0 &&
      entry.todo.trim().length > 0,
  );
}

function isAllowlistedDemoDynamicImport(
  source: string,
  specifier: string,
): boolean {
  return DEMO_DYNAMIC_IMPORT_ALLOWLIST.some(
    (entry) =>
      entry.source === source &&
      entry.specifier === specifier &&
      entry.reason.trim().length > 0,
  );
}

function isAllowedUnsafeDatabaseImport(
  source: string,
  specifier: string,
): boolean {
  if (
    isWithin(source, "src/lib/db") ||
    isWithin(source, "src/lib/edge/analytics")
  )
    return true;
  return UNSAFE_DATABASE_IMPORT_ALLOWLIST.some(
    (entry) =>
      entry.source === source &&
      entry.specifier === specifier &&
      entry.reason.trim().length > 0,
  );
}

export function detectForbiddenPrefixFiles(
  relativePaths: readonly string[],
): string[] {
  const candidates = relativePaths.map(slash).flatMap((file) => {
    if (LEGACY_PREFIX_FILES.has(file)) return [];
    if (isWithin(file, "src/lib/edge")) {
      const name = file.slice("src/lib/edge/".length);
      if (name.includes("/")) return [];
      const prefix = ["admin-", "ingest-", "scheduled-task-"].find(
        (candidate) => name.startsWith(candidate),
      );
      return prefix ? [{ file, family: `edge:${prefix}` }] : [];
    }
    if (isWithin(file, "src/lib/dashboard")) {
      const name = file.slice("src/lib/dashboard/".length);
      if (name.includes("/")) return [];
      const prefix = ["client-", "server-"].find((candidate) =>
        name.startsWith(candidate),
      );
      return prefix ? [{ file, family: `dashboard:${prefix}` }] : [];
    }
    if (!isWithin(file, "src/lib")) return [];
    const name = file.slice("src/lib/".length);
    if (name.includes("/")) return [];
    const prefix = FORBIDDEN_TOP_LEVEL_FILE_PREFIXES.find((candidate) =>
      name.startsWith(candidate),
    );
    return prefix ? [{ file, family: `lib:${prefix}` }] : [];
  });
  const familyCounts = new Map<string, number>();
  for (const candidate of candidates) {
    familyCounts.set(
      candidate.family,
      (familyCounts.get(candidate.family) ?? 0) + 1,
    );
  }
  return candidates
    .filter((candidate) => familyCounts.get(candidate.family)! >= 3)
    .map(({ file }) => file)
    .sort();
}

export function collectArchitectureViolations(
  rootDirectory = process.cwd(),
): ArchitectureViolation[] {
  const root = path.resolve(rootDirectory);
  const sourceRoots = [
    path.join(root, "src"),
    path.join(root, "packages/ui/src"),
    path.join(root, "packages/product-ui/src"),
    ...SDK_PACKAGES.map(({ directory }) => path.join(root, directory, "src")),
  ];
  const violations: ArchitectureViolation[] = [];

  for (const absolute of sourceRoots.flatMap(walk)) {
    const relative = slash(path.relative(root, absolute));
    if (
      relative
        .split("/")
        .some((part) => part === "__tests__" || part === "generated") ||
      /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relative)
    )
      continue;
    const sourceText = readFileSync(absolute, "utf8");
    if (isGeneratedFile(relative, sourceText)) continue;

    violations.push(...typedDalConvergenceViolations(relative, sourceText));

    const addSourceRuleViolation = (
      rule: string,
      pattern: RegExp,
      message: string,
    ) => {
      const match = pattern.exec(sourceText);
      if (match?.index === undefined) return;
      violations.push({
        rule,
        source: relative,
        specifier: "<source text>",
        target: relative,
        line: sourceText.slice(0, match.index).split(/\r?\n/u).length,
        message,
      });
    };

    if (isWithin(relative, "src/lib/api-v1")) {
      addSourceRuleViolation(
        "api-v1-provider-registry",
        /\bAnalyticsProviderRegistry\b/u,
        "API v1 must use the Analytics query executor and must not reference AnalyticsProviderRegistry.",
      );
      addSourceRuleViolation(
        "api-v1-local-provider-selection",
        /\b(?:create\w*ProviderRegistry|typedQueryProvider)\b/u,
        "API v1 must not assemble provider registries or select concrete providers.",
      );
    }

    if (isWithin(relative, "src/lib/edge/analytics/interfaces")) {
      addSourceRuleViolation(
        "analytics-interface-local-provider-registry",
        /\b(?:create\w*ProviderRegistry|new\s+AnalyticsProviderRegistry|typedQueryProvider)\b/u,
        "Analytics interfaces must not create provider registries; source selection belongs in composition.",
      );
    }

    if (isWithin(relative, "src/lib/edge/analytics/composition")) {
      addSourceRuleViolation(
        "analytics-provider-audience-selection",
        /audience\s*===\s*["']api-v1["'][\s\S]{0,240}(?:provider|registry)|(?:provider|registry)[\s\S]{0,240}audience\s*===\s*["']api-v1["']/u,
        "Canonical provider selection must not depend on the API v1 audience.",
      );
      addSourceRuleViolation(
        "analytics-untyped-query-variant",
        /\bqueryMode\b/u,
        "Canonical operation variants must use their typed mode contract instead of queryMode.",
      );
    }

    if (
      relative === "src/lib/edge/analytics/contract/canonical-operation-map.ts"
    ) {
      if (
        !/Exclude<\s*QueryOperation,\s*keyof CanonicalOperationMap\s*>/u.test(
          sourceText,
        ) ||
        !/AssertNever<MissingCanonicalOperations>/u.test(sourceText)
      ) {
        violations.push({
          rule: "canonical-operation-map-missing-coverage-check",
          source: relative,
          specifier: "<source text>",
          target: relative,
          line: 1,
          message:
            "CanonicalOperationMap must assert that every QueryOperation is mapped.",
        });
      }
      addSourceRuleViolation(
        "canonical-query-index-signature",
        /readonly\s*\[\s*key\s*:\s*string\s*\]\s*:\s*unknown/u,
        "Canonical operation queries must use declared fields instead of an unknown index signature.",
      );
    }

    for (const imported of importsIn(sourceText, absolute)) {
      const resolved = resolveInternalImport(
        root,
        absolute,
        imported.specifier,
      );
      violations.push(
        ...workspaceBoundaryViolations(
          root,
          relative,
          absolute,
          imported,
          resolved,
        ),
      );
      if (!resolved) {
        const packageTarget = runtimeBoundaryPackageTarget(imported.specifier);
        if (packageTarget) {
          const source = relative;
          const target = packageTarget;
          for (const finding of ruleViolations(source, target))
            violations.push({
              ...finding,
              source,
              target,
              specifier: imported.specifier,
              line: imported.line,
            });
        }
        continue;
      }
      if (resolved.startsWith("__unresolved__/")) {
        violations.push({
          rule: "unresolved-internal-import",
          source: relative,
          specifier: imported.specifier,
          target: resolved,
          line: imported.line,
          message: "Project alias does not resolve to a source module.",
        });
        continue;
      }
      if (
        !imported.isTypeOnly &&
        relative !== "src/lib/i18n/messages.ts" &&
        (resolved === "src/lib/i18n/messages.ts" ||
          resolved === "src/lib/i18n/generated/messages.ts")
      ) {
        violations.push({
          rule: "i18n-runtime-messages-only",
          source: relative,
          specifier: imported.specifier,
          target: resolved,
          line: imported.line,
          message:
            "Runtime code must load translations via @/lib/i18n/runtime-messages instead of importing the static all-locale messages bundle.",
        });
      }
      if (
        resolved === "src/lib/db/unsafe.ts" &&
        !isAllowedUnsafeDatabaseImport(relative, imported.specifier)
      ) {
        violations.push({
          rule: "unsafe-database-import-boundary",
          source: relative,
          specifier: imported.specifier,
          target: resolved,
          line: imported.line,
          message:
            "Raw SQL helpers are limited to database internals, Analytics SQL adapters, and explicitly registered infrastructure adapters.",
        });
      }
      if (
        (isWithin(relative, "src/lib/api-v1") ||
          isWithin(relative, "src/lib/edge/analytics/interfaces/dashboard")) &&
        /src\/lib\/edge\/analytics\/(?:composition\/d1\/(?:goals|funnels)|providers\/d1\/(?:internal|resources)\/(?:goals|funnels))/u.test(
          resolved,
        )
      ) {
        violations.push({
          rule: "analytics-interface-d1-definition-repository",
          source: relative,
          specifier: imported.specifier,
          target: resolved,
          line: imported.line,
          message:
            "API v1 and Dashboard interfaces must access Goal/Funnel definitions through analytics resources composed by the runtime.",
        });
      }
      for (const finding of ruleViolations(relative, resolved)) {
        if (
          finding.rule === "production-demo-isolation" &&
          imported.kind === "dynamic" &&
          isAllowlistedDemoDynamicImport(relative, imported.specifier)
        )
          continue;
        violations.push({
          ...finding,
          source: relative,
          target: resolved,
          specifier: imported.specifier,
          line: imported.line,
        });
      }
    }
  }

  return violations.sort((left, right) =>
    `${left.source}:${left.line}:${left.rule}`.localeCompare(
      `${right.source}:${right.line}:${right.rule}`,
    ),
  );
}

function sourceFilesForDirectD1Scan(root: string): string[] {
  return walk(path.join(root, "src")).filter((absolute) => {
    const relative = slash(path.relative(root, absolute));
    return (
      !isWithin(relative, "src/lib/db") &&
      !relative
        .split("/")
        .some((part) => part === "__tests__" || part === "tests") &&
      !/\.(?:test|spec)\.[^.]+$/u.test(relative) &&
      !isGeneratedFile(relative, readFileSync(absolute, "utf8"))
    );
  });
}

function d1DatabaseAliases(source: ts.SourceFile): Set<string> {
  const aliases = new Set<string>();
  const isDatabaseExpression = (expression: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(expression))
      return isDatabaseExpression(expression.expression);
    if (ts.isAsExpression(expression) || ts.isNonNullExpression(expression))
      return isDatabaseExpression(expression.expression);
    if (ts.isIdentifier(expression)) return aliases.has(expression.text);
    if (
      ts.isPropertyAccessExpression(expression) &&
      expression.name.text === "DB"
    )
      return true;
    if (
      ts.isElementAccessExpression(expression) &&
      expression.argumentExpression &&
      ts.isStringLiteralLike(expression.argumentExpression) &&
      expression.argumentExpression.text === "DB"
    )
      return true;
    return false;
  };

  const collect = () => {
    let changed = false;
    const visit = (node: ts.Node) => {
      if (ts.isParameter(node) && node.type) {
        const typeText = node.type.getText(source);
        if (/\bD1Database(?:Session)?\b/u.test(typeText)) {
          if (ts.isIdentifier(node.name) && !aliases.has(node.name.text)) {
            aliases.add(node.name.text);
            changed = true;
          }
        }
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (
          ts.isIdentifier(node.name) &&
          isDatabaseExpression(node.initializer) &&
          !aliases.has(node.name.text)
        ) {
          aliases.add(node.name.text);
          changed = true;
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const element of node.name.elements) {
            const propertyName = element.propertyName ?? element.name;
            if (
              ts.isIdentifier(propertyName) &&
              propertyName.text === "DB" &&
              ts.isIdentifier(element.name) &&
              !aliases.has(element.name.text)
            ) {
              aliases.add(element.name.text);
              changed = true;
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return changed;
  };
  while (collect()) {
    // Resolve short local alias chains such as `const database = db`.
  }
  return aliases;
}

function directD1Accesses(root: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const absolute of sourceFilesForDirectD1Scan(root)) {
    const relative = slash(path.relative(root, absolute));
    const sourceText = readFileSync(absolute, "utf8");
    const source = ts.createSourceFile(
      absolute,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      absolute.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const aliases = d1DatabaseAliases(source);
    const isDatabaseExpression = (expression: ts.Expression): boolean => {
      if (ts.isParenthesizedExpression(expression))
        return isDatabaseExpression(expression.expression);
      if (ts.isAsExpression(expression) || ts.isNonNullExpression(expression))
        return isDatabaseExpression(expression.expression);
      if (ts.isIdentifier(expression)) return aliases.has(expression.text);
      if (
        ts.isPropertyAccessExpression(expression) &&
        expression.name.text === "DB"
      )
        return true;
      if (
        ts.isElementAccessExpression(expression) &&
        expression.argumentExpression &&
        ts.isStringLiteralLike(expression.argumentExpression) &&
        expression.argumentExpression.text === "DB"
      )
        return true;
      return false;
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        const name = ts.isPropertyAccessExpression(expression)
          ? expression.name.text
          : ts.isElementAccessExpression(expression) &&
              expression.argumentExpression &&
              ts.isStringLiteralLike(expression.argumentExpression)
            ? expression.argumentExpression.text
            : null;
        const receiver =
          ts.isPropertyAccessExpression(expression) ||
          ts.isElementAccessExpression(expression)
            ? expression.expression
            : null;
        if (
          receiver &&
          (name === "prepare" || name === "batch" || name === "exec") &&
          isDatabaseExpression(receiver)
        ) {
          counts.set(relative, (counts.get(relative) ?? 0) + 1);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return counts;
}

export function directD1AccessViolations(
  rootDirectory = process.cwd(),
): ArchitectureViolation[] {
  const root = path.resolve(rootDirectory);
  const actual = directD1Accesses(root);
  const violations: ArchitectureViolation[] = [];

  for (const [source, count] of actual) {
    violations.push({
      rule: "direct-d1-access-forbidden",
      source,
      specifier: "DB.prepare/batch/exec",
      target: source,
      line: 1,
      message: `${count} direct D1 access(es) remain outside src/lib/db; route them through DatabaseRuntime.`,
    });
  }
  return violations;
}

function legacyBaselineFileViolations(root: string): ArchitectureViolation[] {
  const baselinePath = path.join(
    root,
    "scripts/direct-d1-access-baseline.json",
  );
  if (statSync(baselinePath, { throwIfNoEntry: false })?.isFile()) {
    return [
      {
        rule: "direct-d1-access-baseline-forbidden",
        source: "scripts/direct-d1-access-baseline.json",
        specifier: "legacy baseline",
        target: "scripts/direct-d1-access-baseline.json",
        line: 1,
        message:
          "Remove the legacy direct-D1 baseline; all direct D1 access is forbidden.",
      },
    ];
  }
  return [];
}

function printFileSizeWarnings(root: string): void {
  for (const absolute of walk(path.join(root, "src"))) {
    const relative = slash(path.relative(root, absolute));
    if (
      relative
        .split("/")
        .some((part) => part === "__tests__" || part === "generated")
    )
      continue;
    const sourceText = readFileSync(absolute, "utf8");
    if (isGeneratedFile(relative, sourceText)) continue;
    const size = statSync(absolute).size;
    if (size < 20 * 1024) continue;
    const level =
      size >= 60 * 1024
        ? "review required"
        : size >= 40 * 1024
          ? "structural review"
          : "assess splitting";
    console.warn(
      `Architecture size warning (${level}): ${relative} is ${(size / 1024).toFixed(1)} KiB`,
    );
  }
}

const ROUTE_LOADER_COMPONENT_ALLOWLIST: ReadonlyArray<{
  readonly target: string;
  readonly exportName: string;
}> = [
  {
    target: "src/components/query-client-provider.tsx",
    exportName: "getBrowserQueryClient",
  },
];

const ROUTE_PRELOAD_HOOK_NAMES = new Set(["loader", "beforeLoad", "head"]);

function isAllowedRouteLoaderComponentImport(
  target: string,
  exportName: string,
): boolean {
  return ROUTE_LOADER_COMPONENT_ALLOWLIST.some(
    (entry) => entry.target === target && entry.exportName === exportName,
  );
}

function collectBindingNames(binding: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(binding)) {
    out.add(binding.text);
    return;
  }
  for (const element of binding.elements) {
    if (ts.isOmittedExpression(element)) continue;
    collectBindingNames(element.name, out);
  }
}

function collectStatementBindings(
  statements: readonly ts.Statement[],
  out: Set<string>,
): void {
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        collectBindingNames(declaration.name, out);
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      out.add(statement.name.text);
    }
  }
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (true) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function isRouteOptionsCall(node: ts.CallExpression): boolean {
  const callee = unwrapExpression(node.expression);
  if (ts.isIdentifier(callee) && callee.text === "createRootRoute") {
    return true;
  }
  if (ts.isCallExpression(callee)) {
    const inner = unwrapExpression(callee.expression);
    if (
      ts.isIdentifier(inner) &&
      (inner.text === "createFileRoute" ||
        inner.text === "createRootRouteWithContext")
    ) {
      return true;
    }
  }
  return false;
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    const expr = unwrapExpression(name.expression);
    if (ts.isStringLiteralLike(expr)) return expr.text;
  }
  return null;
}

export function routeLoaderUiIsolationViolations(
  rootDirectory = process.cwd(),
): ArchitectureViolation[] {
  const root = path.resolve(rootDirectory);
  const routesDir = path.join(root, "src", "routes");
  if (!statSync(routesDir, { throwIfNoEntry: false })?.isDirectory()) {
    return [];
  }

  const violations: ArchitectureViolation[] = [];

  for (const absolute of walk(routesDir)) {
    const relative = slash(path.relative(root, absolute));
    if (
      relative
        .split("/")
        .some((part) => part === "__tests__" || part === "generated") ||
      relative.endsWith(".test.ts") ||
      relative.endsWith(".test.tsx")
    ) {
      continue;
    }

    const sourceText = readFileSync(absolute, "utf8");
    if (isGeneratedFile(relative, sourceText)) continue;

    const source = ts.createSourceFile(
      absolute,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      absolute.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    const componentImports = new Map<
      string,
      { specifier: string; target: string; exportName: string }
    >();
    const localDeclarations = new Map<string, ts.Node>();
    const localConstExpressions = new Map<string, ts.Expression>();

    for (const statement of source.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.importClause &&
        !statement.importClause.isTypeOnly
      ) {
        const specifier = statement.moduleSpecifier.text;
        const target = resolveInternalImport(root, absolute, specifier);
        if (!target || !isWithin(target, "src/components")) continue;
        const clause = statement.importClause;
        if (clause.name) {
          componentImports.set(clause.name.text, {
            specifier,
            target,
            exportName: "default",
          });
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            componentImports.set(clause.namedBindings.name.text, {
              specifier,
              target,
              exportName: "*",
            });
          } else {
            for (const element of clause.namedBindings.elements) {
              if (element.isTypeOnly) continue;
              componentImports.set(element.name.text, {
                specifier,
                target,
                exportName: (element.propertyName ?? element.name).text,
              });
            }
          }
        }
      } else if (ts.isFunctionDeclaration(statement) && statement.name) {
        localDeclarations.set(statement.name.text, statement);
      } else if (ts.isVariableStatement(statement)) {
        const isConst =
          (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer) {
            localDeclarations.set(
              declaration.name.text,
              declaration.initializer,
            );
            if (isConst) {
              localConstExpressions.set(
                declaration.name.text,
                declaration.initializer,
              );
            }
          }
        }
      }
    }

    const hasDisallowedComponentImport = Array.from(
      componentImports.values(),
    ).some(
      (imported) =>
        !isAllowedRouteLoaderComponentImport(
          imported.target,
          imported.exportName,
        ),
    );
    if (!hasDisallowedComponentImport) continue;

    const reported = new Set<string>();
    const checkHook = (hookName: string, hookNode: ts.Node) => {
      const visitedHelpers = new Set<string>();

      const inspect = (node: ts.Node, shadowed: ReadonlySet<string>): void => {
        if (ts.isTypeNode(node)) return;

        if (ts.isIdentifier(node)) {
          if (shadowed.has(node.text)) return;
          const imported = componentImports.get(node.text);
          if (imported) {
            if (
              isAllowedRouteLoaderComponentImport(
                imported.target,
                imported.exportName,
              )
            ) {
              return;
            }
            const line =
              source.getLineAndCharacterOfPosition(node.getStart(source)).line +
              1;
            const key = `${hookName}:${line}:${node.text}:${imported.specifier}`;
            if (reported.has(key)) return;
            reported.add(key);
            violations.push({
              rule: "route-loader-ui-isolation",
              source: relative,
              specifier: imported.specifier,
              target: imported.target,
              line,
              message: `Route ${hookName} references "${node.text}" statically imported from ${imported.target}. Extract data-only helpers or query options into src/lib/ so TanStack Start route splitting does not hoist UI modules into the client entry chunk.`,
            });
            return;
          }
          const localHelper = localDeclarations.get(node.text);
          if (localHelper && !visitedHelpers.has(node.text)) {
            visitedHelpers.add(node.text);
            inspect(localHelper, new Set());
          }
          return;
        }

        if (
          ts.isBlock(node) ||
          ts.isCaseClause(node) ||
          ts.isDefaultClause(node)
        ) {
          const next = new Set(shadowed);
          collectStatementBindings(node.statements, next);
          if (ts.isCaseClause(node)) inspect(node.expression, shadowed);
          for (const statement of node.statements) inspect(statement, next);
          return;
        }

        if (
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isGetAccessorDeclaration(node) ||
          ts.isSetAccessorDeclaration(node)
        ) {
          const next = new Set(shadowed);
          if (
            (ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) &&
            node.name
          ) {
            next.add(node.name.text);
          }
          for (const parameter of node.parameters) {
            collectBindingNames(parameter.name, next);
          }
          for (const parameter of node.parameters) {
            if (parameter.initializer) inspect(parameter.initializer, next);
          }
          if (node.body) inspect(node.body, next);
          return;
        }

        if (ts.isCatchClause(node)) {
          const next = new Set(shadowed);
          if (node.variableDeclaration) {
            collectBindingNames(node.variableDeclaration.name, next);
          }
          inspect(node.block, next);
          return;
        }

        if (
          ts.isForStatement(node) ||
          ts.isForInStatement(node) ||
          ts.isForOfStatement(node)
        ) {
          const next = new Set(shadowed);
          if (
            node.initializer &&
            ts.isVariableDeclarationList(node.initializer)
          ) {
            for (const declaration of node.initializer.declarations) {
              collectBindingNames(declaration.name, next);
            }
          }
          ts.forEachChild(node, (child) => inspect(child, next));
          return;
        }

        if (ts.isVariableDeclaration(node)) {
          if (
            ts.isObjectBindingPattern(node.name) ||
            ts.isArrayBindingPattern(node.name)
          ) {
            inspect(node.name, shadowed);
          }
          if (node.initializer) inspect(node.initializer, shadowed);
          return;
        }

        if (ts.isBindingElement(node)) {
          if (
            node.propertyName &&
            ts.isComputedPropertyName(node.propertyName)
          ) {
            inspect(node.propertyName.expression, shadowed);
          }
          if (
            ts.isObjectBindingPattern(node.name) ||
            ts.isArrayBindingPattern(node.name)
          ) {
            inspect(node.name, shadowed);
          }
          if (node.initializer) inspect(node.initializer, shadowed);
          return;
        }

        if (ts.isPropertyAccessExpression(node)) {
          inspect(node.expression, shadowed);
          return;
        }

        if (ts.isPropertyAssignment(node)) {
          if (ts.isComputedPropertyName(node.name)) {
            inspect(node.name.expression, shadowed);
          }
          inspect(node.initializer, shadowed);
          return;
        }

        if (ts.isShorthandPropertyAssignment(node)) {
          inspect(node.name, shadowed);
          if (node.objectAssignmentInitializer) {
            inspect(node.objectAssignmentInitializer, shadowed);
          }
          return;
        }

        if (ts.isJsxAttribute(node)) {
          if (node.initializer) inspect(node.initializer, shadowed);
          return;
        }

        if (ts.isLabeledStatement(node)) {
          inspect(node.statement, shadowed);
          return;
        }

        if (ts.isBreakOrContinueStatement(node) || ts.isMetaProperty(node)) {
          return;
        }

        if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
          inspect(node.expression, shadowed);
          return;
        }

        if (ts.isTypeAssertionExpression(node)) {
          inspect(node.expression, shadowed);
          return;
        }

        ts.forEachChild(node, (child) => inspect(child, shadowed));
      };

      inspect(hookNode, new Set());
    };

    const reportUnsupportedOptions = (node: ts.Node, reason: string) => {
      const line =
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const snippet = node.getText(source).replace(/\s+/g, " ").slice(0, 80);
      const key = `unsupported:${line}:${snippet}`;
      if (reported.has(key)) return;
      reported.add(key);
      violations.push({
        rule: "route-loader-ui-isolation",
        source: relative,
        specifier: snippet,
        target: relative,
        line,
        message: `Route options expression (${reason}) cannot be statically verified for loader/beforeLoad/head UI isolation while static src/components imports are present. Use a literal route options object or statically resolvable local const options/spreads.`,
      });
    };

    const inspectRouteOptions = (
      expr: ts.Expression,
      visitedOptions: ReadonlySet<string>,
      diagnosticNode: ts.Node,
    ): void => {
      const unwrapped = unwrapExpression(expr);

      if (ts.isObjectLiteralExpression(unwrapped)) {
        for (const prop of unwrapped.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const name = propertyNameText(prop.name);
            if (name) {
              if (ROUTE_PRELOAD_HOOK_NAMES.has(name)) {
                checkHook(name, prop.initializer);
              }
            } else if (ts.isComputedPropertyName(prop.name)) {
              reportUnsupportedOptions(prop, "dynamic computed property name");
            }
          } else if (ts.isMethodDeclaration(prop)) {
            const name = propertyNameText(prop.name);
            if (name) {
              if (ROUTE_PRELOAD_HOOK_NAMES.has(name)) {
                checkHook(name, prop);
              }
            } else if (ts.isComputedPropertyName(prop.name)) {
              reportUnsupportedOptions(prop, "dynamic computed method name");
            }
          } else if (ts.isGetAccessorDeclaration(prop)) {
            const name = propertyNameText(prop.name);
            if (name) {
              if (ROUTE_PRELOAD_HOOK_NAMES.has(name)) {
                checkHook(name, prop);
              }
            } else if (ts.isComputedPropertyName(prop.name)) {
              reportUnsupportedOptions(prop, "dynamic computed accessor name");
            }
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            const name = prop.name.text;
            if (ROUTE_PRELOAD_HOOK_NAMES.has(name)) {
              checkHook(name, prop.name);
            }
          } else if (ts.isSpreadAssignment(prop)) {
            inspectRouteOptions(prop.expression, visitedOptions, prop);
          }
        }
        return;
      }

      if (ts.isIdentifier(unwrapped)) {
        if (visitedOptions.has(unwrapped.text)) return;
        const localConst = localConstExpressions.get(unwrapped.text);
        if (localConst) {
          const nextVisited = new Set(visitedOptions);
          nextVisited.add(unwrapped.text);
          inspectRouteOptions(localConst, nextVisited, diagnosticNode);
          return;
        }
        reportUnsupportedOptions(
          diagnosticNode,
          `non-local or non-const identifier "${unwrapped.text}"`,
        );
        return;
      }

      reportUnsupportedOptions(
        diagnosticNode,
        `unsupported ${ts.SyntaxKind[unwrapped.kind]}`,
      );
    };

    const visitRouteCalls = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        isRouteOptionsCall(node) &&
        node.arguments.length > 0
      ) {
        const optionsArg = node.arguments[0]!;
        inspectRouteOptions(optionsArg, new Set(), optionsArg);
      }
      ts.forEachChild(node, visitRouteCalls);
    };

    visitRouteCalls(source);
  }

  return violations;
}

export function runArchitectureCheck(rootDirectory = process.cwd()): number {
  const root = path.resolve(rootDirectory);
  const violations = [
    ...collectArchitectureViolations(root),
    ...directD1AccessViolations(root),
    ...legacyBaselineFileViolations(root),
    ...routeLoaderUiIsolationViolations(root),
  ];
  const errors = violations.filter((violation) => !isAllowlisted(violation));
  const legacy = violations.filter(isAllowlisted);
  const prefixFiles = detectForbiddenPrefixFiles(
    walk(path.join(root, "src", "lib")).map((file) =>
      slash(path.relative(root, file)),
    ),
  );

  printFileSizeWarnings(root);
  for (const violation of legacy)
    console.warn(
      `Legacy architecture exception: ${violation.source}:${violation.line} -> ${violation.specifier} (${violation.rule}); remove it per its allowlist TODO.`,
    );
  for (const violation of errors)
    console.error(
      `Architecture violation ${violation.rule}: ${violation.source}:${violation.line} -> ${violation.specifier}: ${violation.message}`,
    );
  for (const file of prefixFiles)
    console.error(
      `Architecture violation forbidden-prefix-file: ${file}: new top-level lib files must be grouped by subsystem.`,
    );

  if (errors.length || prefixFiles.length) {
    console.error(
      `Architecture check failed: ${errors.length} new/unallowlisted boundary violation(s), ${prefixFiles.length} forbidden prefix file(s).`,
    );
    return 1;
  }
  console.log(
    `Architecture check passed (${legacy.length} exact legacy exception(s)).`,
  );
  return 0;
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry && fileURLToPath(import.meta.url) === entry) {
  process.exitCode = runArchitectureCheck();
}
