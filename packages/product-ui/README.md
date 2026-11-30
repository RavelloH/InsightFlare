# @insightflare/product-ui

Reusable, props-driven analytics components from [InsightFlare](https://github.com/RavelloH/InsightFlare). Built for React 19 and designed to work with [`@insightflare/ui`](https://www.npmjs.com/package/@insightflare/ui).

## Install

```sh
pnpm add @insightflare/ui @insightflare/product-ui
```

Install the React peer dependencies and Tailwind CSS 4 as appropriate for your application.

## Use

Import the UI styles and product styles once from your application's stylesheet:

```css
@import "@insightflare/ui/styles.css";
@import "@insightflare/product-ui/styles.css";
```

Product-specific modules are exported individually:

```ts
import { /* components */ } from "@insightflare/product-ui/realtime";
import { /* components */ } from "@insightflare/product-ui/goals";
import { /* components */ } from "@insightflare/product-ui/funnel";
```

Additional exports include charts, tables, sharing, detail drawers, scope selectors, and tabbed tables. See `package.json` for the complete public entry points.

The product components are props-only: callers supply the analytics data and actions. They do not connect to a particular InsightFlare deployment or API by themselves.

Browser and operating system icons are shipped as separate SVG files, resolved relative to the built module. Browser bundlers must support static new URL(asset, import.meta.url) references. The InsightFlare app serves its own same-origin static SVG URLs during SSR.

The source of both packages lives in the [InsightFlare monorepo](https://github.com/RavelloH/InsightFlare). MIT licensed.

### Third-party technology SVG additions

The following artwork is from [Simple Icons](https://github.com/simple-icons/simple-icons/tree/2890d4bd37a8a7262442a0d558325cd040217522) (CC0-1.0 project license; third-party brand rights and individual icon licenses still apply). The SVGs use the brand color from that revision's metadata. No external service is contacted at runtime.

- **Tor Browser**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/torbrowser.svg), [original source](https://styleguide.torproject.org/brand-assets).
- **LibreWolf**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/librewolf.svg), [original source](https://librewolf.net).
- **Ecosia**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/ecosia.svg), [original source](https://www.ecosia.org/imprint); [brand guidelines](https://www.ecosia.org/imprint).
- **HarmonyOS**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/harmonyos.svg), [original source](https://www.harmonyos.com).
- **FreeBSD**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/freebsd.svg), [original source](https://www.freebsdfoundation.org/about/project/).
- **Ubuntu**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/ubuntu.svg), [original source](https://design.ubuntu.com/resources); [brand guidelines](https://design.ubuntu.com/brand).
- **Arch Linux**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/archlinux.svg), [original source](https://www.archlinux.org/art); [brand guidelines](https://wiki.archlinux.org/index.php/DeveloperWiki:TrademarkPolicy#Logo_Usage_Guidelines).
- **Linux Mint**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/linuxmint.svg), [original source](https://github.com/linuxmint/brand-logo/blob/540ac3b08e987866d77a340f557f994c988ac2ae/ring-mono-green.svg).
- **KaiOS**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/kaios.svg), [original source](https://www.kaiostech.com/company/press-room).
- **LineageOS**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/lineageos.svg), [original source](https://www.lineageos.org); [brand guidelines](https://docs.google.com/presentation/d/1VmxFrVqkjtNMjZbAcrC4egp8C_So7gjJR3KuxdJfJDo/edit?usp=sharing).
- **Debian**: [SVG](https://raw.githubusercontent.com/simple-icons/simple-icons/2890d4bd37a8a7262442a0d558325cd040217522/icons/debian.svg), [original source](https://www.debian.org/logos) — [CC-BY-SA-3.0](https://creativecommons.org/licenses/by-sa/3.0/); artwork by the Debian Project and Simple Icons contributors, colored using the upstream metadata; [brand guidelines](https://www.debian.org/logos/).

### Additional technology artwork

The following SVGs use a pinned [Iconify icon-sets revision](https://github.com/iconify/icon-sets/tree/91cddda5881a81d7bb535b0a6b24f72ce966d486). The Logos and Simple Icons collections are CC0 at collection level; separate trademarks and icon-specific licenses remain applicable. Arcticons artwork by Donnnno and [Arcticons contributors](https://github.com/Arcticons-Team/Arcticons) is [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/); the listed derivatives use fixed display colors and increased stroke widths for small-size legibility and retain that license. No remote icon requests are made at runtime.

- `browser/quark.svg`: symbol-only crop of the [official Quark website logo](https://blm.sm.cn/static/922022c4/visual-qa/1794818438285-quark-logo.svg) referenced on [quark.cn](https://www.quark.cn/), adapted to neutral light/dark display. Brand rights remain with Quark.
- `browser/vivo.svg`: [simple-icons:vivo](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) (vendor logo, not the browser-specific app icon) — converted to fixed display color #415FFF; [original source](https://www.vivo.com).
- `browser/lenovo.svg`: [simple-icons:lenovo](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) (vendor logo, not the browser-specific app icon) — converted to fixed display color #E2231A; [original source](https://news.lenovo.com/press-kits/).
- `browser/line.svg`: [simple-icons:line](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #00A900; [original source](https://line.me/en/logo); [brand guidelines](https://line.me/en/logo).
- `browser/baidu.svg`: [simple-icons:baidu](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #2932E1; [original source](https://www.baidu.com).
- `browser/gsa.svg`: [logos:google-icon](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/logos.json).
- `browser/sogou.svg`: [simple-icons:sogou](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) (vendor logo, not the browser-specific app icon) — converted to fixed display color #FB6022; [original source](https://www.sogou.com).
- `browser/electron.svg`: [logos:electron](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/logos.json).
- `browser/quetta.svg`: [arcticons:quetta](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/arcticons.json) — converted to fixed display color #818181.
- `browser/bing.svg`: [logos:bing](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/logos.json).
- `browser/zalo.svg`: [simple-icons:zalo](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #0068FF; [original source](https://zalo.me).
- `browser/norton.svg`: [simple-icons:norton](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) (vendor logo, not the browser-specific app icon) — converted to fixed display color #B99800; [original source](https://us.norton.com).
- `browser/hi-browser.svg`: [arcticons:hi-browser](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/arcticons.json) — converted to fixed display color #818181.
- `browser/webkit.svg`: [logos:webkit](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/logos.json).
- `browser/waterfox.svg`: [arcticons:waterfox](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/arcticons.json) — converted to fixed display color #2980B9.
- `browser/firefox-focus.svg`: [arcticons:firefox-focus](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/arcticons.json) — converted to fixed display color #8B5CF6.
- `browser/whale.svg`: [arcticons:naver-whale](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/arcticons.json) — converted to fixed display color #03C75A.
- `browser/floorp.svg`: [simple-icons:floorp](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #5309E8; [original source](https://github.com/Floorp-Projects/Floorp/discussions/1676#discussioncomment-12697472); individual license: CC-BY-SA-4.0.
- `browser/honor.svg`: [simple-icons:honor](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) (vendor logo, not the browser-specific app icon) — converted to fixed display color #818181; [original source](https://www.hihonor.com); [brand guidelines](https://www.hihonor.com/global/brand-guideline11/basics/logo).
- `browser/oppo.svg`: [simple-icons:oppo](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) (vendor logo, not the browser-specific app icon) — converted to fixed display color #2D683D; [original source](https://www.figma.com/community/file/832815970641696814/OPPO-Media-Kit); [brand guidelines](https://www.oppo.com/en/terms/).
- `os/xbox.svg`: [simple-icons:xbox](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #107C10.
- `os/nintendo.svg`: [simple-icons:nintendo](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #E60012.
- `os/nintendo-switch.svg`: [simple-icons:nintendoswitch](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #E60012.
- `os/playstation.svg`: [simple-icons:playstation](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #0070D1; [original source](https://www.playstation.com/en-us/).
- `os/fedora.svg`: [simple-icons:fedora](https://github.com/iconify/icon-sets/blob/91cddda5881a81d7bb535b0a6b24f72ce966d486/json/simple-icons.json) — converted to fixed display color #51A2DA; [original source](https://docs.fedoraproject.org/en-US/project/brand/); individual license: custom (https://docs.fedoraproject.org/en-US/project/brand/); [brand guidelines](https://fedoraproject.org/wiki/Legal:Trademark_guidelines).
- `os/open-harmony.svg`: symbol-only crop of [OpenHarmony artwork](https://github.com/OpenChain-Project/landscape/blob/c4c9a8d83be9f0fe103cc647999ac85f2fb9aec0/hosted_logos/openharmony.svg), with original gradient preserved; subject to [OpenHarmony brand guidelines](https://preview.openatom.cn/brand-guide). This does not imply endorsement.

- `browser/heytap.svg`: [official HeyTap wordmark](https://image.oppo.com/content/dam/heytap-brand/assets/svg/logo_en2.svg) from [HeyTap website](https://brand.heytap.com/en/index.html), used as brand identification, not a browser-specific application icon.

- `os/symbian.svg`: [Symbian OS logo](https://commons.wikimedia.org/wiki/File:Symbian_OS_logo.svg), marked public domain (text logo) by Wikimedia Commons; metadata removed, neutral text contrast adapted for light/dark display. Trademark rights remain applicable.

- `browser/115.svg`: [official 115 Browser SVG](https://m.115.com/static/version/9.0/home/images/icon_logo_browser.svg), with a responsive viewBox added. Brand rights remain with 115.
- `browser/catsxp.svg`: inline `lcp-logo` artwork from the [official Catsxp homepage](https://www.catsxp.com/); animation removed and viewport cropped. Brand rights remain with Catsxp.
- `browser/avg-secure-browser.svg`: [AVG Secure Browser Icon (Similar)](https://commons.wikimedia.org/wiki/File:AVG_Secure_Browser_Icon_(Similar).svg), Commons lists AVG as author and CC0-1.0; approximate rather than verified current official artwork. Editor metadata removed; trademark rights remain applicable.
