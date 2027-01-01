import { dashboardTemplateExample } from "@/lib/agent/help/dashboard-example";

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
    discoveryExample?: object;
    readExample: object;
    deleteEffect: string;
    notes: string[];
  }
> = {
  custom_analysis: {
    discoveryExample: {
      type: "resource",
      resourceType: "custom_analysis",
      subject,
    },
    createExample: preview("custom_analysis", {
      name: "Signup activity",
      prepare: {
        kind: "preset",
        preset: "event-overview",
        eventKeys: ["custom:signup"],
      },
      preview: { cardIds: ["activity-1"] },
    }),
    readExample: {
      subject,
      type: "custom_analysis",
      id: "<analysis id>",
      view: "data",
      cardIds: ["activity-1"],
    },
    deleteEffect:
      "Archives the analysis. The confirmation call requires the current version.",
    notes: [
      "Discover analysis_preset resources for required answers and versions, then use a dry run to prepare the Canvas.",
      "Pass a stable idempotencyKey for create or copy execution. Create accepts editable config, a prepare recipe, or copyFrom with the current source id and version.",
      "Saved card reads and draft previews use the same project and reporting period as Canvas. One request reads at most four cards.",
    ],
  },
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
  insight: {
    discoveryExample: {
      type: "resource",
      resourceType: "insight",
      subject: { type: "team", id: "<team id>" },
      insightFilters: { status: "open", importantOnly: true },
      limit: 20,
    },
    readExample: { subject, type: "insight", id: "<insight id>" },
    deleteEffect: "Insight actions are available in the web application.",
    notes: [
      "List insights with discover(type=resource, resourceType=insight) and a site or team subject. Use insightFilters for category, status, importantOnly, from/to, and team siteIds. Dates are local calendar labels in each site's insight time zone and select insights overlapping [from,to).",
      "Items include siteId for reading a single insight. A page contains up to 50 insights ordered by lastDay and ID. Follow the cursor with the same subject and filters. The site coverage lists up to 50 authorized sites, includes enabled/timeZone/analyzedThrough, and distinguishes sites with no completed analysis. If truncated, use team siteIds to inspect a subset.",
      "Read signals, series and change history with get_resource. startDay and lastDay are day numbers on the insight's reporting calendar.",
    ],
  },
  notification_rule: {
    readExample: {
      subject: { type: "team", id: "<team id>" },
      type: "notification_rule",
      id: "<rule id>",
    },
    deleteEffect: "Manage rules in the web application.",
    notes: [
      "Discover team notification rules and read one with a whole-team OAuth grant and team owner or admin role.",
      "Read scheduling and last evaluation timestamps plus delivery counts by status for messages created in the last seven days. Timestamps use epoch seconds.",
    ],
  },
  dashboard: {
    createExample: dashboardTemplateExample,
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
    },
    deleteEffect:
      "Deletes the dashboard configuration, not the underlying analytics data.",
    notes: [
      "The outer subject determines ownership: personal is private, team may use private/team visibility. Do not put teamId into data.",
      "Update with cardEdits and defaults or a complete replacement config, never both. To reorder or resize use move and resize edits instead of sending config. Preserve the IDs of cards you replace.",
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
