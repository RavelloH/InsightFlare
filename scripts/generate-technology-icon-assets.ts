import { copyFile, cp, mkdir } from "node:fs/promises";
import path from "node:path";

const legacyAliases: Readonly<Record<string, string>> = {
  "browser/android-webview.svg": "browser/android.svg",
  "os/blackberry-os.svg": "browser/blackberry.svg",
  "browser/crios.svg": "browser/chrome.svg",
  "browser/edge-ios.svg": "browser/edge-chromium.svg",
  "browser/edge.svg": "browser/edge-chromium.svg",
  "browser/fxios.svg": "browser/firefox.svg",
  "browser/ios-webview.svg": "browser/ios.svg",
  "os/ios.svg": "browser/ios.svg",
  "os/mac-os.svg": "browser/ios.svg",
  "os/amazon-os.svg": "browser/silk.svg",
  "os/unknown.svg": "browser/unknown.svg",
  "os/windows-8-1.svg": "os/windows-10.svg",
  "os/windows-8.svg": "os/windows-10.svg",
  "os/windows-mobile.svg": "os/windows-10.svg",
  "os/windows-2000.svg": "os/windows-95.svg",
  "os/windows-7.svg": "os/windows-95.svg",
  "os/windows-98.svg": "os/windows-95.svg",
  "os/windows-me.svg": "os/windows-95.svg",
  "os/windows-server-2003.svg": "os/windows-95.svg",
  "os/windows-vista.svg": "os/windows-95.svg",
  "os/windows-xp.svg": "os/windows-95.svg",
};

/** One canonical source for both the npm package and app static SVG URLs. */
export async function generateTechnologyIconAssets(publicDir: string) {
  for (const category of ["browser", "os"]) {
    const source = path.resolve(
      import.meta.dirname,
      "../packages/product-ui/src/assets",
      category,
    );
    const target = path.join(publicDir, "images", category);
    await mkdir(target, { recursive: true });
    await cp(source, target, { recursive: true });
  }
  // Preserve existing public URLs, but registry lookups use the canonical file.
  for (const [alias, canonical] of Object.entries(legacyAliases)) {
    await copyFile(
      path.join(publicDir, "images", canonical),
      path.join(publicDir, "images", alias),
    );
  }
}
