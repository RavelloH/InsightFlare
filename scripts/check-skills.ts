#!/usr/bin/env tsx

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { createScriptLogger } from "./shared/logger";
import {
  renderSkillsManifest,
  serializeSkillsManifest,
  SKILLS_OUTPUT_PATH,
  validateSkillsManifestScopes,
} from "./skills-manifest";

const root = resolve(import.meta.dirname, "..");
const rlog = createScriptLogger();

function appVersion(): string {
  return JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
    .version;
}

const rendered = renderSkillsManifest(appVersion());
const expected = serializeSkillsManifest(rendered);
const actual = readFileSync(SKILLS_OUTPUT_PATH, "utf8");

let hasErrors = false;

if (actual !== expected) {
  rlog.error(
    "docs/skills.json is stale. Run pnpm run generate:skills and commit the generated artifact.",
  );
  hasErrors = true;
}

const scopeIssues = validateSkillsManifestScopes(rendered);
if (scopeIssues.length > 0) {
  rlog.error("Skills manifest API key scope parity check failed:");
  for (const issue of scopeIssues) {
    rlog.error(`- ${issue}`);
  }
  hasErrors = true;
}

if (hasErrors) {
  process.exitCode = 1;
} else {
  rlog.success(
    "Skills manifest is synchronized with its template and API_KEY_SCOPES.",
  );
}
