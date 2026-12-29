import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { cleanIdentifier } from "@insightflare/sdk-core/privacy-identifier";
import { excludesPath } from "@insightflare/sdk-core/privacy-path";
import { cleanUrl } from "@insightflare/sdk-core/privacy-url";
import { api } from "../kernel";
import { nameOf } from "./elementsName";
import { LinkPlace, onLink } from "./linkActivation";
import { isWeb, target } from "./linkTarget";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const files = cfg.fileDownloads!;

const send = (properties: Record<string, string | undefined>) =>
  record("fileDownloads", "#file_download", properties);

onLink(LinkPlace.fileDownloads, "fileDownloads", ({ link_, url_ }) => {
  if (!url_) return;
  const name = nameOf(link_!);
  if (/^(?:blob|data):$/.test(url_.protocol)) {
    // Made by the page itself, so there is nothing else to tell it by.
    if (name) send({ name });
    return true;
  }
  if (!isWeb(url_)) return;
  const extension = /\.([a-z0-9]{1,12})$/i
    .exec(url_.pathname)?.[1]
    .toLowerCase();
  if (
    !link_!.hasAttribute("download") &&
    !files.extensions.includes(extension!)
  )
    return;
  const to = target(url_, "download");
  const path = to && cleanUrl(to.pathname);
  if (path && !excludesPath(files.excludePaths, path))
    send({ path, host: to.hostname, extension, name });
  return true;
});

api.reportFileDownload = (value) => {
  const name = typeof value == "string" && cleanIdentifier(value);
  return !!name && send({ name });
};
