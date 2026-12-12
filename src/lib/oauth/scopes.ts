export const scope = "analytics:read";
export const optionalScopes = {
  "analysis:read": [
    "Read shared filters and goal definitions",
    "读取团队共享筛选器和目标定义",
  ],
  "analytics_detail:read": [
    "Read event IDs, names and timestamps",
    "读取事件 ID、名称与时间",
  ],
  "analysis:write": ["Create and edit conversion goals", "创建和编辑转化目标"],
  "analysis:delete": ["Archive conversion goals", "归档转化目标"],
  "system:read": [
    "Read instance-wide scheduled task diagnostics",
    "读取整个实例的定时任务诊断",
  ],
};
export const supported = [scope, ...Object.keys(optionalScopes)];
export function validScopes(value: string) {
  const parts = value.split(" ");
  return (
    parts.includes(scope) &&
    parts.every((s) => supported.includes(s)) &&
    new Set(parts).size === parts.length &&
    (!parts.some((s) => s === "analysis:write" || s === "analysis:delete") ||
      parts.includes("analysis:read"))
  );
}
export function permitted(value: string, role: string, systemRole: string) {
  return value.split(" ").filter((s) => {
    if (s === "system:read") return systemRole === "admin";
    if (
      ["analysis:write", "analysis:delete", "analytics_detail:read"].includes(s)
    )
      return role === "owner" || role === "admin";
    return s === scope || s === "analysis:read";
  });
}
