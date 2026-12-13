export const scope = "analytics:read";
export const optionalScopes = {
  "analysis:read": [
    "Read shared filters, funnel and goal definitions",
    "读取团队共享筛选器、漏斗和目标定义",
    "讀取團隊共用篩選器、漏斗及目標定義",
    "共有フィルター、ファネル、目標の定義を読み取る",
  ],
  "event_schema:read": [
    "Read custom event field names, types and counts. Excludes values.",
    "读取自定义事件字段名、类型和计数，不含字段值。",
    "讀取自訂事件欄位名稱、類型與計數，不含欄位值。",
    "カスタムイベントのフィールド名、型、件数を読み取ります。値は含みません。",
  ],
  "journey:read": [
    "Read pseudonymous visitor and session IDs, activity and event timelines (requires event details)",
    "读取访客和会话标识、活动及事件时间线（需同时授权事件明细）",
    "讀取訪客與工作階段識別碼、活動與事件時間軸（需授權事件明細）",
    "訪問者とセッションの識別子、活動、イベント履歴を読み取る（イベント詳細の許可が必要）",
  ],
  "analytics_detail:read": [
    "Read event IDs, names and timestamps",
    "读取事件 ID、名称与时间",
    "讀取事件 ID、名稱與時間",
    "イベント ID、名前、時刻を読み取る",
  ],
  "analysis:write": [
    "Create and edit conversion goals (requires analysis:read)",
    "创建和编辑转化目标（需读取定义）",
    "建立和編輯轉換目標（需讀取定義）",
    "目標を作成、編集する（定義の読み取りが必要）",
  ],
  "analysis:delete": [
    "Archive conversion goals (requires analysis:read)",
    "归档转化目标（需读取定义）",
    "封存轉換目標（需讀取定義）",
    "目標をアーカイブする（定義の読み取りが必要）",
  ],
  "system:read": [
    "Read instance-wide scheduled task diagnostics",
    "读取整个实例的定时任务诊断",
    "讀取整個執行個體的排程任務診斷",
    "インスタンス全体のスケジュールタスクの診断を読み取る",
  ],
};
export const supported = [scope, ...Object.keys(optionalScopes)];
export function validScopes(value: string) {
  const parts = value.split(" ");
  return (
    parts.includes(scope) &&
    (!parts.includes("journey:read") ||
      parts.includes("analytics_detail:read")) &&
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
      [
        "analysis:write",
        "analysis:delete",
        "journey:read",
        "event_schema:read",
        "analytics_detail:read",
      ].includes(s)
    )
      return role === "owner" || role === "admin";
    return s === scope || s === "analysis:read";
  });
}
