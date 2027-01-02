// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  allowsPersistentVisitorId,
  applyTrackingStrength,
} from "@/lib/edge/collector/tracking-strength";
import type { TrackerClientPayload } from "@/lib/edge/types";
import { EU_COUNTRIES, euPresence, isEuFlag } from "@/lib/eu-presence";

// ISO 3166-1, and Kosovo.
const COUNTRIES =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW".split(
    " ",
  );
const at = (cf?: unknown) =>
  Object.defineProperty(new Request("https://collector.test/collect"), "cf", {
    value: cf,
  });
const smart = (cf?: unknown) => allowsPersistentVisitorId("smart", at(cf));

describe("tracking strength", () => {
  it("decides as before wherever Cloudflare knows the country", () => {
    expect(COUNTRIES).toHaveLength(250);
    const before = (cf: { isEUCountry?: unknown }) => !cf.isEUCountry;
    for (const country of COUNTRIES) {
      // Cloudflare omits the flag outside the EU, or sends false.
      const sent = EU_COUNTRIES.has(country)
        ? [{ country, isEUCountry: "1" }]
        : [
            { country },
            { country, isEUCountry: false },
            // Some territories count as EU.
            { country, isEUCountry: "1" },
          ];
      for (const cf of sent) expect([cf, smart(cf)]).toEqual([cf, before(cf)]);
    }
  });

  it("does not take a missing or unusable place for one outside the EU", () => {
    for (const cf of [
      undefined,
      null,
      {},
      { isEUCountry: false },
      { isEUCountry: "0" },
      { country: "", isEUCountry: "0" },
      { country: null },
      { country: 840 },
      ...["XX", "T1", "ZZ", "EU", "AP", "AA", "QO", "XA", "XZ", "USA", "U"].map(
        (country) => ({ country }),
      ),
    ]) {
      expect([cf, euPresence(cf)]).toEqual([cf, "unknown"]);
      expect(smart(cf)).toBe(false);
    }
  });

  it("is careful when the country and the flag disagree", () => {
    expect(euPresence({ country: "DE" })).toBe("eu");
    expect(euPresence({ country: "DE", isEUCountry: false })).toBe("eu");
    expect(euPresence({ country: "US", isEUCountry: "1" })).toBe("eu");
    expect(euPresence({ country: "T1", isEUCountry: "1" })).toBe("eu");
  });

  it("reads the flag in every form and the country in any case", () => {
    for (const flag of ["1", 1, true, "true"])
      expect(isEuFlag(flag)).toBe(true);
    for (const flag of ["0", 0, false, "false", "", null, undefined])
      expect(isEuFlag(flag)).toBe(false);
    expect(euPresence({ country: " us ", isEUCountry: "0" })).toBe("outside");
    expect(euPresence({ country: "fr" })).toBe("eu");
  });

  it("keeps the explicit strengths wherever the visitor is", () => {
    const payload = {
      siteId: "site-1",
      visitId: "visit-1",
      visitorId: "client-visitor",
      kind: "pageview",
    } as TrackerClientPayload;
    const idFor = (strength: "strong" | "smart" | "weak", cf?: unknown) =>
      applyTrackingStrength(payload, strength, at(cf)).visitorId;
    for (const cf of [
      undefined,
      { country: "US" },
      { country: "DE", isEUCountry: "1" },
    ]) {
      expect(idFor("strong", cf)).toBe("client-visitor");
      expect(idFor("weak", cf)).toBe("");
    }
    expect(idFor("smart", { country: "US" })).toBe("client-visitor");
    expect(idFor("smart", { country: "DE", isEUCountry: "1" })).toBe("");
    expect(idFor("smart")).toBe("");
  });
});
