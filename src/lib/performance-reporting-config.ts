export const PERFORMANCE_REPORTING_CONFIG_KEY = "performance_reporting";
export interface PerformanceReportingConfig {
  enabled: boolean;
  effective: boolean;
  receiverReady: boolean;
  reason:
    | "enabled"
    | "disabled"
    | "environment_disabled"
    | "receiver_not_ready"
    | "demo"
    | "invalid_config"
    | "config_read_failed";
}
