import { execFileSync } from "node:child_process";

import {
  createP3Matrix,
  summarizeP3Matrix,
} from "../../e2e/support/p3-canvas-matrix";

const mode = process.argv[2] ?? null;
if (mode !== null && mode !== "demo-worker" && mode !== "authenticated") {
  throw new Error(
    "Usage: pnpm exec tsx scripts/e2e/p3-canvas-matrix.ts [demo-worker|authenticated]",
  );
}
const git = (args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", timeout: 15_000 }).trim();
const matrix = createP3Matrix(
  {
    sha: git(["rev-parse", "HEAD"]),
    clean: git(["status", "--porcelain=v1"]) === "",
  },
  mode,
);
process.stdout.write(
  JSON.stringify({ ...matrix, summary: summarizeP3Matrix(matrix) }, null, 2) +
    "\n",
);
