import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/** Workers import the file as a module; Node has to compile it. */
export default new WebAssembly.Module(
  readFileSync(
    createRequire(import.meta.url).resolve(
      "@jitl/quickjs-wasmfile-release-sync/wasm",
    ),
  ),
);
