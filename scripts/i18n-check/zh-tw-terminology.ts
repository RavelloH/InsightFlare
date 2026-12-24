export interface ZhTwTerminologyRule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

export interface ZhTwTerminologyIssue {
  readonly key: string;
  readonly ruleId: string;
  readonly match: string;
  readonly replacement: string;
  readonly value: string;
}

/**
 * Context-aware Mainland Chinese terminology rules for the zh-TW locale catalog.
 * Avoids blanket replacements that would break valid Taiwan usages such as
 * 用戶端, 服務端點, 國家/幣別/錯誤代碼, 點擊事件, 固定時間, and 並排查看.
 */
export const ZH_TW_TERMINOLOGY_RULES: readonly ZhTwTerminologyRule[] = [
  { id: "data", pattern: /數據/, replacement: "資料" },
  { id: "default", pattern: /默認/, replacement: "預設" },
  { id: "server", pattern: /服務器/, replacement: "伺服器" },
  { id: "server-side", pattern: /服務端(?!點)/, replacement: "伺服器端" },
  { id: "client-side", pattern: /客戶端/, replacement: "用戶端" },
  { id: "tai-variant", pattern: /[後前平]臺|控制臺/, replacement: "台 / 背景" },
  { id: "network", pattern: /網絡/, replacement: "網路" },
  { id: "load", pattern: /加載/, replacement: "載入" },
  { id: "online", pattern: /在線/, replacement: "線上" },
  { id: "dashboard", pattern: /儀表盤/, replacement: "儀表板" },
  { id: "viewport", pattern: /視口/, replacement: "檢視區" },
  { id: "response", pattern: /響應/, replacement: "回應" },
  { id: "verify", pattern: /校驗/, replacement: "驗證" },
  { id: "alert", pattern: /告警/, replacement: "警示" },
  { id: "log", pattern: /日誌/, replacement: "記錄" },
  { id: "list", pattern: /列表/, replacement: "清單" },
  { id: "tab", pattern: /標籤頁|選項卡/, replacement: "分頁" },
  { id: "modal", pattern: /彈窗/, replacement: "對話框" },
  { id: "bandwidth", pattern: /帶寬/, replacement: "頻寬 / 區間帶" },
  { id: "protocol", pattern: /協議/, replacement: "通訊協定" },
  { id: "custom", pattern: /自定義/, replacement: "自訂" },
  { id: "bar-chart", pattern: /柱狀圖/, replacement: "長條圖" },
  { id: "breakpoint", pattern: /(?<!中)斷點/, replacement: "中斷點" },
  {
    id: "device-end",
    pattern: /行動端|移動端|桌面端/,
    replacement: "行動裝置 / 桌面裝置",
  },
  { id: "input-box", pattern: /輸入框/, replacement: "輸入欄位" },
  { id: "site", pattern: /站點/, replacement: "網站" },
  { id: "create-new", pattern: /新建/, replacement: "建立 / 新增" },
  { id: "instance", pattern: /實例/, replacement: "執行個體" },
  { id: "visit", pattern: /訪問/, replacement: "造訪" },
  { id: "collect", pattern: /採集/, replacement: "收集" },
  { id: "acquire", pattern: /獲取/, replacement: "取得" },
  { id: "aggregate", pattern: /聚合/, replacement: "彙總" },
  { id: "feedback", pattern: /反饋/, replacement: "回饋" },
  { id: "troubleshoot", pattern: /(?<!並)排查/, replacement: "除錯" },
  { id: "scheduled", pattern: /(?<![固選設給])定時/, replacement: "排程" },
  { id: "software-hardware", pattern: /軟件|硬件/, replacement: "軟體 / 硬體" },
  {
    id: "mouse-screen",
    pattern: /鼠標|屏幕|分辨率/,
    replacement: "滑鼠 / 螢幕 / 解析度",
  },
  {
    id: "cache-export-import",
    pattern: /緩存|導出|導入|登錄/,
    replacement: "快取 / 匯出 / 匯入 / 登入",
  },
  {
    id: "code-terms",
    pattern: /密鑰|腳本|插件|組件|模塊|字段/,
    replacement: "金鑰 / 指令碼 / 外掛 / 元件 / 模組 / 欄位",
  },
  {
    id: "runtime-terms",
    pattern: /超時|回調|隊列|數組|字符串|變量|常量|函數/,
    replacement: "逾時 / 回呼 / 佇列 / 陣列 / 字串 / 變數 / 常數 / 函式",
  },
  {
    id: "clipboard-account",
    pattern: /粘貼|複制|剪貼板|賬號|賬戶/,
    replacement: "貼上 / 複製 / 剪貼簿 / 帳號 / 帳戶",
  },
  {
    id: "system-terms",
    pattern: /內存|硬盤|端口|網關/,
    replacement: "記憶體 / 硬碟 / 連接埠 / 閘道",
  },
];

export function findZhTwTerminologyIssues(
  zhTwLeaves: Map<string, string>,
): ZhTwTerminologyIssue[] {
  const issues: ZhTwTerminologyIssue[] = [];

  for (const [key, value] of zhTwLeaves) {
    for (const rule of ZH_TW_TERMINOLOGY_RULES) {
      const match = rule.pattern.exec(value);
      if (match) {
        issues.push({
          key,
          ruleId: rule.id,
          match: match[0],
          replacement: rule.replacement,
          value,
        });
      }
    }
  }

  return issues.sort(
    (left, right) =>
      left.key.localeCompare(right.key) ||
      left.ruleId.localeCompare(right.ruleId),
  );
}
