import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { api, settle } from "../kernel";
import { isPrivate, visited } from "./elementsCore";
import { nameOf } from "./elementsName";
import { formOf, identify } from "./forms";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "fileSelection";
const DOCUMENT =
  /^(?:text\/(?:plain|csv|rtf|markdown)|application\/(?:pdf|rtf|epub\+zip|msword|vnd\.(?:ms-|openxmlformats-|oasis\.opendocument).+))$/;
const ARCHIVE =
  /^application\/(?:(?:x-)?(?:zip|gzip|tar|bzip2?|7z)(?:-compressed)?|vnd\.rar|x-rar(?:-compressed)?)$/;
const SIZES: Array<[limit: number, size: string]> = [
  [1e5, "under_100kb"],
  [1e6, "100kb_1mb"],
  [1e7, "1mb_10mb"],
  [1e8, "10mb_100mb"],
  [Infinity, "over_100mb"],
];

const categoryOf = ({ type }: File) =>
  /^(?:image|video|audio)(?=\/)/.exec(type)?.[0] ??
  (DOCUMENT.test(type) ? "document" : ARCHIVE.test(type) ? "archive" : "other");

/** Neither the files nor their names are read. */
function send(element: Element, files?: FileList | null) {
  settle();
  const list = Array.from(files ?? []);
  if (!list.length || isPrivate(element)) return false;
  const categories = new Set(list.map(categoryOf));
  const bytes = list.reduce((sum, file) => sum + file.size, 0);
  const form = formOf(element);
  return record(FEATURE, "#file_select", {
    ...(form && identify(form)),
    field: nameOf(element),
    category: categories.size > 1 ? "mixed" : [...categories][0],
    count: Math.min(100000, list.length),
    size: cfg.fileSelection!.recordSize
      ? SIZES.find(([limit]) => bytes < limit)![1]
      : undefined,
  });
}

listen("change", FEATURE, (event) => {
  const field = event.target as HTMLInputElement;
  if (visited(event) && field.matches("input[type=file]"))
    send(field, field.files);
});

api.reportFileDrop = (element, event) =>
  element instanceof window.Element &&
  event?.type == "drop" &&
  !!visited(event)?.includes(element) &&
  send(element, event.dataTransfer?.files);
