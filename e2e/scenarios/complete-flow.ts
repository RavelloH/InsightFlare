import { test } from "@playwright/test";

import { createFlowContext } from "../support/flow-context";
import { registerAccountTopologyScenarios } from "./account-topology";
import { registerAnalyticsArchiveScenarios } from "./analytics-archive";
import { registerAuthLinkAccessibilityScenario } from "./auth-link-accessibility";
import { registerBootstrapScenarios } from "./bootstrap";
import { registerCardPresetScenario } from "./card-presets";
import { registerLayerSystemScenarios } from "./layer-system";
import { registerNonFunnelCoverageScenarios } from "./non-funnel-coverage";
import { registerNotificationScenarios } from "./notifications";
import { registerP2AnalyticsScenario } from "./p2-analytics";
import { registerPerceptionScenarios } from "./perception-search";
import { registerPlatformIntegrationScenarios } from "./platform-integrations";
import { registerSitePluginLifecycle } from "./site-plugin-lifecycle";
import { registerSystemLifecycleScenarios } from "./system-lifecycle";
import { registerTeamSiteManagementScenarios } from "./team-site-management";
import { registerTrackerCanvasObservation } from "./tracker-canvas-observation";
import { registerTrackerExpansionBatchOne } from "./tracker-expansion-batch-one";
import { registerTrackerExpansionBatchThree } from "./tracker-expansion-batch-three";
import { registerTrackerExpansionBatchTwo } from "./tracker-expansion-batch-two";
import { registerTrackerExpansionSupplemental } from "./tracker-expansion-supplemental";
import { registerTrackerF0EventProjection } from "./tracker-f0-event-projection";
import { registerTrackerF0ExactAliases } from "./tracker-f0-path-aliases";
import { registerTrackerOutboundUrlHook } from "./tracker-outbound-url-hook";
import { registerTrackerPageUrlHook } from "./tracker-page-url-hook";
import { registerServedSizeMatrix } from "./tracker-served-size-matrix";
import { registerTrackerUrlTargetHook } from "./tracker-url-target-hook";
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
  registerNonFunnelCoverageScenarios(context);
  registerSystemLifecycleScenarios(context);
  registerLayerSystemScenarios(context);
});

// These cases create independent data or exercise public component fixtures.
// A failing shared-data scenario must not prevent their diagnostics.
test.describe("InsightFlare independent E2E", () => {
  registerSitePluginLifecycle(context);
  registerTrackerExpansionBatchOne(context);
  registerTrackerExpansionBatchTwo(context);
  registerTrackerExpansionBatchThree(context);
  registerTrackerF0ExactAliases(context);
  registerTrackerF0EventProjection(context);
  registerTrackerPageUrlHook(context);
  registerTrackerUrlTargetHook(context);
  registerTrackerOutboundUrlHook(context);
  registerServedSizeMatrix(context);
  registerTrackerExpansionSupplemental(context);
  registerTrackerCanvasObservation(context);
  registerUiGalleryScenarios();
  registerOverviewPreviewScenario(context);
  registerRealtimeRevocationScenario(context);
  registerP2AnalyticsScenario(context);
  registerCardPresetScenario(context);
  registerAuthLinkAccessibilityScenario(context);
});
