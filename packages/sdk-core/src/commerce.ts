/** The standard shop events of GA4, reduced to what was looked at or bought.
 * Never the order number, coupons or anything about the buyer. The browser and
 * the collector both run this, and the second time changes nothing. */
import { cleanText } from "./privacy-text";

export const COMMERCE_EVENTS = [
  "view_item_list",
  "select_item",
  "view_item",
  "add_to_cart",
  "add_to_wishlist",
  "view_cart",
  "remove_from_cart",
  "begin_checkout",
  "add_shipping_info",
  "add_payment_info",
  "purchase",
  "refund",
  "view_promotion",
  "select_promotion",
] as const;

export type CommerceEvent = (typeof COMMERCE_EVENTS)[number];

export interface CommerceItem {
  id?: string;
  name?: string;
  category?: string;
  price?: number;
  quantity?: number;
}

export interface CommerceData {
  /** All units, also of items that are not listed. */
  itemCount?: number;
  value?: number;
  currency?: string;
  items?: CommerceItem[];
}

type Input = Record<string, unknown>;

export const isCommerceEvent = (name: unknown): name is CommerceEvent =>
  COMMERCE_EVENTS.some((event) => event === name);

/** Shops often write amounts as text. */
function amount(value: unknown, max = 1e12) {
  const number =
    typeof value == "string" && /^\d+(?:\.\d+)?$/.test(value) ? +value : value;
  return typeof number == "number" && number >= 0 && number <= max
    ? number
    : undefined;
}

const count = (value: unknown) => {
  const number = amount(value, 1e6);
  return Number.isInteger(number) ? number : undefined;
};

const text = (value: unknown, max: number) =>
  typeof value == "string" ? cleanText(value.slice(0, 1000), max) : undefined;

const defined = <T extends object>(object: T) =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined),
  ) as T;

/** Accepts the names of GA4 and those of CommerceItem. */
function cleanItem(input: unknown, recordValue: boolean): CommerceItem {
  const item = (input && typeof input == "object" ? input : {}) as Input;
  const field = (name: string) => item[name] ?? item["item_" + name];
  // Article numbers can be long, so this one may look like a phone number.
  const id = String(field("id") ?? "").trim();
  return defined({
    id: /^[\p{L}\p{N}_.:/ -]{1,64}$/u.test(id) ? id : undefined,
    name: text(field("name"), 100),
    category: text(field("category"), 64),
    price: recordValue ? amount(item.price) : undefined,
    quantity: count(item.quantity),
  });
}

export function cleanCommerce(
  input: Readonly<Input>,
  recordValue: boolean,
): CommerceData {
  const list: unknown[] = Array.isArray(input.items) ? input.items : [];
  const items = list
    .slice(0, 10)
    .map((item) => cleanItem(item, recordValue))
    .filter((item) => Object.keys(item).length);
  const currency = String(input.currency ?? "")
    .trim()
    .toUpperCase();
  return defined({
    itemCount:
      count(input.itemCount) ??
      (list.length
        ? list.reduce<number>(
            (sum, item) => sum + (count((item as Input | null)?.quantity) ?? 1),
            0,
          )
        : undefined),
    value: recordValue ? amount(input.value) : undefined,
    currency: recordValue && /^[A-Z]{3}$/.test(currency) ? currency : undefined,
    items: items.length ? items : undefined,
  });
}
