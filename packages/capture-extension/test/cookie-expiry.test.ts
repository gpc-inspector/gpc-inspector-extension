// SPDX-License-Identifier: GPL-3.0-only
import { describe, it, expect } from "vitest";
import { isCookieDeletion } from "@gpc-inspector/schema";
import { cookieExpiryAt, parseCookieDate } from "../src/observe/cookie-expiry.js";
import { parseSetCookie } from "../src/observe/cookies.js";
import { interceptDocumentCookie, isRemoval, type JsCookieRecord } from "../src/observe/js-cookies.js";

/**
 * A cookie's expiry, read as the browser reads it. What Chrome does with each form here was
 * checked in Chrome 159 by writing the cookie and looking for it in the jar.
 */

const NOW = Date.UTC(2026, 0, 1);
const PAST = "Thu, 01 Jan 1970 00:00:00 GMT";

describe("parseCookieDate (RFC 6265 5.1.1)", () => {
  it.each([
    ["Fri, 14 Aug 2028 09:08:07 GMT", Date.UTC(2028, 7, 14, 9, 8, 7)],
    ["Fri, 14-Aug-2028 09:08:07 GMT", Date.UTC(2028, 7, 14, 9, 8, 7)],
    ["Fri Aug 14 09:08:07 2028", Date.UTC(2028, 7, 14, 9, 8, 7)],
    ["14 August 2028 9:8:7", Date.UTC(2028, 7, 14, 9, 8, 7)],
    ['"Fri, 14 Aug 2028 09:08:07 GMT"', Date.UTC(2028, 7, 14, 9, 8, 7)],
    [PAST, 0],
  ])("reads %s", (value, at) => {
    expect(parseCookieDate(value)).toBe(at);
  });

  it("takes a two-digit year as 1970 to 2069", () => {
    expect(parseCookieDate("Fri, 31-Dec-55 23:55:55 GMT")).toBe(Date.UTC(2055, 11, 31, 23, 55, 55));
    expect(parseCookieDate("Thu, 01-Jan-70 00:00:01 GMT")).toBe(1000);
    expect(parseCookieDate("Fri, 31-Dec-99 00:00:00 GMT")).toBe(Date.UTC(1999, 11, 31));
    expect(parseCookieDate("Wed, 01-Jan-69 00:00:00 GMT")).toBe(Date.UTC(2069, 0, 1));
  });

  it("takes a year before 1601 as past, as Chrome does", () => {
    expect(parseCookieDate("Fri, 14 Aug 1600 00:00:00 GMT")).toBe(Date.UTC(1600, 7, 14));
  });

  it("reads every date as UTC, whatever zone it names", () => {
    expect(parseCookieDate("Fri Aug 14 2028 09:08:07 GMT-0700 (Pacific Daylight Time)")).toBe(Date.UTC(2028, 7, 14, 9, 8, 7));
  });

  it.each(["0", "-1", "1", "", "session", "never", "2020-01-01", "2020-01-01T00:00:00Z", "1/1/2020", "Thu, 01 Jan 1970", "1970 00:00:00 GMT"])(
    "finds no date in %j",
    (value) => {
      expect(parseCookieDate(value)).toBeNull();
    },
  );

  it("finds no date where a field is out of range, a day the month does not have included", () => {
    for (const value of ["Fri, 31 Feb 2028 00:00:00 GMT", "Fri, 00 Aug 2028 00:00:00 GMT", "Fri, 14 Aug 2028 24:00:00 GMT", "Fri, 14 Aug 2028 00:60:00 GMT"]) {
      expect(parseCookieDate(value)).toBeNull();
    }
  });
});

describe("cookieExpiryAt (RFC 6265 5.2.1, 5.2.2)", () => {
  it("takes Max-Age over Expires, and zero or less as a removal", () => {
    expect(cookieExpiryAt("60", PAST, NOW)).toBe(NOW + 60_000);
    expect(cookieExpiryAt("0", undefined, NOW)).toBe(0);
    expect(cookieExpiryAt("-5", undefined, NOW)).toBe(0);
  });

  it("ignores a Max-Age that is not whole digits, and falls back to Expires", () => {
    for (const bad of ["abc", "", "0x", "0.5", "1 day"]) {
      expect(cookieExpiryAt(bad, PAST, NOW)).toBe(0);
      expect(cookieExpiryAt(bad, undefined, NOW)).toBe("session");
    }
  });

  it("keeps a Max-Age too long to hold a finite number", () => {
    expect(Number.isFinite(cookieExpiryAt("9".repeat(400), undefined, NOW) as number)).toBe(true);
    expect(cookieExpiryAt(`-${"9".repeat(400)}`, undefined, NOW)).toBe(0);
  });

  it("is the session where neither attribute is given or neither can be read", () => {
    expect(cookieExpiryAt(undefined, undefined, NOW)).toBe("session");
    expect(cookieExpiryAt(undefined, "0", NOW)).toBe("session");
  });
});

describe("a cookie the browser keeps is not recorded as a removal", () => {
  // Attributes, and whether the browser keeps a cookie written with them.
  const CASES: readonly (readonly [string, boolean])[] = [
    ["expires=0", true],
    ["expires=-1", true],
    ["expires=2020-01-01", true],
    ["expires=Fri, 31-Dec-55 23:55:55 GMT", true],
    ["max-age=0.5", true],
    [`expires=${PAST}`, false],
    ["max-age=0", false],
    [`max-age=abc; expires=${PAST}`, false],
    [`expires=${PAST}; max-age=`, false],
  ];

  it.each(CASES)("Set-Cookie with %s", (attributes, kept) => {
    const c = parseSetCookie(`id=1; Path=/; ${attributes}`, ".example");
    expect(isCookieDeletion(c!, Date.now())).toBe(!kept);
  });

  it.each(CASES)("document.cookie with %s", async (attributes, kept) => {
    const owner = {};
    let jar = "";
    Object.defineProperty(owner, "cookie", {
      configurable: true,
      get: () => jar,
      set: (v: string) => {
        jar = v;
      },
    });
    const doc = Object.create(owner) as Document;
    const seen: JsCookieRecord[] = [];
    interceptDocumentCookie(doc, "www.example.com", (c) => seen.push(c));
    doc.cookie = `id=1; path=/; ${attributes}`;
    await new Promise((r) => setTimeout(r, 5));
    expect(seen.map(isRemoval)).toEqual([!kept]);
  });
});
