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
const server = new McpServer({ name: "yandex-calendar", version: "0.5.0" });
const accessError = "Яндекс отклонил доступ. Проверьте пароль приложения и права на календарь.";

const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const errorResult = (text) => ({ isError: true, content: [{ type: "text", text }] });

function tomskMidnight(date) {
  return Date.parse(`${date}T00:00:00${tomskOffset}`);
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
      yield { item: event, startDate: event.startDate, endDate: event.endDate };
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
          expand: true,
        });
        for (const { data } of objects) {
          const component = new ICAL.Component(ICAL.parse(data));
          for (const { item, startDate: occurrenceStart, endDate: occurrenceEnd } of occurrences(component, end)) {
            const eventStart = eventTimestamp(occurrenceStart);
            const eventEnd = eventTimestamp(occurrenceEnd);
            if (eventStart >= end || (eventStart < start && eventEnd <= start)) continue;
            entries.push({
              timestamp: eventStart,
              event: {
                title: item.summary || "(без названия)",
                calendar: name,
                calendarId: id,
                uid: item.uid,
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
    description: "Создать одну встречу без участников. Если пользователь указал календарь, передай его идентификатор из list_calendars. Если календарь не указан, сервер выберет его только при наличии одного календаря событий. Если указано только начало, встреча продлится 1 час. Для местного времени в Томске укажи смещение +07:00.",
    inputSchema: {
      calendarId: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Идентификатор из list_calendars"),
      title: z.string().trim().min(1).max(500).describe("Название встречи"),
      start: z.iso.datetime({ offset: true }).describe("Начало в ISO 8601 со смещением или Z"),
      end: z.iso.datetime({ offset: true }).optional().describe("Окончание в ISO 8601 со смещением или Z. По умолчанию через 1 час после начала."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ calendarId, title, start, end }) => {
    const startDate = new Date(Math.floor(Date.parse(start) / 1000) * 1000);
    const endDate = end === undefined
      ? new Date(startDate.getTime() + 60 * 60 * 1000)
      : new Date(Math.floor(Date.parse(end) / 1000) * 1000);
    if (endDate <= startDate) return errorResult("Окончание встречи должно быть позже начала.");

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
      const item = new ICAL.Component("vevent");
      item.addPropertyWithValue("uid", uid);
      item.addPropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
      item.addPropertyWithValue("dtstart", ICAL.Time.fromJSDate(startDate, true));
      item.addPropertyWithValue("dtend", ICAL.Time.fromJSDate(endDate, true));
      item.addPropertyWithValue("summary", title);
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
        start: startDate.toISOString(),
        end: endDate.toISOString(),
      });
    }, "Не удалось подтвердить создание встречи. Проверьте календарь перед повтором.");
  },
);

const eventSelection = {
  calendarId: z.string().regex(/^[a-f0-9]{64}$/),
  uid: z.string().min(1),
  originalStart: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
};

function withSingleEvent({ calendarId, uid, originalStart }, operation, failureMessage) {
  const allDay = originalStart.length === 10;
  const originalTime = allDay ? tomskMidnight(originalStart) : Date.parse(originalStart);
  const searchStart = tomskMidnight(tomskDate.format(originalTime));

  return withCalendars(async (client, calendars) => {
    const calendar = calendars.filter(supportsEvents).find((item) => calendarInfo(item).id === calendarId);
    if (!calendar) return errorResult("Календарь не найден. Обновите список событий.");

    const objects = await client.fetchCalendarObjects({
      calendar,
      timeRange: {
        start: new Date(searchStart - (allDay ? dayInMs : 0)).toISOString(),
        end: new Date(searchStart + dayInMs).toISOString(),
      },
    });
    const matches = [];
    for (const object of objects) {
      const document = new ICAL.Component(ICAL.parse(object.data));
      const items = document.getAllSubcomponents("vevent");
      const item = items.find((entry) => entry.getFirstPropertyValue("uid") === uid);
      if (item) matches.push({ object, document, items, event: new ICAL.Event(item) });
    }
    if (matches.length !== 1) return errorResult("Не удалось однозначно найти встречу. Обновите список событий.");
    const { object, document, items, event } = matches[0];
    const item = event.component;
    if (items.length !== 1 || event.isRecurring() || event.isRecurrenceException()) {
      return errorResult("Эта операция доступна только для разовых встреч.");
    }
    if (item.getFirstPropertyValue("status") === "CANCELLED" ||
        event.startDate.isDate !== allDay || eventTimestamp(event.startDate) !== originalTime) {
      return errorResult("Встреча изменилась. Обновите список событий.");
    }
    if (!object.etag || object.etag === "*") {
      return errorResult("Яндекс не вернул версию встречи. Обновите список событий.");
    }

    return operation({ client, calendar, uid, object, document, event, originalTime });
  }, failureMessage);
}

server.registerTool(
  "update_event",
  {
    description: "Перенести или переименовать разовую встречу. Сначала найди встречу через list_events. Если подходит несколько встреч, попроси пользователя выбрать. Передай calendarId, uid и текущее начало из результата поиска. При переносе без нового окончания длительность сохраняется. Для времени по Томску используй +07:00.",
    inputSchema: {
      ...eventSelection,
      title: z.string().trim().min(1).max(500).optional(),
      start: z.iso.datetime({ offset: true }).optional(),
      end: z.iso.datetime({ offset: true }).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ calendarId, uid, originalStart, title, start, end }) => {
    if (title === undefined && start === undefined && end === undefined) {
      return errorResult("Укажите новое название, начало или окончание встречи.");
    }
    if (originalStart.length === 10 && (start !== undefined || end !== undefined)) {
      return errorResult("Для встреч на весь день доступно переименование.");
    }
    return withSingleEvent({ calendarId, uid, originalStart }, async ({ client, calendar, object, document, event, originalTime }) => {
      const item = event.component;
      if (start !== undefined || end !== undefined) {
        const oldEnd = eventTimestamp(event.endDate);
        const newStart = start === undefined ? originalTime : Math.floor(Date.parse(start) / 1000) * 1000;
        const newEnd = end === undefined ? newStart + (oldEnd - originalTime) : Math.floor(Date.parse(end) / 1000) * 1000;
        if (newEnd <= newStart) return errorResult("Окончание встречи должно быть позже начала.");
        if (start !== undefined) {
          item.removeAllProperties("dtstart");
          item.addPropertyWithValue("dtstart", ICAL.Time.fromJSDate(new Date(newStart), true));
        }
        item.removeAllProperties("duration");
        item.removeAllProperties("dtend");
        item.addPropertyWithValue("dtend", ICAL.Time.fromJSDate(new Date(newEnd), true));
      }
      if (title !== undefined) event.summary = title;
      item.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));

      const response = await client.updateCalendarObject({
        calendarObject: { ...object, data: document.toString() },
      });
      if (response.status === 412) return errorResult("Встреча изменилась. Обновите список событий.");
      if (!response.ok) return errorResult(`CalDAV вернул HTTP ${response.status}. Проверьте встречу перед повтором.`);
      return result({
        uid,
        calendar: calendarInfo(calendar),
        title: event.summary,
        start: eventDate(event.startDate),
        end: eventDate(event.endDate),
      });
    }, "Не удалось подтвердить изменение встречи. Проверьте календарь перед повтором.");
  },
);

server.registerTool(
  "delete_event",
  {
    description: "Удалить одну разовую встречу по явному запросу пользователя. Найди встречу через list_events и передай её calendarId, uid и start как originalStart. Если подходит несколько встреч, попроси пользователя выбрать нужную.",
    inputSchema: eventSelection,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (selection) => withSingleEvent(selection, async ({ client, calendar, uid, object, event }) => {
    const response = await client.deleteCalendarObject({ calendarObject: object });
    if (response.status === 404 || response.status === 412) {
      return errorResult("Встреча изменилась или уже удалена. Обновите список событий.");
    }
    if (!response.ok) return errorResult(`CalDAV вернул HTTP ${response.status}. Проверьте встречу перед повтором.`);
    return result({
      deleted: true,
      uid,
      calendar: calendarInfo(calendar),
      title: event.summary || "(без названия)",
      start: eventDate(event.startDate),
    });
  }, "Не удалось подтвердить удаление встречи. Проверьте календарь перед повтором."),
);

await server.connect(new StdioServerTransport());
