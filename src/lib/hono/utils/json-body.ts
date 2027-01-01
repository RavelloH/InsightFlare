import { readBoundedJson } from "@/lib/api-v1/application/request-budget";

/** Null for anything that is not a JSON body of a reasonable size. */
export async function readJsonBody(request: Request): Promise<unknown> {
  // A JSON body cannot be sent cross-site without a CORS preflight.
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim() !==
    "application/json"
  )
    return null;
  try {
    return await readBoundedJson(request);
  } catch {
    return null;
  }
}
