import type { z } from "zod";

import type { ProjectResourceSchema } from "@/lib/api-v1/contract/resources";

export const domainfulProjectFixture = {
  id: "site-domainful",
  teamId: "team-1",
  type: "web",
  name: "Documentation",
  slug: "documentation",
  domain: "docs.example.test",
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
  sharing: { publicEnabled: false, publicSlug: null },
  links: {
    self: "/api/v1/projects/site-domainful",
    analyticsOverview: "/api/v1/sites/site-domainful/analytics/overview",
  },
} satisfies z.infer<typeof ProjectResourceSchema>;

export const legacyProjectFixture = {
  id: "site-needs-repair",
  teamId: "team-1",
  type: "web",
  name: "Legacy docs",
  slug: "legacy-docs",
  domain: null,
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
  sharing: { publicEnabled: false, publicSlug: null },
  links: {
    self: "/api/v1/projects/site-needs-repair",
    analyticsOverview: "/api/v1/sites/site-needs-repair/analytics/overview",
  },
} satisfies z.infer<typeof ProjectResourceSchema>;
