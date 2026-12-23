import {
  type DemoCustomEventFact,
  demoEventLinked,
} from "@/lib/demo/realtime/events-facts";
import { demoOperatingSystemLabel } from "@/lib/demo/realtime/visit-helpers";
import { eventIdentity } from "@/lib/edge/analytics/contract/event-identity";

export function demoEventRecordFromFact(event: DemoCustomEventFact) {
  const visit = event.visit;
  const record = {
    eventId: event.eventId,
    eventName: event.eventName,
    system: Boolean(event.system),
    ...eventIdentity(event.eventName, Boolean(event.system)),
    occurredAt: event.occurredAt,
    receivedAt: event.receivedAt,
    sequence: event.sequence,
    visitId: visit.visitId,
    sessionId: visit.sessionId,
    visitorId: visit.visitorId,
    ...(visit.userId?.trim() ? { userId: visit.userId } : {}),
    pathname: visit.pathname,
    title: visit.title,
    hostname: visit.hostname,
    referrerHost: visit.referrerHost,
    country: visit.country,
    region: visit.regionName || visit.region,
    city: visit.cityName || visit.city,
    browser: visit.browser,
    browserVersion: visit.browserVersion,
    os: demoOperatingSystemLabel(visit.osVersion),
    osVersion: visit.osVersion,
    deviceType: visit.deviceType,
    nodeCount: event.properties ? Object.keys(event.properties).length + 1 : 18,
    valueCount: event.properties ? Object.keys(event.properties).length : 13,
  };
  return demoEventLinked(event)
    ? record
    : {
        ...record,
        userId: undefined,
        visitId: "",
        sessionId: "",
        visitorId: "",
        pathname: "",
        title: "",
        hostname: "",
        referrerHost: "",
        country: "",
        region: "",
        city: "",
        browser: "",
        browserVersion: "",
        os: "",
        osVersion: "",
        deviceType: "",
      };
}
