/**
 * How many Demo visits or events one Explore read may go through. A page reads
 * them on the visitor's own device, off its main thread, so a whole team fits
 * there; a deployed Worker keeps the limit the D1 reader has.
 */
export function demoFactLimit(): number {
  return typeof location === "undefined" ? 20_000 : 150_000;
}
