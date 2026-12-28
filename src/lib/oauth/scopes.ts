export const scope = "analytics:read";
/** Stable OAuth connection scope; business permissions remain server-managed. */
export const connectionScope = "insightflare:access";
export const validProtocolScopes = (value: string) =>
  value === connectionScope || validScopes(value);
export const optionalScopes = {
  "analysis:read": [
    "Read goals, funnels, saved filters, annotations and dashboards available to you, including personal and team resources.",
    "读取你有权访问的目标、漏斗、保存的筛选器、注释和仪表盘，包括个人和团队资源。",
    "讀取你有權存取的目標、漏斗、儲存的篩選器、註解和儀表板，包括個人和團隊資源。",
    "アクセスできる目標、ファネル、保存済みフィルター、注釈、ダッシュボードを読み取ります。個人とチームのリソースが含まれます。",
  ],
  "event_schema:read": [
    "Read custom event field names, types and counts, but not field values.",
    "读取自定义事件的字段名称、类型和计数，不包含字段值。",
    "讀取自訂事件的欄位名稱、類型和計數，不包含欄位值。",
    "カスタムイベントのフィールド名、型、件数を読み取ります。フィールドの値は含みません。",
  ],
  "journey:read": [
    "Read single visitors and sessions under pseudonymous IDs: which pages they opened and which events they triggered, in order, with referring site, country and device type. Page paths come without query strings.",
    "读取单个访客和会话的记录（以化名标识）：依次打开过的页面和触发的事件，以及来源网站、国家和设备类型。页面路径不包含查询参数。",
    "讀取單一訪客和工作階段的記錄（以化名識別）：依序開啟過的頁面和觸發的事件，以及來源網站、國家和裝置類型。頁面路徑不包含查詢參數。",
    "個々の訪問者とセッションの記録を仮名の ID で読み取ります。開いたページと発生したイベントの順序、参照元サイト、国、デバイスの種類が含まれます。ページのパスにクエリ文字列は含まれません。",
  ],
  "analytics_detail:read": [
    "Read event IDs, names and timestamps.",
    "读取事件 ID、名称和发生时间。",
    "讀取事件 ID、名稱和發生時間。",
    "イベント ID、名前、発生時刻を読み取ります。",
  ],
  "analysis:write": [
    "Create, edit and delete analysis resources that you have permission to manage.",
    "创建、修改和删除你有权管理的分析资源。",
    "建立、修改和刪除你有權管理的分析資源。",
    "管理権限のある分析リソースを作成、編集、削除します。",
  ],
  "site:read": [
    "Read site information and public sharing settings.",
    "读取站点基本信息和公开分享设置。",
    "讀取站點基本資訊和公開分享設定。",
    "サイトの基本情報と公開共有設定を読み取ります。",
  ],
  "tracking:read": [
    "Read tracking, privacy and blocking settings, and view SDK installation instructions.",
    "读取统计、隐私和拦截设置，并获取统计 SDK 的接入说明。",
    "讀取統計、隱私和封鎖設定，並取得統計 SDK 的整合說明。",
    "トラッキング、プライバシー、ブロック設定と SDK の導入手順を読み取ります。",
  ],
  "site:write": [
    "Create sites in teams authorized in full, and edit authorized sites' names, domains and public sharing settings. Cannot delete sites.",
    "在已授权整个团队的情况下创建站点，并修改已授权站点的名称、域名和公开分享设置。不包含删除站点。",
    "在已授權整個團隊的情況下建立站點，並修改已授權站點的名稱、網域和公開分享設定。不包含刪除站點。",
    "チーム全体が許可されている場合にサイトを作成し、許可されたサイトの名前、ドメイン、公開共有設定を変更します。サイトの削除は含みません。",
  ],
  "tracking:write": [
    "Edit tracking, privacy and blocking settings for authorized sites.",
    "修改已授权站点的统计、隐私和拦截设置。",
    "修改已授權站點的統計、隱私和封鎖設定。",
    "許可されたサイトのトラッキング、プライバシー、ブロック設定を変更します。",
  ],
  "system:read": [
    "View scheduled tasks and their execution diagnostics across this instance. Available to system administrators only.",
    "查看整个实例的定时任务及运行诊断。仅系统管理员可授权。",
    "檢視整個執行個體的排程任務及執行診斷。僅系統管理員可授權。",
    "インスタンス全体のスケジュールタスクと実行診断を閲覧します。システム管理者のみ許可できます。",
  ],
};
/** UI display metadata; protocol scope identifiers and ordering stay unchanged. */
export const permissionGroups = [
  {
    label: ["Analytics", "统计分析", "統計分析", "アクセス分析"],
    scopes: ["analytics:read"],
  },
  {
    label: ["Analysis resources", "分析资源", "分析資源", "分析リソース"],
    scopes: ["analysis:read", "analysis:write"],
  },
  {
    label: [
      "Events and visitors",
      "事件与访客",
      "事件與訪客",
      "イベントと訪問者",
    ],
    scopes: ["event_schema:read", "analytics_detail:read", "journey:read"],
  },
  {
    label: ["Sites", "站点管理", "站點管理", "サイト管理"],
    scopes: ["site:read", "site:write"],
  },
  {
    label: [
      "Tracking configuration",
      "统计配置",
      "統計設定",
      "トラッキング設定",
    ],
    scopes: ["tracking:read", "tracking:write"],
  },
  {
    label: ["System", "系统管理", "系統管理", "システム管理"],
    scopes: ["system:read"],
  },
] as const;

export const permissionLabels = {
  "analytics:read": [
    "Read analytics",
    "统计数据读取",
    "統計資料讀取",
    "統計データの読み取り",
  ],
  "analysis:read": [
    "Read analysis resources",
    "分析资源读取",
    "分析資源讀取",
    "分析リソースの読み取り",
  ],
  "analysis:write": [
    "Manage analysis resources",
    "分析资源管理",
    "分析資源管理",
    "分析リソースの管理",
  ],
  "event_schema:read": [
    "Read event schema",
    "事件结构读取",
    "事件結構讀取",
    "イベント構造の読み取り",
  ],
  "analytics_detail:read": [
    "Read event details",
    "事件明细读取",
    "事件明細讀取",
    "イベント詳細の読み取り",
  ],
  "journey:read": [
    "Read visitor journeys",
    "访客旅程读取",
    "訪客旅程讀取",
    "訪問者ジャーニーの読み取り",
  ],
  "site:read": [
    "Read site information",
    "站点信息读取",
    "站點資訊讀取",
    "サイト情報の読み取り",
  ],
  "site:write": [
    "Manage sites",
    "站点信息管理",
    "站點資訊管理",
    "サイト情報の管理",
  ],
  "tracking:read": [
    "Read tracking configuration",
    "统计配置读取",
    "統計設定讀取",
    "トラッキング設定の読み取り",
  ],
  "tracking:write": [
    "Manage tracking configuration",
    "统计配置管理",
    "統計設定管理",
    "トラッキング設定の管理",
  ],
  "system:read": [
    "Read system diagnostics",
    "系统诊断读取",
    "系統診斷讀取",
    "システム診断の読み取り",
  ],
} as const satisfies Record<
  typeof scope | keyof typeof optionalScopes,
  readonly [string, string, string, string]
>;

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
  "site:write": "site:read",
  "tracking:write": "tracking:read",
};
/** Human-readable descriptions use the same labels as the selector, never protocol names. */
export function permissionDescription(
  key: keyof typeof permissionLabels,
  localeIndex: number,
) {
  const index = localeIndex >= 0 && localeIndex < 4 ? localeIndex : 0;
  if (key === scope) {
    return [
      "Read aggregated statistics such as visits, trends and traffic sources. Required for MCP access.",
      "读取访问量、趋势、流量来源等汇总统计数据。使用 MCP 必须授权此项。",
      "讀取瀏覽量、趨勢、流量來源等彙總統計資料。使用 MCP 必須授權此項。",
      "アクセス数、傾向、流入元などの集計データを読み取ります。MCP の利用に必須です。",
    ][index];
  }
  const description = optionalScopes[key][index];
  const parent = scopeDependencies[key] as
    keyof typeof permissionLabels | undefined;
  if (parent) {
    const name = permissionLabels[parent][index];
    return (
      description +
      [
        ` Requires “${name}”, which is selected automatically.`,
        `同时需要「${name}」，勾选时将自动选中该权限。`,
        `同時需要「${name}」，勾選時將自動選取該權限。`,
        `「${name}」も必要で、自動的に選択されます。`,
      ][index]
    );
  }
  if (key === "analytics_detail:read") {
    const name = permissionLabels["event_schema:read"][index];
    return (
      description +
      [
        ` Also allows reading aggregated event property values when “${name}” is granted.`,
        `同时授权「${name}」后，还可读取聚合后的事件属性值。`,
        `同時授權「${name}」後，還可讀取彙總後的事件屬性值。`,
        `「${name}」も許可すると、集計されたイベントプロパティの値も読み取れます。`,
      ][index]
    );
  }
  return description;
}

/** Shared UI selection semantics for consent, grant editing and manual client ceilings. */
export function updateScope(
  value: string,
  key: string,
  checked: boolean,
  allowed: readonly string[],
) {
  const set = new Set(value.split(" "));
  if (key === scope || (checked && !allowed.includes(key))) return value;
  if (checked) {
    const parent = scopeDependencies[key];
    if (parent && !allowed.includes(parent)) return value;
    if (parent) set.add(parent);
    set.add(key);
  } else {
    set.delete(key);
    for (const [child, parent] of Object.entries(scopeDependencies))
      if (parent === key) set.delete(child);
  }
  return supported.filter((s) => set.has(s)).join(" ");
}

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
    (!parts.includes("analysis:write") || parts.includes("analysis:read")) &&
    (!parts.includes("site:write") || parts.includes("site:read")) &&
    (!parts.includes("tracking:write") || parts.includes("tracking:read"))
  );
}
export function permitted(value: string, role: string, systemRole: string) {
  return value.split(" ").filter((s) => {
    if (s === "system:read") return systemRole === "admin";
    if (
      [
        "analysis:write",
        "site:write",
        "tracking:write",
        "journey:read",
        "event_schema:read",
        "analytics_detail:read",
      ].includes(s)
    )
      return role === "owner" || role === "admin";
    return (
      s === scope ||
      s === "analysis:read" ||
      s === "site:read" ||
      s === "tracking:read"
    );
  });
}
