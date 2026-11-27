import { planDayISOForWeekdayIndex } from "../week-plan/plan-week.js";

const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** ICS TEXT escaping */
export function escapeICSValue(s) {
  return String(s ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

/** Fold long lines per RFC 5545 (CRLF + space continuation). */
export function foldICSLines(body) {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  for (const line of lines) {
    if (line.length <= 75) {
      out.push(line);
      continue;
    }
    let rest = line;
    out.push(rest.slice(0, 75));
    rest = rest.slice(75);
    while (rest.length) {
      out.push(` ${rest.slice(0, 74)}`);
      rest = rest.slice(74);
    }
  }
  return out.join("\r\n");
}

/** @param {string} isoDate YYYY-MM-DD
 * @param {number} minutes 0..1439
 */
export function localDateTimeICSTotal(isoDate, minutes) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate).trim());
  if (!m) return null;
  const safe = ((minutes % (24 * 60)) + 24 * 60) % (24 * 60);
  const hh = pad2(Math.floor(safe / 60));
  const mm = pad2(safe % 60);
  return `${m[1]}${m[2]}${m[3]}T${hh}${mm}00`;
}

export function icsTimestampUTC(d = new Date()) {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * @param {object} params
 * @param {string | null} params.planMondayISO
 * @param {number[]} params.orderedDayIndices
 * @param {Map<number, import('./preview-plan.js')>} params.previewsByDay  values may be null
 * @param {string} [params.calendarName]
 * @param {number} [params.alarmMinutesBefore] display alarm N minutes before start (0 = none)
 * @param {Map<number, { block: object | null }>} [params.surprisesByDay] from computeWeekSurprises
 */
export function buildICSWeekCalendar(params) {
  const {
    planMondayISO,
    orderedDayIndices,
    previewsByDay,
    calendarName = "Easy Timetable week",
    alarmMinutesBefore = 15,
    surprisesByDay = null,
  } = params;
  const dtStamp = icsTimestampUTC();
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Easy Timetable//EN",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:" + escapeICSValue(calendarName),
  ];

  let seq = 0;
  for (const dayIdx of orderedDayIndices) {
    const preview = previewsByDay.get(dayIdx);
    const dateISO = planMondayISO ? planDayISOForWeekdayIndex(planMondayISO, dayIdx) : null;
    if (!dateISO) continue;

    // A surprise is a suggestion: marked as one, shown as free (not busy) time, and no alarm.
    const surprise = surprisesByDay?.get(dayIdx)?.block;
    if (surprise) {
      const start = localDateTimeICSTotal(dateISO, surprise.startMinutes);
      const end = localDateTimeICSTotal(dateISO, surprise.endMinutes);
      if (start && end) {
        const theme = surprise.theme ? ` · ${surprise.theme}` : "";
        lines.push("BEGIN:VEVENT");
        lines.push(`UID:easytt-${dateISO}-surprise-${surprise.itemId}@easy-timetable.local`);
        lines.push(`DTSTAMP:${dtStamp}`);
        lines.push(`DTSTART:${start}`);
        lines.push(`DTEND:${end}`);
        lines.push(`SUMMARY:${escapeICSValue(`Surprise: ${surprise.name}`)}`);
        lines.push(`DESCRIPTION:${escapeICSValue(`A suggestion from your activity pool${theme}. Skip it if you like.`)}`);
        lines.push("CATEGORIES:Surprise");
        lines.push("TRANSP:TRANSPARENT");
        lines.push("END:VEVENT");
      }
    }
    if (!preview?.scheduled?.length) continue;

    for (const item of preview.scheduled) {
      seq += 1;
      const uid = `easytt-${dateISO}-${item.taskId}-${seq}@easy-timetable.local`;
      const start = localDateTimeICSTotal(dateISO, item.startMinutes);
      const end = localDateTimeICSTotal(dateISO, item.endMinutes);
      if (!start || !end) continue;
      const summary = escapeICSValue(item.taskName);
      const desc = escapeICSValue(
        `${DAY_SHORT[dayIdx]} ${dateISO} · ${item.start}–${item.end} (${item.duration}m)`,
      );
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${uid}`);
      lines.push(`DTSTAMP:${dtStamp}`);
      lines.push(`DTSTART:${start}`);
      lines.push(`DTEND:${end}`);
      lines.push(`SUMMARY:${summary}`);
      lines.push(`DESCRIPTION:${desc}`);
      if (alarmMinutesBefore > 0) {
        const am = Math.min(120, Math.max(1, Math.round(alarmMinutesBefore)));
        lines.push("BEGIN:VALARM");
        lines.push(`TRIGGER:-PT${am}M`);
        lines.push("ACTION:DISPLAY");
        lines.push(`DESCRIPTION:${escapeICSValue(`${item.taskName} · starts in ${am}m`)}`);
        lines.push("END:VALARM");
      }
      lines.push("END:VEVENT");
    }
  }

  lines.push("END:VCALENDAR");
  return foldICSLines(lines.join("\r\n")) + "\r\n";
}

const DAY_SHORT_EXPORT = DAY_SHORT;

/**
 * @param {object} params
 * @param {string | null} params.planMondayISO
 * @param {number[]} params.orderedDayIndices
 * @param {Map<number, ReturnType<import('./preview-plan.js').buildPreviewPlan>>} params.previewsByDay
 * @param {string} [params.profileName]
 * @param {Map<number, { block: object | null }>} [params.surprisesByDay] from computeWeekSurprises
 */
export function formatWeekPlanPlainText(params) {
  const { planMondayISO, orderedDayIndices, previewsByDay, profileName = "Timetable", surprisesByDay = null } = params;
  const parts = [];
  parts.push(`${profileName} — week preview`);
  if (planMondayISO) parts.push(`Week of (Mon): ${planMondayISO}`);
  parts.push("");

  for (const dayIdx of orderedDayIndices) {
    const preview = previewsByDay.get(dayIdx);
    const dateISO = planMondayISO ? planDayISOForWeekdayIndex(planMondayISO, dayIdx) : null;
    const label = dateISO
      ? `${DAY_SHORT_EXPORT[dayIdx]} ${dateISO}`
      : DAY_SHORT_EXPORT[dayIdx];
    parts.push(`— ${label} —`);

    const surprise = surprisesByDay?.get(dayIdx)?.block;
    const rows = (preview?.scheduled ?? []).map((t) => ({ at: t.startMinutes, text: `  • ${t.start}–${t.end}  ${t.taskName}  (${t.duration}m)` }));
    if (surprise) {
      rows.push({ at: surprise.startMinutes, text: `  ✦ ${surprise.start}–${surprise.end}  Surprise: ${surprise.name}  (${surprise.duration}m)` });
    }
    if (!rows.length) {
      parts.push("(no tasks placed)");
    } else {
      for (const r of rows.sort((a, b) => a.at - b.at)) parts.push(r.text);
    }
    if (preview?.unscheduled?.length) {
      parts.push("  Unscheduled:");
      for (const u of preview.unscheduled) {
        parts.push(`    · ${u.taskName} (${u.duration}m)`);
      }
    }
    parts.push("");
  }

  return parts.join("\n").trimEnd() + "\n";
}
