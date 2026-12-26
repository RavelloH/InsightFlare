/** Values that a site hands to its own data layer or events. They were meant
 * for other tools, so nobody checked them for this one: forwarding them needs a
 * harmless name and a harmless value, or a rule that asks for them. The browser
 * and the collector both run this, and the second time changes nothing. */
export {
  cleanEventName,
  cleanExternal,
  cleanExternalFields,
  EXTERNAL_MAX_FIELDS,
} from "./external-auto";
export type { ExternalValue, MappingField } from "./external-map";
export { mapFields } from "./external-map";
