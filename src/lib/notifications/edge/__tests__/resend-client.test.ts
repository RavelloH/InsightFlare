import { afterEach, describe, expect, it, vi } from "vitest";

import { sendResendOnce } from "@/lib/notifications/edge/resend-client";

const payload = {
  from: "InsightFlare <from@example.test>",
  to: ["user@example.test"],
  subject: "Subject",
  text: "Text",
  html: "<p>Text</p>",
};
const env = {} as never;

function answers(status: number, body: object = {}) {
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("sendResendOnce", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the request unchanged under its key", async () => {
    const fetchMock = answers(200, { id: "email-1" });
    await expect(
      sendResendOnce(env, "re_secret", payload, "row-1"),
    ).resolves.toMatchObject({
      outcome: "accepted",
      providerMessageId: "email-1",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.body).toBe(JSON.stringify(payload));
    expect(init.headers).toMatchObject({ "idempotency-key": "row-1" });
  });

  it.each([
    [400, { message: "invalid_from" }, "permanent"],
    [429, { message: "rate_limited" }, "retryable"],
    [409, { name: "concurrent_idempotent_requests" }, "retryable"],
    [409, { name: "invalid_idempotent_request" }, "permanent"],
  ])("asks only once when answered %i", async (status, body, outcome) => {
    const fetchMock = answers(status, body);
    await expect(
      sendResendOnce(env, "re_secret", payload, "row-1"),
    ).resolves.toMatchObject({ outcome });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not know what became of a request that got no answer", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      sendResendOnce(env, "re_secret", payload),
    ).resolves.toMatchObject({
      outcome: "unknown",
      errorMessage: "Unable to reach Resend email API",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps addresses out of the error", async () => {
    answers(422, { message: "user@example.test is not allowed" });
    await expect(
      sendResendOnce(env, "re_secret", payload),
    ).resolves.toMatchObject({ errorMessage: "*** is not allowed" });
  });

  it("fails closed when an E2E run has no local Resend mock URL", async () => {
    const fetchMock = answers(200);
    await expect(
      sendResendOnce({ INSIGHTFLARE_E2E: "1" } as never, "re_secret", payload),
    ).resolves.toMatchObject({
      outcome: "permanent",
      errorMessage: "E2E Resend mock URL is required",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
