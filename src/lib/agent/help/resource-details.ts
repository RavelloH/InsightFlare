import { dashboardExample } from "@/lib/agent/help/dashboard-example";

const subject = { type: "site", id: "<site id>" };
const preview = (type: string, data: object) => ({
  subject,
  type,
  action: "create",
  dryRun: true,
  data,
});
export const resourceDetails: Record<
  string,
  {
    createExample?: object;
    updateExample?: object;
    readExample: object;
    deleteEffect: string;
    notes: string[];
  }
> = {
  goal: {
    createExample: preview("goal", {
      name: "Pricing page conversion",
      filterDsl: 'page.path eq "/pricing"',
    }),
    updateExample: {
      subject,
      type: "goal",
      action: "update",
      id: "<goal id>",
      expectedVersion: "<current version>",
      dryRun: true,
      data: { name: "Pricing visits" },
    },
    readExample: { subject, type: "goal", id: "<goal id>", view: "both" },
    deleteEffect:
      "Archives the goal. Do not expect historical conversion data or dependent dashboard cards to remain available through this definition.",
    notes: [
      "A goal is a filter definition, not an event or a funnel. Discover actual candidate values before using an event condition.",
      "Both session and visitor conversion bases are computed. Rate is converted/total; use matching filters and time windows.",
      "Changing a goal filter changes the definition used for historical queries; do not assume a versioned historical series.",
    ],
  },
  funnel: {
    createExample: preview("funnel", {
      name: "Signup funnel",
      filterDslVersion: 1,
      progressionScope: "session",
      conversionWindowMs: null,
      steps: [
        { id: "pricing", filterDsl: 'page.path eq "/pricing"' },
        { id: "signup", filterDsl: 'page.path eq "/signup"' },
      ],
    }),
    updateExample: {
      subject,
      type: "funnel",
      action: "update",
      id: "<funnel id>",
      expectedVersion: "<current version>",
      dryRun: true,
      data: { name: "Signup progression" },
    },
    readExample: { subject, type: "funnel", id: "<funnel id>", view: "both" },
    deleteEffect:
      "Archives the funnel; subsequent reads and analysis may become unavailable.",
    notes: [
      "Steps are ordered. Each step has a stable ID and filter DSL. Do not invent an event or path; discover it first.",
      "Choose progressionScope deliberately and use milliseconds for conversionWindowMs; null leaves no explicit conversion window.",
      "Interpret progression.count and stepConversionRate relative to the selected scope. Inspect the current full definition before replacing its steps.",
    ],
  },
  saved_filter: {
    createExample: preview("saved_filter", {
      name: "US traffic",
      filterDsl: 'geo.country eq "US"',
      scopePreference: "auto",
      visibility: "private",
    }),
    updateExample: {
      subject,
      type: "saved_filter",
      action: "update",
      id: "<filter id>",
      expectedVersion: "<current version>",
      dryRun: true,
      data: { description: "US traffic analysis" },
    },
    readExample: {
      subject,
      type: "saved_filter",
      id: "<filter id>",
      view: "both",
    },
    deleteEffect:
      "Deletes the filter definition. Future queries referring to this ID can fail.",
    notes: [
      "The filter stores DSL and scopePreference, not a result snapshot. private and team visibility control who can access it.",
      "Validate the expression with process_filter and use filter={type:'saved',id} in site queries. Do not copy a DSL and silently discard its scope.",
      "An updated filter can affect downstream analyses referencing the same ID.",
    ],
  },
  annotation: {
    createExample: preview("annotation", {
      title: "Release",
      occurredAt: Date.UTC(2026, 0, 1),
      description: "Example release marker; replace timestamp",
    }),
    updateExample: {
      subject,
      type: "annotation",
      action: "update",
      id: "<annotation id>",
      expectedVersion: "<current version>",
      dryRun: true,
      data: { title: "Release completed" },
    },
    readExample: {
      subject,
      type: "annotation",
      id: "<annotation id>",
      view: "definition",
    },
    deleteEffect: "Deletes the annotation marker, not visits or events.",
    notes: [
      "occurredAt is epoch milliseconds, not seconds or an ISO string. Replace the example timestamp with the real event time.",
      "Annotations provide context, not a filter, attribution rule or conversion event. Only definition reads are supported.",
    ],
  },
  dashboard: {
    createExample: dashboardExample,
    updateExample: {
      subject: { type: "personal" },
      type: "dashboard",
      action: "update",
      id: "<dashboard id>",
      expectedVersion: "<revision>",
      dryRun: true,
      data: { name: "Updated dashboard" },
    },
    readExample: {
      subject: { type: "personal" },
      type: "dashboard",
      id: "<dashboard id>",
      includeConfig: true,
    },
    deleteEffect:
      "Deletes the dashboard configuration, not the underlying analytics data.",
    notes: [
      "The outer subject determines ownership: personal is private, team may use private/team visibility. Do not put teamId into data.",
      "For new cards include a permitted size; update with cardEdits and defaults or a complete replacement config, never both. To reorder or resize use move and resize edits instead of sending config. Preserve IDs of unaffected cards and bindings.",
      "Check the 2/4/6-column preview, save and read back the revision. Request data for one card with view=data and cardId; this is server data verification, not visual rendering.",
    ],
  },
  site: {
    readExample: {
      subject,
      type: "site",
      id: "<site id>",
      includeConfig: true,
    },
    deleteEffect: "Site deletion is not supported through MCP.",
    notes: [
      "Read includeConfig=true with site:read for name, domain and sharing metadata; use update_site with returned version. For overview use view=data without includeConfig; its definition also needs site:read.",
      "Create via create_site for an authorized whole team; site-only access is insufficient. Configure tracking separately.",
    ],
  },
  project: {
    readExample: {
      subject,
      type: "project",
      id: "<site id>",
      view: "definition",
    },
    deleteEffect:
      "MCP cannot delete projects; the public API has a separately authorized delete operation.",
    notes: [
      "Discovery and definitions need site:read. Discover with type=project and teamId for OAuth. Follow pagination.nextCursor unchanged; project identity is the site ID.",
      "Read project definition for type, slug and domain. The private slug is stable and independent of the public sharing slug. Null domain requires repair before SDK installation.",
      "Create via create_site (Web only, domain required). Update via update_site with the version from get_resource(type=site,includeConfig=true), not the project definition. Type is immutable.",
    ],
  },
  tracking_settings: {
    readExample: {
      subject,
      type: "tracking_settings",
      id: "<site id>",
      view: "definition",
    },
    deleteEffect:
      "Not deletable through MCP; patch supported fields via update_site_settings.",
    notes: [
      "All tracking, privacy and blocking fields share the same version. Read the latest configuration before previewing each patch.",
      "KV updates are best-effort, not atomic CAS. A dry run never reserves a version; verify actual results after executing.",
    ],
  },
};
