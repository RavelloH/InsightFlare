// Stable persisted key: existing installations must keep their opt-out setting.
export const AUTOMATIC_ISSUE_FEEDBACK_CONFIG_KEY = "performance_reporting";
export interface AutomaticIssueFeedbackConfig {
  enabled: boolean;
  effective: boolean;
  reason:
    | "enabled"
    | "disabled"
    | "environment_disabled"
    | "demo"
    | "invalid_config"
    | "config_read_failed";
}
