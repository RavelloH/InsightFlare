import { builtinEnvironments, type Environment } from "vitest/runtime";

/** SDK tests exercise a browser DOM but also load actual built files with
 * Node filesystem/esbuild helpers. Preserve Happy DOM setup/teardown while
 * using Vite's SSR module resolution for those Node imports. */
const dom = builtinEnvironments["happy-dom"];
export default {
  ...dom,
  name: "tracker-dom-ssr",
  viteEnvironment: "ssr",
} satisfies Environment;
