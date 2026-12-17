// packages/core/src/ics/generate.ts
import { randomUUID } from "node:crypto";
import ICAL from "ical.js";
import "./_tz-init.js";
import { convertToZone, setAlarms, setCategories } from "./_shared.js";
import { IcsGenerateError } from "./errors.js";
import { normalizeRecurrenceRule } from "./rrule.js";
import type { EventCreateProps } from "./types.js";

export function toIcalTime(iso: string, allDay: boolean, tzid?: string): ICAL.Time {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    throw new IcsGenerateError(`Invalid ISO date: ${iso}`, null);
  }
  if (allDay) {
    return ICAL.Time.fromDateString(date.toISOString().slice(0, 10));
  }
  if (tzid) {
    const zone = ICAL.TimezoneService.get(tzid);
    if (zone) {
      const utc = ICAL.Time.fromJSDate(date, true);
      return convertToZone(utc, zone);
    }
  }
  return ICAL.Time.fromJSDate(date, true);
}

/**
 * The VTIMEZONE definition for an IANA zone as a standalone VCALENDAR, which
 * is what CalDAV's `calendar-timezone` property (RFC 4791 §5.2.2) carries.
 * `null` for a name that is not an IANA zone the runtime knows.
 */
export function generateVTimezoneIcs(tzid: string): string | null {
  const zone = ICAL.TimezoneService.get(tzid);
  if (!zone?.component) return null;
  const calendar = new ICAL.Component(["vcalendar", [], []]);
  calendar.updatePropertyWithValue("prodid", "-//pim-core//cal-mcp//EN");
  calendar.updatePropertyWithValue("version", "2.0");
  // A copy: the service's component is shared, and addSubcomponent re-parents.
  calendar.addSubcomponent(ICAL.Component.fromString(zone.component.toString()));
  return calendar.toString();
}

export function generateEventIcs(props: EventCreateProps): string {
  if (props.attendees && props.attendees.length > 0 && !props.organizer) {
    throw new IcsGenerateError("ORGANIZER is required when ATTENDEE is present (RFC 6638)", null);
  }

  const calendar = new ICAL.Component(["vcalendar", [], []]);
  calendar.updatePropertyWithValue("prodid", "-//pim-core//cal-mcp//EN");
  calendar.updatePropertyWithValue("version", "2.0");

  if (props.timezone) {
    const zone = ICAL.TimezoneService.get(props.timezone);
    if (zone?.component) {
      // A copy, as in generateVTimezoneIcs: TimezoneService hands out one
      // shared component per zone, and addSubcomponent re-parents whatever
      // it is given, so adding it directly would pull it out of the previous
      // calendar that used it.
      calendar.addSubcomponent(ICAL.Component.fromString(zone.component.toString()));
    }
  }

  const vevent = new ICAL.Component("vevent");

  const uid = props.uid ?? `${randomUUID()}@pim-core`;
  vevent.updatePropertyWithValue("uid", uid);
  vevent.updatePropertyWithValue("dtstamp", ICAL.Time.now());
  vevent.updatePropertyWithValue("summary", props.title);
  vevent.updatePropertyWithValue("status", "CONFIRMED");

  const allDay = props.allDay === true;
  const dtstart = toIcalTime(props.start, allDay, props.timezone);
  const dtend = toIcalTime(props.end, allDay, props.timezone);
  const dtstartProp = vevent.updatePropertyWithValue("dtstart", dtstart);
  const dtendProp = vevent.updatePropertyWithValue("dtend", dtend);
  if (props.timezone && !allDay) {
    dtstartProp.setParameter("tzid", props.timezone);
    dtendProp.setParameter("tzid", props.timezone);
  }

  if (props.location) vevent.updatePropertyWithValue("location", props.location);
  if (props.description) vevent.updatePropertyWithValue("description", props.description);

  if (props.availability === "free") vevent.updatePropertyWithValue("transp", "TRANSPARENT");
  else if (props.availability === "busy") vevent.updatePropertyWithValue("transp", "OPAQUE");

  if (props.organizer) {
    const name =
      props.organizer.name && props.organizer.name.trim().length > 0
        ? props.organizer.name
        : props.organizer.email.split("@")[0];
    const orgProp = vevent.updatePropertyWithValue("organizer", `mailto:${props.organizer.email}`);
    orgProp.setParameter("cn", name);
  }

  if (props.attendees) {
    for (const att of props.attendees) {
      vevent.addPropertyWithValue("attendee", `mailto:${att.email}`);
    }
  }

  if (props.categories && props.categories.length > 0) {
    setCategories(vevent, props.categories);
  }

  if (props.recurrenceRule) {
    const normalized = normalizeRecurrenceRule(props.recurrenceRule);
    if (!normalized) {
      throw new IcsGenerateError(`Invalid recurrenceRule: ${props.recurrenceRule}`, null);
    }
    vevent.addProperty(ICAL.Property.fromString(`RRULE:${normalized}`));
  }

  if (props.alarms) setAlarms(vevent, props.alarms);

  calendar.addSubcomponent(vevent);
  return calendar.toString();
}
