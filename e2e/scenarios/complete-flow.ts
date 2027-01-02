import { test } from "@playwright/test";

import { createFlowContext } from "../support/flow-context";
import { registerAccountTopologyScenarios } from "./account-topology";
import { registerAnalyticsArchiveScenarios } from "./analytics-archive";
import { registerAuthLinkAccessibilityScenario } from "./auth-link-accessibility";
import { registerBootstrapScenarios } from "./bootstrap";
import { registerCardPresetScenario } from "./card-presets";
import { registerCustomAnalysisScenario } from "./custom-analytics";
import { registerLayerSystemScenarios } from "./layer-system";
import { registerMobileLayoutRegressionScenario } from "./mobile-layout-regression";
import { registerNonFunnelCoverageScenarios } from "./non-funnel-coverage";
import { registerNotificationChannelScenario } from "./notification-channels";
import { registerNotificationScenarios } from "./notifications";
import { registerP2AnalyticsScenario } from "./p2-analytics";
import { registerPerceptionScenarios } from "./perception-search";
import { registerPlatformIntegrationScenarios } from "./platform-integrations";
import { registerResponsiveControlsScenario } from "./responsive-controls";
import { registerSitePluginLifecycle } from "./site-plugin-lifecycle";
import { registerSystemLifecycleScenarios } from "./system-lifecycle";
import { registerTeamSiteManagementScenarios } from "./team-site-management";
import { registerTrackerCanvasObservation } from "./tracker-canvas-observation";
import { registerTrackerF0EventProjection } from "./tracker-f0-event-projection";
import { registerTrackerF0ExactAliases } from "./tracker-f0-path-aliases";
import { registerTrackerPageUrlHook } from "./tracker-page-url-hook";
import { registerTrackerPlugins } from "./tracker-plugins";
import { registerServedSizeMatrix } from "./tracker-served-size-matrix";
import {
  registerOverviewPreviewScenario,
  registerRealtimeRevocationScenario,
  registerTrackingRealtimeScenarios,
} from "./tracking-realtime";
import { registerUiGalleryScenarios } from "./ui-gallery";
import { registerWidgetScenarios } from "./widgets";

// Playwright schedules files independently. This is intentionally the only
// registered E2E graph, so the stateful scenarios always run in this order.
const context = createFlowContext();

test.describe.serial("InsightFlare E2E", () => {
  registerBootstrapScenarios(context);
  registerAccountTopologyScenarios(context);
  registerTeamSiteManagementScenarios(context);
  registerTrackingRealtimeScenarios(context);
  registerWidgetScenarios(context);
  registerPerceptionScenarios(context);
  registerAnalyticsArchiveScenarios(context);
  registerNotificationScenarios(context);
  registerPlatformIntegrationScenarios(context);
  registerNotificationChannelScenario(context);
  registerNonFunnelCoverageScenarios(context);
  registerSystemLifecycleScenarios(context);
  registerLayerSystemScenarios(context);
});

// These cases create independent data or exercise public component fixtures.
// A failing shared-data scenario must not prevent their diagnostics.
test.describe("InsightFlare independent E2E", () => {
  registerSitePluginLifecycle(context);
  registerTrackerPlugins(context);
  registerTrackerF0ExactAliases(context);
  registerTrackerF0EventProjection(context);
  registerTrackerPageUrlHook(context);
  registerServedSizeMatrix(context);
  registerTrackerCanvasObservation(context);
  registerUiGalleryScenarios();
  registerOverviewPreviewScenario(context);
  registerRealtimeRevocationScenario(context);
  registerP2AnalyticsScenario(context);
  registerCardPresetScenario(context);
  registerCustomAnalysisScenario(context);
  registerAuthLinkAccessibilityScenario(context);
  registerMobileLayoutRegressionScenario(context);
  registerResponsiveControlsScenario(context);
});
