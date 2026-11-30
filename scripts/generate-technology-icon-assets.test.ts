import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BROWSER_MONOCHROME_ICON_KEYS,
  OS_MONOCHROME_ICON_KEYS,
  resolveBrowserIconKey,
  resolveBrowserIconUrl,
  resolveOsIconKey,
  resolveOsIconUrl,
} from "@insightflare/product-ui/icons";
import { describe, expect, it } from "vitest";

import {
  ALL_BROWSERS,
  ALL_OS,
  BROWSER_MARKET_WEIGHTS,
} from "../src/lib/demo/realtime/dimension-pools";
import { generateTechnologyIconAssets } from "./generate-technology-icon-assets";

describe("technology icons", () => {
  it("covers every browser and operating system in the Demo dimension pools", () => {
    for (const browser of new Set([
      ...ALL_BROWSERS,
      ...BROWSER_MARKET_WEIGHTS.map(({ label }) => label),
    ])) {
      expect(resolveBrowserIconKey(browser), browser).not.toBe("unknown");
    }
    for (const os of ALL_OS) {
      expect(resolveOsIconKey(os), os).not.toBe("unknown");
    }
  });
  it.each([
    ["115", "115"],
    ["115 Browser", "115"],
    ["Catsxp", "catsxp"],
    ["AVG Secure Browser", "avg-secure-browser"],
    ["XiaoMiBrowser", "miui"],
    ["Mi Browser", "miui"],
    ["Mi Browser 19.0", "miui"],
    ["MiBrowser", "miui"],
    ["  MI BROWSER  ", "miui"],
    ["Quark", "quark"],
    ["WebKit", "webkit"],
    ["Vivo Browser", "vivo"],
    ["Smart Lenovo Browser", "lenovo"],
    ["HeyTap", "heytap"],
    ["Line", "line"],
    ["Baidu", "baidu"],
    ["GSA", "gsa"],
    ["Sogou Explorer", "sogou"],
    ["SLBrowser", "lenovo"],
    ["Electron", "electron"],
    ["Quetta", "quetta"],
    ["Bing", "bing"],
    ["Zalo", "zalo"],
    ["Norton Private Browser", "norton"],
    ["HiBrowser", "hi-browser"],
    ["Firefox Focus", "firefox-focus"],
    ["Floorp", "floorp"],
    ["Edge WebView2", "edge-chromium"],
    ["Chrome Headless", "chrome"],
    ["Android WebView", "android-webview"],
    ["Chrome WebView", "chromium-webview"],
    ["Edge Chromium", "edge-chromium"],
    ["Edge Mobile iOS", "edge-ios"],
    ["Microsoft Edge", "edge-chromium"],
    ["Chrome Mobile iOS", "crios"],
    ["Firefox Mobile iOS", "fxios"],
    ["iOS WebView", "ios-webview"],
    ["Internet Explorer 11", "ie"],
    ["Arc 1.0", "arc"],
    ["Opera Mini 1", "opera-mini"],
    ["Opera GX 1", "opera-gx"],
    ["Opera 1", "opera"],
    ["Samsung Internet", "samsung"],
    ["UC Browser", "uc"],
    ["QQ Browser", "qq"],
    ["DuckDuckGo Browser", "duckduckgo"],
    ["WeChat Browser", "wechat"],
    ["Vivaldi 6", "vivaldi"],
    ["Huawei Browser", "huawei"],
    ["Honor Browser", "honor"],
    ["MIUI Browser", "miui"],
    ["Android Browser", "android"],
    ["Fennec", "firefox"],
    ["Firefox 120", "firefox"],
    ["Mobile Safari", "safari"],
    ["Brave Browser", "brave"],
    ["Chromium 120", "chromium"],
    ["Chrome 120", "chrome"],
    ["Facebook App", "facebook"],
    ["Instagram App", "instagram"],
    ["KakaoTalk App", "kakaotalk"],
    ["Yandex Browser", "yandexbrowser"],
    ["Silk Browser", "silk"],
    ["Searchbot 1", "searchbot"],
    ["curl 1", "curl"],
    ["AOL Browser", "aol"],
    ["Beaker Browser", "beaker"],
    ["BlackBerry Browser", "blackberry"],
    ["Tor Browser 1", "tor-browser"],
    ["LibreWolf 1", "librewolf"],
    ["Ecosia Browser", "ecosia"],
    ["", "unknown"],
    ["Waterfox", "waterfox"],
    ["Whale", "whale"],
    ["__proto__", "unknown"],
  ])("maps browser %s to %s", (value, key) => {
    expect(resolveBrowserIconKey(value)).toBe(key);
    expect(resolveBrowserIconUrl(key)).toMatch(/[.]svg(?:[?].*)?$/);
  });
  it.each([
    ["OpenHarmony", "open-harmony"],
    ["OpenHarmony 7.0", "open-harmony"],
    ["OpenHarmony 6.1", "open-harmony"],
    ["Xbox", "xbox"],
    ["iPhone", "ios"],
    ["iPad", "ios"],
    ["Nintendo", "nintendo"],
    ["Nintendo Switch", "nintendo-switch"],
    ["PlayStation 4", "playstation"],
    ["Symbian 9.4", "symbian"],
    ["Symbian", "symbian"],
    ["Windows 11", "windows-11"],
    ["Windows 10", "windows-10"],
    ["Windows 8.1", "windows-8-1"],
    ["Windows 8", "windows-8"],
    ["Windows 7", "windows-7"],
    ["Windows Vista", "windows-vista"],
    ["Windows XP", "windows-xp"],
    ["Windows 2000", "windows-2000"],
    ["Windows 98", "windows-98"],
    ["Windows 95", "windows-95"],
    ["Windows ME", "windows-me"],
    ["Windows Mobile", "windows-mobile"],
    ["Windows Server 2003", "windows-server-2003"],
    ["Windows", "windows-10"],
    ["macOS 15", "mac-os"],
    ["OS X 10", "mac-os"],
    ["Darwin 20", "mac-os"],
    ["iOS 18", "ios"],
    ["Android 15", "android-os"],
    ["Chrome OS", "chrome-os"],
    ["Chromium OS", "chrome-os"],
    ["Amazon OS 1", "amazon-os"],
    ["BlackBerry OS", "blackberry-os"],
    ["OpenBSD 7", "open-bsd"],
    ["QNX 1", "qnx"],
    ["OS/2 1", "os-2"],
    ["BeOS 1", "beos"],
    ["SunOS", "sun-os"],
    ["Linux 1", "linux"],
    ["HarmonyOS 5", "harmony-os"],
    ["FreeBSD 15", "free-bsd"],
    ["Ubuntu 26", "ubuntu"],
    ["Debian 13", "debian"],
    ["Arch Linux", "arch-linux"],
    ["Linux Mint", "linux-mint"],
    ["KaiOS 3", "kai-os"],
    ["LineageOS 23", "lineage-os"],
    ["Fedora 42", "fedora"],
    ["CentOS 10", "linux"],
    ["", "unknown"],
    ["__proto__", "unknown"],
  ])("maps OS %s to %s", (value, key) => {
    expect(resolveOsIconKey(value)).toBe(key);
    expect(resolveOsIconUrl(key)).toMatch(/[.]svg(?:[?].*)?$/);
  });
  it("shares identical artwork and handles unknown values safely", () => {
    expect(resolveBrowserIconUrl("crios")).toBe(
      resolveBrowserIconUrl("chrome"),
    );
    expect(resolveBrowserIconUrl("chromium")).not.toBe(
      resolveBrowserIconUrl("chrome"),
    );
    expect(resolveBrowserIconUrl("__proto__")).toBe(
      resolveBrowserIconUrl("unknown"),
    );
    expect(resolveOsIconUrl("unknown")).toBe(resolveBrowserIconUrl("unknown"));
    expect(resolveOsIconUrl("__proto__")).toBe(resolveOsIconUrl("unknown"));
    expect(resolveOsIconUrl("ios")).toBe(resolveOsIconUrl("mac-os"));
    expect(BROWSER_MONOCHROME_ICON_KEYS.has("blackberry")).toBe(true);
    expect(BROWSER_MONOCHROME_ICON_KEYS.has("chrome")).toBe(false);
    expect(OS_MONOCHROME_ICON_KEYS.has("harmony-os")).toBe(true);
    expect(OS_MONOCHROME_ICON_KEYS.has("windows-11")).toBe(false);
  });
  it("generates canonical SVGs and legacy URLs from the same files", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "insightflare-technology-"),
    );
    try {
      await generateTechnologyIconAssets(directory);
      const browser = path.join(directory, "images", "browser");
      const osIcons = path.join(directory, "images", "os");
      const chrome = await readFile(path.join(browser, "chrome.svg"), "utf8");
      expect(chrome).toContain("<svg");
      expect(await readFile(path.join(browser, "crios.svg"), "utf8")).toBe(
        chrome,
      );
      expect(await readFile(path.join(osIcons, "unknown.svg"), "utf8")).toBe(
        await readFile(path.join(browser, "unknown.svg"), "utf8"),
      );
      expect(
        await readFile(path.join(osIcons, "harmony-os.svg"), "utf8"),
      ).toContain("<svg");
      expect(
        (await readdir(browser)).every((name) => name.endsWith(".svg")),
      ).toBe(true);
      expect(
        (await readdir(osIcons)).every((name) => name.endsWith(".svg")),
      ).toBe(true);
      // Build output uses real files, not a data URL.
      const asset = resolveBrowserIconUrl("chrome");
      if (asset.startsWith("file:"))
        expect(await readFile(fileURLToPath(asset), "utf8")).toBe(chrome);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
