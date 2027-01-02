/** What a field's name hints at. A hint orders what is offered and raises a
 * question; it never says what a number means. */
const words = (path: string) =>
  path
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
export const named = (path: string, names: readonly string[], text?: RegExp) =>
  words(path).some((word) => names.includes(word)) || Boolean(text?.test(path));

export const isTest = (path: string) =>
  named(
    path,
    ["test", "istest", "sandbox", "debug", "dummy"],
    /测试|測試|テスト/,
  );
export const isStatus = (path: string) =>
  named(
    path,
    ["status", "outcome", "result", "state"],
    /状态|狀態|结果|結果|状況/,
  );
export const isDuration = (path: string) =>
  named(
    path,
    ["duration", "latency", "elapsed", "ms", "seconds"],
    /耗时|耗時|时长|時長|所要時間/,
  );
export const isMoney = (path: string) =>
  named(
    path,
    ["amount", "revenue", "total", "fee", "cost", "cents", "tax", "discount"],
    /金额|金額|费|費|収益/,
  );
export const isAmountOf = (path: string) =>
  named(
    path,
    ["quantity", "qty", "weight", "tokens", "bytes", "points", "usage"],
    /数量|數量|重量|个数|個數/,
  );
export const isObject = (path: string) =>
  named(path, ["id", "no", "number", "uuid"], /编号|編號|单号|單號|番号/) &&
  !named(path, ["request", "trace", "event", "session", "span"]);

/** How much of something an object has, which its last record says. */
export const isHeld = (path: string) =>
  named(
    path,
    ["balance", "remaining", "stock", "inventory", "left"],
    /余额|餘額|剩余|剩餘|库存|庫存|残高|在庫/,
  );
/** Something that is handed in once, so that two records of it are a repeat. */
export const isOnce = (path: string) =>
  isObject(path) &&
  named(
    path,
    ["order", "transaction", "txn", "trade", "invoice", "payment", "receipt"],
    /订单|訂單|交易|单号|單號|注文/,
  );
/** A number that others are held against. */
export const isGoal = (path: string) =>
  named(
    path,
    ["goal", "target", "quota", "budget", "planned", "expected"],
    /目标|目標|预算|預算|計画/,
  );
/** One of a few steps that come one after the other. */
export const isStep = (path: string) =>
  named(
    path,
    ["stage", "step", "milestone", "phase", "checkpoint", "level"],
    /阶段|階段|步骤|步驟|里程碑|段階|ステップ/,
  );
/** What was counted up to this record. */
export const isRunning = (path: string) =>
  named(path, ["cumulative", "accumulated", "running", "sofar"], /累计|累計/);
/** Numbers that only name something. */
export const isCode = (path: string) =>
  named(path, [
    "code",
    "status",
    "version",
    "year",
    "month",
    "port",
    "index",
    "timestamp",
    "date",
    "epoch",
  ]);
/** What one of something costs, which the number sold would have to weigh. */
export const isPrice = (path: string) => named(path, ["price"], /单价|單價/);
/** What a record was marked as at its end, not what it is about. */
export const isGrade = (path: string) =>
  named(path, ["grade", "level", "tier", "rank"], /等级|等級/);
/** What may follow a country in a name that still is about the country. */
const OF_COUNTRY = ["code", "iso", "iso2", "alpha2", "id", "name", "region"];
/** Where something is, if its values are codes of countries as well. Codes of
 * other things in a country, such as its states, look the same. */
export function isCountry(path: string) {
  // A key may hold what stands between two of them, and is written out then.
  const name = path.replaceAll("~1", "/").replaceAll("~0", "~");
  const parts = words(name).filter(Boolean);
  const at = parts.findIndex((word) =>
    ["country", "countries", "nation"].includes(word),
  );
  return at < 0
    ? /(国家|國家|国|國)([/_ -]?(地区|地區|地域))?[/_ -]?(代码|代碼|编码|編碼|コード|code)?$/i.test(
        name,
      )
    : parts.slice(at + 1).every((word) => OF_COUNTRY.includes(word));
}
/** What a thing is called, which reads better than a code for it. */
export const isName = (path: string) =>
  ["name", "title", "label", "slug"].includes(words(path).at(-1)!) ||
  /(名称|名稱|标题|標題|タイトル|名)$/.test(path);
/** How something stood before the record, which is not how it stands. */
export const isEarlier = (path: string) =>
  named(
    path,
    ["from", "previous", "prev", "prior", "old", "before"],
    /原状态|原狀態|之前|变更前|變更前/,
  );
/** Two ways that money or goods go, which a total would mix. */
export const WAYS =
  /^(in|out|credit|debit|income|expense|deposit|withdrawal|inbound|outbound|sale|purchase|payment|charge|refund|收入|支出|入账|出账|转入|转出|付款|销售|退款|入|出)$/i;
