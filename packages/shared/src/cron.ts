export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function parseField(raw: string, min: number, max: number, allowSevenAsZero = false): Set<number> {
  const result = new Set<number>();
  const parts = raw.split(",");
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(`Empty cron token in "${raw}"`);
    }
    const [rangePart = "", stepPart, ...extra] = trimmed.split("/");
    if (extra.length > 0) {
      throw new Error(`Invalid step syntax "${trimmed}"`);
    }
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid step value "${stepPart}"`);
      }
      step = Number(stepPart);
      if (step < 1) {
        throw new Error(`Step must be >= 1 in "${trimmed}"`);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [sStr, eStr, ...rest] = rangePart.split("-");
      if (rest.length > 0 || !sStr || !eStr || !/^\d+$/.test(sStr) || !/^\d+$/.test(eStr)) {
        throw new Error(`Invalid range "${rangePart}"`);
      }
      start = Number(sStr);
      end = Number(eStr);
      if (start > end) {
        throw new Error(`Range start > end in "${rangePart}"`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new Error(`Invalid number "${rangePart}"`);
      }
      start = Number(rangePart);
      end = stepPart !== undefined ? max : start;
    }

    const upperBound = allowSevenAsZero ? max + 1 : max;
    if (start < min || end > upperBound) {
      throw new Error(`Value out of bounds (${min}-${upperBound}) in "${trimmed}"`);
    }
    for (let v = start; v <= end; v += step) {
      result.add(allowSevenAsZero && v === 7 ? 0 : v);
    }
  }
  if (result.size === 0) {
    throw new Error(`Field "${raw}" matched no values`);
  }
  return result;
}

export function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error("Cron expression must have exactly 5 fields: min hour dom month dow");
  }
  const [minStr, hourStr, domStr, monStr, dowStr] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    minutes: parseField(minStr, 0, 59),
    hours: parseField(hourStr, 0, 23),
    daysOfMonth: parseField(domStr, 1, 31),
    months: parseField(monStr, 1, 12),
    daysOfWeek: parseField(dowStr, 0, 6, true),
    domWildcard: domStr === "*",
    dowWildcard: dowStr === "*",
  };
}

export function validateCron(expr: string): string | null {
  try {
    parseCron(expr);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function dayMatches(parsed: ParsedCron, dayOfMonth: number, dayOfWeek: number): boolean {
  const domOk = parsed.daysOfMonth.has(dayOfMonth);
  const dowOk = parsed.daysOfWeek.has(dayOfWeek);
  if (parsed.domWildcard && parsed.dowWildcard) {
    return true;
  }
  if (parsed.domWildcard) {
    return dowOk;
  }
  if (parsed.dowWildcard) {
    return domOk;
  }
  return domOk || dowOk;
}

/**
 * Compute the next local-time trigger timestamp strictly after `afterMs` (rounded up to the next minute).
 * Returns null if no match occurs within 4 years.
 */
export function getNextCronTime(expr: string, afterMs = Date.now()): number | null {
  const parsed = parseCron(expr);
  const d = new Date(afterMs);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);

  const maxYear = d.getFullYear() + 4;

  while (d.getFullYear() <= maxYear) {
    if (!parsed.months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(parsed, d.getDate(), d.getDay())) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minutes.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatClock(hour: number, minute: number): string {
  const period = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${pad2(minute)} ${period}`;
}

export function describeCron(expr: string): string {
  const trimmed = expr.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return trimmed;
  }
  const [minStr, hourStr, domStr, monStr, dowStr] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (domStr !== "*" || monStr !== "*") {
    return trimmed;
  }
  if (hourStr === "*" && dowStr === "*") {
    if (minStr === "*") {
      return "Every minute";
    }
    const stepMatch = /^\*\/(\d+)$/.exec(minStr);
    if (stepMatch) {
      const n = Number(stepMatch[1]);
      return n === 1 ? "Every minute" : `Every ${n} minutes`;
    }
    if (/^\d+$/.test(minStr)) {
      const m = Number(minStr);
      return m === 0 ? "Every hour" : `Hourly at :${pad2(m)}`;
    }
  }
  if (/^\d+$/.test(minStr) && dowStr === "*") {
    const stepHour = /^\*\/(\d+)$/.exec(hourStr);
    if (stepHour) {
      const n = Number(stepHour[1]);
      const m = Number(minStr);
      const suffix = m === 0 ? "" : ` at :${pad2(m)}`;
      return n === 1 ? `Every hour${suffix}` : `Every ${n} hours${suffix}`;
    }
  }
  if (/^\d+$/.test(minStr) && /^\d+$/.test(hourStr)) {
    const clock = formatClock(Number(hourStr), Number(minStr));
    if (dowStr === "*") {
      return `Daily at ${clock}`;
    }
    if (dowStr === "1-5") {
      return `Weekdays at ${clock}`;
    }
    if (dowStr === "0,6" || dowStr === "6,0") {
      return `Weekends at ${clock}`;
    }
    if (/^[0-7]$/.test(dowStr)) {
      const idx = Number(dowStr) === 7 ? 0 : Number(dowStr);
      return `Weekly on ${DAY_NAMES[idx]} at ${clock}`;
    }
  }
  return trimmed;
}
