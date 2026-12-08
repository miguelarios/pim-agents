import ICAL from "ical.js";
import { intlVtimezone } from "./intl-zones.js";

let initialized = false;

/**
 * Makes ICAL.TimezoneService resolve every IANA zone the runtime knows, with
 * definitions built from the runtime's own data (intl-zones.ts) on first use.
 *
 * ical.js looks zones up through `TimezoneService.get` and `.has`, its own
 * parser included, so those two are wrapped: a name not yet registered is
 * built and registered, then answered as before. Building a zone takes a few
 * milliseconds, so doing it on demand keeps the ~400 a process never touches
 * from costing anything at startup.
 */
export function initializeTimezones(): void {
  if (initialized) return;
  initialized = true;

  const service = ICAL.TimezoneService;
  const get = service.get.bind(service);
  const has = service.has.bind(service);
  const failed = new Set<string>();

  const resolve = (tzid: string): ICAL.Timezone | undefined => {
    const known = get(tzid);
    if (known || typeof tzid !== "string" || failed.has(tzid)) return known;
    const vtimezone = intlVtimezone(tzid);
    if (!vtimezone) {
      failed.add(tzid);
      return undefined;
    }
    const zone = new ICAL.Timezone({ component: ICAL.Component.fromString(vtimezone) });
    service.register(zone, tzid);
    return zone;
  };

  // ical.js types `get` as always returning a zone; at runtime it returns
  // undefined for an unknown name, as this does.
  service.get = resolve as typeof service.get;
  service.has = (tzid: string) => has(tzid) || resolve(tzid) !== undefined;
}

initializeTimezones();
