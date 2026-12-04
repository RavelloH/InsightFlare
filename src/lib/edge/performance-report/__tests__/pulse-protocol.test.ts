import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  QUERY_REGISTRY,
  QUERY_VARIANTS,
  UNKNOWN_QUERY_ID,
} from "@/lib/edge/analytics-engine/query-registry";
import { apiApp } from "@/lib/hono/app";

const root = process.env.PULSE_PROTOCOL_CHECK_ROOT;
const suite = root ? describe : describe.skip;
const sender = (path: string) => readFileSync(resolve(path), "utf8");
const receiver = (path: string) =>
  readFileSync(resolve(root!, "src/protocol", path), "utf8");
const parse = (source: string) =>
  ts.createSourceFile("protocol.ts", source, ts.ScriptTarget.Latest, true);
const printer = ts.createPrinter({
  removeComments: true,
  newLine: ts.NewLineKind.LineFeed,
});
function normalized(source: string) {
  // Compare syntax, not format or line endings. Trailing commas in lists are
  // irrelevant to this source snapshot comparison.
  const printed = printer.printFile(parse(source));
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    printed,
  );
  const tokens: Array<{ kind: ts.SyntaxKind; value: string }> = [];
  for (
    let kind = scanner.scan();
    kind !== ts.SyntaxKind.EndOfFileToken;
    kind = scanner.scan()
  )
    tokens.push({
      kind,
      value:
        kind === ts.SyntaxKind.StringLiteral
          ? scanner.getTokenValue()
          : scanner.getTokenText(),
    });
  return tokens.filter(
    (token, i) =>
      !(
        token.kind === ts.SyntaxKind.CommaToken &&
        [
          ts.SyntaxKind.CloseBraceToken,
          ts.SyntaxKind.CloseBracketToken,
          ts.SyntaxKind.CloseParenToken,
        ].includes(tokens[i + 1]?.kind ?? ts.SyntaxKind.Unknown)
      ),
  );
}
function declaration(source: string, name: string) {
  const file = parse(source);
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
      return statement.getText(file);
    if (
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        (d) => ts.isIdentifier(d.name) && d.name.text === name,
      )
    )
      return statement.getText(file);
  }
  throw new Error("Missing protocol declaration: " + name);
}
function initializer(source: string, name: string) {
  for (const statement of parse(source).statements) {
    if (ts.isVariableStatement(statement)) {
      const variable = statement.declarationList.declarations.find(
        (d) => ts.isIdentifier(d.name) && d.name.text === name,
      );
      if (variable?.initializer) return variable.initializer;
    }
  }
  throw new Error("Missing protocol initializer: " + name);
}
function strings(node: ts.Expression): string[] {
  if (ts.isAsExpression(node)) return strings(node.expression);
  if (ts.isNewExpression(node) && node.arguments?.length === 1)
    return strings(node.arguments[0]!);
  if (!ts.isArrayLiteralExpression(node))
    throw new Error("Expected literal array");
  return node.elements.map((item) => {
    if (!ts.isStringLiteral(item)) throw new Error("Expected literal string");
    return item.text;
  });
}
suite("Pulse receiver protocol compatibility", () => {
  it("accepts all sender routes and registered query identifiers", () => {
    const routes = new Set(JSON.parse(receiver("routes.json")) as string[]);
    const missingRoutes = [
      ...new Set(
        apiApp.routes
          .filter((r) => r.path.startsWith("/") && r.path !== "*")
          .map((r) => "api:" + r.path),
      ),
    ].filter((r) => !routes.has(r));
    const registry = receiver("registry.ts"),
      queries = new Set(strings(initializer(registry, "QUERY_REGISTRY")));
    expect(
      missingRoutes,
      "Update Pulse route allowlist before releasing the sender",
    ).toEqual([]);
    expect(
      [...QUERY_REGISTRY.keys()].filter((id) => !queries.has(id)),
      "Update Pulse query registry",
    ).toEqual([]);
    expect(strings(initializer(registry, "QUERY_VARIANTS"))).toEqual([
      ...QUERY_VARIANTS,
    ]);
    const unknown = initializer(registry, "UNKNOWN_QUERY_ID");
    expect(ts.isStringLiteral(unknown) && unknown.text).toBe(UNKNOWN_QUERY_ID);
  });
  it("matches the V1 validator, safe decoder and vocabulary snapshot", () => {
    const schema = sender("src/lib/edge/performance-report/protocol.ts")
      .replace("@/lib/edge/analytics-engine/query-registry", "./registry.js")
      .replace(
        "@/lib/edge/observability/error-diagnostics",
        "./error-diagnostics.js",
      )
      .replace('"./ae"', '"./vocabulary.js"')
      .replace('"./do"', '"./vocabulary.js"')
      .replace('"./identity"', '"./vocabulary.js"');
    expect(
      normalized(schema),
      "Protocol validator changed; synchronize receiver before release",
    ).toEqual(normalized(receiver("schema.ts")));
    const diagnostic = sender(
      "src/lib/edge/observability/error-diagnostics.ts",
    ).replace("@/lib/edge/analytics-engine/query-registry", "./registry.js");
    expect(normalized(diagnostic), "Safe error decoder changed").toEqual(
      normalized(receiver("error-diagnostics.ts")),
    );
    const vocab = receiver("vocabulary.ts");
    for (const [path, name] of [
      ["ae.ts", "NON_API_ROUTES"],
      ["ae.ts", "safeReportRoute"],
      ["do.ts", "DO_REPORT_METRICS"],
      ["identity.ts", "safeBuildVersion"],
    ])
      expect(
        normalized(
          declaration(sender("src/lib/edge/performance-report/" + path), name),
        ),
        name + " changed",
      ).toEqual(normalized(declaration(vocab, name)));
  });
});
