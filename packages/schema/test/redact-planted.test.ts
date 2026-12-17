// SPDX-License-Identifier: GPL-3.0-only
import { describe, it, expect } from "vitest";
import { redact } from "../src/redact.js";
import { SCHEMA_VERSION } from "../src/version.js";
import type { ObservationSet } from "../src/observation-set.js";
import type { ScriptInsertion } from "../src/observation.js";

/**
 * Every place a record can hold a query string or a value, each planted with a marker of
 * its own, and none of them left after `redact` (FR-24).
 *
 * The record is typed `Complete<ObservationSet>`: every field present and not null, every
 * list with an entry. A field the schema gains is a type error here (`npm run typecheck`)
 * until it is added to the record. Once it is, every string the walk below meets is either
 * planted, and so must be gone after the pass, or named in KEPT with the reason the pass
 * leaves it. A string that is neither fails the walk.
 */

/** T with every field present and not null, and every list holding at least one entry. */
type Complete<T> = T extends readonly (infer E)[]
  ? readonly [Complete<E>, ...Complete<E>[]]
  : T extends object
    ? { readonly [K in keyof T]-?: Complete<NonNullable<T[K]>> }
    : T;

const MARKERS: string[] = [];

/**
 * A marker no other marker contains: the tag is letters and digits only, and the marker
 * ends with "_", so `planted_url_` is not found inside `planted_urlHash_`.
 */
function mark(tag: string): string {
  if (!/^[A-Za-z0-9]+$/.test(tag)) throw new Error(`marker tag ${tag}: letters and digits only`);
  const marker = `planted_${tag}_`;
  if (MARKERS.includes(marker)) throw new Error(`marker tag ${tag} used twice`);
  MARKERS.push(marker);
  return marker;
}

// A Tag Manager loader keeps its container id through the pass (redactUrl), so this id is
// the one planted string expected to survive. Everything after it in the query must not.
const KEPT_ID = "GTM-KEPT7";
const GTM = `https://www.googletagmanager.com/gtm.js?id=${KEPT_ID}`;

const COOKIE_KEY = "sid\u0000.vendor.example";

function insertion(tag: string): Complete<ScriptInsertion> {
  return {
    key: `https://cdn.vendor.example/${tag}.js?cb=${mark(`${tag}Key`)}`,
    url: `https://cdn.vendor.example/${tag}.js?cb=${mark(`${tag}Url`)}#${mark(`${tag}UrlHash`)}`,
    element: "script",
    loaders: [
      {
        insertedBy: [`${GTM}&gtm_auth=${mark(`${tag}InsertedBy`)}`, `https://www.example.com/app.js?v=${mark(`${tag}InsertedBySite`)}`],
        wrapperFrames: [`https://cmp.example/wrap.js?key=${mark(`${tag}WrapperFrame`)}`],
        inlineFrames: true,
        currentScriptKey: `https://www.example.com/inline-host.js?v=${mark(`${tag}CurrentScriptKey`)}`,
        containerUrls: [`${GTM}&gtm_preview=${mark(`${tag}ContainerUrl`)}`],
        via: "appendChild",
        frameOrigin: "https://www.example.com",
        topFrame: true,
        count: 1,
        timeMs: 2,
      },
    ],
  };
}

const COVERAGE = {
  recorded: 1, parser: 0, duplicates: 0, inline: 0, inlineResolvedByCurrentScript: 0, nonExecuting: 0,
  srcUnresolved: 0, stackFailed: 0, ambiguousContainer: 0, capExceeded: 0, wrappedOver: true, selfDisabled: true,
} as const;

const RECORD: Complete<ObservationSet> = {
  schemaVersion: SCHEMA_VERSION,
  context: {
    finalUrl: `https://www.example.com/search?q=${mark("finalUrl")}#${mark("finalUrlHash")}`,
    topSite: "example.com",
    extensionVersion: "1.2.0",
    browserUserAgent: "Mozilla/5.0 (test)",
    os: "mac",
    capturedAt: "2026-12-17T00:00:00.000Z",
    mode: "passive",
    incomplete: true,
    incompleteReasons: ["worker-restarted"],
    loadObserved: true,
    restoredFromCache: true,
    scanId: "00000000-0000-0000-0000-000000000001",
    loadError: "net::ERR_ABORTED",
    documentSigned: true,
    propertySetLate: true,
  },
  signal: {
    secGpcRequestCount: 1,
    totalRequestCount: 1,
    source: "this-extension",
    propertyValue: true,
    readTracking: "active",
    readCount: 3,
    readsByScript: { [`https://cdn.vendor.example/tag.js?cb=${mark("readsByScript")}`]: 3 },
    readAttribution: {
      sampled: 3,
      unattributed: 0,
      viaTagManager: 3,
      viaTagManagerByContainer: { [`${GTM}&gtm_auth=${mark("readSplit")}`]: 3 },
      traceCapReached: true,
    },
  },
  network: [
    {
      id: "n1",
      url: `https://ads.vendor.example/pixel?uid=${mark("requestUrl")}#${mark("requestUrlHash")}`,
      method: "GET",
      resourceType: "image",
      initiator: `https://www.example.com/account?a=${mark("initiator")}`,
      secGpcPresent: true,
      // The request headers capture keeps (background/requests.ts), and the credential
      // headers the pass masks wherever they come from.
      requestHeaders: [
        { name: "Sec-GPC", nameLower: "sec-gpc", value: "1" },
        { name: "Origin", nameLower: "origin", value: "https://www.example.com" },
        { name: "Referer", nameLower: "referer", value: `https://www.example.com/account?a=${mark("referer")}` },
        { name: "Cookie", nameLower: "cookie", value: `sid=${mark("cookieHeader")}` },
        { name: "Authorization", nameLower: "authorization", value: `Bearer ${mark("authorization")}` },
        { name: "Proxy-Authorization", nameLower: "proxy-authorization", value: `Basic ${mark("proxyAuthorization")}` },
      ],
      cookiesSent: ["sid"],
      statusCode: 302,
      responseHeaders: [
        {
          name: "Set-Cookie",
          nameLower: "set-cookie",
          value: `sid=${mark("setCookieHeader")}; Path=/; Secure\nuid=${mark("setCookieHeaderLine2")}; Path=/`,
        },
        { name: "Content-Type", nameLower: "content-type", value: "image/gif" },
        { name: "Location", nameLower: "location", value: `/callback?code=${mark("location")}` },
        { name: "Content-Location", nameLower: "content-location", value: `/c?x=${mark("contentLocation")}` },
        { name: "Refresh", nameLower: "refresh", value: `0; url=/next?t=${mark("refresh")}` },
      ],
      isRedirectHop: true,
      setCookies: [
        {
          name: "sid",
          value: mark("cookieValue"),
          domain: ".vendor.example",
          path: "/",
          expiresMs: 1_900_000_000_000,
          sameSite: "None",
          httpOnly: true,
          secure: true,
          partitioned: false,
          via: "documentCookie",
          writerScriptUrl: `https://cdn.vendor.example/tag.js?v=${mark("writerScriptUrl")}`,
          writerViaTagManager: false,
          writerWrapperUrl: `https://cmp.example/wrap.js?key=${mark("writerWrapperUrl")}`,
          jar: "landed",
        },
      ],
      captureMethod: "onHeadersReceived",
      timeMs: 1,
      requestLost: true,
      prefetch: true,
    },
  ],
  keptCookieResponses: [
    {
      id: "k1",
      url: `https://ads.vendor.example/kept?uid=${mark("keptUrl")}`,
      method: "GET",
      resourceType: "image",
      statusCode: 200,
      secGpcPresent: true,
      isRedirectHop: false,
      captureMethod: "onHeadersReceived",
      timeMs: 1,
      requestLost: true,
      prefetch: true,
      setCookies: [
        {
          name: "sid",
          domain: ".vendor.example",
          path: "/",
          expiresMs: 1_900_000_000_000,
          sameSite: "None",
          httpOnly: true,
          secure: true,
          partitioned: false,
          via: "documentCookie",
          writerScriptUrl: `https://cdn.vendor.example/tag.js?v=${mark("keptWriterScriptUrl")}`,
          writerViaTagManager: false,
          writerWrapperUrl: `https://cmp.example/wrap.js?key=${mark("keptWriterWrapperUrl")}`,
          jar: "not-stored",
        },
      ],
    },
  ],
  keptCookieResponsesIncomplete: true,
  consentApiCalls: [
    {
      api: "__gpp",
      command: "getGPPData",
      callerScriptUrl: `https://cdn.vendor.example/tag.js?cb=${mark("callerScriptUrl")}`,
      viaTagManager: true,
      containerUrls: [`${GTM}&gtm_auth=${mark("consentContainerUrl")}`],
      timeMs: 1,
      count: 2,
      lastTimeMs: 2,
    },
  ],
  gpp: {
    rawString: "DBABzw~1YNN~BVQqAAAAAgA.QA",
    applicableSections: [7],
    gppVersion: "1.1",
    sections: {
      usnat: {
        Gpc: 1, SaleOptOut: 2, SharingOptOut: 2, TargetedAdvertisingOptOut: 2,
        MspaCoveredTransaction: 1, MspaServiceProviderMode: 2, MspaOptOutOptionMode: 0,
      },
    },
    unparseable: false,
    fromWire: "DBABzw~1YNN~BVQqAAAAAgA.QA",
    fromWireHost: "ads.vendor.example",
    invalidWire: [{ value: mark("gppInvalidWire"), hosts: ["ads.vendor.example"], placeholder: false }],
    wireValues: [{ value: "DBABzw~1YNN~BVQqAAAAAgA.QA", hosts: ["ads.vendor.example"] }],
  },
  usPrivacy: {
    fromApi: "1YNN",
    fromCookie: "1YNN",
    fromWire: "1YNN",
    fromWireHost: "ads.vendor.example",
    invalidWire: [{ value: mark("uspInvalidWire"), hosts: ["ads.vendor.example"], placeholder: true }],
    wireValues: [{ value: "1YNN", hosts: ["ads.vendor.example"] }],
  },
  tcf: { tcString: "CQJAbcAQJAbcAAKA1AENBhFgAP_gAAAAAAYgJ2pB", gdprApplies: true, purposeConsents: { 1: true } },
  gtm: {
    present: true,
    containerIds: [KEPT_ID],
    gtagIds: ["G-KEPT8"],
    consentMode: {
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
      analytics_storage: "granted",
      functionality_storage: "granted",
      personalization_storage: "unspecified",
      security_storage: "granted",
    },
    consentModeDefaultSetBy: `${GTM}&gtm_auth=${mark("consentModeDefaultSetBy")}`,
    consentModeUpdateSetBy: `${GTM}&gtm_auth=${mark("consentModeUpdateSetBy")}`,
    effectiveConsent: { ad_storage: { default: false, update: true, implicit: false } },
    scriptFetched: true,
  },
  confirmationNotice: "detected",
  confirmationText: "This site honors Global Privacy Control",
  capabilities: {
    documentCookie: true, cookieStore: true, gpp: true, uspapi: true, tcfapi: true, dataLayer: true,
    scriptInsertion: true, requestInitiation: true,
  },
  wellKnown: {
    url: `https://www.example.com/privacy/gpc.json?src=${mark("wellKnownUrl")}#${mark("wellKnownUrlHash")}`,
    present: true,
    gpc: true,
    lastUpdate: "2026-01-14",
    observedAtMs: 1,
    fresh: true,
    reason: "status 404",
  },
  scriptInsertions: [insertion("inserted")],
  scriptInsertionCoverage: COVERAGE,
  requestInitiators: [insertion("initiated")],
  requestInitiatorCoverage: COVERAGE,
  cookieCoverage: { wrappedOver: true, onInstance: true },
  ownerList: { source: "owner-list", version: "2026-12-01", commit: "0123abcd", hash: "sha256-test" },
  tallies: {
    totalRequests: 1,
    signedRequests: 1,
    adVendorRequests: 1,
    adCookieEvents: 1,
    adCookieKeys: [COOKIE_KEY],
    adCookieEventsUnsigned: 0,
    adCookieKeysUnsigned: [COOKIE_KEY],
    firstPartyVendorCookieKeys: ["_ga\u0000.example.com"],
    adCookieCategories: { [COOKIE_KEY]: "advertising" },
    adCookieEntities: { [COOKIE_KEY]: "Vendor" },
    adCookieCharges: { signed: { [COOKIE_KEY]: ["Vendor"] }, unsigned: { [COOKIE_KEY]: ["Vendor"] } },
    probeCookies: { Vendor: ["probe_test"] },
    refusedCookieWrites: { Vendor: ["bad (.com)"] },
    byEntity: {
      Vendor: {
        requests: 1, signedRequests: 1, cookieNames: ["sid"], cookieNamesUnsigned: ["sid"],
        cookiesReturned: ["sid"], cookiesReturnedTo: ["sid\u0000ads.vendor.example"],
        hosts: ["ads.vendor.example"], resourceTypes: ["image"], scriptRan: true,
      },
    },
    byEntityCategory: {
      "Vendor\u0000advertising": {
        entity: "Vendor", category: "advertising", requests: 1, signedRequests: 1,
        hosts: ["ads.vendor.example"], resourceTypes: ["image"], scriptRan: true,
        cookieKeys: [COOKIE_KEY], cookieKeysUnsigned: [COOKIE_KEY], cookiesReturned: ["sid"],
        cookiesReturnedTo: ["sid\u0000ads.vendor.example"], probeCookies: ["probe_test"], refusedWrites: ["bad (.com)"],
        firstObservationId: "n1", executionObservationId: "n1", scriptRanOutsideXhr: true,
        cookieKeysRequestLost: [COOKIE_KEY], requestLostCapped: true,
      },
    },
    cookieDetails: {
      [COOKIE_KEY]: {
        expiresMs: 1_900_000_000_000, sameSite: "None", secure: true, partitioned: false, via: "documentCookie",
        host: "cdn.vendor.example", onRedirect: true, onRedirectSigned: true, firstSignedObservationId: "n1",
        container: `gtm:${KEPT_ID}`, requestLost: true, removedAfterMs: 5,
      },
    },
    byContainer: {
      [`gtm:${KEPT_ID}`]: {
        manager: "gtm", id: KEPT_ID, frameUrls: [`${GTM}&l=dataLayer&gtm_auth=${mark("containerFrameUrl")}`],
        cookieKeys: [COOKIE_KEY], cookieKeysUnsigned: [COOKIE_KEY], probeCookies: ["probe_test"],
        refusedWrites: ["bad (.com)"], capped: true,
      },
    },
    byUnlistedDomain: {
      "unlisted.example": {
        domain: "unlisted.example", requests: 1, signedRequests: 1, hosts: ["px.unlisted.example"],
        resourceTypes: ["image"], cookieKeys: ["u\u0000.unlisted.example"], cookieKeysUnsigned: ["u\u0000.unlisted.example"],
        cookiesReturned: ["u"], cookiesReturnedTo: ["u\u0000px.unlisted.example"], probeCookies: ["probe_test"],
        refusedWrites: ["bad (.com)"], scriptRan: true, scriptRanOutsideXhr: true, firstObservationId: "n1",
        executionObservationId: "n1", cookieKeysRequestLost: ["u\u0000.unlisted.example"], requestLostCapped: true,
        capped: true, requestsCapped: true,
      },
    },
    unlistedDomainsCapped: true,
    firstParty: {
      cookieKeys: ["fp\u0000.example.com"], cookieKeysUnsigned: ["fp\u0000.example.com"],
      vendorCookieKeysUnsigned: ["_ga\u0000.example.com"], probeCookies: ["probe_test"],
      cookieKeysRequestLost: ["fp\u0000.example.com"], requestLostCapped: true, capped: true, cappedUnsigned: true,
    },
  },
};

/**
 * Maps keyed by data rather than by field name: the walk reads their keys as strings.
 * A map missing from this list would have its keys read as field names, and the walk
 * refuses a field name that is not an identifier, so a new map is noticed.
 */
const MAPS: ReadonlySet<string> = new Set([
  "signal.readsByScript",
  "signal.readAttribution.viaTagManagerByContainer",
  "gpp.sections",
  "tcf.purposeConsents",
  "gtm.effectiveConsent",
  "tallies.adCookieCategories",
  "tallies.adCookieEntities",
  "tallies.adCookieCharges.signed",
  "tallies.adCookieCharges.unsigned",
  "tallies.probeCookies",
  "tallies.refusedCookieWrites",
  "tallies.byEntity",
  "tallies.byEntityCategory",
  "tallies.cookieDetails",
  "tallies.byContainer",
  "tallies.byUnlistedDomain",
]);

/**
 * The strings the pass leaves as they are, by path, each with the reason. `[]` is an entry
 * of a list, `[name]` a header by its lowercased name, `{}` a key of a map and `*` its
 * value. A `*` in a path here matches any one of those steps.
 */
const KEPT = new Map<string, string>();
function keep(reason: string, ...paths: string[]): void {
  for (const p of paths) KEPT.set(p, reason);
}

keep(
  "versions, dates, ids and the environment the record was made in",
  "schemaVersion",
  "context.extensionVersion",
  "context.browserUserAgent",
  "context.os",
  "context.capturedAt",
  "context.scanId",
  "network[].id",
  "keptCookieResponses[].id",
  "ownerList.source",
  "ownerList.version",
  "ownerList.commit",
  "ownerList.hash",
  "tallies.byEntityCategory.*.firstObservationId",
  "tallies.byEntityCategory.*.executionObservationId",
  "tallies.cookieDetails.*.firstSignedObservationId",
  "tallies.byUnlistedDomain.*.firstObservationId",
  "tallies.byUnlistedDomain.*.executionObservationId",
);
keep(
  "a word from the schema's own list of values",
  "context.mode",
  "context.incompleteReasons[]",
  "signal.source",
  "signal.readTracking",
  "network[].method",
  "network[].resourceType",
  "network[].captureMethod",
  "network[].setCookies[].sameSite",
  "network[].setCookies[].via",
  "network[].setCookies[].jar",
  "keptCookieResponses[].method",
  "keptCookieResponses[].resourceType",
  "keptCookieResponses[].captureMethod",
  "keptCookieResponses[].setCookies[].sameSite",
  "keptCookieResponses[].setCookies[].via",
  "keptCookieResponses[].setCookies[].jar",
  "consentApiCalls[].api",
  "gtm.consentMode.*",
  "confirmationNotice",
  "scriptInsertions[].element",
  "scriptInsertions[].loaders[].via",
  "requestInitiators[].element",
  "requestInitiators[].loaders[].via",
  "tallies.adCookieCategories.*",
  "tallies.byEntity.*.resourceTypes[]",
  "tallies.byEntityCategory.*.category",
  "tallies.byEntityCategory.*.resourceTypes[]",
  "tallies.cookieDetails.*.sameSite",
  "tallies.cookieDetails.*.via",
  "tallies.byContainer.*.manager",
  "tallies.byUnlistedDomain.*.resourceTypes[]",
);
keep(
  "a hostname, a registrable domain or an origin: no path, no query",
  "context.topSite",
  "network[].requestHeaders[origin].value",
  "gpp.fromWireHost",
  "gpp.invalidWire[].hosts[]",
  "gpp.wireValues[].hosts[]",
  "usPrivacy.fromWireHost",
  "usPrivacy.invalidWire[].hosts[]",
  "usPrivacy.wireValues[].hosts[]",
  "scriptInsertions[].loaders[].frameOrigin",
  "requestInitiators[].loaders[].frameOrigin",
  "tallies.byEntity.*.hosts[]",
  "tallies.byEntityCategory.*.hosts[]",
  "tallies.cookieDetails.*.host",
  "tallies.byUnlistedDomain{}",
  "tallies.byUnlistedDomain.*.domain",
  "tallies.byUnlistedDomain.*.hosts[]",
);
keep(
  "a cookie's name, domain, path or attributes, or a key made of its name and domain",
  "network[].cookiesSent[]",
  "network[].setCookies[].name",
  "network[].setCookies[].domain",
  "network[].setCookies[].path",
  "keptCookieResponses[].setCookies[].name",
  "keptCookieResponses[].setCookies[].domain",
  "keptCookieResponses[].setCookies[].path",
  "tallies.adCookieKeys[]",
  "tallies.adCookieKeysUnsigned[]",
  "tallies.firstPartyVendorCookieKeys[]",
  "tallies.adCookieCategories{}",
  "tallies.adCookieEntities{}",
  "tallies.adCookieCharges.signed{}",
  "tallies.adCookieCharges.unsigned{}",
  "tallies.probeCookies.*[]",
  "tallies.refusedCookieWrites.*[]",
  "tallies.byEntity.*.cookieNames[]",
  "tallies.byEntity.*.cookieNamesUnsigned[]",
  "tallies.byEntity.*.cookiesReturned[]",
  "tallies.byEntity.*.cookiesReturnedTo[]",
  "tallies.byEntityCategory.*.cookieKeys[]",
  "tallies.byEntityCategory.*.cookieKeysUnsigned[]",
  "tallies.byEntityCategory.*.cookiesReturned[]",
  "tallies.byEntityCategory.*.cookiesReturnedTo[]",
  "tallies.byEntityCategory.*.probeCookies[]",
  "tallies.byEntityCategory.*.refusedWrites[]",
  "tallies.byEntityCategory.*.cookieKeysRequestLost[]",
  "tallies.cookieDetails{}",
  "tallies.byContainer.*.cookieKeys[]",
  "tallies.byContainer.*.cookieKeysUnsigned[]",
  "tallies.byContainer.*.probeCookies[]",
  "tallies.byContainer.*.refusedWrites[]",
  "tallies.byUnlistedDomain.*.cookieKeys[]",
  "tallies.byUnlistedDomain.*.cookieKeysUnsigned[]",
  "tallies.byUnlistedDomain.*.cookiesReturned[]",
  "tallies.byUnlistedDomain.*.cookiesReturnedTo[]",
  "tallies.byUnlistedDomain.*.probeCookies[]",
  "tallies.byUnlistedDomain.*.refusedWrites[]",
  "tallies.byUnlistedDomain.*.cookieKeysRequestLost[]",
  "tallies.firstParty.cookieKeys[]",
  "tallies.firstParty.cookieKeysUnsigned[]",
  "tallies.firstParty.vendorCookieKeysUnsigned[]",
  "tallies.firstParty.probeCookies[]",
  "tallies.firstParty.cookieKeysRequestLost[]",
);
keep(
  "a company, a category, a container or a Google tag id, as the lists and the capture name them",
  "gtm.containerIds[]",
  "gtm.gtagIds[]",
  "tallies.adCookieEntities.*",
  "tallies.adCookieCharges.signed.*[]",
  "tallies.adCookieCharges.unsigned.*[]",
  "tallies.probeCookies{}",
  "tallies.refusedCookieWrites{}",
  "tallies.byEntity{}",
  "tallies.byEntityCategory{}",
  "tallies.byEntityCategory.*.entity",
  "tallies.cookieDetails.*.container",
  "tallies.byContainer{}",
  "tallies.byContainer.*.id",
);
keep(
  "a privacy string the site broadcast: consent state about the reader, the subject of the record",
  "gpp.rawString",
  "gpp.gppVersion",
  "gpp.sections{}",
  "gpp.fromWire",
  "gpp.wireValues[].value",
  "usPrivacy.fromApi",
  "usPrivacy.fromCookie",
  "usPrivacy.fromWire",
  "usPrivacy.wireValues[].value",
  "tcf.tcString",
  "tcf.purposeConsents{}",
);
keep("the name of a consent type in the page's Consent Mode store", "gtm.effectiveConsent{}");
keep("the request header that carries the signal, always 1", "network[].requestHeaders[sec-gpc].value");
keep("the media type of a response", "network[].responseHeaders[content-type].value");
keep("a header's name", "network[].requestHeaders[*].name", "network[].requestHeaders[*].nameLower");
keep("a header's name", "network[].responseHeaders[*].name", "network[].responseHeaders[*].nameLower");
keep("the network error the browser reported for the page", "context.loadError");
keep("the command a script passed to a consent API, such as getGPPData", "consentApiCalls[].command");
keep("the page's own words that matched, as the Overview quotes them", "confirmationText");
keep("the published file's own date, or why no file was found", "wellKnown.lastUpdate", "wellKnown.reason");

interface Found {
  readonly path: string;
  readonly text: string;
}

interface Walk {
  readonly strings: Found[];
  /** Lists and objects with no entry: a type held nowhere in the record. */
  readonly empty: string[];
  /** Keys that are not identifiers, outside MAPS: a map the walk was not told about. */
  readonly stray: string[];
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function headerName(v: unknown): string {
  if (typeof v !== "object" || v === null || !("nameLower" in v)) return "";
  return typeof v.nameLower === "string" ? v.nameLower : "";
}

function walk(value: unknown, path = "", out: Walk = { strings: [], empty: [], stray: [] }): Walk {
  if (typeof value === "string") {
    out.strings.push({ path, text: value });
  } else if (Array.isArray(value)) {
    if (value.length === 0) out.empty.push(path);
    for (const v of value) walk(v, `${path}[${headerName(v)}]`, out);
  } else if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    if (entries.length === 0) out.empty.push(path);
    const map = MAPS.has(path);
    for (const [k, v] of entries) {
      if (map) out.strings.push({ path: `${path}{}`, text: k });
      else if (!IDENTIFIER.test(k)) out.stray.push(`${path}.${k}`);
      walk(v, map ? `${path}.*` : path === "" ? k : `${path}.${k}`, out);
    }
  }
  return out;
}

/** A KEPT path as a pattern: `[*]` matches any header, `*` any one step's name. */
function keptPattern(path: string): RegExp {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\\\[\\\*\\\]/g, "\\[[^\\]]*\\]").replace(/\\\*/g, "[^.\\[\\]{}]+")}$`);
}

const KEPT_PATTERNS = [...KEPT.keys()].map((p) => [p, keptPattern(p)] as const);

/** The KEPT entry a path falls under, or undefined. */
function keptEntry(path: string): string | undefined {
  return KEPT_PATTERNS.find(([, re]) => re.test(path))?.[0];
}

const planted = (text: string): boolean => MARKERS.some((m) => text.includes(m));

describe("a marker planted in every query and every value", () => {
  it("plants every string in the record, or names why the pass keeps it", () => {
    const w = walk(RECORD);
    expect(w.empty).toEqual([]);
    expect(w.stray).toEqual([]);
    const unaccounted = w.strings.filter((s) => !planted(s.text) && keptEntry(s.path) === undefined).map((s) => s.path);
    expect(unaccounted).toEqual([]);
    // A kept field holds no marker: the pass would leave it there.
    const plantedInKept = w.strings.filter((s) => planted(s.text) && keptEntry(s.path) !== undefined).map((s) => s.path);
    expect(plantedInKept).toEqual([]);
    // Every KEPT entry still names a string the record holds.
    const used = new Set(w.strings.map((s) => keptEntry(s.path)));
    expect([...KEPT.keys()].filter((p) => !used.has(p))).toEqual([]);
  });

  it("leaves none of them after redact, and keeps the container id", () => {
    const raw = JSON.stringify(RECORD);
    // Not vacuous: every marker is in the record before the pass.
    expect(MARKERS.filter((m) => !raw.includes(m))).toEqual([]);
    expect(MARKERS.length).toBeGreaterThan(40);
    const out = JSON.stringify(redact(RECORD));
    expect(MARKERS.filter((m) => out.includes(m))).toEqual([]);
    expect(out).toContain(`gtm.js?id=${KEPT_ID}`);
  });

  it("notices a string that is neither planted nor kept", () => {
    const grown = { ...RECORD, context: { ...RECORD.context, newAddress: "https://www.example.com/?q=1" } };
    const w = walk(grown);
    expect(w.strings.filter((s) => !planted(s.text) && keptEntry(s.path) === undefined).map((s) => s.path)).toEqual([
      "context.newAddress",
    ]);
  });

  it("notices a map it was not told about, and a list left empty", () => {
    const grown = { ...RECORD, tallies: { ...RECORD.tallies, byNewMap: { "https://x.example/?q=1": 1 } }, network: [] };
    const w = walk(grown);
    expect(w.stray).toEqual(["tallies.byNewMap.https://x.example/?q=1"]);
    expect(w.empty).toEqual(["network"]);
  });
});
