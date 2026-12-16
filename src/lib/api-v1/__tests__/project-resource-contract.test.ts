import { describe, expect, it } from "vitest";

import {
  domainfulProjectFixture,
  legacyProjectFixture,
} from "@/lib/api-v1/__tests__/fixtures/project-resource";
import {
  CreateProjectInputSchema,
  CreateSiteInputSchema,
  ProjectResourcePageSchema,
  ProjectResourceSchema,
  SiteResourceSchema,
  UpdateProjectBodySchema,
  UpdateSiteBodySchema,
} from "@/lib/api-v1/contract/resources";

describe("Project API contract", () => {
  it("accepts Web projects including legacy rows without a domain", () => {
    expect(ProjectResourceSchema.parse(domainfulProjectFixture)).toEqual(
      domainfulProjectFixture,
    );
    expect(ProjectResourceSchema.parse(legacyProjectFixture)).toEqual(
      legacyProjectFixture,
    );
    expect(legacyProjectFixture.id).toBe("site-needs-repair");
    expect(legacyProjectFixture.domain).toBeNull();
  });

  it("keeps the legacy Site resource domainful and strict", () => {
    expect(SiteResourceSchema.safeParse(domainfulProjectFixture).success).toBe(
      false,
    );
    expect(
      SiteResourceSchema.safeParse({
        ...legacyProjectFixture,
        domain: "",
        teamId: undefined,
        slug: undefined,
      }).success,
    ).toBe(false);
  });

  it("supports existing Web domains while requiring usable tracking hosts", () => {
    for (const schema of [CreateProjectInputSchema, CreateSiteInputSchema]) {
      for (const domain of [
        "docs.example.test",
        "localhost",
        "127.0.0.1",
        "xn--fsqu00a.example",
        "https://Docs.Example.test/docs",
        "docs.example.test/path",
      ]) {
        for (const type of [{}, { type: "web" }]) {
          expect(schema.parse({ name: "Docs", domain, ...type })).toMatchObject(
            { domain, publicEnabled: false },
          );
        }
      }
      for (const type of ["app", "server", "other", "WEB", "", null, false]) {
        expect(
          schema.safeParse({ name: "Docs", domain: "example.test", type })
            .success,
        ).toBe(false);
      }
      expect(schema.safeParse({ name: "Docs" }).success).toBe(false);
    }
    for (const domain of [
      "",
      "   ",
      "---",
      "...",
      "*.example.test",
      "bad_host.test",
      "a..test",
      "http://[bad",
      null,
      1,
      {},
    ]) {
      for (const schema of [
        CreateProjectInputSchema,
        CreateSiteInputSchema,
        UpdateProjectBodySchema,
        UpdateSiteBodySchema,
      ]) {
        expect(schema.safeParse({ name: "Docs", domain }).success).toBe(false);
      }
    }
  });

  it("preserves omitted domains, rejects type edits and accepts independent slug changes", () => {
    for (const schema of [UpdateProjectBodySchema, UpdateSiteBodySchema]) {
      expect(schema.safeParse({ name: "Docs" }).success).toBe(true);
      for (const type of ["web", "server", "app", null]) {
        expect(schema.safeParse({ name: "Docs", type }).success).toBe(false);
      }
    }
    expect(UpdateProjectBodySchema.parse({ slug: "New Private Path" })).toEqual(
      { slug: "New Private Path" },
    );
  });

  it("validates paginated Project responses using the shared page envelope", () => {
    expect(
      ProjectResourcePageSchema.parse({
        items: [legacyProjectFixture],
        pagination: {
          limit: 50,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      }).items,
    ).toHaveLength(1);
  });
});
