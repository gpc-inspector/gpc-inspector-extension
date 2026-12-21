// SPDX-License-Identifier: GPL-3.0-only
/**
 * When a cookie expires, from its Max-Age and Expires attributes, read the way the browser
 * reads them (RFC 6265 §5.1.1, §5.2.1 and §5.2.2).
 *
 * One rule for the two places a cookie is parsed, a `Set-Cookie` header (cookies.ts) and a
 * script's write (js-cookies.ts). A cookie whose expiry is past is recorded as a removal and
 * is not counted, so an expiry the browser would have ignored must not be read as a date.
 *
 * Not `Date.parse`, which reads far more than a cookie date: `0` is the year 2000 to it and
 * `-1` is 2001. The browser finds no date in either, ignores the attribute and keeps the
 * cookie for the session.
 */

const DELIMITERS = /[\t !"#$%&'()*+,\-./;<=>?@[\\\]^_`{|}~]+/;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * An Expires value as a time, or null where the browser finds no date in it.
 *
 * The fields are found by their shape, in any order: a time with colons, a day of one or two
 * digits, a month by its first three letters, a year. All four are needed. A time zone is
 * not read, since the browser takes every cookie date as UTC. RFC 6265 also refuses a year
 * before 1601; Chrome takes it as past, and so does this.
 */
export function parseCookieDate(value: string): number | null {
  let time: readonly [number, number, number] | null = null;
  let day: number | null = null;
  let month: number | null = null;
  let year: number | null = null;
  for (const token of value.split(DELIMITERS)) {
    if (token === "") continue;
    if (!/^\d/.test(token)) {
      const m = MONTHS.indexOf(token.slice(0, 3).toLowerCase());
      if (month === null && m >= 0) month = m;
    } else if (token.includes(":")) {
      const t = /^(\d{1,2}):(\d{1,2}):(\d{1,2})/.exec(token);
      if (time === null && t !== null) time = [Number(t[1]), Number(t[2]), Number(t[3])];
    } else if (day === null && token.length <= 2) {
      day = Number.parseInt(token, 10);
    } else if (year === null && token.length <= 5) {
      year = Number.parseInt(token, 10);
    }
  }
  if (time === null || day === null || month === null || year === null) return null;
  // Two digits: 70 to 99 are 1970 to 1999, 0 to 69 are 2000 to 2069.
  if (year <= 69) year += 2000;
  else if (year <= 99) year += 1900;
  const [h, m, s] = time;
  if (h > 23 || m > 59 || s > 59) return null;
  const at = Date.UTC(year, month, day, h, m, s);
  // Date.UTC carries a day the month does not have into the next one; the browser refuses it.
  return new Date(at).getUTCDate() === day ? at : null;
}

/** A Max-Age value in seconds, or null where the browser ignores it: whole digits only. */
function parseMaxAge(value: string): number | null {
  if (!/^-?\d+$/.test(value)) return null;
  // Past what a number holds exactly, the browser takes the furthest time it has.
  return Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, Number(value)));
}

/**
 * The expiry of a cookie set at `now`: Max-Age where it is given and valid, else Expires
 * where it holds a date, else the session. Max-Age of zero or less is 0, a removal.
 */
export function cookieExpiryAt(maxAge: string | undefined, expires: string | undefined, now: number): number | "session" {
  const seconds = maxAge === undefined ? null : parseMaxAge(maxAge);
  if (seconds !== null) return seconds <= 0 ? 0 : now + seconds * 1000;
  return (expires === undefined ? null : parseCookieDate(expires)) ?? "session";
}
