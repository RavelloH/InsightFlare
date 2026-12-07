import {
  restoreDemoDashboards,
  snapshotDemoDashboards,
} from "@/lib/custom-dashboards/demo/store";
import {
  restoreDemoFunnels,
  snapshotDemoFunnels,
} from "@/lib/demo/realtime/funnels";
import { restoreDemoGoals, snapshotDemoGoals } from "@/lib/demo/realtime/goals";
import {
  restoreDemoSavedFilters,
  snapshotDemoSavedFilters,
} from "@/lib/demo/realtime/saved-filters";

export function snapshotDemoState() {
  return {
    dashboards: snapshotDemoDashboards(),
    goals: snapshotDemoGoals(),
    funnels: snapshotDemoFunnels(),
    savedFilters: snapshotDemoSavedFilters(),
  };
}
export type DemoMutableState = ReturnType<typeof snapshotDemoState>;
export function restoreDemoState(state: DemoMutableState) {
  restoreDemoDashboards(state.dashboards);
  restoreDemoGoals(state.goals);
  restoreDemoFunnels(state.funnels);
  restoreDemoSavedFilters(state.savedFilters);
}
