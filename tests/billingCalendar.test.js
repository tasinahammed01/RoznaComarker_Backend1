'use strict';
const { addCalendarPeriod } = require('../src/services/planEntitlement.service');
test.each([
  ['2026-10-03T09:46:09.577Z','monthly','2026-11-03T20:00:00.000Z',31],
  ['2026-11-03T09:46:09.577Z','monthly','2026-12-03T20:00:00.000Z',30],
  ['2026-01-31T09:46:09.577Z','monthly','2026-02-28T20:00:00.000Z',28],
  ['2024-01-31T09:46:09.577Z','monthly','2024-02-29T20:00:00.000Z',29],
  ['2024-02-29T09:46:09.577Z','monthly','2024-03-29T20:00:00.000Z',29],
  ['2025-02-28T09:46:09.577Z','monthly','2025-03-28T20:00:00.000Z',28],
  ['2026-10-03T09:46:09.577Z','annual','2027-10-03T20:00:00.000Z',365],
  ['2023-10-03T09:46:09.577Z','annual','2024-10-03T20:00:00.000Z',366]
])('calendar %s + %s ends with the last day in Oman time and clamps month-end', (start, period, expected, days) => {
  const end = addCalendarPeriod(start, period);
  expect(end.toISOString()).toBe(expected);
  expect(Math.floor((end-new Date(start))/86400000)).toBe(days);
});
