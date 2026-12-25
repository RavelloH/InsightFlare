/** Browsers that Can I use lists under another name than the visits do. */
const CANIUSE_BROWSER_NAMES: Record<string, string> = {
  "Mobile Safari": "Safari on iOS",
};

interface CaniuseBrowserStats {
  readonly browser: string;
  readonly stats: Readonly<Record<string, string>>;
}

/** The Can I use entry of a browser name from the visits. */
export function findCaniuseBrowser<T extends CaniuseBrowserStats>(
  browsers: readonly T[],
  browser: string,
): T | undefined {
  const name = CANIUSE_BROWSER_NAMES[browser] ?? browser;
  return browsers.find((entry) => entry.browser === name);
}

/** Splits "17", "17.4" and "17.4.1". Labels such as "TP" have no version. */
function parseVersion(label: string): [major: number, minor?: number] | null {
  const match = /^(\d+)(?:\.(\d+))?/.exec(label.trim());
  if (!match) return null;
  return match[2] === undefined
    ? [Number(match[1])]
    : [Number(match[1]), Number(match[2])];
}

/**
 * The support status of a version, from keys such as "140", "17.4" and
 * "18.5-18.7". A version that is not listed itself takes the status of the
 * newest listed version before it. A major version alone stands for the first
 * listed version of that major, so its support is never overstated.
 */
export function caniuseVersionStatus(
  stats: Readonly<Record<string, string>>,
  label: string,
): string | undefined {
  const version = parseVersion(label);
  if (!version) return undefined;
  const [major, minor] = version;
  let best: { major: number; minor: number; status: string } | undefined;
  let firstOfMajor: { minor: number; status: string } | undefined;
  for (const [key, status] of Object.entries(stats)) {
    // A range starts where the entry before it ends, so its start is enough.
    const listed = parseVersion(key);
    if (!listed) continue;
    const [listedMajor, listedMinor = 0] = listed;
    if (
      listedMajor === major &&
      (!firstOfMajor || listedMinor < firstOfMajor.minor)
    ) {
      firstOfMajor = { minor: listedMinor, status };
    }
    if (
      listedMajor > major ||
      (listedMajor === major && listedMinor > (minor ?? 0))
    ) {
      continue;
    }
    if (
      !best ||
      listedMajor > best.major ||
      (listedMajor === best.major && listedMinor > best.minor)
    ) {
      best = { major: listedMajor, minor: listedMinor, status };
    }
  }
  if (minor === undefined && firstOfMajor) return firstOfMajor.status;
  return best?.status;
}
