import test from 'node:test';
import assert from 'node:assert/strict';
import { makeIcs } from './calendar.mjs';

const event = {
  id: 'evt-123', title: 'Reunión: Acción, niñas y café', description: 'Línea uno\nLínea dos; sí',
  location: 'Sevilla, España', startDate: '2027-03-28', startTime: '03:30',
  endDate: '2027-03-28', endTime: '04:30', allDay: false
};

test('emite fechas locales de Europa/Madrid con reglas de cambio horario', () => {
  const ics = makeIcs(event);
  assert.match(ics, /TZID=Europe\/Madrid/);
  assert.match(ics, /RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU/);
  assert.match(ics, /RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU/);
  assert.match(ics, /DTSTART;TZID=Europe\/Madrid:20270328T033000/);
  assert.match(ics, /DTEND;TZID=Europe\/Madrid:20270328T043000/);
});

test('trata el final de día completo como inclusivo y escribe DTEND exclusivo', () => {
  const ics = makeIcs({ ...event, allDay: true, startDate: '2026-12-10', endDate: '2026-12-12' });
  assert.match(ics, /DTSTART;VALUE=DATE:20261210/);
  assert.match(ics, /DTEND;VALUE=DATE:20261213/);
});

test('un día completo de un día no gana ni pierde una fecha', () => {
  const ics = makeIcs({ ...event, allDay: true, startDate: '2026-12-10', endDate: '2026-12-10' });
  assert.match(ics, /DTEND;VALUE=DATE:20261211/);
});

test('ajusta un evento nocturno al día siguiente y mantiene UID estable', () => {
  const overnight = { ...event, startDate: '2026-10-25', startTime: '23:30', endDate: '2026-10-25', endTime: '01:15' };
  const first = makeIcs(overnight);
  const second = makeIcs(overnight);
  assert.match(first, /DTEND;TZID=Europe\/Madrid:20261026T011500/);
  assert.equal(first.match(/UID:([^\r\n]+)/)[1], second.match(/UID:([^\r\n]+)/)[1]);
});

test('escapa caracteres RFC 5545, omite notas internas y pliega líneas por bytes UTF-8', () => {
  const ics = makeIcs({ ...event, title: 'Árboles, acción; ñ', location: 'A'.repeat(100), description: 'No exportar: nota interna' });
  assert.match(ics, /SUMMARY:Árboles\\, acción\\; ñ/);
  assert.match(ics, /LOCATION:A{1,75}\r\n /);
  assert.doesNotMatch(ics, /DESCRIPTION:/);
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 75);
});

test('solo exporta la descripción marcada expresamente como apta para calendarios', () => {
  const ics = makeIcs({ ...event, description: 'Nota interna confidencial', calendarDescription: 'Reuni\u00f3n abierta para asociadas' });
  assert.ok(ics.includes('DESCRIPTION:Reuni\u00f3n abierta para asociadas'));
  assert.ok(!ics.includes('Nota interna confidencial'));
});

test('no inventa una duración si falta la hora final', () => {
  const ics = makeIcs({ ...event, endTime: null });
  assert.match(ics, /DTSTART;TZID=Europe\/Madrid:20270328T033000/);
  assert.doesNotMatch(ics, /DTEND;TZID=Europe\/Madrid/);
});
