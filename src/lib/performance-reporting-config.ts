export const PERFORMANCE_REPORTING_CONFIG_KEY = "performance_reporting";
export interface PerformanceReportingConfig {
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
