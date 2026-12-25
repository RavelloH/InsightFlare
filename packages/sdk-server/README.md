# @insightflare/server

Send trusted events, purchases and refunds from your server to
[InsightFlare](https://github.com/RavelloH/InsightFlare). ES modules only.

```sh
npm install @insightflare/server@beta
```

Your InsightFlare deployment must be version 0.9.0 or a current nightly.
Version 0.8.0 does not have `POST /api/v1/events`.

## API key

Create an API key with access to the site:

- `events:write` for your own events (`track`);
- `events:system:write` for `purchase` and `refund`.

The key is a secret. Never ship it to a browser.

## Usage

```ts
import { createInsightFlare } from "@insightflare/server";

const insightflare = createInsightFlare({
  host: "https://analytics.example.com",
  siteId: "your-site-id",
  apiKey: process.env.INSIGHTFLARE_API_KEY!,
  onError: (error) => console.error(error.code, error.eventIds),
});
```

### Purchases

```ts
insightflare.purchase({
  orderId: "order_1001",
  amountMinor: 1999, // 19.99 USD; 1000 JPY is 1000
  currency: "USD",
  kind: "initial", // optional: one_time, initial or renewal
  visitId, // optional, from insightflare.getVisitId() in the browser
  occurredAt: paidAt, // required: Date, milliseconds or ISO 8601 with offset
  properties: { plan: "pro" },
});
```

Identify the buyer with either `visitId`, or any of `userId`, `visitorId` and
`sessionId`, but not both.

### Refunds

```ts
insightflare.refund({
  refundId: "refund_2001", // a new one for each partial refund
  orderId: "order_1001",
  amountMinor: 500,
  currency: "USD",
  occurredAt: refundedAt,
});
```

### Your own events

```ts
insightflare.track("signup", {
  userId: "user_42",
  properties: { plan: "free" },
});
```

## Delivery

`track`, `purchase` and `refund` never throw. They return `true` when the event
is queued, which does not mean that the server has accepted it. Events that
will not be delivered are reported to `onError`.

Queued events are sent in batches: when 20 are waiting, after 5 seconds, or on
`flush()`. A network error, timeout, unconfirmed reply, 408, 429 or 5xx is
retried up to 3 times with the same event IDs. See `InsightFlareServerOptions`
for the limits.

- `await insightflare.flush()` sends what is queued. It resolves to `false` if
  an event was not confirmed as accepted.
- `await insightflare.shutdown()` refuses new events and flushes. It gives up
  after 10 seconds by default. Call it before your process exits.

Accepted events are stored durably but may take a while to appear in reports.
The queue is in memory: events still in it are lost if the process stops.

## Event IDs

The server counts an `eventId` once per site. `track` generates a random one,
so pass your own `eventId` if your code may send the same event twice.
`purchase` and `refund` derive it from `orderId` and `refundId`, so calling them
again for the same order or refund counts once, and the first one is kept. You
can pass `eventId` to override it.

`purchase` and `refund` require `occurredAt`: use the time of the payment or
refund from your payment provider, so that a redelivered webhook repeats the
same event. Without it the call returns `false`. A repeat of an order or refund
is never counted again. If its amount or currency differs, the server lists it
in the revenue diagnostics. `track` defaults `occurredAt` to the time of the
call. Events older than 30 days are rejected.

## Cloudflare Workers

Create one client per request and pass `flush()` to `waitUntil`. Sharing a
client between requests is not supported.

```ts
export default {
  async fetch(request, env, ctx) {
    const insightflare = createInsightFlare({
      host: env.INSIGHTFLARE_HOST,
      siteId: env.INSIGHTFLARE_SITE_ID,
      apiKey: env.INSIGHTFLARE_API_KEY,
    });
    insightflare.track("api_request");
    ctx.waitUntil(insightflare.flush());
    return new Response("ok");
  },
};
```
