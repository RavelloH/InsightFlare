/**
 * Card tables, the ranking and the canvas data table alike: fixed layout
 * inside a card, so numeric columns keep their width and long labels end
 * in an ellipsis instead of widening the table, and the header stays in
 * view while rows scroll.
 */
export const CARD_TABLE_CLASS =
  "border-0 bg-transparent [&_table]:table-fixed [&_th:first-child>div]:truncate [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:z-[1] [&_thead_th]:bg-card";
