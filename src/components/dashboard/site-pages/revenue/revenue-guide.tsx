import { useEffect, useState } from "react";
import {
  RiBox3Line,
  RiLinksLine,
  RiRefund2Line,
  RiShoppingBag3Line,
  RiTerminalBoxLine,
} from "@remixicon/react";
import { toast } from "sonner";

import { CodeGuide } from "@/components/dashboard/common/code-guide";
import type { AppMessages } from "@/lib/i18n/messages";

const VISIT_EXAMPLE = `const visitId = window.insightflare?.getVisitId() ?? null;

await fetch("/your-api/orders", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ items, visitId }),
});`;

const INSTALL = "npm install @insightflare/server@beta";

const clientExample = (origin: string, siteId: string) =>
  `import { createInsightFlare } from "@insightflare/server";

const insightflare = createInsightFlare({
  host: ${JSON.stringify(origin)},
  siteId: ${JSON.stringify(siteId)},
  apiKey: process.env.INSIGHTFLARE_API_KEY,
  onError: (error) => console.error(error.code, error.eventIds),
});`;

const SDK_PURCHASE = `insightflare.purchase({
  orderId: order.id,
  amountMinor: 1999, // 19.99 USD
  currency: "USD",
  kind: "one_time",
  visitId: order.visitId,
  occurredAt: order.paidAt,
});`;

const SDK_REFUND = `insightflare.refund({
  refundId: refund.id,
  orderId: order.id,
  amountMinor: 500,
  currency: "USD",
  occurredAt: refund.refundedAt,
});`;

/** For servers that cannot use the package. */
const eventExample = (origin: string, siteId: string, event: string) =>
  `await fetch(${JSON.stringify(`${origin}/api/v1/events`)}, {
  method: "POST",
  headers: {
    Authorization: \`Bearer \${process.env.INSIGHTFLARE_API_KEY}\`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    siteId: ${JSON.stringify(siteId)},
    events: [
      {
${event.replace(/^/gm, "        ")}
      },
    ],
  }),
});`;

const PURCHASE = `eventId: \`purchase:\${order.id}\`,
name: "@purchase",
occurredAt: order.paidAt, // 2026-01-31T08:00:00Z
visitId: order.visitId,
properties: {
  orderId: order.id,
  amountMinor: 1999, // 19.99 USD
  currency: "USD",
  kind: "one_time",
},`;

const REFUND = `eventId: \`refund:\${refund.id}\`,
name: "@refund",
occurredAt: refund.refundedAt,
properties: {
  refundId: refund.id,
  orderId: order.id,
  amountMinor: 500,
  currency: "USD",
},`;

/** How to report purchases, always below the orders. */
export function RevenueGuide({
  messages,
  siteId,
}: {
  readonly messages: AppMessages;
  readonly siteId: string;
}) {
  const { guide } = messages.revenue;
  const { copy, copied, copyFailed } = messages.siteSettings.sdkGuide;
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);

  return (
    <CodeGuide
      icon={RiTerminalBoxLine}
      title={guide.title}
      description={guide.description}
      copyLabel={copy}
      onCopy={(code) =>
        void navigator.clipboard.writeText(code).then(
          () => toast.success(copied),
          () => toast.error(copyFailed),
        )
      }
      topics={[
        {
          ...guide.visit,
          icon: RiLinksLine,
          notes: [guide.visit.usage, guide.visit.missing],
          samples: [{ code: VISIT_EXAMPLE, language: "javascript" }],
        },
        {
          ...guide.setup,
          icon: RiBox3Line,
          notes: [guide.apiKey, guide.setup.delivery, guide.setup.exit],
          samples: [
            { code: INSTALL, language: "javascript" },
            { code: clientExample(origin, siteId), language: "javascript" },
          ],
        },
        {
          ...guide.purchase,
          icon: RiShoppingBag3Line,
          notes: [
            guide.http,
            guide.purchase.amount,
            guide.purchase.kind,
            guide.purchase.repeat,
          ],
          samples: [
            { code: SDK_PURCHASE, language: "javascript" },
            {
              code: eventExample(origin, siteId, PURCHASE),
              language: "javascript",
            },
          ],
        },
        {
          ...guide.refund,
          icon: RiRefund2Line,
          notes: [guide.http, guide.refund.usage],
          samples: [
            { code: SDK_REFUND, language: "javascript" },
            {
              code: eventExample(origin, siteId, REFUND),
              language: "javascript",
            },
          ],
        },
      ]}
    />
  );
}
