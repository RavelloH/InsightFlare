import type {
  InsightFlareClient,
  InsightFlareV7Client,
} from "@insightflare/sdk-browser/client";

export type {
  InsightFlareClient,
  InsightFlareV6Client,
  InsightFlareV7Client,
  TrackerMode,
} from "@insightflare/sdk-browser/client";

export interface LoadInsightFlareOptions {
  host: string;
  siteId: string;
  nonce?: string;
}

export type InsightFlareLoadResult =
  | { status: "ready"; client: InsightFlareClient }
  | { status: "disabled"; reason: "server" | "dnt" }
  | {
      status: "disabled";
      reason: "disabled" | "pending";
      client: InsightFlareV7Client;
    }
  | {
      status: "failed";
      reason:
        | "invalid_config"
        | "conflict"
        | "load_error"
        | "not_installed"
        | "timeout";
    };

interface Loading {
  readonly url: string;
  result: Promise<InsightFlareLoadResult>;
}

type TrackerWindow = Window & {
  insightflare?: InsightFlareClient;
  __insightflare_web_loader__?: Loading;
};

function installed(client: InsightFlareClient): InsightFlareLoadResult {
  if (client.version === "7") {
    const mode = client.getMode();
    if (mode !== "active") return { status: "disabled", reason: mode, client };
  }
  return { status: "ready", client };
}

function scriptUrl(host: string, siteId: string) {
  const url = new URL("/script.js", host);
  if (
    !siteId ||
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new TypeError("Invalid InsightFlare installation");
  }
  url.searchParams.set("siteId", siteId);
  return url.href;
}

/** Load the same script a classic tag would. Does not capture or send anything. */
export function loadInsightFlare(
  options: LoadInsightFlareOptions,
): Promise<InsightFlareLoadResult> {
  if (typeof window === "undefined") {
    return Promise.resolve({ status: "disabled", reason: "server" });
  }
  let url: string;
  let siteId: string;
  try {
    siteId = options.siteId.trim();
    url = scriptUrl(options.host, siteId);
  } catch {
    return Promise.resolve({ status: "failed", reason: "invalid_config" });
  }
  const target = window as TrackerWindow;
  const prior = target.__insightflare_web_loader__;
  const tags = Array.from(document.scripts).filter(({ src }) => {
    if (!src) return false;
    const candidate = new URL(src);
    return (
      candidate.pathname === "/script.js" &&
      candidate.searchParams.has("siteId")
    );
  });
  const matches = (script: HTMLScriptElement) => {
    const existing = new URL(script.src);
    const wanted = new URL(url);
    return (
      existing.origin === wanted.origin &&
      existing.searchParams.get("siteId") === siteId
    );
  };
  const existing = tags.find(matches);
  const client = target.insightflare;
  if (
    (prior && prior.url !== url) ||
    tags.some((tag) => !matches(tag)) ||
    (client && (client.siteId !== siteId || (!prior && !existing)))
  ) {
    return Promise.resolve({ status: "failed", reason: "conflict" });
  }
  if (client) return Promise.resolve(installed(client));
  if (prior) return prior.result;

  const script = existing ?? document.createElement("script");
  const created = !existing;
  if (created) {
    script.async = true;
    script.crossOrigin = "anonymous";
    script.src = url;
    if (options.nonce) script.nonce = options.nonce;
  }

  let finish: (result: InsightFlareLoadResult) => void;
  const result = new Promise<InsightFlareLoadResult>((resolve) => {
    finish = resolve;
  });
  const loading = { url, result };
  target.__insightflare_web_loader__ = loading;
  let dnt = false;
  const onRuntimeError = (error: ErrorEvent) => {
    if (
      error.filename === script.src &&
      error.error instanceof Error &&
      error.error.message === "InsightFlare: Do Not Track enabled"
    )
      dnt = true;
  };
  const onLoad = () => {
    const client = target.insightflare;
    if (client?.siteId === siteId) done(installed(client));
    else if (dnt) done({ status: "disabled", reason: "dnt" });
    else done({ status: "failed", reason: "not_installed" });
  };
  const onError = () => {
    if (created) script.remove();
    if (target.__insightflare_web_loader__ === loading)
      delete target.__insightflare_web_loader__;
    done({ status: "failed", reason: "load_error" });
  };
  const timeout = setTimeout(() => {
    // Do not start a competing download after timing out: an inserted script
    // may still run later even if its element is removed.
    done({ status: "failed", reason: "timeout" });
  }, 15000);
  function done(value: InsightFlareLoadResult) {
    clearTimeout(timeout);
    script.removeEventListener("load", onLoad);
    script.removeEventListener("error", onError);
    target.removeEventListener("error", onRuntimeError);
    finish(value);
  }
  target.addEventListener("error", onRuntimeError);
  script.addEventListener("load", onLoad);
  script.addEventListener("error", onError);
  if (created) document.head.append(script);
  return result;
}
