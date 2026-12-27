/** Hosts of a developer's own machine or network. */
export const LOCAL_HOST =
  /^(?:localhost|127\.0\.0\.1|\[::1\]|::1|.*\.(?:local|localhost)|(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.[\d.]*)$/u;

/** The same for a statement, where the visits are not worth reading one by one. */
export const IS_LOCAL_HOST_SQL = `(
  hostname IN ('localhost', '127.0.0.1', '[::1]', '::1')
  OR hostname GLOB '*.local' OR hostname GLOB '*.localhost'
  OR (hostname NOT GLOB '*[^0-9.]*' AND (
    hostname GLOB '10.*' OR hostname GLOB '192.168.*'
    OR hostname GLOB '172.1[6-9].*' OR hostname GLOB '172.2[0-9].*'
    OR hostname GLOB '172.3[01].*')))`;
