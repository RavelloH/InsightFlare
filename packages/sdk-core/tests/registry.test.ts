import { validateServerEvent } from "@insightflare/sdk-core/protocol";
import {
  businessFingerprint,
  businessKey,
  businessKeyPath,
  describeSystemEvents,
  eventNamespace,
  isReservedEventName,
  namespaceOfEventId,
  resolveEventName,
  type SystemEventDefinition,
  SystemEventRegistry,
  systemEventRegistry,
  writeScopeFor,
} from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";

const NOW = 1_800_000_000_000;
const token = (owner: object, key: string) => {
  const value = (owner as Record<string, unknown>)[key];
  return typeof value === "number" ? String(value) : undefined;
};

const observation = (
  name: string,
  id: number,
  allowedSources: SystemEventDefinition["allowedSources"],
): SystemEventDefinition => ({
  name,
  id,
  kind: "observation",
  allowedSources,
  schemaVersion: 1,
  fields: { url: "url" },
  validate: (properties) => typeof properties.url === "string",
});

const registry = new SystemEventRegistry([
  ...systemEventRegistry.definitions,
  observation("#browser_only", -101, ["browser"]),
]);

function server(
  name: string,
  scopes: { write: boolean; systemWrite: boolean },
  properties: Record<string, unknown> = {
    url: "https://x.test",
    domain: "x.test",
  },
) {
  return validateServerEvent(
    { eventId: "e", name, properties },
    { receivedAt: NOW, scopes, numberToken: token, registry },
  );
}

describe("system event registry", () => {
  it("classifies names by namespace without granting anything by prefix", () => {
    expect(eventNamespace("signup")).toBe("custom");
    expect(eventNamespace("#outbound_click")).toBe("observation");
    expect(eventNamespace("@purchase")).toBe("business");
    expect(isReservedEventName("#x")).toBe(true);
    expect(isReservedEventName("a#b")).toBe(false);
    expect(writeScopeFor("custom")).toBe("events:write");
    expect(writeScopeFor("observation")).toBe("events:write");
    expect(writeScopeFor("business")).toBe("events:system:write");
    expect(resolveEventName("#unknown", "browser", registry)).toEqual({
      ok: false,
      error: "reserved_event_name",
    });
    expect(resolveEventName("@purchase", "browser", registry)).toEqual({
      ok: false,
      error: "system_event_source_forbidden",
    });
    expect(resolveEventName("#browser_only", "server", registry)).toEqual({
      ok: false,
      error: "system_event_source_forbidden",
    });
    expect(
      resolveEventName("#outbound_click", "browser", registry),
    ).toMatchObject({
      ok: true,
      systemId: -100,
    });
  });

  it("keeps positive ids ordinary and classifies negative ids by registry", () => {
    expect(namespaceOfEventId(7, registry)).toBe("custom");
    expect(namespaceOfEventId(-1, registry)).toBe("business");
    expect(namespaceOfEventId(-100, registry)).toBe("observation");
    expect(namespaceOfEventId(-999, registry)).toBeNull();
  });

  it("authorizes each server event by its registered kind", () => {
    const write = { write: true, systemWrite: false };
    const system = { write: false, systemWrite: true };
    expect(server("#outbound_click", write)).toMatchObject({
      ok: true,
      envelope: { systemId: -100, source: "server" },
    });
    expect(server("outbound_click", write)).toMatchObject({
      ok: true,
      envelope: { name: "outbound_click", systemId: null, source: "server" },
    });
    expect(server("Outbound_click", write)).toMatchObject({
      ok: true,
      envelope: { name: "Outbound_click", systemId: null },
    });
    expect(
      server("#outbound_click", write, {
        url: "https://x.test",
        domain: "y.test",
      }),
    ).toEqual({
      ok: false,
      error: "invalid_system_properties",
    });
    expect(server("#outbound_click", system)).toEqual({
      ok: false,
      error: "event_write_forbidden",
    });
    expect(server("#outbound_click", write, {})).toEqual({
      ok: false,
      error: "invalid_system_properties",
    });
    expect(server("#browser_only", write)).toEqual({
      ok: false,
      error: "system_event_source_forbidden",
    });
    expect(server("#nope", write)).toEqual({
      ok: false,
      error: "reserved_event_name",
    });
    expect(server("plain", system)).toEqual({
      ok: false,
      error: "event_write_forbidden",
    });
    expect(
      server("@purchase", write, {
        orderId: "o",
        amountMinor: 1,
        currency: "USD",
      }),
    ).toEqual({ ok: false, error: "system_event_forbidden" });
    expect(
      server("@purchase", system, {
        orderId: "o",
        amountMinor: 1,
        currency: "USD",
      }),
    ).toMatchObject({ ok: true, envelope: { systemId: -1 } });
  });

  it("derives business idempotency from the registry", () => {
    const refund = {
      refundId: "r",
      orderId: "o",
      amountMinor: 5,
      currency: "EUR",
      note: "x",
    };
    expect(businessKey(-2, refund)).toBe("r");
    expect(businessFingerprint(-2, refund)).toBe('["r","o",5,"EUR"]');
    expect(businessKey(null, refund)).toBeNull();
    expect(businessKey(-100, refund, registry)).toBeNull();
    expect(businessFingerprint(-100, refund, registry)).toBeNull();
    expect(businessKey(-1, { orderId: 3 })).toBeNull();
    expect(businessKeyPath(-1)).toBe("$.orderId");
    expect(businessKeyPath(-100, registry)).toBeNull();
  });

  it("describes registered events for catalogs and SDKs", () => {
    /** [id, name, version of its schema] */
    const observations = [
      [-100, "#outbound_click", 2],
      [-102, "#404", 2],
      [-103, "#file_download", 2],
      [-104, "#element_click", 2],
      [-105, "#element_impression", 2],
      [-106, "#form_start", 2],
      [-107, "#form_submit", 2],
      [-108, "#copy", 2],
      [-109, "#webmcp_call", 1],
      [-110, "#media_start", 1],
      [-111, "#media_pause", 1],
      [-112, "#media_progress", 1],
      [-113, "#media_end", 1],
      [-114, "#media_error", 1],
      [-115, "#site_search", 2],
      [-116, "#pwa_install_prompt", 1],
      [-117, "#pwa_install", 1],
      [-118, "#pwa_launch", 1],
      [-121, "#internal_click", 2],
      [-122, "#contact_click", 2],
      [-123, "#share", 2],
      [-124, "#form_field", 2],
      [-125, "#print", 2],
      [-126, "#network_change", 2],
      [-127, "#file_select", 2],
      [-128, "#anchor_navigation", 2],
      [-129, "#ui_interaction", 2],
      [-130, "#engagement", 1],
    ].map(([id, name, schemaVersion]) => ({
      name,
      id,
      kind: "observation",
      allowedSources:
        name === "#outbound_click" ? ["browser", "server"] : ["browser"],
      schemaVersion,
      writeScope: "events:write",
    }));
    const business = [
      ["@purchase", -1],
      ["@refund", -2],
    ].map(([name, id]) => ({
      name,
      id,
      kind: "business",
      allowedSources: ["server"],
      schemaVersion: 1,
      writeScope: "events:system:write",
    }));
    expect([...describeSystemEvents()].sort((a, b) => b.id - a.id)).toEqual([
      ...business,
      ...observations,
    ]);
  });

  it.each([
    observation("missing-prefix", -5, ["browser"]),
    observation("#", -5, ["browser"]),
    observation("#positive", 5, ["browser"]),
    observation("#none", -5, []),
    { ...observation("@biz", -5, ["browser"]), kind: "business" as const },
    observation("@purchase", -1, ["server"]),
    observation("#dup-id", -1, ["server"]),
  ])("rejects an invalid definition %#", (definition) => {
    expect(
      () =>
        new SystemEventRegistry([
          ...systemEventRegistry.definitions,
          definition,
        ]),
    ).toThrow("invalid_system_event_definition");
  });
});
