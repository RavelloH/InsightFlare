import { cleanText, oneLine } from "./privacy-text";

export const QUERY_MAX_LENGTH = 100;

/** One spelling per search term, also used to recognize a repeated search. */
export const normalizeQuery = (value: string) => oneLine(value).toLowerCase();

export const cleanQuery = (value: string) =>
  cleanText(normalizeQuery(value), 100, true);
