export const scope = "analytics:read";
export const optionalScopes = {
  "analysis:read": [
    "Read all analysis definitions accessible to the authorized identity, including personal and team resources",
    "读取授权身份有权访问的所有分析定义，包括个人及团队资源",
    "讀取授權身分有權存取的所有分析定義，包括個人及團隊資源",
    "認可されたユーザーがアクセスできるすべての分析定義（個人・チームのリソースを含む）を読み取る",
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
    "Read event IDs, names and timestamps; with event schema access, read aggregated event property values",
    "读取事件 ID、名称与时间；同时授权事件结构时，可读取聚合的事件属性值",
    "讀取事件 ID、名稱與時間；同時授權事件結構時，可讀取彙總的事件屬性值",
    "イベント ID、名前、時刻を読み取る。イベント構造の権限と併用すると集計されたプロパティ値も読み取る",
  ],
  "analysis:write": [
    "Create, update and delete analysis resources that the authorized identity may manage (requires analysis:read)",
    "创建、更新和删除授权身份有权管理的分析资源（需读取定义）",
    "建立、更新和刪除授權身分有權管理的分析資源（需讀取定義）",
    "認可されたユーザーが管理できる分析リソースを作成、更新、削除する（定義の読み取りが必要）",
  ],
  "system:read": [
    "Read instance-wide scheduled task diagnostics",
    "读取整个实例的定时任务诊断",
    "讀取整個執行個體的排程任務診斷",
    "インスタンス全体のスケジュールタスクの診断を読み取る",
  ],
};
export const supported = [scope, ...Object.keys(optionalScopes)];
export const allSupportedScopes = supported.join(" ");

// Only an administrator-created manual registration may impose a client ceiling.
// Legacy DCR/CIMD allowed_scope values are untrusted declarations, not policy.
// SQL callers use the canonical oauth_clients alias c; values are source constants.
export const clientScopeCeilingSql =
  "CASE WHEN c.registration='manual' AND c.id NOT LIKE 'https://%' THEN c.allowed_scope ELSE '" +
  allSupportedScopes +
  "' END";

/** A bounded protocol hint, not a grant. Unknown/duplicate scopes do not confer access. */
export function validScopeRequest(value: string) {
  return (
    value.length <= 512 &&
    (value === "" ||
      (!/[^!#-[\]-~ ]/.test(value) &&
        !value.startsWith(" ") &&
        !value.endsWith(" ") &&
        !value.includes("  ")))
  );
}
/** Canonicalize a bounded client request without granting or dropping unknown scopes. */
export function normalizeScopeRequest(value: string): string | null {
  if (!validScopeRequest(value)) return null;
  return [...new Set(value.split(" ").filter(Boolean))].join(" ");
}

/** Authorization hints may be repeated by clients; all other parameters remain unique. */
export function authorizationScopeHint(params: URLSearchParams): string | null {
  const values = params.getAll("scope");
  return normalizeScopeRequest(values.length ? values.join(" ") : scope);
}

export const scopeDependencies: Readonly<Record<string, string>> = {
  "journey:read": "analytics_detail:read",
  "analysis:write": "analysis:read",
};
export function initialScopeSelection(
  requested: readonly string[],
  allowed: readonly string[],
  systemAdmin: boolean,
) {
  const available = new Set(
    allowed.filter((s) => s !== "system:read" || systemAdmin),
  );
  const selected = new Set<string>([scope]);
  for (const s of requested) {
    if (!supported.includes(s) || !available.has(s)) continue;
    const dependency = scopeDependencies[s];
    if (dependency && !available.has(dependency)) continue;
    selected.add(s);
    if (dependency) selected.add(dependency);
  }
  return supported.filter((s) => selected.has(s)).join(" ");
}
export function validScopes(value: string) {
  const parts = value.split(" ");
  return (
    parts.includes(scope) &&
    (!parts.includes("journey:read") ||
      parts.includes("analytics_detail:read")) &&
    parts.every((s) => supported.includes(s)) &&
    new Set(parts).size === parts.length &&
    (!parts.includes("analysis:write") || parts.includes("analysis:read"))
  );
}
export function permitted(value: string, role: string, systemRole: string) {
  return value.split(" ").filter((s) => {
    if (s === "system:read") return systemRole === "admin";
    if (
      [
        "analysis:write",
        "journey:read",
        "event_schema:read",
        "analytics_detail:read",
      ].includes(s)
    )
      return role === "owner" || role === "admin";
    return s === scope || s === "analysis:read";
  });
}
