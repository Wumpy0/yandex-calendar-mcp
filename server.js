import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import ICAL from "ical.js";
import { DAVClient } from "tsdav";
import { z } from "zod";

try {
  process.loadEnvFile(fileURLToPath(new URL(".env", import.meta.url)));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const yandexUrl = new URL("https://caldav.yandex.ru/");
const tomskOffset = "+07:00";
const dayInMs = 86_400_000;
const tomskDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tomsk", year: "numeric", month: "2-digit", day: "2-digit",
});
const server = new McpServer({ name: "yandex-calendar", version: "0.10.0" });
const accessError = "Яндекс отклонил доступ. Проверьте пароль приложения и права на календарь.";
const eventDateInput = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const weekdays = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const recurrenceInput = z.object({
  frequency: z.enum(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]),
  interval: z.number().int().positive().optional(),
  weekdays: z.array(z.enum(weekdays)).min(1).max(7).optional(),
  count: z.number().int().positive().optional(),
  until: z.iso.date().optional().describe("Последний день повторений включительно, по Томску"),
});

const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const errorResult = (text) => ({ isError: true, content: [{ type: "text", text }] });

function tomskMidnight(date) {
  return Date.parse(`${date}T00:00:00${tomskOffset}`);
}

function inputTimestamp(value) {
  if (value === undefined) return undefined;
  return value.length === 10 ? tomskMidnight(value) : Math.floor(Date.parse(value) / 1000) * 1000;
}

function eventTimestamp(time) {
  if (time.isDate) return tomskMidnight(time.toString());
  if (time.zone === ICAL.Timezone.localTimezone) {
    return Date.parse(`${time.toString()}${tomskOffset}`);
  }
  return time.toUnixTime() * 1000;
}

function eventDate(time) {
  return time.isDate ? time.toString() : new Date(eventTimestamp(time)).toISOString();
}

function* occurrences(component, windowEnd) {
  for (const item of component.getAllSubcomponents("vevent")) {
    if (item.getFirstPropertyValue("status") === "CANCELLED") continue;
    const event = new ICAL.Event(item, { strictExceptions: true, exceptions: [] });
    if (!event.isRecurring() || event.isRecurrenceException()) {
      yield { item: event, startDate: event.startDate, endDate: event.endDate, recurrenceId: event.recurrenceId };
      continue;
    }

    let maxAdvance = 0;
    for (const exception of component.getAllSubcomponents("vevent")) {
      const recurrenceId = exception.getFirstProperty("recurrence-id");
      if (!recurrenceId || exception.getFirstPropertyValue("uid") !== event.uid) continue;
      event.relateException(exception);
      const movedStart = exception.getFirstPropertyValue("dtstart");
      if (movedStart && recurrenceId.getParameter("range") === "THISANDFUTURE") {
        maxAdvance = Math.max(maxAdvance, eventTimestamp(recurrenceId.getFirstValue()) - eventTimestamp(movedStart));
      }
    }

    const iterator = event.iterator();
    for (let date = iterator.next(); date && eventTimestamp(date) < windowEnd + maxAdvance; date = iterator.next()) {
      // Detached occurrences are handled separately, including ones moved into the requested period.
      const utcDate = date.convertToZone(ICAL.Timezone.utcTimezone).toString();
      if (event.exceptions[date.toString()] || event.exceptions[utcDate]) continue;
      const occurrence = event.getOccurrenceDetails(date);
      if (occurrence.item.component.getFirstPropertyValue("status") === "CANCELLED") continue;
      yield occurrence;
    }
  }
}

async function yandexFetch(url, options) {
  if (new URL(url).origin !== yandexUrl.origin) {
    throw new Error("CalDAV вернул адрес за пределами caldav.yandex.ru.");
  }
  const response = await fetch(url, {
    ...options,
    redirect: options?.redirect === "manual" ? "manual" : "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error(accessError);
  }
  return response;
}

async function withCalendars(operation, failureMessage) {
  const username = process.env.YANDEX_CALENDAR_LOGIN;
  const password = process.env.YANDEX_CALENDAR_PASSWORD;
  if (!username || !password) {
    return errorResult("Заполните YANDEX_CALENDAR_LOGIN и YANDEX_CALENDAR_PASSWORD в файле .env рядом с server.js.");
  }
  try {
    const client = new DAVClient({
      serverUrl: yandexUrl.href,
      credentials: { username, password },
      authMethod: "Basic",
      defaultAccountType: "caldav",
      fetch: yandexFetch,
    });
    await client.login({ loadCollections: false });
    return await operation(client, await client.fetchCalendars());
  } catch (error) {
    return errorResult(error?.message === accessError ? accessError : failureMessage);
  }
}

function calendarInfo(calendar) {
  return {
    id: createHash("sha256").update(calendar.url).digest("hex"),
    name: calendar.displayName || "(без названия)",
  };
}

function supportsEvents(calendar) {
  return !calendar.components?.length || calendar.components.includes("VEVENT");
}

server.registerTool(
  "list_events",
  {
    description: "Прочитать события из всех календарей Яндекса и получить разбивку по календарям. Если пользователь не указал даты, оставь оба поля пустыми: инструмент вернёт следующие 30 дней, включая сегодня. Для конкретного дня укажи только startDate. Показывай проверенный период и сохраняй названия календарей в ответе.",
    inputSchema: {
      startDate: z.iso.date().optional().describe("Первый день включительно, YYYY-MM-DD. По умолчанию сегодня по Томску."),
      endDate: z.iso.date().optional().describe("Последний день включительно, YYYY-MM-DD"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ startDate, endDate }) => {
    const firstDate = startDate ?? tomskDate.format();
    const start = tomskMidnight(firstDate);
    const end = endDate ? tomskMidnight(endDate) + dayInMs : start + (startDate ? 1 : 30) * dayInMs;
    if (end <= start || end - start > 366 * dayInMs) {
      return errorResult("Укажите период от 1 до 366 дней.");
    }
    const lastDate = tomskDate.format(end - 1);

    return withCalendars(async (client, calendars) => {
      const entries = [];
      const calendarCounts = [];
      for (const calendar of calendars.filter(supportsEvents)) {
        const { id, name } = calendarInfo(calendar);
        const initialCount = entries.length;
        const objects = await client.fetchCalendarObjects({
          calendar,
          timeRange: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
        });
        for (const { data } of objects) {
          const component = new ICAL.Component(ICAL.parse(data));
          for (const { item, startDate: occurrenceStart, endDate: occurrenceEnd, recurrenceId } of occurrences(component, end)) {
            const eventStart = eventTimestamp(occurrenceStart);
            const eventEnd = eventTimestamp(occurrenceEnd);
            if (eventStart >= end || (eventStart < start && eventEnd <= start)) continue;
            entries.push({
              timestamp: eventStart,
              event: {
                title: item.summary || "(без названия)",
                description: item.description || null,
                location: item.location || null,
                calendar: name,
                calendarId: id,
                uid: item.uid,
                ...(recurrenceId && { recurrenceId: eventDate(recurrenceId) }),
                start: eventDate(occurrenceStart),
                end: eventDate(occurrenceEnd),
                allDay: occurrenceStart.isDate,
              },
            });
          }
        }
        calendarCounts.push({ id, name, eventCount: entries.length - initialCount });
      }
      entries.sort((a, b) => a.timestamp - b.timestamp);
      const events = entries.map(({ event }) => event);
      return result({
        timeZone: "Asia/Tomsk",
        startDate: firstDate,
        endDate: lastDate,
        eventCount: events.length,
        calendars: calendarCounts,
        events,
      });
    }, "Не удалось прочитать Яндекс Календарь по CalDAV. Проверьте сеть и настройки доступа.");
  },
);

server.registerTool(
  "list_calendars",
  {
    description: "Получить названия и идентификаторы доступных календарей Яндекса.",
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async () => withCalendars(
    (_, calendars) => result({
      calendars: calendars
        .filter(supportsEvents)
        .map(calendarInfo),
    }),
    "Не удалось получить список календарей Яндекса.",
  ),
);

server.registerTool(
  "create_event",
  {
    description: "Создать встречу без участников. Передай recurrence для серии: частоту, при необходимости интервал, дни недели для WEEKLY и либо количество повторений (включая первое), либо последнюю дату включительно. Начало должно совпадать с первым повторением. Без recurrence создаётся разовое событие. Для события на весь день передай даты YYYY-MM-DD и исключающую дату окончания. По умолчанию длительность один день или один час соответственно. Для Томска используй +07:00. Если пользователь указал календарь, передай его идентификатор из list_calendars. Иначе сервер выберет календарь только если он один.",
    inputSchema: {
      calendarId: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Идентификатор из list_calendars"),
      title: z.string().trim().min(1).max(500).describe("Название встречи"),
      start: eventDateInput.describe("Дата начала или дата и время со смещением или Z"),
      end: eventDateInput.optional().describe("Дата окончания не включается в событие на весь день"),
      recurrence: recurrenceInput.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ calendarId, title, start, end, recurrence }) => {
    const allDay = start.length === 10;
    if (end !== undefined && (end.length === 10) !== allDay) {
      return errorResult("Для начала и окончания используйте либо даты, либо дату и время.");
    }
    const startTime = inputTimestamp(start);
    const endTime = inputTimestamp(end) ?? startTime + (allDay ? dayInMs : 60 * 60 * 1000);
    if (endTime <= startTime) return errorResult("Окончание встречи должно быть позже начала.");
    let startDate = allDay ? ICAL.Time.fromDateString(start) : ICAL.Time.fromJSDate(new Date(startTime), true);
    let endDate = allDay
      ? ICAL.Time.fromDateString(tomskDate.format(endTime))
      : ICAL.Time.fromJSDate(new Date(endTime), true);
    let rule;
    let timezone;
    if (recurrence) {
      const { frequency, interval, weekdays: days, count, until } = recurrence;
      if (count !== undefined && until !== undefined) {
        return errorResult("Укажите количество повторений или последнюю дату.");
      }
      if (until && until < tomskDate.format(startTime)) {
        return errorResult("Последняя дата повторений должна быть не раньше первого события.");
      }
      if (days) {
        const weekday = weekdays[new Date(`${tomskDate.format(startTime)}T00:00:00Z`).getUTCDay()];
        if (frequency !== "WEEKLY" || !days.includes(weekday)) {
          return errorResult("Дни недели задаются для еженедельной серии и должны включать день первой встречи.");
        }
      }
      rule = new ICAL.Recur({ freq: frequency, interval: interval ?? 1, count: count ?? null });
      if (days) rule.setComponent("BYDAY", [...new Set(days)]);
      if (until) {
        rule.until = allDay ? ICAL.Time.fromDateString(until)
          : ICAL.Time.fromJSDate(new Date(tomskMidnight(until) + dayInMs - 1000), true);
      }
      if (!allDay) {
        timezone = new ICAL.Component(ICAL.parse([
          "BEGIN:VTIMEZONE", "TZID:Asia/Tomsk", "BEGIN:STANDARD", "DTSTART:20160529T030000",
          "TZOFFSETFROM:+0700", "TZOFFSETTO:+0700", "END:STANDARD", "END:VTIMEZONE",
        ].join("\r\n")));
        const zone = new ICAL.Timezone({ component: timezone });
        startDate = startDate.convertToZone(zone);
        endDate = endDate.convertToZone(zone);
      }
    }

    return withCalendars(async (client, calendars) => {
      const eventCalendars = calendars.filter(supportsEvents);
      if (calendarId === undefined && eventCalendars.length !== 1) {
        return errorResult(eventCalendars.length === 0
          ? "Календари для встреч не найдены."
          : "Доступно несколько календарей для встреч. Выберите календарь из списка list_calendars.");
      }
      const calendar = calendarId === undefined
        ? eventCalendars[0]
        : calendars.find((item) => calendarInfo(item).id === calendarId);
      if (!calendar) return errorResult("Календарь не найден. Обновите список календарей.");
      if (!supportsEvents(calendar)) {
        return errorResult("Этот календарь не поддерживает встречи.");
      }

      const uid = randomUUID();
      const document = new ICAL.Component("vcalendar");
      document.addPropertyWithValue("version", "2.0");
      document.addPropertyWithValue("prodid", "-//Yandex Calendar MCP//EN");
      if (timezone) document.addSubcomponent(timezone);
      const item = new ICAL.Component("vevent");
      item.addPropertyWithValue("uid", uid);
      item.addPropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
      addEventTime(item, "dtstart", startDate);
      addEventTime(item, "dtend", endDate);
      item.addPropertyWithValue("summary", title);
      if (rule) item.addPropertyWithValue("rrule", rule);
      document.addSubcomponent(item);

      const response = await client.createCalendarObject({
        calendar,
        iCalString: document.toString(),
        filename: `${uid}.ics`,
      });
      if (!response.ok) return errorResult(`CalDAV вернул HTTP ${response.status}. Проверьте календарь перед повтором.`);
      return result({
        uid,
        calendar: calendarInfo(calendar),
        title,
        start: eventDate(startDate),
        end: eventDate(endDate),
        allDay,
        ...(rule && { recurrence }),
      });
    }, "Не удалось подтвердить создание встречи. Проверьте календарь перед повтором.");
  },
);

const eventSelection = {
  calendarId: z.string().regex(/^[a-f0-9]{64}$/),
  uid: z.string().min(1),
  originalStart: eventDateInput,
  recurrenceId: eventDateInput.optional().describe("Идентификатор повторения из list_events"),
  scope: z.enum(["occurrence", "series", "future"]).optional()
    .describe("Одно повторение, вся серия или выбранное повторение и все будущие. Без поля меняется только выбранная встреча."),
};

function withSelectedEvent({ calendarId, uid, originalStart, recurrenceId, scope }, operation, failureMessage) {
  if (scope && !recurrenceId) return errorResult("Для выбора области передайте recurrenceId из list_events.");
  const allDay = originalStart.length === 10;
  const originalTime = allDay ? tomskMidnight(originalStart) : Date.parse(originalStart);
  const recurrenceTime = recurrenceId?.length === 10
    ? tomskMidnight(recurrenceId)
    : recurrenceId ? Date.parse(recurrenceId) : originalTime;
  const searchStart = tomskMidnight(tomskDate.format(Math.min(originalTime, recurrenceTime)));
  const searchEnd = tomskMidnight(tomskDate.format(Math.max(originalTime, recurrenceTime))) + dayInMs;

  return withCalendars(async (client, calendars) => {
    const calendar = calendars.filter(supportsEvents).find((item) => calendarInfo(item).id === calendarId);
    if (!calendar) return errorResult("Календарь не найден. Обновите список событий.");

    const objects = await client.fetchCalendarObjects({
      calendar,
      timeRange: {
        start: new Date(searchStart - (allDay ? dayInMs : 0)).toISOString(),
        end: new Date(searchEnd).toISOString(),
      },
    });
    const matches = [];
    for (const object of objects) {
      const document = new ICAL.Component(ICAL.parse(object.data));
      const items = document.getAllSubcomponents("vevent");
      const item = items.find((entry) => entry.getFirstPropertyValue("uid") === uid && !entry.hasProperty("recurrence-id"));
      if (item) matches.push({ object, document, items, event: new ICAL.Event(item) });
    }
    if (matches.length !== 1) return errorResult("Не удалось однозначно найти встречу. Обновите список событий.");
    const { object, document, items, event } = matches[0];
    const item = event.component;
    if (!object.etag || object.etag === "*") {
      return errorResult("Яндекс не вернул версию встречи. Обновите список событий.");
    }

    if (recurrenceId) {
      if (!event.isRecurring() || items.some((entry) => entry.getFirstPropertyValue("uid") !== uid)) {
        return errorResult("Не удалось определить серию встречи.");
      }
      for (const occurrence of occurrences(document, searchEnd)) {
        if (occurrence.recurrenceId?.isDate === allDay && eventTimestamp(occurrence.recurrenceId) === recurrenceTime &&
            eventTimestamp(occurrence.startDate) === originalTime && occurrence.startDate.isDate === allDay) {
          return operation({ client, calendar, uid, object, document, event, occurrence });
        }
      }
      return errorResult("Повторение изменилось. Обновите список событий.");
    }
    if (items.length !== 1 || event.isRecurring()) {
      return errorResult("Для повторяющейся встречи передайте recurrenceId из списка событий.");
    }
    if (item.getFirstPropertyValue("status") === "CANCELLED" ||
        event.startDate.isDate !== allDay || eventTimestamp(event.startDate) !== originalTime) {
      return errorResult("Встреча изменилась. Обновите список событий.");
    }
    return operation({ client, calendar, uid, object, document, event });
  }, failureMessage);
}

function addEventTime(item, name, time) {
  const property = item.addPropertyWithValue(name, time);
  if (!time.isDate && time.zone !== ICAL.Timezone.utcTimezone && time.zone !== ICAL.Timezone.localTimezone) {
    property.setParameter("tzid", time.zone.tzid);
  }
  return property;
}

function setEventTime(item, name, time) {
  item.removeAllProperties(name);
  return addEventTime(item, name, time);
}

function timeInZone(timestamp, example) {
  if (example.isDate) return ICAL.Time.fromDateString(tomskDate.format(timestamp));
  if (example.zone === ICAL.Timezone.localTimezone) {
    return ICAL.Time.fromJSDate(new Date(timestamp + 7 * 60 * 60 * 1000), true)
      .convertToZone(ICAL.Timezone.localTimezone);
  }
  return ICAL.Time.fromJSDate(new Date(timestamp), true).convertToZone(example.zone);
}

function findOverride(document, recurrenceId) {
  return document.getAllSubcomponents("vevent").find((entry) => {
    const id = entry.getFirstPropertyValue("recurrence-id");
    return id && eventTimestamp(id) === eventTimestamp(recurrenceId);
  });
}

function overrideOccurrence(document, occurrence) {
  const item = new ICAL.Component(JSON.parse(JSON.stringify(occurrence.item.component.toJSON())));
  for (const name of ["rrule", "rdate", "exrule", "exdate", "duration"]) item.removeAllProperties(name);
  setEventTime(item, "recurrence-id", occurrence.recurrenceId);
  setEventTime(item, "dtstart", occurrence.startDate);
  setEventTime(item, "dtend", occurrence.endDate);
  const existing = findOverride(document, occurrence.recurrenceId);
  if (existing) document.removeSubcomponent(existing);
  document.addSubcomponent(item);
  return new ICAL.Event(item);
}

function applyEventChanges(event, { title, description, location, start, end }) {
  const item = event.component;
  if (start !== undefined || end !== undefined) {
    const oldStart = eventTimestamp(event.startDate);
    const newStart = start ?? oldStart;
    const newEnd = end ?? newStart + (eventTimestamp(event.endDate) - oldStart);
    if (newEnd <= newStart) return false;
    const zone = event.startDate;
    if (start !== undefined) setEventTime(item, "dtstart", timeInZone(newStart, zone));
    item.removeAllProperties("duration");
    setEventTime(item, "dtend", timeInZone(newEnd, zone));
  }
  if (title !== undefined) event.summary = title;
  for (const [name, value] of Object.entries({ description, location })) {
    if (value === undefined) continue;
    item.updatePropertyWithValue(name, value ?? "");
  }
  item.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
  return true;
}

function isRange(item) {
  return item.getFirstProperty("recurrence-id")?.getParameter("range") === "THISANDFUTURE";
}

function keepRangeAfterOccurrence(document, master, occurrence) {
  const existing = findOverride(document, occurrence.recurrenceId);
  if (!existing || !isRange(existing)) return;
  const related = new ICAL.Event(master.component);
  const iterator = related.iterator();
  const boundary = eventTimestamp(occurrence.recurrenceId);
  for (let date = iterator.next(); date; date = iterator.next()) {
    if (eventTimestamp(date) <= boundary) continue;
    const override = findOverride(document, date);
    if (override && isRange(override)) return;
    if (override) continue;
    const details = related.getOccurrenceDetails(date);
    const continuation = overrideOccurrence(document, details);
    continuation.component.getFirstProperty("recurrence-id").setParameter("range", "THISANDFUTURE");
    return;
  }
}

function filterSeriesDates(document, item, keep) {
  for (const name of ["rdate", "exdate"]) {
    for (const property of item.getAllProperties(name)) {
      const remaining = property.getValues().filter((value) =>
        keep(eventTimestamp(value.start ?? value)));
      if (remaining.length) property.setValues(remaining);
      else item.removeProperty(property);
    }
  }
  for (const component of document.getAllSubcomponents("vevent")) {
    const id = component.getFirstPropertyValue("recurrence-id");
    if (id && !keep(eventTimestamp(id))) document.removeSubcomponent(component);
  }
}

function rulePosition(rule, start, boundary) {
  const iterator = rule.iterator(start);
  let count = 0;
  let next = iterator.next();
  while (next && eventTimestamp(next) < boundary) {
    count += 1;
    next = iterator.next();
  }
  return { count, next };
}

function truncateSeries(document, master, boundary) {
  const item = master.component;
  const boundaryTime = eventTimestamp(boundary);
  for (const property of item.getAllProperties("rrule")) {
    const rule = property.getFirstValue();
    const { count, next } = rulePosition(rule, master.startDate, boundaryTime);
    if (!next) continue;
    if (!count) item.removeProperty(property);
    else {
      rule.count = count;
      rule.until = null;
      property.setValue(rule);
    }
  }
  filterSeriesDates(document, item, (time) => time < boundaryTime);
  item.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
}

function hasDatesBeforeStart(master) {
  const start = eventTimestamp(master.startDate);
  return master.component.getAllProperties("rdate").some((property) =>
    property.getValues().some((value) => eventTimestamp(value.start ?? value) < start));
}

function shiftSeries(document, master, { delta, duration, ...details }) {
  const rules = master.component.getAllProperties("rrule");
  const originalStart = master.startDate;
  const shiftedStart = delta ? timeInZone(eventTimestamp(originalStart) + delta, originalStart) : originalStart;
  if (delta && rules.some((property) => {
    const rule = property.getFirstValue();
    const parts = Object.keys(rule.parts);
    const changesDay = originalStart.toString().slice(0, 10) !== shiftedStart.toString().slice(0, 10);
    return parts.some((part) => ["BYHOUR", "BYMINUTE", "BYSECOND"].includes(part)) ||
      (changesDay && (parts.length || !["DAILY", "WEEKLY"].includes(rule.freq)));
  })) return false;
  for (const item of document.getAllSubcomponents("vevent")) {
    const event = new ICAL.Event(item);
    const start = eventTimestamp(event.startDate) + delta;
    if (delta) {
      const recurrence = event.recurrenceId;
      if (recurrence) setEventTime(item, "recurrence-id", timeInZone(eventTimestamp(recurrence) + delta, recurrence));
    }
    if (!applyEventChanges(event, {
      ...details,
      start: delta ? start : undefined,
      end: duration === undefined ? undefined : start + duration,
    })) return false;
  }
  if (!delta) return true;
  for (const property of rules) {
    const rule = property.getFirstValue();
    if (!rule.until) continue;
    rule.until = timeInZone(eventTimestamp(rule.until) + delta, rule.until);
    property.setValue(rule);
  }
  for (const name of ["rdate", "exdate"]) {
    for (const property of master.component.getAllProperties(name)) {
      property.setValues(property.getValues().map((value) => {
        if (!value.start) return timeInZone(eventTimestamp(value) + delta, value);
        const start = timeInZone(eventTimestamp(value.start) + delta, value.start);
        return new ICAL.Period(value.end
          ? { start, end: timeInZone(eventTimestamp(value.end) + delta, value.end) }
          : { start, duration: value.duration });
      }));
    }
  }
  return true;
}

async function updateSeries({ client, calendar, uid, object, document, master, occurrence, scope, changes }) {
  const selectedStart = eventTimestamp(occurrence.startDate);
  const delta = changes.start === undefined ? 0 : changes.start - selectedStart;
  const duration = changes.end === undefined ? undefined : changes.end - (selectedStart + delta);
  if (duration !== undefined && duration <= 0) return errorResult("Окончание встречи должно быть позже начала.");
  const boundary = occurrence.recurrenceId;
  const boundaryTime = eventTimestamp(boundary);
  const { title, description, location } = changes;
  const seriesChanges = { title, description, location, delta, duration };
  const unsupported = "Это изменение нельзя применить к текущему правилу повторения. Измените отдельные встречи.";
  if (scope === "future" && boundaryTime <= eventTimestamp(master.startDate) && hasDatesBeforeStart(master)) {
    return errorResult(unsupported);
  }
  if (delta && document.getAllSubcomponents("vevent").some(isRange)) return errorResult(unsupported);
  if (scope === "series" || boundaryTime <= eventTimestamp(master.startDate)) {
    if (!shiftSeries(document, master, seriesChanges)) return errorResult(unsupported);
    return writeEvent(client, object, document, { updated: true, uid, scope });
  }
  if (document.getAllSubcomponents("vevent").some(isRange)) return errorResult(unsupported);

  const futureDocument = new ICAL.Component(JSON.parse(JSON.stringify(document.toJSON())));
  const futureItem = futureDocument.getAllSubcomponents("vevent").find((item) => !item.hasProperty("recurrence-id"));
  const futureMaster = new ICAL.Event(futureItem);
  const rules = futureItem.getAllProperties("rrule");
  if (rules.length > 1 || futureItem.hasProperty("exrule")) return errorResult(unsupported);
  for (const property of rules) {
    const rule = property.getFirstValue();
    const { count, next } = rulePosition(rule, futureMaster.startDate, boundaryTime);
    if (!next || eventTimestamp(next) !== boundaryTime) return errorResult(unsupported);
    if (rule.count) {
      rule.count -= count;
      property.setValue(rule);
    }
  }
  const futureEnd = boundary.clone();
  futureEnd.addDuration(futureMaster.duration);
  futureItem.removeAllProperties("duration");
  setEventTime(futureItem, "dtstart", boundary);
  setEventTime(futureItem, "dtend", futureEnd);
  filterSeriesDates(futureDocument, futureItem, (time) => time >= boundaryTime);
  const futureUid = createHash("sha256").update(JSON.stringify([uid, object.url, boundaryTime])).digest("hex");
  for (const item of futureDocument.getAllSubcomponents("vevent")) item.updatePropertyWithValue("uid", futureUid);
  if (!shiftSeries(futureDocument, futureMaster, seriesChanges)) return errorResult(unsupported);
  truncateSeries(document, master, boundary);

  const filename = `${futureUid}.ics`;
  const created = await client.createCalendarObject({ calendar, filename, iCalString: futureDocument.toString() });
  if (!created.ok) return errorResult("Не удалось создать продолжение серии. Обновите список событий перед повтором.");
  let updated;
  try {
    updated = await client.updateCalendarObject({ calendarObject: { ...object, data: document.toString() } });
  } catch {
    return errorResult("Продолжение создано. Не удалось подтвердить сокращение исходной серии. Проверьте обе серии перед повтором.");
  }
  if (!updated.ok) {
    const url = new URL(filename, calendar.url.endsWith("/") ? calendar.url : `${calendar.url}/`).href;
    const etag = created.headers.get("etag");
    const rollback = etag && etag !== "*" &&
      await client.deleteCalendarObject({ calendarObject: { url, etag } }).catch(() => undefined);
    if (rollback?.ok) {
      return errorResult("Исходная серия изменилась. Обновите список событий.");
    }
    return errorResult("Продолжение создано, но исходная серия не сокращена. Проверьте обе серии перед повтором.");
  }
  return result({ updated: true, uid, futureUid, scope });
}

async function writeEvent(client, object, document, value) {
  const response = await client.updateCalendarObject({
    calendarObject: { ...object, data: document.toString() },
  });
  if (response.status === 412) return errorResult("Встреча изменилась. Обновите список событий.");
  if (!response.ok) return errorResult(`CalDAV вернул HTTP ${response.status}. Проверьте встречу перед повтором.`);
  return result(value);
}

server.registerTool(
  "update_event",
  {
    description: "Изменить время, название, описание или место встречи. Передай calendarId, uid и start как originalStart из list_events. Для повторяющейся встречи также передай recurrenceId. Используй scope=series для всей серии и scope=future для выбранного и всех будущих повторений только по явному запросу. Если подходит несколько встреч, попроси пользователя выбрать. При переносе без нового окончания длительность сохраняется. Для события на весь день передай даты YYYY-MM-DD. Дата окончания исключается. Для Томска используй +07:00.",
    inputSchema: {
      ...eventSelection,
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().nullable().optional().describe("Описание встречи. null или пустая строка очищает поле."),
      location: z.string().nullable().optional().describe("Место встречи. null или пустая строка очищает поле."),
      start: eventDateInput.optional(),
      end: eventDateInput.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ title, description, location, start, end, ...selection }) => {
    if ([title, description, location, start, end].every((value) => value === undefined)) {
      return errorResult("Укажите название, описание, место, начало или окончание встречи.");
    }
    const allDay = selection.originalStart.length === 10;
    if ([start, end].some((value) => value !== undefined && (value.length === 10) !== allDay)) {
      return errorResult("Для событий на весь день используйте даты, для встреч со временем — дату и время.");
    }
    return withSelectedEvent(selection, async ({ client, calendar, uid, object, document, event: master, occurrence }) => {
      const changes = {
        title,
        description,
        location,
        start: inputTimestamp(start),
        end: inputTimestamp(end),
      };
      const { scope } = selection;
      if (scope === "future" || scope === "series") {
        return updateSeries({ client, calendar, uid, object, document, master, occurrence, scope, changes });
      }
      if (occurrence) keepRangeAfterOccurrence(document, master, occurrence);
      const event = occurrence ? overrideOccurrence(document, occurrence) : master;
      if (!applyEventChanges(event, changes)) return errorResult("Окончание встречи должно быть позже начала.");

      return writeEvent(client, object, document, {
        uid,
        ...(occurrence && { recurrenceId: selection.recurrenceId }),
        calendar: calendarInfo(calendar),
        title: event.summary,
        description: event.description || null,
        location: event.location || null,
        start: eventDate(event.startDate),
        end: eventDate(event.endDate),
      });
    }, "Не удалось подтвердить изменение встречи. Проверьте календарь перед повтором.");
  },
);

server.registerTool(
  "delete_event",
  {
    description: "Удалить встречу по явному запросу пользователя. Передай calendarId, uid и start как originalStart из list_events. Для повторяющейся встречи передай recurrenceId. Используй scope=series для удаления всей серии и scope=future для отмены выбранного и всех будущих повторений только по явному запросу. Если подходит несколько встреч, попроси пользователя выбрать.",
    inputSchema: eventSelection,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (selection) => withSelectedEvent(selection, async ({ client, calendar, uid, object, document, event, occurrence }) => {
    if (selection.scope === "future" && eventTimestamp(occurrence.recurrenceId) <= eventTimestamp(event.startDate) &&
        hasDatesBeforeStart(event)) {
      return errorResult("У серии есть дополнительные даты до её начала. Отмените нужные встречи по отдельности.");
    }
    if (selection.scope === "future" && eventTimestamp(occurrence.recurrenceId) > eventTimestamp(event.startDate)) {
      truncateSeries(document, event, occurrence.recurrenceId);
      return writeEvent(client, object, document, { deleted: true, uid, scope: "future", recurrenceId: selection.recurrenceId });
    }
    if (occurrence && selection.scope !== "series" && selection.scope !== "future") {
      keepRangeAfterOccurrence(document, event, occurrence);
      const existing = findOverride(document, occurrence.recurrenceId);
      if (existing) document.removeSubcomponent(existing);
      addEventTime(event.component, "exdate", occurrence.recurrenceId);
      event.component.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
      return writeEvent(client, object, document, { deleted: true, uid, recurrenceId: selection.recurrenceId });
    }
    const response = await client.deleteCalendarObject({ calendarObject: object });
    if (response.status === 404 || response.status === 412) {
      return errorResult("Встреча изменилась или уже удалена. Обновите список событий.");
    }
    if (!response.ok) return errorResult(`CalDAV вернул HTTP ${response.status}. Проверьте встречу перед повтором.`);
    return result({
      deleted: true,
      ...(selection.scope && { scope: selection.scope }),
      uid,
      calendar: calendarInfo(calendar),
      title: event.summary || "(без названия)",
      start: eventDate(event.startDate),
    });
  }, "Не удалось подтвердить удаление встречи. Проверьте календарь перед повтором."),
);

await server.connect(new StdioServerTransport());
