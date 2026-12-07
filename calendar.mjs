function escapeIcs(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
}

function foldIcsLine(line) {
  let out = '', chunk = '', bytes = 0;
  for (const char of line) {
    const n = Buffer.byteLength(char, 'utf8');
    if (bytes + n > 75) { out += chunk + '\r\n '; chunk = ''; bytes = 0; }
    chunk += char;
    bytes += n;
  }
  return out + chunk;
}

function icsDate(date) { return String(date).replaceAll('-', ''); }

function addCalendarDay(date) {
  const [year, month, day] = String(date).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

export function makeIcs(event) {
  const now = new Date().toISOString().replaceAll('-', '').replaceAll(':', '').replace(/\.\d{3}Z$/, 'Z');
  const stableId = Buffer.from(String(event.id), 'utf8').toString('base64url');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Empresarias Sevillanas//Agenda Interna//ES', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VTIMEZONE', 'TZID:Europe/Madrid', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'TZNAME:CET', 'END:STANDARD', 'BEGIN:DAYLIGHT', 'DTSTART:19700329T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'TZNAME:CEST', 'END:DAYLIGHT', 'END:VTIMEZONE',
    'BEGIN:VEVENT', `UID:${stableId}@empresariassevillanas.es`, `DTSTAMP:${now}`, `SUMMARY:${escapeIcs(event.title)}`
  ];
  // Deliberately omit internal event notes from exports; legacy observations may be sensitive.
  if (event.location) lines.push(`LOCATION:${escapeIcs(event.location)}`);
  if (event.calendarDescription) lines.push(`DESCRIPTION:${escapeIcs(event.calendarDescription)}`);

  if (event.allDay) {
    const endExclusive = addCalendarDay(event.endDate || event.startDate);
    lines.push(`DTSTART;VALUE=DATE:${icsDate(event.startDate)}`, `DTEND;VALUE=DATE:${icsDate(endExclusive)}`);
  } else {
    if (!event.startTime) throw Object.assign(new Error('Event start time is required for export.'), { status: 400 });
    const start = `${icsDate(event.startDate)}T${String(event.startTime).replace(':', '')}00`;
    let endDate = event.endDate || event.startDate;
    if (event.endTime && endDate === event.startDate && event.endTime < event.startTime) endDate = addCalendarDay(endDate);
    lines.push(`DTSTART;TZID=Europe/Madrid:${start}`);
    if (event.endTime) lines.push(`DTEND;TZID=Europe/Madrid:${icsDate(endDate)}T${String(event.endTime).replace(':', '')}00`);
  }

  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}
