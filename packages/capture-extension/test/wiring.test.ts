// SPDX-License-Identifier: GPL-3.0-only
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { installFakeChrome, type FakeChrome } from "./fakes/chrome.js";
import { emptyTabState } from "../src/background/state.js";
import { tabKey } from "../src/background/tab-key.js";
import manifest from "../public/manifest.json" with { type: "json" };

/**
 * Wiring tests.
 *
 * These assert that messages CROSS between contexts, which no other test in this project
 * does. Failures of that kind pass every unit test:
 *
 *   - a message handler that requires `sender.tab` drops every popup message,
 *   - a bridge that relays the signal state once discards the corrected value,
 *   - a permission flag read once at startup is read before the script that sets it runs,
 *   - a policy that re-applies only at install and startup never applies a change.
 *
 * A unit test asks whether a function behaves when called. It cannot ask whether anything
 * calls it.
 *
 * The service worker registers its listeners at module scope, so the fake must be installed
 * before the import — hence the dynamic import inside each suite.
 */

let fake: FakeChrome;

/** The MAIN-world scripts registered by setting, in order (see applySettingsScripts). */
function settingsScripts(): string[] | undefined {
  const all = fake.registeredScripts() as { id: string; js?: string[] }[];
  expect(all.filter((s) => s.id === "gpc-settings")).toHaveLength(1);
  return all.find((s) => s.id === "gpc-settings")?.js;
}

async function loadWorker(): Promise<void> {
  // Fresh module instance per test: the worker holds per-tab state in module scope, and a
  // shared instance would let one test's observations leak into another's assertions.
  // resetModules rather than a cache-busting import specifier, which Vite cannot resolve.
  vi.resetModules();
  fake = installFakeChrome();
  await import("../src/background/sw.js");
}

/**
 * Tear down between tests.
 *
 * Without this, a pending setTimeout registered by one test's worker instance can still be
 * on the event loop when the next test installs a NEW fake `chrome` and loads a NEW worker
 * module. The stale timer fires against globals that have since been replaced — at best a
 * silent no-op, at worst a callback that races the next test's own async work and steals or
 * delays its resolution. Observed as an intermittent 10-second timeout on a test that is
 * solid in isolation (5/5) and fails only as part of the full file — the signature of a
 * leak between tests rather than a defect in any one of them.
 *
 * Real timers, cleared explicitly: the worker code uses plain setTimeout, not vi's fake
 * timer API, so there is nothing to fake — only stale ones to cancel.
 *
 * The worker's own timers are among them: the flush of a batch, the removal of its marker
 * of unwritten changes, a cookie's jar check. Each ends in a write to `chrome.storage`,
 * and `chrome` is looked up when the timer fires, so a worker left from the last test
 * writes into the next test's store, under the same tab id. Every timer set while a test
 * runs is therefore tracked here and cancelled when the test ends.
 */
const liveTimers = new Set<ReturnType<typeof setTimeout>>();
const nativeSetTimeout = globalThis.setTimeout;
beforeAll(() => {
  const tracked = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = nativeSetTimeout(() => {
      liveTimers.delete(id);
      fn(...args);
    }, ms);
    liveTimers.add(id);
    return id;
  };
  globalThis.setTimeout = Object.assign(tracked, nativeSetTimeout) as typeof setTimeout;
});
afterAll(() => {
  globalThis.setTimeout = nativeSetTimeout;
});
afterEach(() => {
  for (const id of liveTimers) clearTimeout(id);
  liveTimers.clear();
  vi.clearAllTimers();
  fake.reset();
});

/**
 * Warm the module graph once, on a budget sized for it.
 *
 * Every per-test reload re-evaluates the worker's module graph, but only the FIRST import
 * in a process pays to read and transform it — the engine, the schema, the classifier and
 * its 394KB compiled list. Warm, a reload is ~160ms. Cold, the first import has been
 * measured at over 30 seconds and the suite's transform at 63s (2026-09-08).
 *
 * The cause: a checkout under an iCloud-synced folder, where macOS evicts files when the
 * disk runs low, so the first read of each one is a download. A run of 7m20s wall clock
 * with 5s of CPU is that download. A copy of the tree into /private/tmp, which iCloud does
 * not manage, ran cold at 4.5s, and a Linux CI runner never sees any of it. Diagnostic:
 * `find node_modules -type f -flags +dataless | wc -l`.
 *
 * The hook exists for the shape of that cost, not the cause: one large hit on the first
 * import, small ones after. A suite-wide `hookTimeout` is wrong in both directions: too
 * small for the one cold import, too large for every other hook, which should fail in
 * seconds when something genuinely hangs. So the cold cost is paid here, once, with the one
 * generous budget, and per-test reloads keep the default. If this hook ever times out, the
 * failure carries its name rather than that of whichever test ran first. Verified cold: the
 * 63s run above passed under this hook, and would fail under a 30s budget.
 *
 * Torn down like any test's instance: the reload in each `beforeEach` replaces it.
 */
const COLD_IMPORT_BUDGET_MS = 180_000;

beforeAll(async () => {
  await loadWorker();
  vi.clearAllTimers();
  fake.reset();
}, COLD_IMPORT_BUDGET_MS);

/** How long a tab's queued changes wait to be written: FLUSH_MS in state.ts, which does not export it. */
const FLUSH_MS = 120;

/**
 * How long a wait for session storage may take before it fails: under every test's own
 * timeout (5 seconds by default), so a wait that never ends fails with what it waited for. A
 * jar check's answer is written about 1,250 ms after the write it checks.
 */
const STORE_WAIT_MS = 3_000;

/**
 * Wait until `ready` holds for session storage, then until nothing has been written to it for
 * longer than a flush, so a write the change set off has landed too.
 *
 * The tab's queued changes are applied first, as a reader's request applies them (settleTab),
 * so the store holds every change made before the call by the time `ready` is judged. Quiet
 * counted from the call is not enough: the flush that writes such a change is due just under a
 * flush after the call, and a poll due before it can run first, find a flush of quiet, and
 * judge the store as it was before the change. No reader is asked, as a key it is shown is
 * never checked.
 *
 * A test waits for what the store holds, never for a fixed time. A jar check runs
 * CHECK_DELAY_MS (jar-check.ts) after the write it checks, and its answer is written a flush
 * later, later still on a busy machine. A sleep sized to that lets the answer land after the
 * test has moved on, under a quota or a failure the test set for another write.
 */
async function storeSettles(tabId: number, what: string, ready: (store: Record<string, unknown>) => boolean): Promise<void> {
  // The worker loaded last: each load imports state.ts again.
  const { settleTab } = await import("../src/background/state.js");
  await settleTab(tabId);
  const deadline = Date.now() + STORE_WAIT_MS;
  let seen = fake.rawSessionStore();
  let quietSince = Date.now();
  for (;;) {
    const now = fake.rawSessionStore();
    if (!sameValues(seen, now)) {
      seen = now;
      quietSince = Date.now();
    }
    if (Date.now() - quietSince > FLUSH_MS && ready(fake.sessionStore())) return;
    if (Date.now() > deadline) throw new Error(`session storage did not settle on ${what} within ${STORE_WAIT_MS} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Whether two reads of session storage hold the same keys and values. The fake stores a copy
 * of each value written, so a write replaces the value even when it writes the same content.
 */
function sameValues(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && a[k] === b[k]);
}

/** The lists of a tab's cookie ledger (cookie-events.ts) that say which jar checks wait. */
interface StoredLedger {
  pending?: string[];
  removing?: Record<string, unknown>;
  landed?: string[];
}

/**
 * Wait until a tab's jar checks have answered and the answers are stored: in the tab's stored
 * ledger, no key waits for its first check (`pending`) or for a removal's answer
 * (`removing`), and `also` holds.
 *
 * Neither list holds a key a reader was already shown, or a removal a later set replaced. A
 * test that waits for the answer to one of those passes `also`, for what that answer stores.
 */
function jarAnswered(tabId: number, also: (ledger: StoredLedger) => boolean = () => true): Promise<void> {
  return storeSettles(tabId, `the jar answers of tab ${tabId}`, (store) => {
    const ledger = (store[`tab:${tabId}`] as { cookieLedger?: StoredLedger } | undefined)?.cookieLedger;
    return ledger !== undefined && (ledger.pending ?? []).length === 0 && Object.keys(ledger.removing ?? {}).length === 0 && also(ledger);
  });
}

describe("popup messages reach the worker", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  it("answers get-signal-status from a sender with no tab", async () => {
    // A popup message has no sender.tab. A handler that returns false for a message with no
    // tab leaves the popup with undefined, which it reads as "not sending": it would render
    // "sending off in settings" while the setting is on and the DNR rule installed, with
    // every layer correct in isolation.
    const response = (await fake.sendFromPopup({ type: "get-signal-status" })) as
      | { sendSignal: boolean; ruleInstalled: boolean }
      | undefined;

    expect(response).toBeDefined();
    expect(typeof response?.sendSignal).toBe("boolean");
    expect(typeof response?.ruleInstalled).toBe("boolean");
  });

  it("answers get-observations for an explicit tab id", async () => {
    const response = await fake.sendFromPopup({ type: "get-observations", tabId: 42 });
    expect(response).toBeDefined();
  });

  it("returns null rather than hanging when no tab can be resolved", async () => {
    const response = await fake.sendFromPopup({ type: "get-observations" });
    expect(response).toBeNull();
  });

  it("acts on settings-changed from the popup", async () => {
    // storage.onChanged is registered too, but it is not a dependable wake-up for a
    // terminated MV3 worker. A setting that only takes effect when the worker happens to be
    // awake is a setting that does not work.
    await fake.sendFromPopup({ type: "settings-changed" });
    // The default is sendSignal: true, so reconciling installs the header rule.
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(true);
  });
});

describe("the send setting actually governs the header rule", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  it("installs the rule when sending is on", async () => {
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(true);
  });

  it("titles the default icon with the setting, naming no page", async () => {
    // The default stays on chrome:// and new-tab pages, which never report, so it must not
    // say "a GPC signal is set on this page". "Set on this page" waits for a page's report.
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    const defaults = fake.titleCalls().filter((c) => c.tabId === undefined);
    expect(defaults.at(-1)?.title).toBe("actionTitleSending");
    expect(defaults.some((c) => c.title === "actionTitleOn")).toBe(false);
  });

  it("says where the signal can reach, with the setting", async () => {
    // Site access and private windows are the reader's settings in the browser, not ours.
    // The popup asks for them with the setting so it can say where the signal does not go.
    expect(await fake.sendFromPopup({ type: "get-signal-status" })).toEqual({
      sendSignal: true,
      ruleInstalled: true,
      scriptsRegistered: true,
      allSitesAccess: true,
      incognitoAccess: false,
    });
    await fake.setSiteAccess(false);
    fake.setIncognitoAccess(true);
    expect(await fake.sendFromPopup({ type: "get-signal-status" })).toMatchObject({
      allSitesAccess: false,
      incognitoAccess: true,
    });
  });

  it("grays the default icon and says why while site access is limited", async () => {
    // On a site the browser withholds, no rule applies and no script runs, and the tab never
    // reports: the default icon is what the reader sees there, and blue would claim a signal.
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.iconCalls().filter((c) => c.tabId === undefined).at(-1)?.state).toBe("on");

    await fake.setSiteAccess(false);
    expect(fake.iconCalls().filter((c) => c.tabId === undefined).at(-1)?.state).toBe("off");
    expect(fake.titleCalls().filter((c) => c.tabId === undefined).at(-1)?.title).toBe("actionTitleSiteAccessLimited");

    // Given back: the default follows at once, with no popup opened in between.
    await fake.setSiteAccess(true);
    expect(fake.iconCalls().filter((c) => c.tabId === undefined).at(-1)?.state).toBe("on");
    expect(fake.titleCalls().filter((c) => c.tabId === undefined).at(-1)?.title).toBe("actionTitleSending");
  });

  it("titles a refused rule from messages, and logs the browser's reason instead", async () => {
    // The browser's reason ("rule absent after update") is untranslated, so it goes to the
    // console and never into the title.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fake.refuseRules(true);
    try {
      await fake.sendFromPopup({ type: "get-signal-status" });
      await new Promise((r) => setTimeout(r, 10));
      expect(fake.titleCalls().filter((c) => c.tabId === undefined).at(-1)?.title).toBe("actionTitleRuleFailed");
      expect(warn.mock.calls.some((c) => String(c[0]).includes("rule absent after update"))).toBe(true);
    } finally {
      fake.refuseRules(false);
      warn.mockRestore();
    }
  });

  it("reads the registration back, and titles a dropped one as the page property failing", async () => {
    // The property half of the signal rests on the registration as the header half rests
    // on the rule. A browser that drops or refuses it leaves pages reading no property
    // while the header goes out: reported like a refused rule, never as a signal that is set.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const scripting = chrome.scripting as unknown as {
      registerContentScripts: (items: unknown[]) => Promise<void>;
      updateContentScripts: (items: unknown[]) => Promise<void>;
    };
    const register = scripting.registerContentScripts.bind(scripting);
    const update = scripting.updateContentScripts.bind(scripting);
    scripting.registerContentScripts = async () => undefined;
    scripting.updateContentScripts = async () => undefined;
    try {
      await chrome.scripting.unregisterContentScripts({ ids: ["gpc-settings"] });
      const r = (await fake.sendFromPopup({ type: "get-signal-status" })) as { scriptsRegistered?: boolean };
      await new Promise((r) => setTimeout(r, 10));
      expect(r.scriptsRegistered).toBe(false);
      expect(fake.titleCalls().filter((c) => c.tabId === undefined).at(-1)?.title).toBe("actionTitleScriptsFailed");
      expect(warn.mock.calls.some((c) => String(c[0]).includes("not registered"))).toBe(true);
    } finally {
      scripting.registerContentScripts = register;
      scripting.updateContentScripts = update;
      warn.mockRestore();
    }
  });

  it("reports the registration as in place with the rule", async () => {
    const r = (await fake.sendFromPopup({ type: "get-signal-status" })) as { ruleInstalled: boolean; scriptsRegistered?: boolean };
    expect(r.ruleInstalled).toBe(true);
    expect(r.scriptsRegistered).toBe(true);
  });

  it("removes the rule when sending is turned off", async () => {
    // Run only at install and startup, applySignalPolicy would never remove the rule, and
    // Sec-GPC would keep going out after the user turned sending off. A privacy tool that
    // ignores its own off switch is worse than one that offers none.
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(true);

    await chrome.storage.local.set({
      settings: {
        sendSignal: false,
        observePassively: true,
        showBadge: true,
        checkWellKnown: true,
        firstRunComplete: true,
      },
    });
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));

    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(false);
  });

  it("registers the deny script only while sending is off", async () => {
    // The MAIN-world script that turns the property off is registered dynamically, because a
    // content script in that world cannot read chrome.storage and cannot be told a setting
    // asynchronously; the property must be settled before the page's first script runs.
    // main-world.js defines it as true on its own, so sending on registers nothing for it.
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    expect(settingsScripts()).toEqual(["main-world-insertion.js", "main-world-seal.js"]);

    await chrome.storage.local.set({
      settings: {
        sendSignal: false,
        observePassively: true,
        showBadge: true,
        checkWellKnown: true,
        firstRunComplete: true,
      },
    });
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));

    expect(settingsScripts()).toEqual(["main-world-deny.js", "main-world-insertion.js", "main-world-seal.js"]);
  });

  it("registers the lock script only while sending and the lock are both on", async () => {
    // Off by default: the lock makes another extension's write throw, so it is an opt-in.
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    expect(settingsScripts()).not.toContain("main-world-lock.js");

    const on = { sendSignal: true, lockSignal: true, observePassively: true, showBadge: true, checkWellKnown: true, firstRunComplete: true };
    await chrome.storage.local.set({ settings: on });
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));
    expect(settingsScripts()).toEqual(["main-world-lock.js", "main-world-insertion.js", "main-world-seal.js"]);

    // The lock acts on our own signal only: with sending off it is not registered, so a
    // page whose setting is off is never locked at true.
    await chrome.storage.local.set({ settings: { ...on, sendSignal: false } });
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));
    expect(settingsScripts()).toEqual(["main-world-deny.js", "main-world-insertion.js", "main-world-seal.js"]);
  });

  it("registers the script that skips the confirmation scan only while the check is off", async () => {
    // On by default, so nothing is registered for it until the reader turns it off.
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    expect(settingsScripts()).not.toContain("main-world-no-confirmation.js");

    const off = { sendSignal: true, observePassively: true, showBadge: true, checkWellKnown: true, checkConfirmation: false, firstRunComplete: true };
    await chrome.storage.local.set({ settings: off });
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));
    expect(settingsScripts()).toEqual(["main-world-no-confirmation.js", "main-world-insertion.js", "main-world-seal.js"]);

    await chrome.storage.local.set({ settings: { ...off, checkConfirmation: true } });
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));
    expect(settingsScripts()).toEqual(["main-world-insertion.js", "main-world-seal.js"]);
  });

  it("leaves things as the last setting says when sending is turned on and off at once", async () => {
    // Two policy runs at a time would each read the registration before the other changed
    // it: a slow registration for "on" could land after the run for "off" found nothing to
    // change, and the deny script would be missing with sending off.
    const scripting = chrome.scripting as unknown as { registerContentScripts: (items: unknown[]) => Promise<void> };
    const register = scripting.registerContentScripts.bind(scripting);
    let first = true;
    scripting.registerContentScripts = async (items) => {
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 30));
      }
      await register(items);
    };

    const on = fake.sendFromPopup({ type: "settings-changed" });
    await chrome.storage.local.set({
      settings: { sendSignal: false, observePassively: true, showBadge: true, checkWellKnown: true, firstRunComplete: true },
    });
    const off = fake.sendFromPopup({ type: "settings-changed" });
    await Promise.all([on, off]);
    await new Promise((r) => setTimeout(r, 150));

    expect(settingsScripts()).toEqual(["main-world-deny.js", "main-world-insertion.js", "main-world-seal.js"]);
    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(false);
  });

  it("swaps the scripts in place, so a page never starts with no registration", async () => {
    // Unregistering a changed list and then registering it would let a page that started
    // between the two run with no deny script and no seal.
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    const scripting = chrome.scripting as unknown as { unregisterContentScripts: (f: { ids: string[] }) => Promise<void> };
    const unregister = scripting.unregisterContentScripts.bind(scripting);
    const removed: string[] = [];
    scripting.unregisterContentScripts = async (f) => {
      removed.push(...f.ids);
      await unregister(f);
    };

    await chrome.storage.local.set({
      settings: { sendSignal: false, observePassively: true, showBadge: true, checkWellKnown: true, firstRunComplete: true },
    });
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));

    expect(removed).toEqual([]);
    expect(settingsScripts()).toEqual(["main-world-deny.js", "main-world-insertion.js", "main-world-seal.js"]);
  });

  it("replaces the scripts another way when the swap fails, so a stale list never outlives its setting", async () => {
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    (chrome.scripting as unknown as { updateContentScripts: () => Promise<void> }).updateContentScripts = async () => {
      throw new Error("not supported");
    };

    await chrome.storage.local.set({
      settings: { sendSignal: false, observePassively: true, showBadge: true, checkWellKnown: true, firstRunComplete: true },
    });
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));

    expect(settingsScripts()).toEqual(["main-world-deny.js", "main-world-insertion.js", "main-world-seal.js"]);
  });

  it("runs every script in frames that inherit the page's origin", async () => {
    // An about:blank frame filled by script, a srcdoc frame and a blob: frame have no URL a
    // match pattern can match. Without the fallback the browser injects nothing there, and
    // the property reads undefined in a frame whose requests carry the header.
    for (const entry of manifest.content_scripts) {
      expect(entry.all_frames).toBe(true);
      expect((entry as { match_origin_as_fallback?: boolean }).match_origin_as_fallback).toBe(true);
    }
    // matchOriginAsFallback on a registered script needs Chrome 119.
    expect(Number(manifest.minimum_chrome_version)).toBeGreaterThanOrEqual(119);

    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    const registered = fake.registeredScripts().find((s) => s.id === "gpc-settings") as
      | { allFrames?: boolean; matchOriginAsFallback?: boolean }
      | undefined;
    expect(registered?.allFrames).toBe(true);
    expect(registered?.matchOriginAsFallback).toBe(true);
  });

  it("extends a registration made without the fallback in place", async () => {
    // A registration persists across an update: the one an earlier version left has its own
    // scripts and no fallback, and must gain it with no moment of no registration. Its
    // main-world-assert.js is no longer one the worker registers (the file stays, empty).
    await chrome.scripting.registerContentScripts([
      {
        id: "gpc-settings",
        js: ["main-world-assert.js", "main-world-insertion.js", "main-world-seal.js"],
        matches: ["<all_urls>"],
        runAt: "document_start",
        world: "MAIN",
        allFrames: true,
      },
    ]);
    const scripting = chrome.scripting as unknown as { unregisterContentScripts: (f: { ids: string[] }) => Promise<void> };
    const unregister = scripting.unregisterContentScripts.bind(scripting);
    const removed: string[] = [];
    scripting.unregisterContentScripts = async (f) => {
      removed.push(...f.ids);
      await unregister(f);
    };

    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));

    expect(removed).toEqual([]);
    const registered = fake.registeredScripts().find((s) => s.id === "gpc-settings") as
      | { matchOriginAsFallback?: boolean }
      | undefined;
    expect(registered?.matchOriginAsFallback).toBe(true);
    expect(settingsScripts()).toEqual(["main-world-insertion.js", "main-world-seal.js"]);
  });

  it("replaces the registrations an earlier version left under their own ids", async () => {
    await chrome.scripting.registerContentScripts([
      { id: "gpc-assert", js: ["main-world-assert.js"], matches: ["<all_urls>"], runAt: "document_start", world: "MAIN" },
    ]);
    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.registeredScripts().map((s) => s.id)).toEqual(["gpc-settings"]);
  });

  it("repairs drift when the popup asks for status", async () => {
    // Opening the popup reconciles the rule with the setting, rather than reporting the
    // drift as the user's choice.
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [1] });
    expect(fake.dynamicRules()).toHaveLength(0);

    await fake.sendFromPopup({ type: "get-signal-status" });
    await new Promise((r) => setTimeout(r, 10));

    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(true);
  });
});

describe("content script reports reach the worker", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  it("records a signal-state report against the sending tab", async () => {
    await fake.sendFromTab(7, {
      type: "signal-state",
      source: "this-extension",
      readTracking: "active",
      value: true,
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:7"] as
      | { signalSource: string; stateMessages: number; propertyValue: unknown }
      | undefined;
    expect(state?.signalSource).toBe("this-extension");
    expect(state?.propertyValue).toBe(true);
    expect(state?.stateMessages).toBeGreaterThan(0);
  });

  it("keeps the top frame's correction over a frame's later report", async () => {
    // Another extension replaced our accessor after the page loaded: the top document says
    // so once it notices. A frame that loads later reports our accessor at its own start,
    // before any such script runs in it, and is about that frame, not the page.
    const state = (from: { source: string; readTracking: string; value: unknown; topFrame?: boolean }) =>
      fake.sendFromTab(7, { type: "signal-state", ...from });
    await state({ source: "this-extension", readTracking: "active", value: true, topFrame: true });
    await state({ source: "other-extension", readTracking: "unavailable", value: false, topFrame: true });
    await state({ source: "this-extension", readTracking: "active", value: true, topFrame: false });
    await new Promise((r) => setTimeout(r, 200));

    const s = fake.sessionStore()["tab:7"] as { signalSource: string; propertyValue: unknown; readTracking: string };
    expect(s.signalSource).toBe("other-extension");
    expect(s.propertyValue).toBe(false);
    expect(s.readTracking).toBe("unavailable");
  });

  it("lets the top frame's second report restore read tracking (1.43.0)", async () => {
    // The top document reports twice on every load: once before the permission script has
    // run, with no property and so no counting, and once after the join, with the accessor
    // in. The second must not be held back by the first.
    await fake.sendFromTab(7, { type: "signal-state", source: "none", readTracking: "unavailable", value: "absent", topFrame: true });
    await fake.sendFromTab(7, { type: "signal-state", source: "this-extension", readTracking: "active", value: true, topFrame: true });
    await new Promise((r) => setTimeout(r, 200));
    const s = fake.sessionStore()["tab:7"] as { signalSource: string; propertyValue: unknown; readTracking: string };
    expect(s.signalSource).toBe("this-extension");
    expect(s.propertyValue).toBe(true);
    expect(s.readTracking).toBe("active");

  });

  it("lets a frame's report before the top document's take counting away, not give it back", async () => {
    await fake.sendFromTab(7, { type: "signal-state", source: "other-extension", readTracking: "unavailable", value: false, topFrame: false });
    await fake.sendFromTab(7, { type: "signal-state", source: "this-extension", readTracking: "active", value: true, topFrame: false });
    await new Promise((r) => setTimeout(r, 200));
    expect((fake.sessionStore()["tab:7"] as { readTracking: string }).readTracking).toBe("unavailable");
  });

  it("still takes a frame's report before the top frame has reported", async () => {
    await fake.sendFromTab(7, { type: "signal-state", source: "this-extension", readTracking: "active", value: true, topFrame: false });
    await new Promise((r) => setTimeout(r, 200));
    const s = fake.sessionStore()["tab:7"] as { signalSource: string; propertyValue: unknown };
    expect(s.signalSource).toBe("this-extension");
    expect(s.propertyValue).toBe(true);
  });

  it("writes the record under the key the side panel watches", async () => {
    // The panel refreshes when this key changes in session storage (ui/panel.ts). A worker
    // writing under any other key would leave an open panel showing the first answer it got.
    await fake.sendFromTab(7, {
      type: "signal-state",
      source: "this-extension",
      readTracking: "active",
      value: true,
    });
    await new Promise((r) => setTimeout(r, 200));

    expect(Object.keys(fake.sessionStore())).toContain(tabKey(7));
  });

  it("records an owner whose property says false, rather than inferring true from the source", async () => {
    // Derived as `source === "none" ? false : true`, propertyValue would make ANY owner
    // mean `true`, and a native or other-extension implementation that exists and reports
    // false (the browser supports GPC, the user has it switched off) would be recorded as an
    // asserted signal. Who owns the property and what it says are two different facts.
    await fake.sendFromTab(20, {
      type: "signal-state",
      source: "native",
      readTracking: "active",
      value: false,
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:20"] as
      | { signalSource: string; propertyValue: unknown }
      | undefined;
    expect(state?.signalSource).toBe("native");
    expect(state?.propertyValue).toBe(false);
  });

  it("sets the tab's icon from the page's report, not from our own setting", async () => {
    // A native or other-extension signal must light the icon: the icon says whether a
    // signal was observed on the page, and gray beside a browser that is sending would
    // state the opposite of the truth. Needs a site, or the tab keeps the default icon.
    await chrome.storage.session.set({
      "tab:30": { ...emptyTabState(30), topSite: "example.com", finalUrl: "https://example.com/" },
      "tab:31": { ...emptyTabState(31), topSite: "example.com", finalUrl: "https://example.com/" },
    });
    await fake.sendFromTab(30, {
      type: "signal-state",
      source: "native",
      readTracking: "active",
      value: true,
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.iconCalls().some((c) => c.tabId === 30 && c.state === "on")).toBe(true);
    // Only a page's own report says "set on this page".
    expect(fake.titleCalls().filter((c) => c.tabId === 30).at(-1)?.title).toBe("actionTitleOn");

    await fake.sendFromTab(31, {
      type: "signal-state",
      source: "native",
      readTracking: "active",
      value: false,
    });
    await new Promise((r) => setTimeout(r, 200));
    const last31 = fake.iconCalls().filter((c) => c.tabId === 31).at(-1);
    expect(last31?.state).toBe("off");
  });

  it("sets a tab's icon only when its state changes, and again after the tab navigates", async () => {
    // Every set from paths makes the browser fetch and redraw the images, and a page sends a
    // report from every frame: unchanged reports must not set the icon again.
    await chrome.storage.session.set({
      "tab:32": { ...emptyTabState(32), topSite: "example.com", finalUrl: "https://example.com/" },
    });
    const report = (value: boolean) =>
      fake.sendFromTab(32, { type: "signal-state", source: "native", readTracking: "active", value });
    const sets = () => fake.iconCalls().filter((c) => c.tabId === 32);
    for (let i = 0; i < 3; i++) await report(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(sets().map((c) => c.state)).toEqual(["on"]);

    await report(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(sets().map((c) => c.state)).toEqual(["on", "off"]);

    // A new page: the browser may have reset the tab's icon, so the same state is set again.
    await fake.fireBeforeNavigate({ tabId: 32, frameId: 0, url: "https://example.com/next" });
    await fake.fireCommitted({ tabId: 32, frameId: 0, url: "https://example.com/next" });
    await report(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(sets().map((c) => c.state)).toEqual(["on", "off", "off"]);
  });

  it("does not let a subframe's absent property downgrade a concrete report", async () => {
    // Same frame rule the source field follows: content scripts run in every frame and
    // report independently. "absent" is this field's empty state.
    await fake.sendFromTab(21, {
      type: "signal-state",
      source: "this-extension",
      readTracking: "active",
      value: true,
    });
    await new Promise((r) => setTimeout(r, 200));
    await fake.sendFromTab(21, {
      type: "signal-state",
      source: "none",
      readTracking: "active",
      value: "absent",
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:21"] as { propertyValue: unknown } | undefined;
    expect(state?.propertyValue).toBe(true);
  });

  it("falls back to the source-derived value when a message carries none", async () => {
    // An older content script talking to a newer worker, mid-session after an update.
    // The source-derived value can be wrong (see above), but blanking the field would be
    // worse for that one window.
    await fake.sendFromTab(22, {
      type: "signal-state",
      source: "this-extension",
      readTracking: "active",
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:22"] as { propertyValue: unknown } | undefined;
    expect(state?.propertyValue).toBe(true);
  });

  it("accepts a CORRECTED signal state after the first one", async () => {
    // The first report is guaranteed wrong: statically declared content scripts run before
    // dynamically registered ones, so the initial announce happens while the permission flag
    // is still unset. Keeping only the first would have the popup say the signal was not set
    // while the property on the page was correct.
    await fake.sendFromTab(8, { type: "signal-state", source: "none", readTracking: "active" });
    await new Promise((r) => setTimeout(r, 200));
    await fake.sendFromTab(8, {
      type: "signal-state",
      source: "this-extension",
      readTracking: "active",
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:8"] as { signalSource: string } | undefined;
    expect(state?.signalSource).toBe("this-extension");
  });

  it("does not let a subframe's 'none' downgrade a top frame's report", async () => {
    // Content scripts run in all frames and report independently.
    await fake.sendFromTab(9, {
      type: "signal-state",
      source: "this-extension",
      readTracking: "active",
    });
    await new Promise((r) => setTimeout(r, 200));
    await fake.sendFromTab(9, { type: "signal-state", source: "none", readTracking: "active" });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:9"] as { signalSource: string } | undefined;
    expect(state?.signalSource).toBe("this-extension");
  });

  it("accumulates read counts", async () => {
    await fake.sendFromTab(10, { type: "signal-read", count: 5 });
    await fake.sendFromTab(10, { type: "signal-read", count: 3 });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:10"] as { signalReads: number } | undefined;
    expect(state?.signalReads).toBe(8);
  });

  it("accumulates read attribution alongside the count", async () => {
    // Attribution rides on the same message as the count and arrives once per flush window,
    // several times per page — so it has to merge, not replace.
    await fake.sendFromTab(23, {
      type: "signal-read",
      count: 40,
      attribution: {
        sampled: 4,
        unattributed: 1,
        viaTagManager: 1,
        byScript: { "https://ads.example.com/tag.js": 2 },
      },
    });
    await fake.sendFromTab(23, {
      type: "signal-read",
      count: 10,
      attribution: {
        sampled: 2,
        unattributed: 0,
        viaTagManager: 0,
        byScript: { "https://ads.example.com/tag.js": 1, "https://other.example.net/a.js": 1 },
      },
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:23"] as
      | {
          signalReads: number;
          readsByScript: Record<string, number>;
          readAttribution: { sampled: number; unattributed: number; viaTagManager: number };
        }
      | undefined;
    // The count stays complete and exact; attribution covers only the sample.
    expect(state?.signalReads).toBe(50);
    expect(state?.readAttribution).toEqual({
      sampled: 6,
      unattributed: 1,
      viaTagManager: 1,
      viaTagManagerByContainer: {},
    });
    expect(state?.readsByScript).toEqual({
      "https://ads.example.com/tag.js": 3,
      "https://other.example.net/a.js": 1,
    });
  });

  it("merges the per-container read split across flush windows", async () => {
    const gtm = "https://www.googletagmanager.com/gtm.js?id=GTM-A";
    const gtag = "https://www.googletagmanager.com/gtag/js?id=G-1";
    await fake.sendFromTab(25, {
      type: "signal-read",
      count: 3,
      attribution: { sampled: 2, unattributed: 0, viaTagManager: 2, byContainer: { [gtm]: 2 }, byScript: {} },
    });
    await fake.sendFromTab(25, {
      type: "signal-read",
      count: 3,
      attribution: {
        sampled: 2,
        unattributed: 0,
        viaTagManager: 2,
        byContainer: { [gtm]: 1, [gtag]: 1 },
        byScript: {},
      },
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:25"] as
      | { readAttribution: { viaTagManager: number; viaTagManagerByContainer: Record<string, number> } }
      | undefined;
    // The split sums to the total it splits.
    expect(state?.readAttribution.viaTagManager).toBe(4);
    expect(state?.readAttribution.viaTagManagerByContainer).toEqual({ [gtm]: 3, [gtag]: 1 });
  });

  it("merges batched script insertions and the observer's coverage into tab state", async () => {
    const gtm = "https://www.googletagmanager.com/gtm.js?id=GTM-A";
    const loader = {
      insertedBy: [gtm],
      inlineFrames: false,
      currentScriptKey: null,
      containerUrls: [gtm],
      via: "appendChild",
      frameOrigin: "https://example.com",
      topFrame: true,
      count: 1,
      timeMs: 10,
    };
    await fake.sendFromTab(26, {
      type: "script-insertions",
      records: [
        { key: "https://v.example/a.js", url: "https://v.example/a.js?cb=1", element: "script", loader },
        { key: "https://v.example/a.js", url: "https://v.example/a.js?cb=2", element: "script", loader: { ...loader, count: 3 } },
        { key: "https://v.example/b.js", url: "https://v.example/b.js", element: "script", loader: { ...loader, via: "parser", insertedBy: [], containerUrls: [] } },
        { bogus: true },
      ],
    });
    await fake.sendFromTab(26, {
      type: "script-insertion-coverage",
      topFrame: true,
      coverage: { recorded: 2, parser: 1, duplicates: 1, inline: 0, inlineResolvedByCurrentScript: 0, nonExecuting: 0, srcUnresolved: 0, stackFailed: 0, ambiguousContainer: 0, capExceeded: 0, wrappedOver: false, selfDisabled: false },
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:26"] as
      | {
          scriptInsertionsInterned: { urls: string[]; records: unknown[] };
          scriptInsertionCoverage: { recorded: number };
          scriptInsertions?: unknown;
        }
      | undefined;
    // Persisted interned: the loader URL is stored once, and the plain list is not written.
    expect(state?.scriptInsertions).toBeUndefined();
    expect(state?.scriptInsertionsInterned.urls.filter((u) => u === gtm)).toHaveLength(1);
    expect(state?.scriptInsertionsInterned.records).toHaveLength(2);
    expect(state?.scriptInsertionCoverage.recorded).toBe(2);
  });

  it("merges request initiators apart from insertions, and keeps the top frame's coverage", async () => {
    const gtm = "https://www.googletagmanager.com/gtm.js?id=GTM-A";
    const loader = { insertedBy: [gtm], inlineFrames: false, currentScriptKey: null, containerUrls: [gtm], via: "src", frameOrigin: "https://example.com", topFrame: true, count: 1, timeMs: 10 };
    await fake.sendFromTab(27, {
      type: "request-initiations",
      records: [
        { key: "https://px.example/p.gif", url: "https://px.example/p.gif?cb=1", element: "image", loader },
        { key: "https://v.example/tag.js", url: "https://v.example/tag.js", element: "script", loader }, // not a request kind
      ],
    });
    await fake.sendFromTab(27, { type: "request-initiation-coverage", topFrame: false, coverage: { recorded: 99 } });
    await fake.sendFromTab(27, { type: "request-initiation-coverage", topFrame: true, coverage: { recorded: 1 } });
    await new Promise((r) => setTimeout(r, 200));
    const state = fake.sessionStore()["tab:27"] as
      | { requestInitiatorsInterned: { records: unknown[] }; requestInitiatorCoverage: { recorded: number }; scriptInsertionsInterned: { records: unknown[] } }
      | undefined;
    expect(state?.requestInitiatorsInterned.records).toHaveLength(1);
    expect(state?.scriptInsertionsInterned.records).toHaveLength(0);
    expect(state?.requestInitiatorCoverage.recorded).toBe(1);
  });

  it("still accepts a bare read count with no attribution", async () => {
    // The bridge omits the attribution entirely when nothing was sampled in that window,
    // which is the common case once the sampler thins out.
    await fake.sendFromTab(24, { type: "signal-read", count: 7 });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:24"] as
      | {
          signalReads: number;
          readsByScript: Record<string, number>;
          readAttribution: { sampled: number };
        }
      | undefined;
    expect(state?.signalReads).toBe(7);
    expect(state?.readsByScript).toEqual({});
    expect(state?.readAttribution.sampled).toBe(0);
  });

  it("marks the capture incomplete when the bridge reports a delivery gap", async () => {
    await fake.sendFromTab(11, { type: "delivery-gap", lost: 4 });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:11"] as { incomplete: boolean; incompleteReasons: string[] } | undefined;
    expect(state?.incomplete).toBe(true);
    expect(state?.incompleteReasons).toEqual(["delivery-gap"]);
  });

  it("counts a JS-written cookie the same way a header-set one is counted (FR-9)", async () => {
    // The retained request list lives in memory, not chrome.storage.session (see
    // state.ts's observationsByTab), so this fake cannot see `network` directly. Tallies
    // DO persist, and this is the only path in this file that can drive countCookies end
    // to end: the fake's webRequest listeners are registered but never fired, so a
    // Set-Cookie RESPONSE can't be simulated here at all — a document.cookie write,
    // arriving as a runtime message, is the one cookie-counting path this harness can
    // actually exercise through the real worker.
    await chrome.storage.session.set({
      "tab:12": {
        ...emptyTabState(12),
        topSite: "shop.example.com",
        finalUrl: "https://shop.example.com/",
        // The signal has to actually be on for this cookie to count as set under it. It is
        // read from the observed property, not hardcoded on the synthetic observation, so the
        // state has to say so.
        propertyValue: true,
      },
    });

    await fake.sendFromTab(12, {
      type: "js-cookie",
      cookie: {
        name: "test_id",
        value: "abc",
        domain: ".doubleclick.net",
        path: "/",
        expiresMs: "session",
        sameSite: "unspecified",
        secure: false,
        partitioned: false,
        writerScriptUrl: "https://stats.g.doubleclick.net/x.js",
        viaTagManager: false,
        via: "documentCookie",
        timeMs: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:12"] as
      | { tallies: { adCookieEvents: number; adCookieKeys: string[] } }
      | undefined;
    expect(state?.tallies.adCookieEvents).toBe(1);
    // cookieKey() joins name and domain with a NUL separator (tally.ts); built via
    // fromCharCode rather than a source escape sequence, to keep it unambiguous on disk.
    expect(state?.tallies.adCookieKeys).toContain(`test_id${String.fromCharCode(0)}.doubleclick.net`);
  });

  it("does NOT count a JS-written cookie as set under the signal when the property is off", async () => {
    // The mirror of the test above, and the reason secGpcPresent is not a constant.
    // With sending switched off the property reads false, nothing consulted a signal, and
    // counting the cookie here would put it in the ad-cookie tally and in reach of
    // cookie-set-with-signal — an accusation resting on a signal that was never sent.
    await chrome.storage.session.set({
      "tab:13": {
        ...emptyTabState(13),
        topSite: "shop.example.com",
        finalUrl: "https://shop.example.com/",
        propertyValue: false,
      },
    });

    await fake.sendFromTab(13, {
      type: "js-cookie",
      cookie: {
        name: "test_id",
        value: "abc",
        domain: ".doubleclick.net",
        path: "/",
        expiresMs: "session",
        sameSite: "unspecified",
        secure: false,
        partitioned: false,
        writerScriptUrl: "https://stats.g.doubleclick.net/x.js",
        viaTagManager: false,
        via: "documentCookie",
        timeMs: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 200));

    const state = fake.sessionStore()["tab:13"] as
      | { tallies: { adCookieEvents: number; adCookieKeys: string[] } }
      | undefined;
    expect(state?.tallies.adCookieEvents).toBe(0);
    expect(state?.tallies.adCookieKeys).toEqual([]);
  });

  it("counts a load that got the header and not the property, once the page has loaded (1.43.0)", async () => {
    // The document's request carried Sec-GPC and the top frame reported no property: the
    // registered script missed the load. Counted for the bug report, by the half it missed.
    await chrome.storage.session.set({
      "tab:31": {
        ...emptyTabState(31),
        topSite: "news.example.com",
        finalUrl: "https://news.example.com/",
        loadObserved: true,
        topFrameReported: true,
        documentSigned: true,
        signalSource: "none",
        propertyValue: "absent",
      },
    });
    await fake.fireCompleted({ tabId: 31, frameId: 0, url: "https://news.example.com/" });
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.localStore()["signalSplit"]).toEqual({ headerWithoutProperty: 1, propertyWithoutHeader: 0 });

    // The mirror: the property set, the document's request without the header.
    await chrome.storage.session.set({
      "tab:32": {
        ...emptyTabState(32),
        topSite: "news.example.com",
        finalUrl: "https://news.example.com/",
        loadObserved: true,
        topFrameReported: true,
        documentSigned: false,
        signalSource: "this-extension",
        propertyValue: true,
      },
    });
    await fake.fireCompleted({ tabId: 32, frameId: 0, url: "https://news.example.com/" });
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.localStore()["signalSplit"]).toEqual({ headerWithoutProperty: 1, propertyWithoutHeader: 1 });
  });

  it("does not count a page that reported nothing, or a load it did not observe", async () => {
    // A page the browser runs no content script on gets the header and reports nothing; a
    // page open before the extension was active got neither on a load nobody saw.
    await chrome.storage.session.set({
      "tab:33": { ...emptyTabState(33), topSite: "a.example.com", finalUrl: "https://a.example.com/x.pdf", loadObserved: true, documentSigned: true, signalSource: "none" },
      "tab:34": { ...emptyTabState(34), topSite: "b.example.com", finalUrl: "https://b.example.com/", loadObserved: false, topFrameReported: true, documentSigned: true, signalSource: "none" },
    });
    await fake.fireCompleted({ tabId: 33, frameId: 0, url: "https://a.example.com/x.pdf" });
    await fake.fireCompleted({ tabId: 34, frameId: 0, url: "https://b.example.com/" });
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.localStore()["signalSplit"]).toBeUndefined();
  });

  it("ignores a content-script report with no tab to attribute it to", async () => {
    const response = await fake.sendFromPopup({
      type: "signal-state",
      source: "this-extension",
      readTracking: "active",
    });
    expect(response).toBeUndefined();
    expect(Object.keys(fake.sessionStore()).filter((k) => k.startsWith("tab:"))).toHaveLength(0);
  });
});

describe("the start-up pass brings open tabs to the current setting (1.44.0)", () => {
  beforeEach(async () => {
    await loadWorker();
  });
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const policyMessages = (tabId: number) =>
    fake.tabMessages().filter((m) => m.tabId === tabId && (m.message as { type?: string }).type === "signal-policy");

  /** Three tabs: one whose scripts run, one open before them, and a browser page. */
  function openThreeTabs(): void {
    fake.setOpenTabs([1, 2, 3]);
    fake.setTabUrl(1, "https://news.example.com/");
    fake.setTabUrl(2, "https://shop.example.com/");
    fake.setTabUrl(3, "chrome://settings/");
    fake.setTabFrames(1, [{ frameId: 0, url: "https://news.example.com/", receives: true }]);
    fake.setTabFrames(2, [
      { frameId: 0, url: "https://shop.example.com/", receives: false },
      { frameId: 5, url: "https://ads.example.net/frame", receives: false },
      { frameId: 6, url: "about:blank", receives: false },
    ]);
    fake.setTabFrames(3, [{ frameId: 0, url: "chrome://settings/", receives: false }]);
  }

  it("sends the setting to every open web tab, and injects where nothing receives it", async () => {
    openThreeTabs();
    await fake.fireInstalled({ reason: "install" });
    await settle();

    // Tab 1's scripts run: the setting goes to the bridge, and nothing is injected.
    expect(policyMessages(1).map((m) => m.message)).toEqual([
      { type: "signal-policy", policy: { send: true, lock: false, injected: false } },
    ]);
    expect(fake.injections().filter((i) => i.target.tabId === 1)).toEqual([]);

    // Tab 2 was open before them: main-world.js and the settings scripts in registration
    // order, then the bridge, into the frames with an address of their own, then the
    // setting again, marked as injected.
    const into2 = fake.injections().filter((i) => i.target.tabId === 2);
    expect(into2).toEqual([
      { target: { tabId: 2, frameIds: [0, 5] }, files: ["main-world.js", "main-world-insertion.js", "main-world-seal.js"], world: "MAIN", injectImmediately: true },
      { target: { tabId: 2, frameIds: [0, 5] }, files: ["bridge.js"], world: "ISOLATED", injectImmediately: true },
    ]);
    const injected = policyMessages(2).filter((m) => (m.message as { policy: { injected: boolean } }).policy.injected);
    expect(injected.map((m) => m.frameId).sort()).toEqual([0, 5]);

    // Nothing reaches a browser page.
    expect(policyMessages(3)).toEqual([]);
    expect(fake.injections().filter((i) => i.target.tabId === 3)).toEqual([]);
  });

  it("injects the deny script with sending off, and never the lock", async () => {
    await chrome.storage.local.set({
      settings: { sendSignal: false, lockSignal: true, observePassively: true, showBadge: true, checkWellKnown: true, firstRunComplete: true },
    });
    openThreeTabs();
    await fake.fireInstalled({ reason: "update", previousVersion: "1.0.3" });
    await settle();

    expect(policyMessages(1).map((m) => m.message)).toEqual([
      { type: "signal-policy", policy: { send: false, lock: false, injected: false } },
    ]);
    const main = fake.injections().find((i) => i.target.tabId === 2 && i.world === "MAIN");
    expect(main?.files).toEqual(["main-world.js", "main-world-deny.js", "main-world-insertion.js", "main-world-seal.js"]);
  });

  it("carries the lock with sending on", async () => {
    await chrome.storage.local.set({
      settings: { sendSignal: true, lockSignal: true, observePassively: true, showBadge: true, checkWellKnown: true, firstRunComplete: true },
    });
    openThreeTabs();
    await fake.fireInstalled({ reason: "update", previousVersion: "1.0.3" });
    await settle();
    expect(policyMessages(1).map((m) => (m.message as { policy: unknown }).policy)).toEqual([
      { send: true, lock: true, injected: false },
    ]);
    const main = fake.injections().find((i) => i.target.tabId === 2 && i.world === "MAIN");
    expect(main?.files).toEqual(["main-world.js", "main-world-lock.js", "main-world-insertion.js", "main-world-seal.js"]);
  });

  it("runs at browser start too", async () => {
    openThreeTabs();
    await fake.fireStartup();
    await settle();
    expect(policyMessages(1)).toHaveLength(1);
    expect(fake.injections().filter((i) => i.target.tabId === 2)).toHaveLength(2);
  });

  it("takes the top document's later 'none' over its first report, once sending off removed the property", async () => {
    // main-world.js reports this extension at document_start, the property defined as true,
    // and "none" once the deny script joins or the pass says sending is off. Keeping the
    // first report would say the signal is set on a page that reads nothing.
    await fake.sendFromTab(8, { type: "signal-state", source: "this-extension", readTracking: "active", value: true, topFrame: true });
    await fake.sendFromTab(8, { type: "signal-state", source: "none", readTracking: "unavailable", value: "absent", topFrame: true });
    await new Promise((r) => setTimeout(r, 20));
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 8 })) as {
      signal: { source: string; propertyValue: unknown; readTracking: string };
    };
    expect(obs.signal.source).toBe("none");
    expect(obs.signal.propertyValue).toBe("absent");
    expect(obs.signal.readTracking).toBe("unavailable");

    // A frame's "none" before the top document has reported still does not downgrade.
    await fake.sendFromTab(10, { type: "signal-state", source: "this-extension", readTracking: "active", value: true, topFrame: false });
    await fake.sendFromTab(10, { type: "signal-state", source: "none", readTracking: "active", value: "absent", topFrame: false });
    await new Promise((r) => setTimeout(r, 20));
    const frames = (await fake.sendFromPopup({ type: "get-observations", tabId: 10 })) as { signal: { source: string } };
    expect(frames.signal.source).toBe("this-extension");
  });

  it("records a property the pass set after the load, from the top document's word only", async () => {
    const report = { type: "signal-state", source: "this-extension", readTracking: "active", value: true };
    // A frame's report says nothing about the page.
    await fake.sendFromTab(9, { ...report, topFrame: false, setLate: true });
    await new Promise((r) => setTimeout(r, 20));
    let obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 9 })) as { context: { propertySetLate?: boolean } };
    expect(obs.context.propertySetLate).toBeUndefined();

    await fake.sendFromTab(9, { ...report, topFrame: true, setLate: true });
    await new Promise((r) => setTimeout(r, 20));
    obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 9 })) as { context: { propertySetLate?: boolean } };
    expect(obs.context.propertySetLate).toBe(true);

    // Kept for the life of the page: a later report without the mark does not clear it.
    await fake.sendFromTab(9, { ...report, topFrame: true });
    await new Promise((r) => setTimeout(r, 20));
    obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 9 })) as { context: { propertySetLate?: boolean } };
    expect(obs.context.propertySetLate).toBe(true);
  });
});

describe("the published-file check reaches tabs that never committed under this worker", () => {
  beforeEach(async () => {
    await loadWorker();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts the check when the popup asks for observations and the row is unresolved", async () => {
    // A tab open before the worker started never fires onCommitted, so the check that runs
    // at commit never runs and the row would stay on "checking". The popup asking is the
    // moment that matters.
    const seeded = { ...emptyTabState(31), topSite: "example.com", finalUrl: "https://example.com/" };
    await chrome.storage.session.set({
      "tab:31": seeded,
    });
    const fetchSpy = vi.fn(async (_input: string | URL | Request) =>
      new Response(JSON.stringify({ gpc: true, lastUpdate: "2026-01-01" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    await fake.sendFromPopup({ type: "get-observations", tabId: 31 });
    await new Promise((r) => setTimeout(r, 200));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("https://example.com/.well-known/gpc.json");
    const state = fake.sessionStore()["tab:31"] as
      | { wellKnown: { present: boolean; gpc: boolean | null } | null }
      | undefined;
    expect(state?.wellKnown?.present).toBe(true);
    expect(state?.wellKnown?.gpc).toBe(true);
  });

  it("does not put one site's file on the page the tab moved on to", async () => {
    // Written to whatever the tab holds when it arrives, a slow read of a.example's file
    // (gpc: true), landing after b.example's own check, would give b.example a declared-honor
    // finding resting on another site's declaration.
    let answerA: (r: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) =>
        String(input).startsWith("https://a.example/")
          ? new Promise<Response>((resolve) => (answerA = resolve))
          : Promise.resolve(new Response("", { status: 404 })),
      ),
    );

    await fake.fireBeforeNavigate({ tabId: 33, frameId: 0, url: "https://a.example/" });
    await fake.fireCommitted({ tabId: 33, frameId: 0, url: "https://a.example/" });
    await new Promise((r) => setTimeout(r, 20));
    await fake.fireBeforeNavigate({ tabId: 33, frameId: 0, url: "https://b.example/" });
    await fake.fireCommitted({ tabId: 33, frameId: 0, url: "https://b.example/" });
    await new Promise((r) => setTimeout(r, 50));
    answerA(new Response(JSON.stringify({ gpc: true }), { status: 200, headers: { "content-type": "application/json" } }));
    await new Promise((r) => setTimeout(r, 200));

    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 33 })) as {
      wellKnown: { url: string; present: boolean } | null;
    } | null;
    expect(obs?.wellKnown?.url).toBe("https://b.example/.well-known/gpc.json");
    expect(obs?.wellKnown?.present).toBe(false);
  });

  it("caches a read that failed for minutes, so a failing site is not fetched on every page", async () => {
    // Not cached at all, a failed read would request the file of a site answering 503 on
    // every navigation, the pattern the cache exists to prevent.
    const fetchSpy = vi.fn(async () => new Response("", { status: 503 }));
    vi.stubGlobal("fetch", fetchSpy);
    const visit = async (): Promise<void> => {
      await fake.fireBeforeNavigate({ tabId: 34, frameId: 0, url: "https://down.example/" });
      await fake.fireCommitted({ tabId: 34, frameId: 0, url: "https://down.example/" });
      await new Promise((r) => setTimeout(r, 200));
    };

    await visit();
    const cached = fake.sessionStore()["wk:https://down.example"] as { reason: string; observedAtMs: number };
    expect(cached.reason).toBe("status 503");
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 34 })) as {
      wellKnown: { reason: string | null } | null;
    } | null;
    expect(obs?.wellKnown?.reason).toBe("status 503");

    await visit();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Past the backoff, and still far short of a day, it is read again.
    await chrome.storage.session.set({
      "wk:https://down.example": { ...cached, observedAtMs: Date.now() - 11 * 60 * 1000 },
    });
    await visit();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("retries a read that got no answer once the page loads, and caches the answer", async () => {
    // A read made while a heavy page loads can time out. Without the retry, the row says
    // "not found" for a site publishing `gpc: true`, and the failure is cached for every page
    // of the site.
    let answering = false;
    const fetchSpy = vi.fn(async () => {
      if (!answering) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ gpc: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchSpy);
    const url = "https://slow.example/";

    await fake.fireBeforeNavigate({ tabId: 38, frameId: 0, url });
    await fake.fireCommitted({ tabId: 38, frameId: 0, url });
    await new Promise((r) => setTimeout(r, 200));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((fake.sessionStore()["wk:https://slow.example"] as { reason: string }).reason).toMatch(/^request failed/);

    answering = true;
    await fake.fireCompleted({ tabId: 38, frameId: 0, url });
    await new Promise((r) => setTimeout(r, 200));

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((fake.sessionStore()["wk:https://slow.example"] as { present: boolean }).present).toBe(true);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 38 })) as {
      wellKnown: { present: boolean; gpc: boolean | null; fresh: boolean } | null;
    } | null;
    expect(obs?.wellKnown).toMatchObject({ present: true, gpc: true, fresh: true });

    // Once per reading: a second completion asks nothing more.
    await fake.fireCompleted({ tabId: 38, frameId: 0, url });
    await new Promise((r) => setTimeout(r, 100));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not retry a failure served from the cache, so a silent site is not read on every page", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const visit = async (url: string): Promise<void> => {
      await fake.fireBeforeNavigate({ tabId: 39, frameId: 0, url });
      await fake.fireCommitted({ tabId: 39, frameId: 0, url });
      await new Promise((r) => setTimeout(r, 100));
      await fake.fireCompleted({ tabId: 39, frameId: 0, url });
      await new Promise((r) => setTimeout(r, 100));
    };

    // The first page: its read, and one retry after the load.
    await visit("https://silent.example/");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    // Later pages of the site within the backoff: the cached failure, and no request at all.
    await visit("https://silent.example/a");
    await visit("https://silent.example/b");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 39 })) as {
      wellKnown: { present: boolean; reason: string | null } | null;
    } | null;
    expect(obs?.wellKnown?.present).toBe(false);
    expect(obs?.wellKnown?.reason).toMatch(/^request failed/);
  });

  it("reads the whole store for the cache's cap at most once a minute", async () => {
    // Counting the cache's entries reads the whole session store, every open tab's state
    // included, so it must not happen on every cached reading.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    const reads = fake.sessionFullReadCount();

    for (const [tabId, host] of [[35, "one.example"], [36, "two.example"], [37, "three.example"]] as const) {
      await fake.fireBeforeNavigate({ tabId, frameId: 0, url: `https://${host}/` });
      await fake.fireCommitted({ tabId, frameId: 0, url: `https://${host}/` });
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(fake.sessionStore()["wk:https://three.example"]).toBeDefined();
    expect(fake.sessionFullReadCount() - reads).toBeLessThanOrEqual(1);
  });

  it("sends one request for an origin however many checks start for it at once", async () => {
    // A tab open before the worker started, navigated: its first requests each find topSite
    // still empty (the reset is queued, not applied), and each asks the tab and starts a
    // check, as does the commit. Unshared, every one of them would fetch the file.
    let answer: (r: Response) => void = () => undefined;
    const fetchSpy = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    vi.stubGlobal("fetch", fetchSpy);
    fake.setTabUrl(38, "https://slow.example/");

    await fake.fireBeforeNavigate({ tabId: 38, frameId: 0, url: "https://slow.example/" });
    await Promise.all(
      ["r1", "r2", "r3", "r4"].map((requestId) =>
        fake.fireSendHeaders({ tabId: 38, requestId, url: `https://slow.example/${requestId}`, type: "script", requestHeaders: [] }),
      ),
    );
    await fake.fireCommitted({ tabId: 38, frameId: 0, url: "https://slow.example/" });
    await new Promise((r) => setTimeout(r, 200));

    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Every check that shared the request gets its answer, and the answer is cached.
    answer(new Response(JSON.stringify({ gpc: true }), { status: 200, headers: { "content-type": "application/json" } }));
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.sessionStore()["wk:https://slow.example"]).toBeDefined();
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 38 })) as {
      wellKnown: { present: boolean; gpc: boolean | null } | null;
    } | null;
    expect(obs?.wellKnown?.gpc).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("retries at once for a tab whose load this worker never saw, when the tab says it has loaded", async () => {
    // A tab open before the worker started: its first request starts the check, no
    // onCompleted ever comes for a page that had loaded already, and the popup skips a row
    // that holds a reading. Without this, the retry a no-answer read is owed is never paid.
    let answering = false;
    const fetchSpy = vi.fn(async () => {
      if (!answering) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ gpc: true }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchSpy);
    fake.setTabUrl(50, "https://open.example/");

    await fake.fireSendHeaders({ tabId: 50, requestId: "r1", url: "https://open.example/r1", type: "script", requestHeaders: [] });
    await new Promise((r) => setTimeout(r, 200));
    // The retry ran as soon as the first read got no answer: the tab reported its load
    // complete. It got no answer either, and the first failure stays in the row.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 50 })) as { wellKnown: { reason?: string } | null } | null;
    expect(obs?.wellKnown?.reason).toMatch(/^request failed/);

    // Once: the retry's own failure earns nothing further, from a popup refresh either.
    answering = true;
    await fake.sendFromPopup({ type: "get-observations", tabId: 50 });
    await new Promise((r) => setTimeout(r, 200));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("shares one retry between tabs that shared the failed read", async () => {
    let answering = false;
    const fetchSpy = vi.fn(
      () =>
        new Promise<Response>((resolve, reject) =>
          setTimeout(() => (answering ? resolve(new Response(JSON.stringify({ gpc: true }), { status: 200, headers: { "content-type": "application/json" } })) : reject(new TypeError("Failed to fetch"))), 50),
        ),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const url = "https://shared.example/";

    await fake.fireBeforeNavigate({ tabId: 51, frameId: 0, url });
    await fake.fireBeforeNavigate({ tabId: 52, frameId: 0, url });
    await fake.fireCommitted({ tabId: 51, frameId: 0, url });
    await fake.fireCommitted({ tabId: 52, frameId: 0, url });
    await new Promise((r) => setTimeout(r, 300));
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    answering = true;
    await fake.fireCompleted({ tabId: 51, frameId: 0, url });
    await fake.fireCompleted({ tabId: 52, frameId: 0, url });
    await new Promise((r) => setTimeout(r, 400));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const tabId of [51, 52]) {
      const obs = (await fake.sendFromPopup({ type: "get-observations", tabId })) as { wellKnown: { gpc: boolean | null } | null } | null;
      expect(obs?.wellKnown?.gpc, String(tabId)).toBe(true);
    }
  });

  it("does not let a slow read for the page before take the next page's retry", async () => {
    // The tab leaves a.example while its read is still waiting; b.example's own read is
    // refused at once. The old read lands last and must not replace what b.example is owed.
    let failOld: () => void = () => undefined;
    let answering = false;
    const fetchSpy = vi.fn((input: string | URL | Request) => {
      if (String(input).startsWith("https://a.example/")) return new Promise<Response>((_, reject) => (failOld = () => reject(new TypeError("timed out"))));
      if (!answering) return Promise.reject(new TypeError("Failed to fetch"));
      return Promise.resolve(new Response(JSON.stringify({ gpc: true }), { status: 200, headers: { "content-type": "application/json" } }));
    });
    vi.stubGlobal("fetch", fetchSpy);

    await fake.fireBeforeNavigate({ tabId: 53, frameId: 0, url: "https://a.example/" });
    await fake.fireCommitted({ tabId: 53, frameId: 0, url: "https://a.example/" });
    await new Promise((r) => setTimeout(r, 100));
    await fake.fireBeforeNavigate({ tabId: 53, frameId: 0, url: "https://b.example/" });
    await fake.fireCommitted({ tabId: 53, frameId: 0, url: "https://b.example/" });
    await new Promise((r) => setTimeout(r, 200));
    failOld();
    await new Promise((r) => setTimeout(r, 200));

    answering = true;
    await fake.fireCompleted({ tabId: 53, frameId: 0, url: "https://b.example/" });
    await new Promise((r) => setTimeout(r, 200));
    expect(fetchSpy.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://a.example/.well-known/gpc.json",
      "https://b.example/.well-known/gpc.json",
      "https://b.example/.well-known/gpc.json",
    ]);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 53 })) as { wellKnown: { gpc: boolean | null } | null } | null;
    expect(obs?.wellKnown?.gpc).toBe(true);
  });

  it("replaces a row that got no answer with the answer another tab cached since, without a request", async () => {
    // Tab 33 read the cached failure (no retry is owed for a reading served from the cache)
    // while another tab's retry then cached the file. The popup opening on tab 33 is the
    // moment that matters: it must show the file, not "could not be checked" for the rest of
    // the page.
    const now = Date.now();
    const failed = { url: "https://example.com/.well-known/gpc.json", present: false, gpc: null, lastUpdate: null, observedAtMs: now, fresh: true, reason: "request failed: TypeError" };
    const answered = { ...failed, present: true, gpc: true, lastUpdate: "2026-01-01", reason: null };
    await chrome.storage.session.set({
      "tab:33": { ...emptyTabState(33), topSite: "example.com", finalUrl: "https://example.com/", wellKnown: failed },
      "wk:https://example.com": answered,
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await fake.sendFromPopup({ type: "get-observations", tabId: 33 });
    await new Promise((r) => setTimeout(r, 100));
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 33 })) as { wellKnown: { gpc: boolean | null } | null } | null;

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(obs?.wellKnown?.gpc).toBe(true);
  });

  it("does not start a second check for a tab whose row is already resolved", async () => {
    const resolved = {
      ...emptyTabState(32),
      topSite: "example.com",
      finalUrl: "https://example.com/",
      wellKnown: { url: "u", present: false, gpc: null, lastUpdate: null, observedAtMs: 1, fresh: true, reason: null },
    };
    await chrome.storage.session.set({
      "tab:32": resolved,
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await fake.sendFromPopup({ type: "get-observations", tabId: 32 });
    await new Promise((r) => setTimeout(r, 100));

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the tab is asked for its site once", () => {
  beforeEach(async () => {
    await loadWorker();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const request = (tabId: number, requestId: string, url: string) =>
    fake.fireSendHeaders({ tabId, requestId, url, type: "script", requestHeaders: [] });

  it("looks a tab up once however many of its requests arrive together", async () => {
    // A tab open before the worker started has no site in state, and the lookup's write is
    // queued: every request until it applies finds the site empty and would ask the tab again.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    fake.setTabUrl(40, "https://open.example/");

    await Promise.all(["r1", "r2", "r3", "r4"].map((id) => request(40, id, `https://open.example/${id}`)));
    await request(40, "r5", "https://open.example/r5");

    expect(fake.tabGetCount()).toBe(1);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 40 })) as {
      context: { topSite: string };
    } | null;
    expect(obs?.context.topSite).toBe("open.example");
    expect(fake.tabGetCount()).toBe(1);
  });

  it("does not look up a tab whose navigation this worker saw", async () => {
    // The navigation's reset already carries the site, but is queued; asking the tab before
    // the commit reads the page being left, and would start a check of that page's file.
    const fetchSpy = vi.fn(async (_input: string | URL | Request) => new Response("", { status: 404 }));
    vi.stubGlobal("fetch", fetchSpy);
    fake.setTabUrl(41, "https://old.example/");

    await fake.fireBeforeNavigate({ tabId: 41, frameId: 0, url: "https://new.example/" });
    await Promise.all(["r1", "r2", "r3"].map((id) => request(41, id, `https://new.example/${id}`)));
    await fake.fireCommitted({ tabId: 41, frameId: 0, url: "https://new.example/" });
    await new Promise((r) => setTimeout(r, 200));

    expect(fake.tabGetCount()).toBe(0);
    expect(fetchSpy.mock.calls.map((c) => String(c[0]))).toEqual(["https://new.example/.well-known/gpc.json"]);
  });

  it("asks the tab again after a navigation to a non-http address that never committed", async () => {
    // The state is cleared for such a navigation. When it does not commit, the page stays on
    // screen and keeps sending: its site has to come from the tab again.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    fake.setTabUrl(42, "https://stays.example/");

    await fake.fireBeforeNavigate({ tabId: 42, frameId: 0, url: "chrome://settings/" });
    await request(42, "r1", "https://stays.example/r1");
    await new Promise((r) => setTimeout(r, 200));

    expect(fake.tabGetCount()).toBe(1);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 42 })) as { context: { topSite: string } } | null;
    expect(obs?.context.topSite).toBe("stays.example");
  });
});

describe("an update from v0.1.4 keeps the user's choices", () => {
  // v0.1.4 left two things behind that Chrome carries across the update: its options in
  // SYNC storage, and its Sec-GPC rule under dynamic rule id 290. See migrate.ts.
  const V014_RULE_ID = 290;
  const update = { reason: "update", previousVersion: "0.1.4" } as const;
  const settle = () => new Promise((r) => setTimeout(r, 10));

  beforeEach(async () => {
    await loadWorker();
  });

  it("does not turn sending back on for someone who turned it off", async () => {
    // Settings live in local `settings`, and v0.1.4 kept its own in sync `options`. With the
    // new key absent, the defaults written in its place would have sending ON.
    fake.seedSync({ options: { gpc_setting: false, badge_setting: true } });
    fake.seedDynamicRules([]); // v0.1.4 had removed its own rule when sending went off

    await fake.fireInstalled(update);
    await settle();

    const settings = fake.localStore()["settings"] as { sendSignal: boolean; showBadge: boolean };
    expect(settings.sendSignal).toBe(false);
    expect(settings.showBadge).toBe(true);
    expect(fake.dynamicRules()).toHaveLength(0);
    expect(settingsScripts()).toEqual(["main-world-deny.js", "main-world-insertion.js", "main-world-seal.js"]);
  });

  it("carries the badge choice over, and still shows the first-run disclosure", async () => {
    fake.seedSync({ options: { gpc_setting: true, badge_setting: false } });

    await fake.fireInstalled(update);
    await settle();

    const settings = fake.localStore()["settings"] as Record<string, boolean>;
    expect(settings["sendSignal"]).toBe(true);
    expect(settings["showBadge"]).toBe(false);
    // Passive observation is new in this version; nobody from v0.1.4 has been told about it.
    expect(settings["firstRunComplete"]).toBe(false);
    // The first-run screen shows these users the state of their signal.
    expect(settings["returningUser"]).toBe(true);
  });

  it("replaces v0.1.4's header rule with ours when sending stays on", async () => {
    fake.seedSync({ options: { gpc_setting: true, badge_setting: true } });
    fake.seedDynamicRules([{ id: V014_RULE_ID }]);

    await fake.fireInstalled(update);
    await settle();

    expect(fake.dynamicRules().map((r) => r.id)).toEqual([1]);
  });

  it("leaves no rule sending the header once sending is turned off after the update", async () => {
    // The off switch removes rule 1 and only rule 1, so v0.1.4's rule 290, left in place,
    // would keep sending Sec-GPC with the toggle off and nothing in the popup to say so.
    fake.seedSync({ options: { gpc_setting: true, badge_setting: true } });
    fake.seedDynamicRules([{ id: V014_RULE_ID }]);
    await fake.fireInstalled(update);
    await settle();

    const current = fake.localStore()["settings"] as Record<string, boolean>;
    await chrome.storage.local.set({ settings: { ...current, sendSignal: false } });
    await settle();

    expect(fake.dynamicRules()).toHaveLength(0);
  });

  it("never overwrites settings made in this version", async () => {
    // A later update (1.0.0 to 1.0.1) fires onInstalled again with the sync key still there.
    fake.seedSync({ options: { gpc_setting: true, badge_setting: true } });
    await chrome.storage.local.set({
      settings: { sendSignal: false, showBadge: false, firstRunComplete: true },
    });

    await fake.fireInstalled({ reason: "update", previousVersion: "1.0.0" });
    await settle();

    const settings = fake.localStore()["settings"] as Record<string, boolean>;
    expect(settings["sendSignal"]).toBe(false);
    expect(settings["showBadge"]).toBe(false);
    expect(settings["firstRunComplete"]).toBe(true);
  });

  it("leaves the sync key alone, for a device still on v0.1.4", async () => {
    fake.seedSync({ options: { gpc_setting: false, badge_setting: true } });

    await fake.fireInstalled(update);
    await settle();

    expect(fake.syncStore()["options"]).toEqual({ gpc_setting: false, badge_setting: true });
  });

  it("writes plain defaults on a fresh install, with nothing to carry over", async () => {
    await fake.fireInstalled({ reason: "install" });
    await settle();

    const settings = fake.localStore()["settings"] as Record<string, boolean>;
    expect(settings["sendSignal"]).toBe(true);
    expect(settings["showBadge"]).toBe(true);
    expect(fake.dynamicRules().map((r) => r.id)).toEqual([1]);
  });

  it("treats a malformed options value as absent rather than as a choice", async () => {
    fake.seedSync({ options: "yes" });

    await fake.fireInstalled(update);
    await settle();

    const settings = fake.localStore()["settings"] as Record<string, boolean>;
    expect(settings["sendSignal"]).toBe(true);
  });
});

describe("a tab that was open before this version says so", () => {
  // Session storage is cleared by an update and the new content scripts are not injected
  // into a document that already exists, so such a tab has no state until something asks.
  beforeEach(async () => {
    await loadWorker();
  });

  type Ctx = { context: { loadObserved?: boolean; topSite: string } };

  it("reports the load as not observed when the worker never saw the navigation", async () => {
    (chrome.tabs as unknown as { get: () => Promise<{ url: string }> }).get = async () => ({
      url: "https://www.example.com/article",
    });

    const got = (await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as Ctx;

    expect(got.context.loadObserved).toBe(false);
    // In the SAME answer, with no request from the tab to prompt it. An empty site here
    // renders as "not a web page", which is a different and wrong claim.
    expect(got.context.topSite).toBe("www.example.com");
  });

  it("leaves the site empty for a page that really is not a web page", async () => {
    (chrome.tabs as unknown as { get: () => Promise<{ url: string }> }).get = async () => ({
      url: "chrome://extensions/",
    });

    const got = (await fake.sendFromPopup({ type: "get-observations", tabId: 8 })) as Ctx;

    expect(got.context.topSite).toBe("");
  });

  it("keeps saying so after late reports arrive from that tab", async () => {
    // A page left open keeps talking: requests reach webRequest and an orphaned or late
    // script can still report. None of that is a load we watched.
    await fake.sendFromTab(7, { type: "signal-reads", count: 3 });

    const got = (await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as Ctx;

    expect(got.context.loadObserved).toBe(false);
  });

  it("gives one scan id per capture, and a new one on navigation", async () => {
    type Scan = { context: { scanId?: string } };
    const ask = async (): Promise<string | undefined> =>
      ((await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as Scan).context.scanId;

    await fake.fireBeforeNavigate({ tabId: 7, frameId: 0, url: "https://www.example.com/a" });
    const first = await ask();
    // Two exports of one capture have to name the same scan.
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(await ask()).toBe(first);

    await fake.fireBeforeNavigate({ tabId: 7, frameId: 0, url: "https://www.example.com/b" });
    expect(await ask()).not.toBe(first);
  });

  it("reports the load as observed once the tab navigates under this worker", async () => {
    await fake.fireBeforeNavigate({ tabId: 7, frameId: 0, url: "https://www.example.com/article" });

    const got = (await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as Ctx;

    expect(got.context.loadObserved).toBe(true);
    expect(got.context.topSite).toBe("www.example.com");
  });
});

describe("session storage stays within budget, and says so when it cannot", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  const uspCall = (timeMs: number) => ({
    type: "consent-call",
    call: {
      api: "__uspapi",
      command: "getUSPData",
      callerScriptUrl: "https://www.news-i.example/static/desktop.js",
      viaTagManager: false,
      timeMs,
    },
  });
  const settle = () => new Promise((r) => setTimeout(r, 200));
  type Stored = { consentApiCalls: { count?: number }[]; incomplete: boolean } | undefined;

  it("stores a polling page's consent calls as one merged record", async () => {
    // news-i.example polled __uspapi 20,096 times and filled session storage for every tab.
    for (let i = 0; i < 500; i++) await fake.sendFromTab(7, uspCall(1000 + i));
    await settle();
    const state = fake.sessionStore()["tab:7"] as Stored;
    expect(state?.consentApiCalls).toHaveLength(1);
    expect(state?.consentApiCalls[0]?.count).toBe(500);
  });

  it("marks the capture incomplete when a write does not land", async () => {
    // Retrying the same write with `incomplete` set, into the store that just refused it,
    // would leave the popup rendering frozen numbers as current.
    fake.setOpenTabs([7]);
    await fake.sendFromTab(7, uspCall(1000));
    await settle();
    fake.setSessionQuota(1);
    await fake.sendFromTab(7, { type: "signal-read", count: 5 });
    await settle();

    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as {
      context: { incomplete: boolean; incompleteReasons: string[] };
    } | null;
    expect(obs?.context.incomplete).toBe(true);
    expect(obs?.context.incompleteReasons).toEqual(["write-failed"]);
  });

  it("names a full consent-call list as the reason", async () => {
    for (let i = 0; i <= 200; i++) {
      await fake.sendFromTab(7, { ...uspCall(1000), call: { ...uspCall(1000).call, callerScriptUrl: `https://cdn${i}.example/s.js` } });
    }
    await settle();
    const state = fake.sessionStore()["tab:7"] as { incompleteReasons: string[] } | undefined;
    expect(state?.incompleteReasons).toEqual(["consent-calls-capped"]);
  });

  it("carries the flag into the store once a later write lands", async () => {
    fake.setOpenTabs([7]);
    await fake.sendFromTab(7, uspCall(1000));
    await settle();
    fake.setSessionQuota(1);
    await fake.sendFromTab(7, { type: "signal-read", count: 5 });
    await settle();
    fake.setSessionQuota(null);
    await fake.sendFromTab(7, { type: "signal-read", count: 1 });
    await settle();
    expect((fake.sessionStore()["tab:7"] as Stored)?.incomplete).toBe(true);
  });

  it("clears the published-file cache when a closed tab left only its marker", async () => {
    // A closed tab's marker is a few bytes. Counted as space freed, its removal would skip
    // the cache, which is what makes room, and the write would fail again.
    fake.setOpenTabs([7]);
    fake.seedSession({ "dirty:99": "a-worker-that-died", "wk:https://gone.example": { bulk: "x".repeat(20_000) } });
    fake.setSessionQuota(12_000);
    await fake.sendFromTab(7, uspCall(1000));
    await settle();

    const store = fake.sessionStore();
    expect(store["dirty:99"]).toBeUndefined();
    expect(store["wk:https://gone.example"]).toBeUndefined();
    expect((store["tab:7"] as Stored)?.incomplete).toBe(false);
  });

  it("drops another open tab's kept cookie records before the cache, and keeps its state (1.27.0)", async () => {
    fake.setOpenTabs([7, 99]);
    const PX = "https://securepubads.g.doubleclick.net/px";
    await fake.fireBeforeNavigate({ tabId: 99, frameId: 0, url: "https://open.example/" });
    await fake.fireSendHeaders({ tabId: 99, requestId: "o1", url: PX, type: "image", requestHeaders: [] });
    await fake.fireHeadersReceived({ tabId: 99, requestId: "o1", url: PX, statusCode: 200, responseHeaders: [{ name: "Set-Cookie", value: "IDE=1; Domain=.doubleclick.net; Path=/" }] });
    await fake.sendFromTab(7, uspCall(1000));
    fake.seedSession({ "wk:https://kept.example": { small: true } });
    await jarAnswered(99);
    const before = fake.sessionStore();
    expect(typeof before["cookies:99:0"]).toBe("string");
    fake.setSessionQuota(fake.sessionBytes() - Math.floor((before["cookies:99:0"] as string).length / 2));
    await fake.sendFromTab(7, { type: "signal-read", count: 5 });
    await settle();

    const store = fake.sessionStore();
    expect(store["cookies:99:0"]).toBeUndefined();
    expect(store["tab:99"]).toBeDefined();
    expect(store["wk:https://kept.example"]).toBeDefined();
    expect((store["tab:7"] as Stored)?.incomplete).toBe(false);
    // The other tab lists none, says some were not kept, and does not write them back.
    fake.setSessionQuota(null);
    const other = (await fake.sendFromPopup({ type: "get-observations", tabId: 99 })) as { keptCookieResponses: unknown[]; keptCookieResponsesIncomplete?: true } | null;
    expect(other?.keptCookieResponses).toEqual([]);
    expect(other?.keptCookieResponsesIncomplete).toBe(true);
  }, 10_000);

  const keptOn99 = async () => {
    const PX = "https://securepubads.g.doubleclick.net/px";
    await fake.fireBeforeNavigate({ tabId: 99, frameId: 0, url: "https://open.example/" });
    await fake.fireSendHeaders({ tabId: 99, requestId: "o1", url: PX, type: "image", requestHeaders: [] });
    await fake.fireHeadersReceived({ tabId: 99, requestId: "o1", url: PX, statusCode: 200, responseHeaders: [{ name: "Set-Cookie", value: "IDE=1; Domain=.doubleclick.net; Path=/" }] });
  };

  it("frees a step at a time until the write lands, past a step that freed too little (1.27.0)", async () => {
    // A closed tab's few bytes go first. Stopping after one retry would lose the write while
    // another tab's kept records still hold the room it needs.
    fake.setOpenTabs([7, 99]);
    await keptOn99();
    await fake.sendFromTab(7, uspCall(1000));
    fake.seedSession({ "tab:55": { small: true } });
    await jarAnswered(99);
    const before = fake.sessionStore();
    fake.setSessionQuota(JSON.stringify(before).length - Math.floor((before["cookies:99:0"] as string).length / 2));
    const reads = fake.sessionFullReadCount();
    await fake.sendFromTab(7, { type: "signal-read", count: 5 });
    await settle();
    // Two steps, one read of the store: each read carries every value in it.
    expect(fake.sessionFullReadCount() - reads).toBe(1);

    const store = fake.sessionStore();
    expect(store["tab:55"]).toBeUndefined();
    expect(store["cookies:99:0"]).toBeUndefined();
    expect((store["tab:7"] as { signalReads: number }).signalReads).toBe(5);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as { context: { incompleteReasons?: string[] } };
    expect(obs.context.incompleteReasons ?? []).not.toContain("write-failed");
  }, 10_000);

  it("frees nothing for a write that failed for a reason other than room", async () => {
    // Running every step for any failure would let a store that is briefly unavailable take
    // every open tab's kept records with it, and each tab would stop keeping.
    fake.setOpenTabs([7, 99]);
    await keptOn99();
    await fake.sendFromTab(7, uspCall(1000));
    fake.seedSession({ "wk:https://kept.example": { small: true } });
    await jarAnswered(99);
    fake.failSessionWrites("Extension context invalidated.");
    await fake.sendFromTab(7, { type: "signal-read", count: 5 });
    await settle();
    fake.failSessionWrites(null);

    const store = fake.sessionStore();
    expect(typeof store["cookies:99:0"]).toBe("string");
    expect(store["wk:https://kept.example"]).toBeDefined();
    expect((JSON.parse(store["cookies:99:0"] as string) as { id: string }[]).map((k) => k.id)).toEqual(["o1"]);
    const other = (await fake.sendFromPopup({ type: "get-observations", tabId: 99 })) as { keptCookieResponsesIncomplete?: true };
    expect(other.keptCookieResponsesIncomplete).toBeUndefined();
    // The write itself is still reported as failed.
    const own = (await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as { context: { incompleteReasons?: string[] } };
    expect(own.context.incompleteReasons ?? []).toContain("write-failed");
  }, 10_000);

  it("leaves open tabs' kept records alone near the quota while writes still land (1.27.0)", async () => {
    // Above 80% because of the tab states alone, a check that dropped one more kind each time
    // would go down to the records of the tab it was checking for.
    fake.setOpenTabs([98, 99]);
    fake.seedSession({ "tab:98": { topSite: "big.example", bulk: "x".repeat(8_500_000) } });
    await keptOn99();
    await jarAnswered(99);

    expect((JSON.parse(fake.sessionStore()["cookies:99:0"] as string) as { id: string }[]).map((k) => k.id)).toEqual(["o1"]);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 99 })) as { keptCookieResponsesIncomplete?: true };
    expect(obs.keptCookieResponsesIncomplete).toBeUndefined();
  }, 10_000);

  it("frees a closed tab's state when the store is full, and keeps the open tab's", async () => {
    fake.setOpenTabs([7]);
    const bulk = "x".repeat(20_000);
    fake.seedSession({ "tab:99": { topSite: "gone.example", bulk } });
    fake.setSessionQuota(12_000);
    await fake.sendFromTab(7, uspCall(1000));
    await settle();

    const store = fake.sessionStore();
    expect(store["tab:99"]).toBeUndefined();
    expect((store["tab:7"] as Stored)?.incomplete).toBe(false);
  });

  it("does not write state back for a tab that has closed", async () => {
    // An unload beacon arrives after tabs.onRemoved; its write would recreate the tab's
    // state, about 2 KB per closed tab (measured 2026-09-22).
    await fake.sendFromTab(8, uspCall(1000));
    await settle();
    await fake.fireTabRemoved(8);
    await fake.sendFromTab(8, { type: "signal-read", count: 1 });
    await settle();
    expect(fake.sessionStore()["tab:8"]).toBeUndefined();
  });

  it("does not let a write already in flight put a closed tab's state back", async () => {
    // Seen live 2026-09-22 with only the guard above: 6 of 10 closed tabs kept their full
    // state (70 to 127 KB each), because a flush that had already read the state finished
    // its write after the key was removed.
    fake.setSessionWriteDelay(100);
    await fake.sendFromTab(8, uspCall(1000));
    await new Promise((r) => setTimeout(r, 150)); // flush started, its write still pending
    await fake.fireTabRemoved(8);
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.sessionStore()["tab:8"]).toBeUndefined();
  });
});

describe("the popup is answered while storage is slow", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  type Obs = { signal: { readCount: number | null } } | undefined;

  it("answers get-observations without waiting for a write in flight", async () => {
    // Ten news sites loading at once (2026-09-23): every get-observations took over 9
    // seconds, because the popup waited for each tab's writes and the writes waited on one
    // another. The fake gives up on an answer after 50 ms, as a popup left waiting would.
    fake.setSessionWriteDelay(2_000);
    await fake.sendFromTab(7, { type: "signal-read", count: 3 });
    await sleep(150); // the first write has started and will not land for two seconds
    await fake.sendFromTab(7, { type: "signal-read", count: 4 });

    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as Obs;
    expect(obs?.signal.readCount).toBe(7);
  });

  it("writes a busy tab's changes together instead of queueing one write per flush", async () => {
    // Chained every 120 ms whether or not the last one has finished, flushes pile up: on
    // news-i.co.uk 1,485 were waiting after 30 seconds. Changes made during a write go
    // out in the next one, so the store is current soon after the page goes quiet.
    fake.setSessionWriteDelay(400);
    for (let i = 0; i < 12; i++) {
      await fake.sendFromTab(7, { type: "signal-read", count: 1 });
      await sleep(100);
    }
    await sleep(1_000);

    expect((fake.sessionStore()["tab:7"] as { signalReads: number } | undefined)?.signalReads).toBe(12);
    expect(fake.sessionSetCount()).toBeLessThanOrEqual(5);
  });
});

describe("the page being left is not counted on the next one", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  // news-j.example to news-k.example, logged 2026-09-23: Parse.ly's writes from the old page arrived
  // after the new commit, from the old top document, with documentLifecycle
  // "pending_deletion" and a new frameId; they were counted as news-k.example's cookies.
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const parsely = (name: string, domain: string) => ({
    type: "js-cookie",
    cookie: {
      name, value: "v", domain, path: "/", expiresMs: "session", sameSite: "unspecified", secure: false,
      partitioned: false, viaTagManager: false, via: "documentCookie", timeMs: Date.now(),
      writerScriptUrl: "https://cdn.parsely.com/keys/x/p.js", frameHost: domain.replace(/^\./, "www."),
    },
  });
  // Signed or not: no signal-state is sent here, so these land in the unsigned keys.
  const keysOf = (tab: number): string[] => {
    const t = (fake.sessionStore()[`tab:${tab}`] as { tallies: { adCookieKeys: string[]; adCookieKeysUnsigned?: string[] } } | undefined)?.tallies;
    return [...(t?.adCookieKeys ?? []), ...(t?.adCookieKeysUnsigned ?? [])];
  };

  async function leaveNewsJ(tab: number): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: tab, frameId: 0, url: "https://www.news-j.example/" });
    await fake.fireCommitted({ tabId: tab, frameId: 0, url: "https://www.news-j.example/", documentId: "NEWS_J" });
    await fake.fireCommitted({ tabId: tab, frameId: 7, url: "https://ads.example/f", documentId: "NEWS_J-FRAME", parentDocumentId: "NEWS_J" });
    await fake.sendFromTab(tab, parsely("_parsely_visitor", ".news-j.example"), { frameId: 0, documentId: "NEWS_J", documentLifecycle: "active" });
    await settle();
    expect(keysOf(tab)).toEqual(["_parsely_visitor\u0000.news-j.example"]);
    await fake.fireBeforeNavigate({ tabId: tab, frameId: 0, url: "https://www.news-k.example/" });
  }

  it("drops what the old page writes before the new one commits", async () => {
    await leaveNewsJ(50);
    await fake.sendFromTab(50, parsely("_parsely_session", ".news-j.example"), { frameId: 0, documentId: "NEWS_J", documentLifecycle: "active" });
    await fake.sendFromTab(50, parsely("_parsely_session", ".news-j.example"), { frameId: 7, documentId: "NEWS_J-FRAME", documentLifecycle: "active" });
    await settle();
    expect(keysOf(50)).toEqual([]);
  });

  it("drops what it writes while it unloads, after the commit", async () => {
    await leaveNewsJ(51);
    await fake.fireCommitted({ tabId: 51, frameId: 0, url: "https://www.news-k.example/", documentId: "news-k" });
    await fake.sendFromTab(51, parsely("_parsely_session", ".news-j.example"), { frameId: 39, documentId: "NEWS_J", documentLifecycle: "pending_deletion" });
    await settle();
    expect(keysOf(51)).toEqual([]);
  });

  it("keeps what the new page reports before its commit reaches the worker", async () => {
    await leaveNewsJ(52);
    await fake.sendFromTab(52, parsely("_parsely_session", ".news-k.example"), { frameId: 0, documentId: "news-k", documentLifecycle: "active" });
    await fake.fireCommitted({ tabId: 52, frameId: 0, url: "https://www.news-k.example/", documentId: "news-k" });
    await fake.sendFromTab(52, parsely("_parsely_visitor", ".news-k.example"), { frameId: 0, documentId: "news-k", documentLifecycle: "active" });
    await settle();
    expect(keysOf(52).sort()).toEqual(["_parsely_session\u0000.news-k.example", "_parsely_visitor\u0000.news-k.example"]);
  });

  it("still drops the old page's writes when the navigation before was abandoned", async () => {
    // A is up; a navigation to B starts and never commits; a navigation to C starts. A is
    // still the page being left, and its unload writes must not land on C. The reset for C
    // saw no committed page and would have retired nothing.
    await leaveNewsJ(54);
    await fake.fireBeforeNavigate({ tabId: 54, frameId: 0, url: "https://www.example.com/" });
    await fake.fireCommitted({ tabId: 54, frameId: 0, url: "https://www.example.com/", documentId: "C" });
    await fake.sendFromTab(54, parsely("_parsely_session", ".news-j.example"), { frameId: 39, documentId: "NEWS_J", documentLifecycle: "pending_deletion" });
    await fake.sendFromTab(54, parsely("_parsely_session", ".example.com"), { frameId: 0, documentId: "C", documentLifecycle: "active" });
    await settle();
    expect(keysOf(54)).toEqual(["_parsely_session\u0000.example.com"]);
  });

  it("keeps a message with no document fields, as from a tab open before install", async () => {
    await fake.fireBeforeNavigate({ tabId: 53, frameId: 0, url: "https://www.news-k.example/" });
    await fake.sendFromTab(53, parsely("_parsely_session", ".news-k.example"));
    await settle();
    expect(keysOf(53)).toEqual(["_parsely_session\u0000.news-k.example"]);
  });
});

describe("cookie writes that set nothing are not counted", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  const settle = () => new Promise((r) => setTimeout(r, 200));
  const jsCookie = (over: Record<string, unknown>) => ({
    type: "js-cookie",
    cookie: {
      value: "v", path: "/", expiresMs: "session", sameSite: "unspecified", secure: false,
      partitioned: false, viaTagManager: false, via: "documentCookie", timeMs: Date.now(),
      frameHost: "www.news-g.example", ...over,
    },
  });
  type Stored = {
    tallies: {
      adCookieKeys: string[];
      adCookieKeysUnsigned: string[];
      probeCookies?: Record<string, string[]>;
      refusedCookieWrites?: Record<string, string[]>;
    };
    rejectedCookieWrites: number;
    cookieLedger: { probes: string[] };
  } | undefined;
  const allKeys = (s: Stored) => [...(s?.tallies.adCookieKeys ?? []), ...(s?.tallies.adCookieKeysUnsigned ?? [])];
  type Listed = {
    network: { id: string; setCookies: { name: string; expiresMs: unknown }[] }[];
    tallies: { adCookieKeys: string[]; adCookieKeysUnsigned?: string[] };
  };
  const listed = async (tabId: number) => (await fake.sendFromPopup({ type: "get-observations", tabId })) as Listed;
  /** The counted keys as a reader is given them, which leaves out a key waiting for its jar check. */
  const shownKeys = async (tabId: number) => {
    const { tallies } = await listed(tabId);
    return [...tallies.adCookieKeys, ...(tallies.adCookieKeysUnsigned ?? [])];
  };

  it("does not count a write to a public-suffix domain, and counts the one that follows", async () => {
    // media.net on news-g.example, 2026-09-22: `domain=.com`, which Chrome refuses, then
    // `domain=.news-g.example`. Only the second sets a cookie.
    await fake.fireBeforeNavigate({ tabId: 30, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://warp.media.net/js/tags/clientag.js";
    await fake.sendFromTab(30, jsCookie({ name: "cto_bidid", domain: ".com", writerScriptUrl: writer }));
    await fake.sendFromTab(30, jsCookie({ name: "cto_bidid", domain: ".news-g.example", writerScriptUrl: writer }));
    await settle();

    const state = fake.sessionStore()["tab:30"] as Stored;
    expect(state?.rejectedCookieWrites).toBe(1);
    expect(allKeys(state).some((k) => k.endsWith("\u0000.com"))).toBe(false);
    // Kept against the writing script's vendor, for its panel (1.18.0).
    expect(Object.values(state?.tallies.refusedCookieWrites ?? {}).flat()).toEqual(["cto_bidid (.com)"]);
  });

  it("notes a write test the page reported, and counts nothing", async () => {
    // cto_tld_test and its kind: written and removed again in the same task. The page
    // reports the removal as a write test and leaves the write out (js-cookies.ts).
    await fake.fireBeforeNavigate({ tabId: 31, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://static.criteo.net/js/ld/publishertag.js";
    await fake.sendFromTab(31, jsCookie({ name: "cto_tld_test", domain: ".news-g.example", writerScriptUrl: writer, expiresMs: 0, writeTest: true, present: true }));
    await settle();
    const after = fake.sessionStore()["tab:31"] as Stored;
    expect(allKeys(after)).toEqual([]);
    expect(after?.cookieLedger.probes).toEqual(["cto_tld_test\u0000.news-g.example"]);
    expect(after?.tallies.probeCookies).toEqual({ Criteo: ["cto_tld_test"] });
    // The removal is on the list, as any script write is, and no write beside it.
    const network = (await listed(31)).network;
    expect(network.map((o) => o.setCookies.map((c) => c.expiresMs))).toEqual([[0]]);
  });

  it("counts a cookie removed in a later task, whatever the time between, and says it was removed", async () => {
    // KCCH and its kind: written, and removed three seconds later by a timer. It was in the
    // browser meanwhile. No span of time makes that a write test.
    fake.setJar([]);
    await fake.fireBeforeNavigate({ tabId: 37, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://static.criteo.net/js/ld/publishertag.js";
    const key = "cto_check\u0000.news-g.example";
    const at = Date.now();
    await fake.sendFromTab(37, jsCookie({ name: "cto_check", domain: ".news-g.example", writerScriptUrl: writer, timeMs: at }));
    await fake.sendFromTab(37, jsCookie({ name: "cto_check", domain: ".news-g.example", writerScriptUrl: writer, timeMs: at + 3_000, expiresMs: 0, present: true }));
    await settle();
    const after = fake.sessionStore()["tab:37"] as Stored & { tallies: { cookieDetails?: Record<string, { removedAfterMs?: number }> }; cookieLedger: { pending?: string[] } };
    expect(allKeys(after)).toEqual([key]);
    expect(after?.cookieLedger.probes).toEqual([]);
    expect(after?.tallies.probeCookies ?? {}).toEqual({});
    // Seen in the browser when it was removed, so it is shown without waiting for the jar.
    expect(after?.cookieLedger.pending ?? []).toEqual([]);
    expect((await shownKeys(37))).toEqual([key]);
    // Said to be removed once the jar is found not to hold it.
    expect(after?.tallies.cookieDetails?.[key]?.removedAfterMs).toBeUndefined();
    await jarAnswered(37);
    const checked = fake.sessionStore()["tab:37"] as typeof after;
    expect(checked?.tallies.cookieDetails?.[key]?.removedAfterMs).toBe(3_000);
    expect(allKeys(checked)).toEqual([key]);
  });

  /**
   * A key's removedAfterMs as stored, once the jar has answered for its writes. A removal that a
   * later set replaced waits on no list, so the key is also to be found in the jar: each test
   * here puts the cookie there before the first check.
   */
  const removedAfter = async (tabId: number, key: string) => {
    await jarAnswered(tabId, (ledger) => ledger.landed?.includes(key) === true);
    const s = fake.sessionStore()[`tab:${tabId}`] as { tallies: { cookieDetails?: Record<string, { removedAfterMs?: number }> } } | undefined;
    return s?.tallies.cookieDetails?.[key]?.removedAfterMs;
  };

  it("does not say removed when the browser refused the removal and the jar still holds the cookie", async () => {
    // A frame sets a SameSite=None cookie, then writes a removal with no SameSite, which
    // Chrome refuses from a cross-site frame. The cookie stays.
    fake.setJar([{ name: "cto_check", domain: ".news-g.example", value: "v" }]);
    await fake.fireBeforeNavigate({ tabId: 39, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://static.criteo.net/js/ld/publishertag.js";
    const key = "cto_check\u0000.news-g.example";
    const at = Date.now();
    await fake.sendFromTab(39, jsCookie({ name: "cto_check", domain: ".news-g.example", writerScriptUrl: writer, timeMs: at }));
    await fake.sendFromTab(39, jsCookie({ name: "cto_check", domain: ".news-g.example", writerScriptUrl: writer, timeMs: at + 50, expiresMs: 0, value: "", present: true }));
    expect(await removedAfter(39, key)).toBeUndefined();
    expect(allKeys(fake.sessionStore()["tab:39"] as Stored)).toEqual([key]);

    // The jar no longer holds it after a later removal: that one is said.
    fake.setJar([]);
    await fake.sendFromTab(39, jsCookie({ name: "cto_check", domain: ".news-g.example", writerScriptUrl: writer, timeMs: at + 2_050, expiresMs: 0, value: "", present: true }));
    expect(await removedAfter(39, key)).toBe(2_050);
  });

  it("does not say removed when the site set the cookie again", async () => {
    // A vendor's script sets demo_id on the site; the site's own script removes it and sets
    // it again in the same task. The first-party set records no detail, and the jar holds it.
    fake.setJar([{ name: "demo_id", domain: ".news-g.example", value: "from-site" }]);
    await fake.fireBeforeNavigate({ tabId: 40, frameId: 0, url: "https://www.news-g.example/" });
    const vendor = "https://static.criteo.net/js/ld/publishertag.js";
    const site = "https://www.news-g.example/site.js";
    const key = "demo_id\u0000.news-g.example";
    const at = Date.now();
    await fake.sendFromTab(40, jsCookie({ name: "demo_id", domain: ".news-g.example", value: "from-vendor", writerScriptUrl: vendor, timeMs: at }));
    await fake.sendFromTab(40, jsCookie({ name: "demo_id", domain: ".news-g.example", value: "", writerScriptUrl: site, timeMs: at + 300, expiresMs: 0, present: true }));
    await fake.sendFromTab(40, jsCookie({ name: "demo_id", domain: ".news-g.example", value: "from-site", writerScriptUrl: site, timeMs: at + 300 }));
    expect(await removedAfter(40, key)).toBeUndefined();
  });

  it("leaves a cookie to its jar check when the removal found none of that name", async () => {
    // A removal says nothing of whether the cookie was there. With no cookie of that name
    // in the document, the write may never have been stored: the jar decides, and it holds
    // nothing.
    fake.setJar([]);
    await fake.fireBeforeNavigate({ tabId: 38, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://static.criteo.net/js/ld/publishertag.js";
    const at = Date.now();
    await fake.sendFromTab(38, jsCookie({ name: "cto_check", domain: ".news-g.example", writerScriptUrl: writer, timeMs: at }));
    await fake.sendFromTab(38, jsCookie({ name: "cto_check", domain: ".news-g.example", writerScriptUrl: writer, timeMs: at + 300, expiresMs: 0, present: false }));
    await settle();
    expect(await shownKeys(38)).toEqual([]);
    await jarAnswered(38);
    const after = fake.sessionStore()["tab:38"] as Stored;
    expect(allKeys(after)).toEqual([]);
    expect(Object.values(after?.tallies.refusedCookieWrites ?? {}).flat()).toEqual(["cto_check (.news-g.example)"]);
    expect(await shownKeys(38)).toEqual([]);
  });

  it("does not count a deletion of a cookie it never saw set", async () => {
    await fake.fireBeforeNavigate({ tabId: 32, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://static.criteo.net/js/ld/publishertag.js";
    await fake.sendFromTab(32, jsCookie({ name: "cto_bundle", domain: ".news-g.example", writerScriptUrl: writer, expiresMs: 0 }));
    await settle();
    expect(allKeys(fake.sessionStore()["tab:32"] as Stored)).toEqual([]);
  });


  it("gives two writes made in the same millisecond an id each", async () => {
    // fides-gpp on news-g.example, 2026-09-30: each opted-out cookie is removed twice, with
    // `domain=www.news-g.example` and then `domain=.www.news-g.example`. Two page calls, one
    // millisecond, the same record: an id from the name and the time is `js-tuuid-<ms>` for
    // both.
    await fake.fireBeforeNavigate({ tabId: 33, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://static01.news-g-cdn.example/vi-assets/static-assets/fides-gpp-00000000000000000000000000000afb.js";
    const removal = jsCookie({ name: "tuuid", domain: ".www.news-g.example", value: "", expiresMs: 0, writerScriptUrl: writer, timeMs: 1790779016168 });
    await fake.sendFromTab(33, removal);
    await fake.sendFromTab(33, removal);
    await settle();

    const ids = (await listed(33)).network.map((o) => o.id);
    expect(ids).toEqual(["js-tuuid-1790779016168", "js-tuuid-1790779016168#1"]);
    expect(allKeys(fake.sessionStore()["tab:33"] as Stored)).toEqual([]);
  });
});

describe("cookie writes behind a consent tool, through the worker (1.23.0)", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  const settle = () => new Promise((r) => setTimeout(r, 200));
  const OSANO = "https://cmp.osano.com/NWFexample0000001/d2b0c4b4/osano.js";
  const GTM = "https://www.googletagmanager.com/gtm.js?id=GTM-XNWF100&l=NF2DL";
  const GTAG = "https://www.googletagmanager.com/gtag/js?id=G-XNWF200000&l=dataLayer";
  const UTAG = "https://tags.tiqcdn.com/utag/automakere/tier1aue/prod/utag.js";
  const jsCookie = (over: Record<string, unknown>) => ({
    type: "js-cookie",
    cookie: {
      value: "v", path: "/", expiresMs: "session", sameSite: "unspecified", secure: false,
      partitioned: false, viaTagManager: false, via: "documentCookie", timeMs: Date.now(),
      frameHost: "www.news-f.example", ...over,
    },
  });
  type Stored = {
    tallies: {
      adCookieKeys: string[];
      adCookieKeysUnsigned: string[];
      adCookieEntities?: Record<string, string>;
      adCookieCategories?: Record<string, string>;
      firstPartyVendorCookieKeys: string[];
      byEntityCategory?: Record<string, { cookieKeys: string[]; cookieKeysUnsigned: string[] }>;
      byContainer?: Record<string, { manager: string; id: string | null; frameUrls: string[]; cookieKeys: string[] }>;
      cookieDetails?: Record<string, { container?: string }>;
    };
  } | undefined;
  type Obs = {
    network: { setCookies: { name: string; writerScriptUrl?: string | null; writerWrapperUrl?: string | null }[] }[];
    cookieCoverage?: { wrappedOver: boolean; onInstance: boolean };
  };

  it("keeps a tag manager writer out of the count by the owner's list: nwf_byline under the container, Google's own names counted", async () => {
    // GTM's host is in no company's list, so a test that only looked for nwf_byline outside
    // the count would pass with no rule at all. Google's own names written by the same
    // container and by the Google tag are counted under Google, in each name's category,
    // and the site's names are kept by the container alone (1.25.0).
    await fake.fireBeforeNavigate({ tabId: 50, frameId: 0, url: "https://www.news-f.example/" });
    await fake.sendFromTab(50, { type: "signal-state", source: "this-extension", readTracking: "active", asserted: true, value: true });
    await fake.sendFromTab(50, jsCookie({
      name: "nwf_byline", domain: ".www.news-f.example", writerScriptUrl: GTM, viaTagManager: true, wrapperScriptUrl: OSANO,
    }));
    await fake.sendFromTab(50, jsCookie({
      name: "nwf_section", domain: ".www.news-f.example", writerScriptUrl: GTM, viaTagManager: true, wrapperScriptUrl: OSANO,
    }));
    await fake.sendFromTab(50, jsCookie({ name: "_gcl_au", domain: ".news-f.example", writerScriptUrl: GTM, viaTagManager: true }));
    await fake.sendFromTab(50, jsCookie({ name: "_ga_XNWF200000", domain: ".news-f.example", writerScriptUrl: GTAG, viaTagManager: true }));
    await settle();

    const t = (fake.sessionStore()["tab:50"] as Stored)?.tallies;
    expect(t?.adCookieKeys).toEqual(["_ga_XNWF200000\u0000.news-f.example", "_gcl_au\u0000.news-f.example"]);
    expect(t?.adCookieEntities).toEqual({ "_ga_XNWF200000\u0000.news-f.example": "Google", "_gcl_au\u0000.news-f.example": "Google" });
    expect(t?.adCookieCategories).toEqual({ "_ga_XNWF200000\u0000.news-f.example": "analytics", "_gcl_au\u0000.news-f.example": "advertising" });
    expect(t?.adCookieKeysUnsigned).toEqual([]);
    expect(t?.firstPartyVendorCookieKeys).toEqual([]);
    // Nor is a site's name kept as a company's cookie in a category that does not count:
    // the container names no vendor.
    const recorded = Object.values(t?.byEntityCategory ?? {}).flatMap((p) => [...p.cookieKeys, ...p.cookieKeysUnsigned]);
    expect(recorded.filter((k) => k.startsWith("nwf_"))).toEqual([]);
    // Every name written inside the container is kept by it, counted or not.
    expect(t?.byContainer?.["gtm:GTM-XNWF100"]).toMatchObject({
      manager: "gtm",
      id: "GTM-XNWF100",
      frameUrls: [GTM],
      cookieKeys: ["_gcl_au\u0000.news-f.example", "nwf_byline\u0000.www.news-f.example", "nwf_section\u0000.www.news-f.example"],
    });
    expect(t?.cookieDetails?.["nwf_byline\u0000.www.news-f.example"]?.container).toBe("gtm:GTM-XNWF100");

    // The badge is the counted keys, and the observation set names the list that charged them.
    const got = (await fake.sendFromPopup({ type: "get-observations", tabId: 50 })) as Obs & { ownerList?: { source: string } };
    expect(got.ownerList?.source).toBe("open-cookie-database");
  });

  it("counts Tealium's own names written inside its container, and not Adobe's", async () => {
    await fake.fireBeforeNavigate({ tabId: 53, frameId: 0, url: "https://www.automaker-e.example/us/en" });
    await fake.sendFromTab(53, { type: "signal-state", source: "this-extension", readTracking: "active", asserted: true, value: true });
    const host = { frameHost: "www.automaker-e.example", writerScriptUrl: UTAG, viaTagManager: true };
    await fake.sendFromTab(53, jsCookie({ name: "utag_main_ses_id", domain: ".automaker-e.example", ...host }));
    await fake.sendFromTab(53, jsCookie({ name: "AMCV_3C3B1234%40AdobeOrg", domain: ".automaker-e.example", ...host }));
    await fake.sendFromTab(53, jsCookie({ name: "mbox", domain: ".automaker-e.example", ...host }));
    await settle();

    const t = (fake.sessionStore()["tab:53"] as Stored)?.tallies;
    expect(t?.adCookieKeys).toEqual(["utag_main_ses_id\u0000.automaker-e.example"]);
    expect(t?.adCookieEntities).toEqual({ "utag_main_ses_id\u0000.automaker-e.example": "Tealium" });
    expect(t?.byContainer?.["tealium:automakere/tier1aue"]?.cookieKeys).toEqual([
      "AMCV_3C3B1234%40AdobeOrg\u0000.automaker-e.example",
      "mbox\u0000.automaker-e.example",
      "utag_main_ses_id\u0000.automaker-e.example",
    ]);
    const recorded = Object.values(t?.byEntityCategory ?? {}).flatMap((p) => [...p.cookieKeys, ...p.cookieKeysUnsigned]);
    expect(recorded.filter((k) => /^(AMCV_|mbox)/.test(k))).toEqual([]);
  });

  it("notes a write test made inside a container on the container's summary, and keeps no key for it", async () => {
    await fake.fireBeforeNavigate({ tabId: 54, frameId: 0, url: "https://www.news-f.example/" });
    await fake.sendFromTab(54, { type: "signal-state", source: "this-extension", readTracking: "active", asserted: true, value: true });
    await fake.sendFromTab(54, jsCookie({ name: "nwf_probe", domain: ".www.news-f.example", writerScriptUrl: GTM, expiresMs: Date.now() - 60_000, writeTest: true, present: true }));
    await settle();

    const t = (fake.sessionStore()["tab:54"] as Stored)?.tallies as { byContainer?: Record<string, { cookieKeys: string[]; probeCookies: string[] }> } | undefined;
    expect(t?.byContainer?.["gtm:GTM-XNWF100"]).toMatchObject({ cookieKeys: [], probeCookies: ["nwf_probe"] });
    // Charged to no company, so no company's summary notes it.
    const stored = (fake.sessionStore()["tab:54"] as { tallies: { byEntityCategory?: Record<string, { probeCookies: string[] }> } }).tallies;
    expect(Object.values(stored.byEntityCategory ?? {}).flatMap((p) => p.probeCookies)).toEqual([]);
  });

  it("notes a refused write inside a container on the container, and on no company", async () => {
    await fake.fireBeforeNavigate({ tabId: 55, frameId: 0, url: "https://www.news-f.example/" });
    await fake.sendFromTab(55, jsCookie({ name: "nwf_wide", domain: ".com", writerScriptUrl: GTM }));
    await settle();
    const t = (fake.sessionStore()["tab:55"] as { tallies: { byContainer?: Record<string, { refusedWrites: string[]; cookieKeys: string[] }>; refusedCookieWrites?: Record<string, string[]> } }).tallies;
    expect(t.byContainer?.["gtm:GTM-XNWF100"]).toMatchObject({ refusedWrites: ["nwf_wide (.com)"], cookieKeys: [] });
    expect(t.refusedCookieWrites).toEqual({});
  });

  it("records the wrapper that was stepped over on the cookie, and only when one was", async () => {
    await fake.fireBeforeNavigate({ tabId: 51, frameId: 0, url: "https://www.news-f.example/" });
    await fake.sendFromTab(51, jsCookie({ name: "nwf_byline", domain: ".www.news-f.example", writerScriptUrl: GTM, viaTagManager: true, wrapperScriptUrl: OSANO }));
    await fake.sendFromTab(51, jsCookie({ name: "osano_consentmanager_uuid", domain: ".www.news-f.example", writerScriptUrl: OSANO, wrapperScriptUrl: null }));
    // Given to a reader once the jar check of each has answered.
    await jarAnswered(51);

    const got = (await fake.sendFromPopup({ type: "get-observations", tabId: 51 })) as Obs;
    const byName = new Map(got.network.flatMap((n) => n.setCookies).map((c) => [c.name, c]));
    expect(byName.get("nwf_byline")?.writerWrapperUrl).toBe(OSANO);
    expect(byName.get("osano_consentmanager_uuid")).not.toHaveProperty("writerWrapperUrl");
  });

  it("keeps the top frame's coverage, latched, and ignores a sub-frame's", async () => {
    await fake.fireBeforeNavigate({ tabId: 52, frameId: 0, url: "https://www.ketch.com/" });
    let got = (await fake.sendFromPopup({ type: "get-observations", tabId: 52 })) as Obs;
    expect(got).not.toHaveProperty("cookieCoverage");

    await fake.sendFromTab(52, { type: "cookie-coverage", coverage: { wrappedOver: false, onInstance: true }, topFrame: true });
    await fake.sendFromTab(52, { type: "cookie-coverage", coverage: { wrappedOver: false, onInstance: false }, topFrame: true });
    await fake.sendFromTab(52, { type: "cookie-coverage", coverage: { wrappedOver: true, onInstance: false }, topFrame: false });
    await settle();

    got = (await fake.sendFromPopup({ type: "get-observations", tabId: 52 })) as Obs;
    expect(got.cookieCoverage).toEqual({ wrappedOver: false, onInstance: true });
  });
});

describe("the summaries per company and category, through the worker (1.20.0)", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  const settle = () => new Promise((r) => setTimeout(r, 200));
  const jsCookie = (over: Record<string, unknown>) => ({
    type: "js-cookie",
    cookie: {
      value: "v", path: "/", expiresMs: "session", sameSite: "unspecified", secure: false,
      partitioned: false, viaTagManager: false, via: "documentCookie", timeMs: Date.now(),
      frameHost: "www.news-g.example", ...over,
    },
  });
  type Summary = {
    entity: string; category: string; scriptRan: boolean;
    cookieKeys: string[]; cookieKeysUnsigned: string[]; probeCookies: string[]; refusedWrites: string[];
  };
  type Stored = {
    tallies: {
      adCookieKeys: string[];
      adCookieKeysUnsigned: string[];
      firstPartyVendorCookieKeys: string[];
      probeCookies?: Record<string, string[]>;
      byEntityCategory?: Record<string, Summary>;
      adCookieEntities?: Record<string, string>;
      firstParty?: { cookieKeys: string[]; cookieKeysUnsigned: string[] };
    };
    cookieLedger: { probes: string[] };
  } | undefined;
  const stored = (tab: number) => fake.sessionStore()[`tab:${tab}`] as Stored;
  const summary = (s: Stored, entity: string, category: string) => s?.tallies.byEntityCategory?.[`${entity}\u0000${category}`];
  const recorded = (p: Summary | undefined) => [...(p?.cookieKeys ?? []), ...(p?.cookieKeysUnsigned ?? [])];
  const counted = (s: Stored) => [...(s?.tallies.adCookieKeys ?? []), ...(s?.tallies.adCookieKeysUnsigned ?? []), ...(s?.tallies.firstPartyVendorCookieKeys ?? [])];

  it("records a refused write against the writing script's company and category", async () => {
    await fake.fireBeforeNavigate({ tabId: 60, frameId: 0, url: "https://www.news-g.example/" });
    await fake.sendFromTab(60, jsCookie({ name: "cto_bidid", domain: ".com", writerScriptUrl: "https://static.criteo.net/js/ld/publishertag.js" }));
    await settle();
    expect(summary(stored(60), "Criteo", "advertising")?.refusedWrites).toEqual(["cto_bidid (.com)"]);
  });

  it("records a write test of a cookie that would have counted against its category, and on the per-vendor list too", async () => {
    await fake.fireBeforeNavigate({ tabId: 61, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://static.criteo.net/js/ld/publishertag.js";
    await fake.sendFromTab(61, jsCookie({ name: "cto_tld_test", domain: ".news-g.example", writerScriptUrl: writer, expiresMs: 0, writeTest: true, present: true }));
    await settle();
    const s = stored(61);
    expect(s?.tallies.probeCookies).toEqual({ Criteo: ["cto_tld_test"] });
    expect(summary(s, "Criteo", "advertising")).toMatchObject({ probeCookies: ["cto_tld_test"], scriptRan: true, cookieKeys: [], cookieKeysUnsigned: [] });
  });

  it("notes a write test in a category that does not count on its summary, and touches no count", async () => {
    // Meta's pixel script is Social in Disconnect's list: recorded, never counted. Its write
    // test is on its row's summary, and the per-vendor list, which is about counted cookies,
    // does not gain a name.
    await fake.fireBeforeNavigate({ tabId: 62, frameId: 0, url: "https://www.news-g.example/" });
    const writer = "https://connect.facebook.net/en_US/fbevents.js";
    const key = "_fbp_test\u0000.news-g.example";
    await fake.sendFromTab(62, jsCookie({ name: "_fbp_test", domain: ".news-g.example", writerScriptUrl: writer, expiresMs: 0, writeTest: true, present: true }));
    await fake.sendFromTab(62, jsCookie({ name: "_fbp", domain: ".news-g.example", writerScriptUrl: writer }));
    await settle();
    const after = stored(62);
    expect(recorded(summary(after, "Meta", "social"))).toEqual(["_fbp\u0000.news-g.example"]);
    expect(summary(after, "Meta", "social")).toMatchObject({ probeCookies: ["_fbp_test"], scriptRan: true });
    expect(after?.cookieLedger.probes).toEqual([key]);
    expect(after?.tallies.probeCookies ?? {}).toEqual({});
    expect(counted(after)).toEqual([]);
  });

  it("charges a write with no writer found to a cross-site frame's host, and to the page anywhere else", async () => {
    // A script in a cross-site frame can only write its frame's own domain, so the cookie
    // is that frame's. The same kind of write in the top frame is the page's, first party.
    await fake.fireBeforeNavigate({ tabId: 63, frameId: 0, url: "https://www.news-g.example/" });
    await fake.sendFromTab(63, jsCookie({ name: "KADUSERCOOKIE", domain: ".pubmatic.com", writerScriptUrl: null, frameHost: "ads.pubmatic.com" }));
    await fake.sendFromTab(63, jsCookie({ name: "site_pref", domain: ".news-g.example", writerScriptUrl: null }));
    await settle();
    const s = stored(63);
    expect(counted(s)).toEqual(["KADUSERCOOKIE\u0000.pubmatic.com"]);
    expect(s?.tallies.adCookieEntities).toEqual({ "KADUSERCOOKIE\u0000.pubmatic.com": "PubMatic" });
    expect([...(s?.tallies.firstParty?.cookieKeys ?? []), ...(s?.tallies.firstParty?.cookieKeysUnsigned ?? [])]).toEqual(["site_pref\u0000.news-g.example"]);
  });
});

describe("a worker reclaim loses the request list and nothing the Overview is built from (1.22.0)", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  const settle = () => new Promise((r) => setTimeout(r, 200));
  const TAB = 70;
  const SIGNED = [{ name: "Sec-GPC", value: "1" }];
  const setCookie = (value: string) => ({ name: "Set-Cookie", value });

  /** A page with a Google tag, a signed ad cookie, one set on a redirect, and one from a script. */
  async function loadPage(): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-g.example/" });
    await fake.sendFromTab(TAB, { type: "signal-state", source: "this-extension", readTracking: "active", value: true });
    await settle();
    const exchange = async (requestId: string, url: string, type: string, headers: { name: string; value: string }[], status = 200) => {
      await fake.fireSendHeaders({ tabId: TAB, requestId, url, type, requestHeaders: SIGNED });
      await fake.fireHeadersReceived({ tabId: TAB, requestId, url, statusCode: status, responseHeaders: headers });
    };
    await exchange("g1", "https://www.googletagmanager.com/gtm.js?id=GTM-TEST", "script", []);
    await exchange("d1", "https://securepubads.g.doubleclick.net/tag/js/gpt.js", "script", [
      setCookie("IDE=abc; Domain=.doubleclick.net; Path=/; Max-Age=31536000; Secure; SameSite=None"),
    ]);
    // A tracking pixel that sets its cookie on the redirect hop, then lands.
    await exchange("c1", "https://sslwidget.criteo.com/event", "image", [
      setCookie("uid=1; Domain=.criteo.com; Path=/; Max-Age=31536000; Secure; SameSite=None"),
      { name: "Location", value: "https://gum.criteo.com/sync" },
    ], 302);
    await fake.fireHeadersReceived({ tabId: TAB, requestId: "c1", url: "https://gum.criteo.com/sync", statusCode: 200, responseHeaders: [] });
    // Written from a script, into the site's jar.
    await fake.sendFromTab(TAB, {
      type: "js-cookie",
      cookie: {
        name: "cto_bundle", value: "v", domain: ".news-g.example", path: "/", expiresMs: "session",
        sameSite: "unspecified", secure: false, partitioned: false, viaTagManager: false,
        via: "documentCookie", timeMs: Date.now(), frameHost: "www.news-g.example",
        writerScriptUrl: "https://static.criteo.net/js/ld/publishertag.js",
      },
    });
    await settle();
    // A cookie is given to no reader until its jar check answers, a second after its last
    // write. The page is read from here as one that has settled.
    await jarChecked();
  }

  /** Until the jar checks of the page's writes have answered and their answers are written. */
  const jarChecked = () => jarAnswered(TAB);

  async function reclaim(): Promise<void> {
    // Chrome reclaims a worker 30 seconds after its last event. By then its marker of
    // unwritten changes is gone, a second after the last write; wait that out here. Its jar
    // checks have answered too: a test that writes a cookie just before waits for the answer
    // (jarChecked), as a check still waiting would answer into the next worker's store.
    await new Promise((r) => setTimeout(r, 1_300));
    fake.reclaimWorker();
    vi.resetModules();
    await import("../src/background/sw.js");
  }

  /** What the popup draws from, built the way popup.ts builds it. */
  async function overview() {
    const [{ evaluate, countDistinctCookiesSetWithSignal, countDistinctCookiesSetWithoutSignal, countAdTechRequests, countFirstPartyVendorCookies }, { getClassifier }, { buildPopupView }, { buildRequestsView }] =
      await Promise.all([
        import("@gpc-inspector/engine"),
        import("../src/background/classifier.js"),
        import("../src/ui/view-model.js"),
        import("../src/ui/requests-view.js"),
      ]);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as import("@gpc-inspector/schema").ObservationSet;
    const classifier = getClassifier();
    const findings = evaluate(obs, classifier);
    const view = buildPopupView({
      observations: obs,
      findings,
      distinctCookies: countDistinctCookiesSetWithSignal(obs, classifier),
      distinctCookiesUnsigned: countDistinctCookiesSetWithoutSignal(obs, classifier),
      adTechRequests: countAdTechRequests(obs, classifier),
      firstPartyVendorCookies: countFirstPartyVendorCookies(obs, classifier),
      classify: (url: string) => {
        const c = classifier.classify(url, obs.context.topSite);
        return { party: c.party, category: c.category, entity: c.entity?.name ?? null, domain: c.registrableDomain };
      },
      sendingSignal: true,
      signalKnown: true,
    });
    return { obs, findings, view, requests: buildRequestsView(obs, classifier, "all") };
  }

  it("keeps every finding, count and vendor panel, and says so only on the Requests tab", async () => {
    await loadPage();
    const before = await overview();
    expect(before.obs.network.length).toBeGreaterThan(0);
    expect(before.findings.filter((f) => f.flag === "cookie-set-on-redirect")).toHaveLength(1);
    expect(before.obs.gtm.scriptFetched).toBe(true);

    await reclaim();
    const after = await overview();

    expect(after.obs.network).toEqual([]);
    expect(after.obs.context.incompleteReasons).toEqual(["worker-restarted"]);
    expect(after.obs.signal.secGpcRequestCount).toBe(before.obs.signal.secGpcRequestCount);
    expect(after.findings).toEqual(before.findings);
    expect(after.view).toEqual(before.view);
    expect(after.requests.requestsDropped).toBe(true);
    expect(before.requests.requestsDropped).toBe(false);
    // The requests that set a cookie are listed again, from the kept records (1.27.0).
    const cookieRows = (rows: typeof before.requests.rows) => rows.filter((r) => r.cookieNames.length > 0).map((r) => [r.id, r.url, r.cookieNames, r.countedCookieNames, r.secGpcPresent, r.isRedirectHop]);
    expect(after.requests.rows.map((r) => r.id)).toEqual(before.requests.rows.filter((r) => r.cookieNames.length > 0).map((r) => r.id));
    expect(after.requests.rows.map((r) => r.id.replace(/-\d+$/, ""))).toEqual(["d1", "c1", "js-cto_bundle"]);
    expect(cookieRows(after.requests.rows)).toEqual(cookieRows(before.requests.rows));
    expect(after.requests.keptShown).toBe(3);
    expect(after.requests.keptIncomplete).toBe(false);
    expect(before.requests.keptShown).toBe(0);
  });

  it("stores the kept records as strings under their own keys, with no cookie value (1.27.0)", async () => {
    await loadPage();
    await new Promise((r) => setTimeout(r, 1_300));
    const store = fake.sessionStore();
    const chunk = store[`cookies:${TAB}:0`];
    expect(typeof chunk).toBe("string");
    expect(JSON.parse(chunk as string).map((k: { id: string }) => k.id.replace(/-\d+$/, ""))).toEqual(["d1", "c1", "js-cto_bundle"]);
    expect(chunk as string).not.toContain("IDE=abc");
    expect(chunk as string).not.toContain('"value"');
    const state = store[`tab:${TAB}`] as { keptCookieChunks?: number; keptCookies?: unknown };
    expect(state.keptCookieChunks).toBe(1);
    expect("keptCookies" in state).toBe(false);
  });

  it("stores the tab's state as one JSON string, and reads it back after a reclaim", async () => {
    // chrome.storage.session counts a nested object at three to four times its JSON length
    // against the quota, and a string at its own (measured 2026-09-30).
    await loadPage();
    await new Promise((r) => setTimeout(r, 1_300));
    const raw = fake.rawSessionStore()[`tab:${TAB}`];
    expect(typeof raw).toBe("string");
    expect(JSON.parse(raw as string)).toEqual(fake.sessionStore()[`tab:${TAB}`]);
    const before = await overview();
    await reclaim();
    const after = await overview();
    expect(after.findings).toEqual(before.findings);
    expect(after.view).toEqual(before.view);
    expect(after.obs.tallies).toEqual(before.obs.tallies);
  });

  it("reports a stored state that does not parse as a failed read", async () => {
    fake.reclaimWorker();
    fake.seedSession({ [`tab:${TAB}`]: "{\"topSite\": \"news-g.example\", trunc" });
    vi.resetModules();
    await import("../src/background/sw.js");
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as { context: { incompleteReasons?: string[] } } | null;
    expect(obs?.context.incompleteReasons).toContain("read-failed");
  });

  it("starts the kept records over on a new page, and removes them when the tab closes", async () => {
    await loadPage();
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-k.example/" });
    await new Promise((r) => setTimeout(r, 1_300));
    expect(fake.sessionStore()[`cookies:${TAB}:0`]).toBeUndefined();
    expect((fake.sessionStore()[`tab:${TAB}`] as { keptCookieChunks?: number }).keptCookieChunks).toBe(0);

    await fake.fireSendHeaders({ tabId: TAB, requestId: "n1", url: "https://securepubads.g.doubleclick.net/n", type: "image", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({ tabId: TAB, requestId: "n1", url: "https://securepubads.g.doubleclick.net/n", statusCode: 200, responseHeaders: [setCookie("IDE=n; Domain=.doubleclick.net; Path=/; Secure; SameSite=None")] });
    await new Promise((r) => setTimeout(r, 1_300));
    expect(JSON.parse(fake.sessionStore()[`cookies:${TAB}:0`] as string).map((k: { id: string }) => k.id)).toEqual(["n1"]);

    // A later worker, which never loaded this tab, still finds the chunks by the state.
    fake.reclaimWorker();
    vi.resetModules();
    await import("../src/background/sw.js");
    await fake.fireTabRemoved(TAB);
    expect(Object.keys(fake.sessionStore()).filter((k) => k.endsWith(`:${TAB}`) || k.startsWith(`cookies:${TAB}:`))).toEqual([]);
  });

  it("drops the tab's own kept records last to make room, and says none are listed", async () => {
    await loadPage();
    await new Promise((r) => setTimeout(r, 1_300));
    const store = fake.sessionStore();
    const chunkLength = (store[`cookies:${TAB}:0`] as string).length;
    fake.setSessionQuota(fake.sessionBytes() - Math.floor(chunkLength / 2));
    await fake.fireSendHeaders({ tabId: TAB, requestId: "late", url: "https://www.news-g.example/late", type: "xmlhttprequest", requestHeaders: SIGNED });
    await new Promise((r) => setTimeout(r, 1_300));
    expect(fake.sessionStore()[`cookies:${TAB}:0`]).toBeUndefined();
    const state = fake.sessionStore()[`tab:${TAB}`] as { incomplete: boolean; keptCookiesIncomplete?: boolean };
    expect(state.incomplete).toBe(false);
    expect(state.keptCookiesIncomplete).toBe(true);

    // The list still in memory is not written back into the space just freed.
    fake.setSessionQuota(null);
    await fake.fireHeadersReceived({ tabId: TAB, requestId: "late", url: "https://www.news-g.example/late", statusCode: 200, responseHeaders: [setCookie("s=1; Path=/")] });
    await new Promise((r) => setTimeout(r, 1_300));
    expect(fake.sessionStore()[`cookies:${TAB}:0`]).toBeUndefined();

    await reclaim();
    const { requests } = await overview();
    expect(requests.rows).toEqual([]);
    expect(requests.keptShown).toBe(0);
    expect(requests.keptIncomplete).toBe(true);
  }, 15_000);

  const keptIds = () => (JSON.parse(fake.sessionStore()[`cookies:${TAB}:0`] as string) as { id: string }[]).map((k) => k.id);
  const pixel = async (requestId: string, name: string) => {
    const url = `https://securepubads.g.doubleclick.net/${requestId}`;
    await fake.fireSendHeaders({ tabId: TAB, requestId, url, type: "image", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({ tabId: TAB, requestId, url, statusCode: 200, responseHeaders: [setCookie(`${name}=1; Domain=.doubleclick.net; Path=/; Secure; SameSite=None`)] });
  };

  it("stores a record kept while the write before it was in flight (1.27.0)", async () => {
    // A store slower than the 120 ms flush. The second flush keeps a record while the first
    // write is out, and that write must not be taken as holding it, or it is never stored.
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-g.example/" });
    await new Promise((r) => setTimeout(r, 1_300));
    fake.setSessionWriteDelay(400);
    await pixel("w1", "A");
    await new Promise((r) => setTimeout(r, 200));
    await pixel("w2", "B");
    await new Promise((r) => setTimeout(r, 2_000));
    expect(keptIds()).toEqual(["w1", "w2"]);
  }, 10_000);

  it("writes a new page's kept records over the last page's, at the same count (1.27.0)", async () => {
    await loadPage();
    await new Promise((r) => setTimeout(r, 1_300));
    expect(keptIds()).toHaveLength(3);
    // The reset and as many cookie-setting requests as the last page kept, in one flush.
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-k.example/" });
    for (const id of ["n1", "n2", "n3"]) await pixel(id, `N${id}`);
    await new Promise((r) => setTimeout(r, 1_300));
    expect(keptIds()).toEqual(["n1", "n2", "n3"]);
  });

  it("keeps a cookie that was removed a flush later on its record, counted, after a reclaim (1.27.0)", async () => {
    // Kept on one flush, removed on a later one: the cookie was set, so its record keeps it
    // and its row still counts it once the request list is gone.
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-g.example/" });
    await fake.sendFromTab(TAB, { type: "signal-state", source: "this-extension", readTracking: "active", value: true });
    const write = (over: Record<string, unknown>) => ({
      type: "js-cookie",
      cookie: {
        name: "cto_check", value: "v", domain: ".news-g.example", path: "/", expiresMs: "session",
        sameSite: "unspecified", secure: false, partitioned: false, viaTagManager: false,
        via: "documentCookie", timeMs: Date.now(), frameHost: "www.news-g.example",
        writerScriptUrl: "https://static.criteo.net/js/ld/publishertag.js", ...over,
      },
    });
    await fake.sendFromTab(TAB, write({}));
    await new Promise((r) => setTimeout(r, 1_300));
    const stored = () => (JSON.parse(fake.sessionStore()[`cookies:${TAB}:0`] as string) as { setCookies: unknown[] }[]).map((k) => k.setCookies.length);
    expect(stored()).toEqual([1]);

    await fake.sendFromTab(TAB, write({ expiresMs: 0, timeMs: Date.now(), present: true }));
    await new Promise((r) => setTimeout(r, 1_300));
    expect(stored()).toEqual([1, 1]);

    await reclaim();
    const { requests, view } = await overview();
    expect(requests.rows.map((r) => [r.cookieNames, r.countedCookieNames])).toEqual([
      [["cto_check"], ["cto_check"]],
      [["cto_check"], []],
    ]);
    expect(requests.keptShown).toBe(2);
    expect(view.cookieCount).toBe(1);
  }, 10_000);

  it("loses only the kept records when their chunk is unreadable, and keeps every count (1.27.0)", async () => {
    // The records are read with the state, in one read, so no failure of theirs alone can
    // throw the state away. What can still go wrong is a chunk that does not parse.
    await loadPage();
    const before = await overview();
    await new Promise((r) => setTimeout(r, 1_300));
    fake.reclaimWorker();
    fake.seedSession({ [`cookies:${TAB}:0`]: "{not json" });
    vi.resetModules();
    await import("../src/background/sw.js");
    const after = await overview();
    expect(after.obs.context.incompleteReasons).toEqual(["worker-restarted"]);
    expect(after.view).toEqual(before.view);
    expect(after.requests).toMatchObject({ rows: [], keptShown: 0, keptIncomplete: true });
  });

  it("removes a chunk past the ones its state names, on the next write (1.27.0)", async () => {
    // What a failed removal leaves behind after a new page: the state no longer names it.
    await loadPage();
    await reclaim();
    fake.seedSession({ [`cookies:${TAB}:5`]: "[]" });
    await pixel("after", "A");
    await new Promise((r) => setTimeout(r, 1_300));
    expect(fake.sessionStore()[`cookies:${TAB}:5`]).toBeUndefined();
    expect(keptIds()).toHaveLength(4);
  });

  it("sends only the kept records the list lost with the observations (1.27.0)", async () => {
    // The others repeat a request the list still holds: at the cap, about 1.3 MB more on
    // every popup and panel refresh.
    await loadPage();
    expect((await overview()).obs.keptCookieResponses).toEqual([]);
    await reclaim();
    const { obs } = await overview();
    expect(obs.keptCookieResponses?.map((k) => k.id.replace(/-\d+$/, ""))).toEqual(["d1", "c1", "js-cto_bundle"]);
  });

  it("lists a later hop of a request the last worker saw, and the hop it kept (1.27.0)", async () => {
    // The first hop set a cookie and was kept by the bare request id. The next worker, with
    // no list, would give the next hop that id too, and the tab would list one of the two.
    // Three jar answers and a reclaim take about 5.5 seconds, more than the default 5.
    await loadPage();
    const PX = "https://sslwidget.criteo.com/straddle";
    await fake.fireSendHeaders({ tabId: TAB, requestId: "s1", url: PX, type: "image", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({ tabId: TAB, requestId: "s1", url: PX, statusCode: 302, responseHeaders: [
      setCookie("hop0=1; Domain=.criteo.com; Path=/; Max-Age=31536000; Secure; SameSite=None"),
      { name: "Location", value: "https://gum.criteo.com/landed" },
    ] });
    await jarChecked();
    await reclaim();
    await fake.fireHeadersReceived({ tabId: TAB, requestId: "s1", url: "https://gum.criteo.com/landed", statusCode: 200, responseHeaders: [
      setCookie("hop1=1; Domain=.criteo.com; Path=/; Max-Age=31536000; Secure; SameSite=None"),
    ] });
    await jarChecked();

    expect(keptIds().filter((id) => id.startsWith("s1"))).toEqual(["s1", "s1#1"]);
    const { requests } = await overview();
    const hops = requests.rows.filter((r) => r.id.startsWith("s1")).map((r) => [r.id, r.cookieNames, r.kept === true]);
    expect(hops).toEqual([["s1", ["hop0"], true], ["s1#1", ["hop1"], false]]);
  }, 10_000);

  it("says some kept records are missing after a worker that ended mid-batch, and keeps new ones (1.27.0)", async () => {
    await loadPage();
    await new Promise((r) => setTimeout(r, 1_300));
    const stored = fake.sessionStore()[`tab:${TAB}`];
    fake.reclaimWorker();
    fake.seedSession({ [`tab:${TAB}`]: stored, [`dirty:${TAB}`]: "a-worker-that-died" });
    vi.resetModules();
    await import("../src/background/sw.js");
    const { requests } = await overview();
    expect(requests.keptShown).toBe(3);
    expect(requests.keptIncomplete).toBe(true);

    await pixel("after", "A");
    await new Promise((r) => setTimeout(r, 1_300));
    expect(keptIds().at(-1)).toBe("after");
  });

  it("keeps again in a later worker after the records were dropped to make room (1.27.0)", async () => {
    await loadPage();
    await new Promise((r) => setTimeout(r, 1_300));
    const store = fake.sessionStore();
    fake.setSessionQuota(JSON.stringify(store).length - Math.floor((store[`cookies:${TAB}:0`] as string).length / 2));
    await pixel("late", "L");
    await new Promise((r) => setTimeout(r, 1_300));
    expect(fake.sessionStore()[`cookies:${TAB}:0`]).toBeUndefined();
    fake.setSessionQuota(null);

    // The worker that dropped them keeps none. The next one has no list to write back.
    await reclaim();
    await pixel("next", "N");
    await new Promise((r) => setTimeout(r, 1_300));
    expect(keptIds()).toEqual(["next"]);
    const { requests } = await overview();
    expect(requests.keptIncomplete).toBe(true);
  }, 15_000);

  it("names a later redirect hop's own request as a vendor's first, not the first hop's", async () => {
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-g.example/" });
    await fake.fireSendHeaders({ tabId: TAB, requestId: "x1", url: "https://sslwidget.criteo.com/event", type: "image", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({ tabId: TAB, requestId: "x1", url: "https://sslwidget.criteo.com/event", statusCode: 302, responseHeaders: [] });
    await fake.fireSendHeaders({ tabId: TAB, requestId: "x1", url: "https://cm.g.doubleclick.net/pixel", type: "image", requestHeaders: SIGNED });
    await settle();
    const { obs } = await overview();
    const summary = (entity: string) => obs.tallies.byEntityCategory?.[`${entity}\u0000advertising`];
    expect(summary("Criteo")?.firstObservationId).toBe("x1");
    expect(summary("Google")?.firstObservationId).toBe("x1#1");
    expect(obs.network.map((n) => n.id)).toEqual(["x1", "x1#1"]);
  });

  it("marks a busy tab while its changes are unwritten, and clears the mark once quiet", async () => {
    await loadPage();
    await fake.fireSendHeaders({ tabId: TAB, requestId: "late", url: "https://securepubads.g.doubleclick.net/late", type: "image", requestHeaders: SIGNED });
    // The page had gone quiet, so the mark is this request's, set as its change is queued.
    await new Promise((r) => setTimeout(r, 50));
    expect(typeof fake.sessionStore()[`dirty:${TAB}`]).toBe("string");
    await new Promise((r) => setTimeout(r, 1_400));
    expect(fake.sessionStore()[`dirty:${TAB}`]).toBeUndefined();
  });

  it("reports a worker that ended with changes unwritten as a failed save, not a clean reclaim", async () => {
    // What a predecessor that died mid-batch leaves: its last written state, and its marker.
    await loadPage();
    await new Promise((r) => setTimeout(r, 1_300));
    const stored = fake.sessionStore()[`tab:${TAB}`];
    fake.reclaimWorker();
    fake.seedSession({ [`tab:${TAB}`]: stored, [`dirty:${TAB}`]: "a-worker-that-died" });
    vi.resetModules();
    await import("../src/background/sw.js");
    const { obs, view } = await overview();
    expect(obs.context.incompleteReasons).toEqual(["worker-restarted", "write-failed"]);
    expect(view.notices.map((n) => n.textKey)).toContain("stateSaveFailed");
  });

  it("reads a dead worker's marker before writing its own, when an event comes first", async () => {
    // The usual order: the next request wakes the worker, and its first change to the tab
    // would have written this worker's marker over the one it had not yet read.
    await loadPage();
    await new Promise((r) => setTimeout(r, 1_300));
    const stored = fake.sessionStore()[`tab:${TAB}`];
    fake.reclaimWorker();
    fake.seedSession({ [`tab:${TAB}`]: stored, [`dirty:${TAB}`]: "a-worker-that-died" });
    vi.resetModules();
    await import("../src/background/sw.js");
    await fake.fireSendHeaders({ tabId: TAB, requestId: "after", url: "https://securepubads.g.doubleclick.net/after", type: "image", requestHeaders: SIGNED });
    await settle();
    const state = fake.sessionStore()[`tab:${TAB}`] as { incompleteReasons: string[] } | undefined;
    expect(state?.incompleteReasons).toEqual(["worker-restarted", "write-failed"]);
  });

  it("keeps a cookie whose request was lost to a reclaim by name, counted nowhere", async () => {
    // The request goes out, the worker is reclaimed, and the response reaches the next one.
    // Its Set-Cookie matches no observation, and is kept rather than dropped unread. Two jar
    // answers and a reclaim take about 4.5 seconds, too close to the default 5.
    await loadPage();
    const LATE = "https://securepubads.g.doubleclick.net/late";
    const CDN = "https://static.example-cdn.net/slow";
    const SITE = "https://www.news-g.example/slow";
    for (const [id, url] of [["lost-ad", LATE], ["lost-cdn", CDN], ["lost-site", SITE]] as const) {
      await fake.fireSendHeaders({ tabId: TAB, requestId: id, url, type: "xmlhttprequest", requestHeaders: SIGNED });
    }
    await settle();
    const before = await overview();
    await reclaim();
    const respond = (requestId: string, url: string, cookie: string) =>
      fake.fireHeadersReceived({ tabId: TAB, requestId, url, statusCode: 200, responseHeaders: [setCookie(cookie)] });
    await respond("lost-ad", LATE, "late_id=1; Domain=.doubleclick.net; Path=/; Max-Age=3600; Secure; SameSite=None");
    await respond("lost-cdn", CDN, "edge=1; Domain=.example-cdn.net; Path=/; Max-Age=3600");
    await respond("lost-site", SITE, "session=1; Domain=.news-g.example; Path=/");
    await jarChecked();
    const after = await overview();

    // Kept, and marked: the Requests tab lists each response, with no signal claimed.
    expect(after.obs.network.map((n) => [n.id, n.requestLost, n.setCookies.map((c) => c.name)])).toEqual([
      ["lost-ad", true, ["late_id"]],
      ["lost-cdn", true, ["edge"]],
      ["lost-site", true, ["session"]],
    ]);
    const lostRows = after.requests.rows.filter((r) => r.id.startsWith("lost-"));
    expect(lostRows).toHaveLength(3);
    expect(lostRows.every((r) => r.requestLost === true && r.countedCookieNames.length === 0)).toBe(true);
    // The page's earlier cookie-setting requests come first, from the kept records (1.27.0).
    expect(after.requests.rows.map((r) => r.id.replace(/-\d+$/, ""))).toEqual(["d1", "c1", "js-cto_bundle", "lost-ad", "lost-cdn", "lost-site"]);
    // In the summary of whoever set it, and in no count.
    const t = after.obs.tallies;
    expect(t.byEntityCategory?.["Google\u0000advertising"]?.cookieKeysRequestLost).toEqual(["late_id\u0000.doubleclick.net"]);
    expect(t.byUnlistedDomain?.["example-cdn.net"]?.cookieKeysRequestLost).toEqual(["edge\u0000.example-cdn.net"]);
    expect(t.firstParty?.cookieKeysRequestLost).toEqual(["session\u0000.news-g.example"]);
    expect(t.cookieDetails?.["late_id\u0000.doubleclick.net"]).toMatchObject({ requestLost: true, firstSignedObservationId: null });
    expect(t.adCookieKeys).toEqual(before.obs.tallies.adCookieKeys);
    expect(t.adCookieKeysUnsigned ?? []).toEqual(before.obs.tallies.adCookieKeysUnsigned ?? []);
    expect(after.obs.signal.totalRequestCount).toBe(before.obs.signal.totalRequestCount);
    expect(after.view.cookieCount).toBe(before.view.cookieCount);
    expect(after.view.countNames).toEqual(before.view.countNames);
    // Listed in the panels, marked, and never on a row.
    const google = after.view.vendors.find((r) => r.name === "Google" && r.category === "advertising");
    expect(google?.cookies).not.toContain("late_id");
    expect(google?.detail.cookies.find((c) => c.name === "late_id")).toMatchObject({ requestLost: true });
    const cdn = after.view.vendors.find((r) => r.name === "example-cdn.net");
    expect(cdn).toMatchObject({ group: "unlisted", cookies: [], emptyKey: "vendorCookiesRequestLost" });
    expect(cdn?.detail.cookies).toMatchObject([{ name: "edge", requestLost: true }]);
  }, 10_000);

  it("drops a response the page before sent for, arriving after the reset, with no restart", async () => {
    // loadPage commits nothing, as a tab open before install: the reset retires no documents,
    // so fromOtherPage cannot tell this response is the old page's. No worker restarted, so
    // every request since the reset was seen, and one matching none is not this page's.
    await loadPage();
    const OLD = "https://static.example-cdn.net/old";
    await fake.fireSendHeaders({ tabId: TAB, requestId: "old", url: OLD, type: "xmlhttprequest", requestHeaders: SIGNED });
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-k.example/" });
    await fake.fireHeadersReceived({ tabId: TAB, requestId: "old", url: OLD, statusCode: 200, responseHeaders: [setCookie("edge=1; Domain=.example-cdn.net; Path=/")] });
    await settle();
    const { obs, view } = await overview();
    expect(obs.network).toEqual([]);
    expect(obs.tallies.byUnlistedDomain?.["example-cdn.net"]).toBeUndefined();
    expect(view.vendors.find((r) => r.name === "example-cdn.net")).toBeUndefined();
  });

  it("counts requests, not script-written cookies, as sent with the signal", async () => {
    await loadPage();
    const { obs } = await overview();
    // Three requests went out signed. The redirect hop is the same request, and the script
    // cookie's observation is not a request; the list holds five observations.
    expect(obs.network).toHaveLength(5);
    expect(obs.signal.secGpcRequestCount).toBe(3);
    expect(obs.signal.totalRequestCount).toBe(3);
  });
});

describe("a navigation whose request comes before onBeforeNavigate", () => {
  // Chrome sends a created tab's document request before it fires onBeforeNavigate, which
  // comes with the commit (chrome.tabs.create({ url }), 20 ms against 149 ms). A reset at
  // onBeforeNavigate erased the request, its response's cookies and whether it was signed.
  beforeEach(async () => {
    await loadWorker();
  });
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const SIGNED = [{ name: "Sec-GPC", value: "1" }];
  const URL = "https://www.example-shop.com/";
  type Stored = {
    documentSigned: boolean | null;
    tallies: { totalRequests: number; firstParty?: { cookieKeys: string[] } };
    topSite: string;
    loadObserved: boolean;
  } | undefined;
  const stored = (tab: number) => fake.sessionStore()[`tab:${tab}`] as Stored;
  /** The request list lives in the worker's memory; the observation set carries it. */
  const documents = async (tab: number) => {
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: tab })) as { network: { url: string }[] };
    return obs.network.map((r) => r.url);
  };

  async function newTabLoad(tab: number, url: string, headers: { name: string; value: string }[]): Promise<void> {
    await fake.fireSendHeaders({ tabId: tab, frameId: 0, requestId: `doc-${tab}-${url}`, url, type: "main_frame", requestHeaders: headers });
    await fake.fireHeadersReceived({
      tabId: tab, frameId: 0, requestId: `doc-${tab}-${url}`, url, statusCode: 200, type: "main_frame",
      responseHeaders: [{ name: "Set-Cookie", value: "session=1; Domain=.example-shop.com; Path=/" }],
    });
    await fake.fireBeforeNavigate({ tabId: tab, frameId: 0, url });
    await fake.fireCommitted({ tabId: tab, frameId: 0, url, documentId: `D-${tab}-${url}` });
    await settle();
  }

  it("keeps the document's request, its cookies and its Sec-GPC", async () => {
    await newTabLoad(90, URL, SIGNED);
    const s = stored(90);
    expect(s?.documentSigned).toBe(true);
    expect(s?.loadObserved).toBe(true);
    expect(s?.topSite).toBe("www.example-shop.com");
    expect(await documents(90)).toEqual([URL]);
    expect(s?.tallies.totalRequests).toBe(1);
    expect(s?.tallies.firstParty?.cookieKeys).toEqual(["session\u0000.example-shop.com"]);
  });

  it("starts the next navigation afresh, in either order", async () => {
    await newTabLoad(91, URL, SIGNED);
    // The next load in the same order, unsigned: nothing of the first is kept.
    const next = "https://www.example-shop.com/cart";
    await newTabLoad(91, next, []);
    let s = stored(91);
    expect(s?.documentSigned).toBe(false);
    expect(await documents(91)).toEqual([next]);

    // Then the usual order: onBeforeNavigate first, which resets, and the request after it.
    const third = "https://www.example-shop.com/checkout";
    await fake.fireBeforeNavigate({ tabId: 91, frameId: 0, url: third });
    await fake.fireSendHeaders({ tabId: 91, frameId: 0, requestId: "doc-3", url: third, type: "main_frame", requestHeaders: SIGNED });
    await fake.fireCommitted({ tabId: 91, frameId: 0, url: third, documentId: "D3" });
    await settle();
    s = stored(91);
    expect(s?.documentSigned).toBe(true);
    expect(await documents(91)).toEqual([third]);
  });

  it("starts a navigation again after one that failed", async () => {
    await fake.fireSendHeaders({ tabId: 92, frameId: 0, requestId: "a", url: URL, type: "main_frame", requestHeaders: SIGNED });
    await fake.fireNavigationError({ tabId: 92, frameId: 0, url: URL, error: "net::ERR_ABORTED" });
    const other = "https://www.example-news.com/";
    await newTabLoad(92, other, []);
    const s = stored(92);
    expect(s?.topSite).toBe("www.example-news.com");
    expect(await documents(92)).toEqual([other]);
    expect(s?.documentSigned).toBe(false);
  });
});

describe("a page's prefetches are listed and counted nowhere, and their cookies count on the page opened from them (1.46.0)", () => {
  // Chrome sends a page's speculation-rules prefetch as a main_frame request in the tab, with
  // the page's frame and document, and only Sec-Purpose tells it apart. With no navigation in
  // flight it started one and reset the tab (1.44.0); before that it counted as the page's.
  beforeEach(async () => {
    await loadWorker();
  });
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const PAGE = "https://www.example-shop.com/";
  const PREFETCH = [{ name: "Sec-GPC", value: "1" }, { name: "Sec-Purpose", value: "prefetch" }];
  type Stored = {
    documentSigned: boolean | null;
    topSite: string;
    tallies: {
      totalRequests: number;
      signedRequests: number;
      byUnlistedDomain?: Record<string, unknown>;
    };
  } | undefined;
  const stored = (tab: number) => fake.sessionStore()[`tab:${tab}`] as Stored;
  const rows = async (tab: number) => {
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: tab })) as {
      network: { url: string; resourceType: string; prefetch?: true; setCookies: { name: string }[] }[];
    };
    return obs.network.map((r) => ({ url: r.url, type: r.resourceType, prefetch: r.prefetch === true, cookies: r.setCookies.map((c) => c.name) }));
  };

  /** The page loads unsigned, so a prefetch that carried the header cannot pass for it. */
  async function loadPage(tab: number): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: tab, frameId: 0, url: PAGE });
    await fake.fireSendHeaders({ tabId: tab, frameId: 0, requestId: `doc-${tab}`, url: PAGE, type: "main_frame", requestHeaders: [] });
    await fake.fireHeadersReceived({
      tabId: tab, frameId: 0, requestId: `doc-${tab}`, url: PAGE, statusCode: 200, type: "main_frame",
      responseHeaders: [{ name: "Set-Cookie", value: "session=1; Domain=.example-shop.com; Path=/" }],
    });
    await fake.fireCommitted({ tabId: tab, frameId: 0, url: PAGE, documentId: `D-${tab}` });
    await settle();
  }

  async function prefetch(tab: number, id: string, url: string, type: string, cookie: string): Promise<void> {
    await fake.fireSendHeaders({ tabId: tab, frameId: 0, requestId: id, url, type, documentId: `D-${tab}`, requestHeaders: PREFETCH });
    await fake.fireHeadersReceived({
      tabId: tab, frameId: 0, requestId: id, url, statusCode: 200, type, documentId: `D-${tab}`,
      responseHeaders: [{ name: "Set-Cookie", value: `${cookie}=1; Path=/` }],
    });
    await settle();
  }

  it("keeps a same-site prefetch apart from the page: no reset, no signing, no count", async () => {
    await loadPage(100);
    await prefetch(100, "pf-same", "https://www.example-shop.com/sale", "main_frame", "ahead");
    const s = stored(100);
    expect(s?.topSite).toBe("www.example-shop.com");
    expect(s?.documentSigned).toBe(false);
    expect(s?.tallies.totalRequests).toBe(1);
    expect(s?.tallies.signedRequests).toBe(0);
    // The cookie is listed on the prefetch and counted nowhere, the first party included.
    expect(JSON.stringify(s?.tallies)).toContain("session");
    expect(JSON.stringify(s?.tallies)).not.toContain("ahead");
    // The page's own cookie waits for its jar check; the prefetch's is never checked.
    const [page, ahead] = await rows(100);
    expect(page).toMatchObject({ url: PAGE, type: "main_frame", prefetch: false });
    expect(ahead).toEqual({ url: "https://www.example-shop.com/sale", type: "main_frame", prefetch: true, cookies: ["ahead"] });
  });

  it("keeps a cross-site prefetch out of the page's domains, with its cookie listed on it", async () => {
    await loadPage(101);
    await prefetch(101, "pf-cross", "https://www.example-news.com/story", "main_frame", "ahead");
    const s = stored(101);
    expect(s?.topSite).toBe("www.example-shop.com");
    expect(s?.documentSigned).toBe(false);
    expect(s?.tallies.totalRequests).toBe(1);
    expect(Object.keys(s?.tallies.byUnlistedDomain ?? {})).toEqual([]);
    expect(JSON.stringify(s?.tallies)).not.toContain("ahead");
    expect((await rows(101))[1]).toEqual({ url: "https://www.example-news.com/story", type: "main_frame", prefetch: true, cookies: ["ahead"] });
  });

  it("treats a <link rel=prefetch>, which arrives as another type, the same way", async () => {
    await loadPage(102);
    await prefetch(102, "pf-link", "https://www.example-news.com/next.js", "other", "ahead");
    const s = stored(102);
    expect(s?.tallies.totalRequests).toBe(1);
    expect(Object.keys(s?.tallies.byUnlistedDomain ?? {})).toEqual([]);
    expect((await rows(102))[1]?.prefetch).toBe(true);
  });

  it("still starts the next navigation at its own request after a prefetch", async () => {
    await loadPage(103);
    await prefetch(103, "pf-next", "https://www.example-shop.com/sale", "main_frame", "ahead");
    // The reader follows another link; its request comes before onBeforeNavigate.
    const next = "https://www.example-shop.com/cart";
    await fake.fireSendHeaders({ tabId: 103, frameId: 0, requestId: "doc-next", url: next, type: "main_frame", requestHeaders: [{ name: "Sec-GPC", value: "1" }] });
    await fake.fireBeforeNavigate({ tabId: 103, frameId: 0, url: next });
    await fake.fireCommitted({ tabId: 103, frameId: 0, url: next, documentId: "D-next" });
    await settle();
    const s = stored(103);
    expect(s?.documentSigned).toBe(true);
    expect(s?.tallies.totalRequests).toBe(1);
    // Another address: the prefetch's cookie is not this page's.
    expect(JSON.stringify(s?.tallies)).not.toContain("ahead");
    expect((await rows(103)).map((r) => r.url)).toEqual([next]);
  });

  /** The rows once the jar has answered, with each cookie's value and what the jar said. */
  const kept = async (tab: number) => {
    await jarAnswered(tab);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: tab })) as {
      network: { url: string; prefetch?: true; setCookies: { name: string; value: string; jar?: string }[] }[];
    };
    return obs.network.map((r) => ({ url: r.url, prefetch: r.prefetch === true, cookies: r.setCookies.map((c) => `${c.name}=${c.value}:${c.jar}`) }));
  };

  /** The reader opens a prefetched address: Chrome serves the prefetch and reports no Set-Cookie. */
  async function open(tab: number, id: string, url: string, setCookie?: string): Promise<void> {
    await fake.fireSendHeaders({ tabId: tab, frameId: 0, requestId: id, url, type: "main_frame", requestHeaders: [{ name: "Sec-GPC", value: "1" }] });
    await fake.fireBeforeNavigate({ tabId: tab, frameId: 0, url });
    await fake.fireHeadersReceived({
      tabId: tab, frameId: 0, requestId: id, url, statusCode: 200, type: "main_frame",
      responseHeaders: setCookie === undefined ? [] : [{ name: "Set-Cookie", value: setCookie }],
    });
    await fake.fireCommitted({ tabId: tab, frameId: 0, url, documentId: `O-${tab}` });
    await settle();
  }

  it("counts a same-site prefetch's cookie on the page opened from it", async () => {
    fake.setJar([{ name: "ahead", domain: "www.example-shop.com", value: "1" }]);
    await loadPage(104);
    await prefetch(104, "pf-open", "https://www.example-shop.com/sale", "main_frame", "ahead");
    await open(104, "doc-sale", "https://www.example-shop.com/sale");
    const s = stored(104);
    expect(s?.documentSigned).toBe(true);
    expect(s?.tallies.totalRequests).toBe(1);
    expect(JSON.stringify(s?.tallies)).toContain("ahead");
    // On the opened page's own row, as its response's, once the jar says it holds it.
    expect(await kept(104)).toEqual([{ url: "https://www.example-shop.com/sale", prefetch: false, cookies: ["ahead=1:landed"] }]);
  });

  it("counts a cross-site prefetch's cookie on the page opened from it, as that site's own", async () => {
    fake.setJar([{ name: "ahead", domain: "www.example-news.com", value: "1" }]);
    await loadPage(105);
    await prefetch(105, "pf-open-x", "https://www.example-news.com/story", "main_frame", "ahead");
    await open(105, "doc-story", "https://www.example-news.com/story");
    const s = stored(105);
    expect(s?.topSite).toBe("www.example-news.com");
    expect(JSON.stringify(s?.tallies)).toContain("ahead");
    expect((await kept(105))[0]?.cookies).toEqual(["ahead=1:landed"]);
  });

  it("lets a cookie the opened page's response sets itself win, and hands a prefetch's cookies over once", async () => {
    fake.setJar([{ name: "ahead", domain: "www.example-shop.com", value: "2" }]);
    await loadPage(106);
    await prefetch(106, "pf-once", "https://www.example-shop.com/sale", "main_frame", "ahead");
    await open(106, "doc-once", "https://www.example-shop.com/sale", "ahead=2; Path=/");
    expect((await kept(106))[0]?.cookies).toEqual(["ahead=2:landed"]);
    // Opened again: Chrome fetches it anew, and the prefetch has nothing more to give.
    await open(106, "doc-again", "https://www.example-shop.com/sale");
    expect((await kept(106))[0]?.cookies).toEqual([]);
  });
});

describe("a top-level redirect is counted against the site it lands on (1.26.0)", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  const settle = () => new Promise((r) => setTimeout(r, 200));
  const SIGNED = [{ name: "Sec-GPC", value: "1" }];
  const setCookie = (value: string) => ({ name: "Set-Cookie", value });
  type Stored = {
    tallies: {
      adCookieKeys: string[];
      totalRequests: number;
      firstParty?: { cookieKeys: string[] };
      byUnlistedDomain?: Record<string, { cookieKeys: string[]; requests: number }>;
      byEntityCategory?: Record<string, { requests: number }>;
    };
    awaitingCommit?: boolean;
    heldTopLevel?: unknown[];
  } | undefined;
  const stored = (tab: number) => fake.sessionStore()[`tab:${tab}`] as Stored;

  /** An ad click tracker that sets its cookie on the redirect, landing on a shop that sets its own. */
  async function click(tab: number): Promise<void> {
    const CLICK = "https://ad.doubleclick.net/ddm/clk/123";
    const SHOP = "https://www.example-shop.com/";
    await fake.fireBeforeNavigate({ tabId: tab, frameId: 0, url: CLICK });
    await fake.fireSendHeaders({ tabId: tab, requestId: "nav", url: CLICK, type: "main_frame", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({
      tabId: tab, requestId: "nav", url: CLICK, statusCode: 302, type: "main_frame",
      responseHeaders: [setCookie("IDE=1; Domain=.doubleclick.net; Path=/; Max-Age=3600; Secure; SameSite=None"), { name: "Location", value: SHOP }],
    });
    await fake.fireSendHeaders({ tabId: tab, requestId: "nav", url: SHOP, type: "main_frame", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({ tabId: tab, requestId: "nav", url: SHOP, statusCode: 200, type: "main_frame", responseHeaders: [setCookie("session=1; Domain=.example-shop.com; Path=/")] });
    await settle();
  }

  it("holds the main frame's requests and cookies until the commit, and counts none before it", async () => {
    await click(80);
    const s = stored(80);
    expect(s?.awaitingCommit).toBe(true);
    expect(s?.heldTopLevel).toHaveLength(4);
    expect(s?.tallies.totalRequests).toBe(0);
    expect(s?.tallies.adCookieKeys).toEqual([]);
  });

  it("charges the tracker's redirect cookie to the tracker, and the landed site's to the site", async () => {
    // Judged against the first URL's site, the tracker's cookie would be first party and
    // the shop's own a third party's.
    await click(81);
    await fake.fireCommitted({ tabId: 81, frameId: 0, url: "https://www.example-shop.com/", documentId: "SHOP" });
    await settle();
    const t = stored(81)?.tallies;
    expect(t?.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
    expect(t?.firstParty?.cookieKeys).toEqual(["session\u0000.example-shop.com"]);
    expect(t?.byUnlistedDomain?.["example-shop.com"]).toBeUndefined();
    expect(t?.totalRequests).toBe(2);
    expect(t?.byEntityCategory?.["Google\u0000advertising"]?.requests).toBe(1);
    expect(stored(81)?.awaitingCommit).toBe(false);
    expect(stored(81)?.heldTopLevel).toEqual([]);
  });

  it("counts a navigation that never redirected at its commit", async () => {
    await fake.fireBeforeNavigate({ tabId: 82, frameId: 0, url: "https://www.example-shop.com/" });
    await fake.fireSendHeaders({ tabId: 82, requestId: "n", url: "https://www.example-shop.com/", type: "main_frame", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({ tabId: 82, requestId: "n", url: "https://www.example-shop.com/", statusCode: 200, type: "main_frame", responseHeaders: [setCookie("session=1; Path=/")] });
    // A subresource is never held.
    await fake.fireSendHeaders({ tabId: 82, requestId: "s", url: "https://securepubads.g.doubleclick.net/gpt.js", type: "script", requestHeaders: SIGNED });
    await settle();
    expect(stored(82)?.tallies.totalRequests).toBe(1);
    await fake.fireCommitted({ tabId: 82, frameId: 0, url: "https://www.example-shop.com/", documentId: "SHOP2" });
    await settle();
    expect(stored(82)?.tallies.totalRequests).toBe(2);
    expect(stored(82)?.tallies.firstParty?.cookieKeys).toEqual(["session\u0000.www.example-shop.com"]);
  });
});

describe("each counted cookie is checked against the cookie jar (1.30.0)", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  const TAB = 90;
  const SIGNED = [{ name: "Sec-GPC", value: "1" }];
  /** Until the jar checks of the tab's writes have answered and their answers are written. */
  const checked = () => jarAnswered(TAB);
  /**
   * Long enough for a check that should not be made to have run and been written: a check runs
   * a second after the flush that queued it, and its answer is written a flush later. Only a
   * test that expects no check, and so has no answer to wait for, waits a fixed time.
   */
  const noCheckMade = () => new Promise((r) => setTimeout(r, 1_400));
  type Stored = {
    tallies: { adCookieKeys: string[]; cookieDetails?: Record<string, unknown>; byEntityCategory?: Record<string, { cookieKeys: string[] }> };
    cookieLedger: { landed?: string[] };
  };
  const stored = () => fake.sessionStore()[`tab:${TAB}`] as Stored;
  type Listed = { network: { id: string; setCookies: { name: string; jar?: string }[] }[] };
  const listed = async () => (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as Listed;
  const marks = async () => (await listed()).network.flatMap((n) => n.setCookies.map((c) => [n.id, c.name, c.jar ?? null]));
  /** What a reader is given: the popup, the badge and an export all read this. */
  const shown = async () => (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as import("@gpc-inspector/schema").ObservationSet;
  /**
   * The count a reader is given, sampled every 50 ms until `answered` settles and once after,
   * from before the jar check answers until after it: what a panel left open would have drawn.
   */
  const watchCount = async (answered: Promise<void>): Promise<number[]> => {
    let over = false;
    let failure: unknown;
    const end = answered.then(
      () => {
        over = true;
      },
      (err: unknown) => {
        over = true;
        failure = err;
      },
    );
    const seen: number[] = [];
    while (!over) {
      seen.push((await shown()).tallies.adCookieKeys.length);
      await Promise.race([end, new Promise((r) => setTimeout(r, 50))]);
    }
    if (failure !== undefined) throw failure;
    seen.push((await shown()).tallies.adCookieKeys.length);
    return seen;
  };
  const neverFalls = (counts: readonly number[]): boolean => counts.every((n, i) => i === 0 || n >= (counts[i - 1] ?? 0));

  async function page(): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-g.example/" });
    await fake.sendFromTab(TAB, { type: "signal-state", source: "this-extension", readTracking: "active", value: true });
  }
  async function exchange(requestId: string, url: string, setCookie: string): Promise<void> {
    await fake.fireSendHeaders({ tabId: TAB, requestId, url, type: "image", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({ tabId: TAB, requestId, url, statusCode: 200, responseHeaders: [{ name: "Set-Cookie", value: setCookie }] });
  }
  const IDE = "IDE=abc; Domain=.doubleclick.net; Path=/; Max-Age=3600; Secure; SameSite=None";
  // kargo.com's load balancer cookie on news-h.example, 2026-09-30: no SameSite on a third-party
  // response, so the browser takes it as Lax and does not store it.
  const AWSALB = "AWSALB=x1; Expires=Wed, 07 Oct 2099 17:00:00 GMT; Path=/";
  const KARGO = "https://krk2.kargo.com/api/v1/sync";

  it("keeps a cookie the jar holds, marks it landed, and does not check that key again", async () => {
    fake.setJar([{ name: "IDE", domain: ".doubleclick.net", value: "abc" }]);
    await page();
    await exchange("d1", "https://securepubads.g.doubleclick.net/gpt.js", IDE);
    await checked();
    expect(stored().tallies.adCookieKeys).toContain("IDE\u0000.doubleclick.net");
    expect(stored().cookieLedger.landed).toEqual(["IDE\u0000.doubleclick.net"]);
    expect(await marks()).toEqual([["d1", "IDE", "landed"]]);

    await exchange("d2", "https://securepubads.g.doubleclick.net/slot", IDE);
    await noCheckMade();
    expect(fake.jarLookups()).toHaveLength(1);
    expect(await marks()).toEqual([["d1", "IDE", "landed"], ["d2", "IDE", null]]);
  });

  it("takes a cookie the jar does not hold out of every count, and keeps it on its request, marked", async () => {
    fake.setJar([{ name: "IDE", domain: ".doubleclick.net", value: "abc" }]);
    await page();
    await exchange("d1", "https://securepubads.g.doubleclick.net/gpt.js", IDE);
    await exchange("k1", KARGO, AWSALB);
    await new Promise((r) => setTimeout(r, 200));
    // Held until the jar answers: no reader is given either cookie yet.
    expect((await shown()).tallies.adCookieKeys).toEqual([]);
    await checked();

    const t = stored().tallies;
    expect(t.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
    expect(t.cookieDetails?.["AWSALB\u0000.krk2.kargo.com"]).toBeUndefined();
    expect(Object.values(t.byEntityCategory ?? {}).flatMap((p) => p.cookieKeys)).not.toContain("AWSALB\u0000.krk2.kargo.com");
    expect(await marks()).toEqual([["d1", "IDE", "landed"], ["k1", "AWSALB", "not-stored"]]);
    // Listed as a refused write is, against the company it was charged to.
    expect(Object.values((stored().tallies as { refusedCookieWrites?: Record<string, string[]> }).refusedCookieWrites ?? {}).flat()).toEqual(["AWSALB (.krk2.kargo.com)"]);

    // The Requests tab lists it on its request, counted nowhere.
    const [{ buildRequestsView }, { getClassifier }] = await Promise.all([import("../src/ui/requests-view.js"), import("../src/background/classifier.js")]);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as import("@gpc-inspector/schema").ObservationSet;
    const row = buildRequestsView(obs, getClassifier(), "all").rows.find((r) => r.id === "k1");
    expect(row).toMatchObject({ cookieNames: ["AWSALB"], countedCookieNames: [], notStoredCookieNames: ["AWSALB"] });
  });

  it("gives a kept record the jar's answer, so after a reclaim its row counts nothing the jar did not hold (1.27.0)", async () => {
    // The record is kept on the flush after the response; the answer comes a second later.
    fake.setJar([]);
    await page();
    await exchange("k1", KARGO, AWSALB);
    await checked();
    const kept = JSON.parse(fake.sessionStore()[`cookies:${TAB}:0`] as string) as { id: string; setCookies: { name: string; jar?: string }[] }[];
    expect(kept.map((k) => [k.id, k.setCookies.map((c) => c.jar ?? null)])).toEqual([["k1", ["not-stored"]]]);

    await new Promise((r) => setTimeout(r, 1_300));
    fake.reclaimWorker();
    vi.resetModules();
    await import("../src/background/sw.js");
    const [{ buildRequestsView }, { getClassifier }] = await Promise.all([import("../src/ui/requests-view.js"), import("../src/background/classifier.js")]);
    const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as import("@gpc-inspector/schema").ObservationSet;
    const row = buildRequestsView(obs, getClassifier(), "all").rows.find((r) => r.id === "k1");
    expect(row).toMatchObject({ kept: true, cookieNames: ["AWSALB"], countedCookieNames: [], notStoredCookieNames: ["AWSALB"] });
  });

  it("reads only the cookies a write named, by name and domain", async () => {
    fake.setJar([]);
    await page();
    await exchange("k1", KARGO, AWSALB);
    await checked();
    expect(fake.jarLookups()).toEqual([{ name: "AWSALB", domain: "krk2.kargo.com", storeId: "0" }]);
  });

  it("does not take out a key that landed when a later write of it is not stored", async () => {
    fake.setJar([{ name: "IDE", domain: ".doubleclick.net", value: "abc" }]);
    await page();
    await exchange("d1", "https://securepubads.g.doubleclick.net/gpt.js", IDE);
    await checked();
    fake.setJar([]);
    await exchange("d2", "https://securepubads.g.doubleclick.net/slot", IDE.replace("abc", "def"));
    await noCheckMade();
    expect(stored().tallies.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
  });

  it("counts a cookie the jar holds with another value, and one it cannot check", async () => {
    fake.setJar([{ name: "IDE", domain: ".doubleclick.net", value: "someone-elses" }]);
    await page();
    await exchange("d1", "https://securepubads.g.doubleclick.net/gpt.js", IDE);
    await checked();
    expect(stored().tallies.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
    expect(await marks()).toEqual([["d1", "IDE", "unknown"]]);

    fake.setJar(null);
    await exchange("k1", KARGO, AWSALB);
    await checked();
    expect(stored().tallies.adCookieKeys).toContain("AWSALB\u0000.krk2.kargo.com");
    expect((await marks()).find(([id]) => id === "k1")).toEqual(["k1", "AWSALB", null]);
  });

  it("looks a host-only script write up under the host of the frame that wrote it", async () => {
    // A write with no domain is recorded with none. Looked up under "", it would match
    // nothing in the jar, and every one would be taken out of the counts as not stored.
    fake.setJar([{ name: "__gads", domain: "www.news-g.example", value: "ID=1" }]);
    await page();
    await fake.sendFromTab(TAB, {
      type: "js-cookie",
      cookie: {
        name: "__gads",
        value: "ID=1",
        domain: "",
        path: "/",
        expiresMs: "session",
        sameSite: "unspecified",
        secure: false,
        partitioned: false,
        writerScriptUrl: "https://securepubads.g.doubleclick.net/tag/js/gpt.js",
        viaTagManager: false,
        via: "documentCookie",
        timeMs: Date.now(),
        frameHost: "www.news-g.example",
      },
    });
    await checked();
    expect(fake.jarLookups()).toEqual([{ name: "__gads", domain: "www.news-g.example", storeId: "0" }]);
    expect((await marks()).map(([, name, jar]) => [name, jar])).toEqual([["__gads", "landed"]]);
    expect(stored().cookieLedger.landed).toEqual(["__gads\u0000"]);
  });

  it("marks each frame's host-only write with its own host's answer, and counts the key once one landed", async () => {
    // Same name, no domain: one key. The frame's write was refused, the top frame's stored.
    fake.setJar([{ name: "__gads", domain: "www.news-g.example", value: "ID=1" }]);
    await page();
    const write = (value: string, frameHost: string) =>
      fake.sendFromTab(TAB, {
        type: "js-cookie",
        cookie: {
          name: "__gads",
          value,
          domain: "",
          path: "/",
          expiresMs: "session",
          sameSite: "unspecified",
          secure: false,
          partitioned: false,
          writerScriptUrl: "https://securepubads.g.doubleclick.net/tag/js/gpt.js",
          viaTagManager: false,
          via: "documentCookie",
          timeMs: Date.now(),
          frameHost,
        },
      });
    await write("ID=frame", "widget.example-chat.com");
    await write("ID=1", "www.news-g.example");
    await checked();
    const byValue = (await listed()).network.flatMap((n) => n.setCookies.map((c) => [(c as { value?: string }).value, c.jar ?? null]));
    expect(byValue).toEqual(expect.arrayContaining([["ID=frame", "not-stored"], ["ID=1", "landed"]]));
    expect(stored().cookieLedger.landed).toEqual(["__gads\u0000"]);
  });

  it("never shows a cookie the jar did not hold, not even before the check answers", async () => {
    // The count a panel left open draws, sampled across the check: the cookie the browser
    // refused is in none of the samples, and the one it kept arrives once and stays.
    fake.setJar([{ name: "IDE", domain: ".doubleclick.net", value: "abc" }]);
    await page();
    await exchange("d1", "https://securepubads.g.doubleclick.net/gpt.js", IDE);
    await exchange("k1", KARGO, AWSALB);
    const counts = await watchCount(checked());
    expect(counts[0]).toBe(0);
    expect(counts.at(-1)).toBe(1);
    expect(Math.max(...counts)).toBe(1);
    expect(neverFalls(counts)).toBe(true);
    expect((await shown()).tallies.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
  });

  it("keeps a waiting cookie off its request and out of every summary a reader is given", async () => {
    fake.setJar([{ name: "IDE", domain: ".doubleclick.net", value: "abc" }]);
    await page();
    await exchange("d1", "https://securepubads.g.doubleclick.net/gpt.js", IDE);
    await new Promise((r) => setTimeout(r, 200));
    const before = await shown();
    // The request is listed, with no cookie on it yet.
    expect(before.network.map((n) => [n.id, n.setCookies.map((c) => c.name)])).toEqual([["d1", []]]);
    expect(before.tallies.cookieDetails ?? {}).toEqual({});
    expect(Object.values(before.tallies.byEntity).flatMap((e) => e.cookieNames)).toEqual([]);
    // The worker's own record holds it, for the answer to keep or take out.
    expect(stored().tallies.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
    expect((stored().cookieLedger as { pending?: string[] }).pending).toEqual(["IDE\u0000.doubleclick.net"]);

    await checked();
    const after = await shown();
    expect(after.network.map((n) => [n.id, n.setCookies.map((c) => [c.name, c.jar])])).toEqual([["d1", [["IDE", "landed"]]]]);
    expect(Object.keys(after.tallies.cookieDetails ?? {})).toEqual(["IDE\u0000.doubleclick.net"]);
    expect((stored().cookieLedger as { pending?: string[] }).pending).toEqual([]);
  });

  it("never lets in a key written twice and refused twice", async () => {
    // A cookie the browser refuses, written again while the page loads: each write waits for
    // a check of its own, and the count a reader is given holds it at no moment.
    fake.setJar([]);
    await page();
    await exchange("l1", "https://rp.liadm.com/j", "lidid=a1; Domain=.liadm.com; Path=/; Max-Age=3600");
    // Written again once the first check has answered, so it waits for a check of its own.
    const first = await watchCount(checked());
    await exchange("l2", "https://i.liadm.com/s/1", "lidid=a2; Domain=.liadm.com; Path=/; Max-Age=3600");
    const counts = [...first, ...(await watchCount(checked()))];
    expect(Math.max(...counts)).toBe(0);
    expect(stored().tallies.adCookieKeys).toEqual([]);
    expect((await marks()).map(([, name, jar]) => [name, jar])).toEqual([["lidid", "not-stored"], ["lidid", "not-stored"]]);
  }, 10_000);

  it("keeps a key a reader has been shown when a later write of it is not stored", async () => {
    // Held by the jar with another value, so counted; then written again and not stored.
    // A count never takes a cookie back out.
    fake.setJar([{ name: "IDE", domain: ".doubleclick.net", value: "someone-elses" }]);
    await page();
    await exchange("d1", "https://securepubads.g.doubleclick.net/gpt.js", IDE);
    await checked();
    expect((await shown()).tallies.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
    fake.setJar([]);
    await exchange("d2", "https://securepubads.g.doubleclick.net/slot", IDE.replace("abc", "def"));
    // A key a reader was shown waits on no list. Its answer is stored on the request's kept
    // record, which follows a not-stored mark.
    const keptMark = (store: Record<string, unknown>) =>
      (JSON.parse((store[`cookies:${TAB}:0`] as string | undefined) ?? "[]") as { id: string; setCookies: { jar?: string }[] }[]).find((k) => k.id === "d2")?.setCookies[0]?.jar;
    const counts = await watchCount(storeSettles(TAB, "the jar answer for d2", (store) => keptMark(store) === "not-stored"));
    expect(counts.every((n) => n === 1)).toBe(true);
    expect(await marks()).toEqual([["d1", "IDE", "unknown"], ["d2", "IDE", "not-stored"]]);
  });

  it("counts a cookie a later response cleared, when that response's request carried it", async () => {
    // A server testing whether cookies are kept: one response sets test_cookie, a later
    // request carries it back, and its response clears it. It was stored. The jar holds
    // nothing by the time it is asked, and that is the removal, not a refusal.
    fake.setJar([]);
    await page();
    const TEST = "test_cookie=CheckForPermission; Domain=.doubleclick.net; Path=/; Max-Age=900; Secure; SameSite=None";
    const GONE = "test_cookie=; Domain=.doubleclick.net; Path=/; Expires=Fri, 01 Aug 2008 22:45:55 GMT; Secure; SameSite=None";
    const key = "test_cookie\u0000.doubleclick.net";
    await exchange("t1", "https://googleads.g.doubleclick.net/pagead/viewthroughconversion/1", TEST);
    await fake.fireSendHeaders({
      tabId: TAB, requestId: "t2", url: "https://securepubads.g.doubleclick.net/gampad/ads", type: "xmlhttprequest",
      requestHeaders: [...SIGNED, { name: "Cookie", value: "test_cookie=CheckForPermission" }],
    });
    await fake.fireHeadersReceived({ tabId: TAB, requestId: "t2", url: "https://securepubads.g.doubleclick.net/gampad/ads", statusCode: 200, responseHeaders: [{ name: "Set-Cookie", value: GONE }] });
    await new Promise((r) => setTimeout(r, 200));
    // Shown at once: the removal showed it was in the browser.
    expect((await shown()).tallies.adCookieKeys).toEqual([key]);
    await checked();
    const after = await shown();
    expect(after.tallies.adCookieKeys).toEqual([key]);
    expect(typeof after.tallies.cookieDetails?.[key]?.removedAfterMs).toBe("number");
    // Its record carries no mark of not having been stored, and it is on no refused list.
    expect((await marks()).filter(([id]) => id === "t1")).toEqual([["t1", "test_cookie", null]]);
    expect(Object.values((stored().tallies as { refusedCookieWrites?: Record<string, string[]> }).refusedCookieWrites ?? {}).flat()).toEqual([]);
  });

  it("does not say removed when a response removed the domain cookie of a host-only cookie's host", async () => {
    // A script writes hs with no Domain, a host-only cookie, recorded under its host. A
    // response then removes hs with Domain set to that host: another cookie, under the same
    // key. The host-only cookie stays in the jar.
    fake.setJar([{ name: "hs", domain: "www.news-g.example", value: "1" }]);
    await page();
    const key = "hs\u0000.www.news-g.example";
    await fake.sendFromTab(TAB, {
      type: "js-cookie",
      cookie: {
        name: "hs", value: "1", domain: ".www.news-g.example", path: "/", expiresMs: "session", sameSite: "unspecified",
        secure: false, partitioned: false, writerScriptUrl: "https://securepubads.g.doubleclick.net/tag/js/gpt.js",
        viaTagManager: false, via: "documentCookie", timeMs: Date.now(), frameHost: "www.news-g.example",
      },
    });
    await fake.fireSendHeaders({
      tabId: TAB, requestId: "h1", url: "https://www.news-g.example/clear", type: "xmlhttprequest",
      requestHeaders: [...SIGNED, { name: "Cookie", value: "hs=1" }],
    });
    await fake.fireHeadersReceived({
      tabId: TAB, requestId: "h1", url: "https://www.news-g.example/clear", statusCode: 200,
      responseHeaders: [{ name: "Set-Cookie", value: 'hs=""; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; Domain=www.news-g.example' }],
    });
    await checked();
    const details = stored().tallies.cookieDetails as Record<string, { removedAfterMs?: number }> | undefined;
    expect(details?.[key]).toBeDefined();
    expect(details?.[key]?.removedAfterMs).toBeUndefined();
  });

  it("does not count a cookie cleared by a response whose request did not carry it", async () => {
    // Cleared blind: nothing shows the cookie was ever in the browser, and the jar holds
    // nothing. It reads as not stored.
    fake.setJar([]);
    await page();
    await exchange("b1", "https://x.bidswitch.net/sync", "custom_data=1; Domain=.bidswitch.net; Path=/; Max-Age=3600; Secure; SameSite=None");
    await exchange("b2", "https://x.bidswitch.net/sync2", "custom_data=; Domain=.bidswitch.net; Path=/; Max-Age=0; Secure; SameSite=None");
    const counts = await watchCount(checked());
    expect(Math.max(...counts)).toBe(0);
    expect(stored().tallies.adCookieKeys).toEqual([]);
  });

  it("shows a waiting cookie unchecked when a later worker reads the state back", async () => {
    // The checks are in the worker's memory. A key no check will answer for must not stay
    // hidden: it counts unchecked, as a write the jar could not be asked about does.
    fake.setJar([]);
    await page();
    await exchange("k1", KARGO, AWSALB);
    await new Promise((r) => setTimeout(r, 300));
    expect((stored().cookieLedger as { pending?: string[] }).pending).toEqual(["AWSALB\u0000.krk2.kargo.com"]);
    fake.reclaimWorker();
    vi.resetModules();
    await import("../src/background/sw.js");
    expect((await shown()).tallies.adCookieKeys).toEqual(["AWSALB\u0000.krk2.kargo.com"]);
  });

  it("raises no declared-support finding on a site whose only counted cookie the jar did not hold", async () => {
    // The site publishes gpc.json with gpc set to true. Its one counted cookie was not
    // stored: the write stays in the write counter, the count is 0, and the finding rests on
    // the count.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ gpc: true }), { status: 200, headers: { "content-type": "application/json" } })),
    );
    try {
      const [{ evaluate }, { getClassifier }] = await Promise.all([import("@gpc-inspector/engine"), import("../src/background/classifier.js")]);
      const read = async () => {
        const obs = (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as import("@gpc-inspector/schema").ObservationSet;
        return { obs, flags: evaluate(obs, getClassifier()).map((f) => f.flag) };
      };
      fake.setJar([{ name: "IDE", domain: ".doubleclick.net", value: "abc" }]);
      await page();
      await fake.fireCommitted({ tabId: TAB, frameId: 0, url: "https://www.news-g.example/" });
      await exchange("k1", KARGO, AWSALB);
      await checked();
      const refused = await read();
      expect(refused.obs.wellKnown).toMatchObject({ present: true, gpc: true, fresh: true });
      expect(refused.obs.tallies).toMatchObject({ adCookieEvents: 1, adCookieKeys: [] });
      expect(refused.flags).not.toContain("declared-honor-cookie-set");

      // A cookie the jar holds is counted, and the finding follows the count.
      await exchange("d1", "https://securepubads.g.doubleclick.net/gpt.js", IDE);
      await checked();
      const counted = await read();
      expect(counted.obs.tallies.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
      expect(counted.flags).toContain("declared-honor-cookie-set");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("drops a tab's waiting checks when it leaves for a page that is not tracked", async () => {
    fake.setJar([]);
    await page();
    await exchange("k1", KARGO, AWSALB);
    // The check is queued when the response's update runs.
    await new Promise((r) => setTimeout(r, 200));
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "chrome://newtab/" });
    await noCheckMade();
    expect(fake.jarLookups()).toEqual([]);
    expect(fake.sessionStore()[`tab:${TAB}`]).toBeUndefined();
  });

  it("drops an answer for the page before when the tab has moved on", async () => {
    fake.setJar([]);
    await page();
    await exchange("k1", KARGO, AWSALB);
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.news-k.example/" });
    await exchange("k2", KARGO, AWSALB);
    await checked();
    // One check, the new page's: the old page's was dropped with it.
    expect(fake.jarLookups()).toHaveLength(1);
    expect(stored().tallies.adCookieKeys).toEqual([]);
  });
});

describe("a page that did not load, and pages with no Consent Mode to observe", () => {
  beforeEach(async () => {
    await loadWorker();
    // get-observations starts the published-file check; answer it here, not from the network.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  type Got = { context: { loadError?: string | null }; capabilities: { dataLayer: boolean } };
  const observations = async (tabId: number): Promise<Got> =>
    (await fake.sendFromPopup({ type: "get-observations", tabId })) as Got;

  it("records the error Chrome reported for the top document", async () => {
    // ticketing-b.example, 2026-09-25: the load failed and Chrome showed its error page.
    // Without the error, the popup would render the empty defaults as a page with the
    // signal off.
    await fake.fireBeforeNavigate({ tabId: 60, frameId: 0, url: "https://www.ticketing-b.example/" });
    await fake.fireNavigationError({ tabId: 60, frameId: 0, url: "https://www.ticketing-b.example/", error: "net::ERR_CONNECTION_TIMED_OUT" });
    expect((await observations(60)).context.loadError).toBe("net::ERR_CONNECTION_TIMED_OUT");
  });

  it("does not call a navigation that stopped a failed load", async () => {
    // net::ERR_ABORTED: the user went elsewhere, or the response was a download or a 204.
    // The page on screen is the one being left, not an error page.
    await fake.fireBeforeNavigate({ tabId: 61, frameId: 0, url: "https://www.example.com/file.zip" });
    await fake.fireNavigationError({ tabId: 61, frameId: 0, url: "https://www.example.com/file.zip", error: "net::ERR_ABORTED" });
    expect((await observations(61)).context.loadError ?? null).toBeNull();
  });

  it("keeps the error through Chrome's own retry, which ends as an abort", async () => {
    // Every corpus run, 2026-09-25: about a second after a failed load Chrome retries it; the
    // retry starts a navigation (a reset) and, failing again, ends as net::ERR_ABORTED with
    // the same error page on screen. Clearing the error at the retry's start would leave the
    // popup describing the empty defaults again.
    const url = "https://gpc-check.invalid/";
    await fake.fireBeforeNavigate({ tabId: 65, frameId: 0, url });
    await fake.fireNavigationError({ tabId: 65, frameId: 0, url, error: "net::ERR_NAME_NOT_RESOLVED" });
    await fake.fireBeforeNavigate({ tabId: 65, frameId: 0, url });
    await fake.fireNavigationError({ tabId: 65, frameId: 0, url, error: "net::ERR_ABORTED" });
    const got = (await fake.sendFromPopup({ type: "get-observations", tabId: 65 })) as Got & {
      context: { loadObserved?: boolean; topSite: string };
    };
    expect(got.context.loadError).toBe("net::ERR_NAME_NOT_RESOLVED");
    expect(got.context.loadObserved).toBe(true);
  });

  it("keeps the error page's record through a navigation from it that ends as an abort", async () => {
    // From the error page to a download or a 204: the navigation ends as an abort without
    // committing, and the error page is still what the tab shows.
    await fake.fireBeforeNavigate({ tabId: 66, frameId: 0, url: "https://gpc-check.invalid/" });
    await fake.fireNavigationError({ tabId: 66, frameId: 0, url: "https://gpc-check.invalid/", error: "net::ERR_NAME_NOT_RESOLVED" });
    await fake.fireBeforeNavigate({ tabId: 66, frameId: 0, url: "https://www.example.com/file.zip" });
    expect((await observations(66)).context.loadError ?? null).toBeNull();
    await fake.fireNavigationError({ tabId: 66, frameId: 0, url: "https://www.example.com/file.zip", error: "net::ERR_ABORTED" });
    expect((await observations(66)).context.loadError).toBe("net::ERR_NAME_NOT_RESOLVED");
  });

  it("ignores a frame that failed, and clears the error when a document commits", async () => {
    await fake.fireBeforeNavigate({ tabId: 62, frameId: 0, url: "https://www.example.com/" });
    await fake.fireNavigationError({ tabId: 62, frameId: 5, url: "https://ads.example/f", error: "net::ERR_BLOCKED_BY_CLIENT" });
    expect((await observations(62)).context.loadError ?? null).toBeNull();

    await fake.fireNavigationError({ tabId: 62, frameId: 0, url: "https://www.example.com/", error: "net::ERR_NAME_NOT_RESOLVED" });
    expect((await observations(62)).context.loadError).toBe("net::ERR_NAME_NOT_RESOLVED");

    // The error page is still on screen while the next navigation is under way.
    await fake.fireBeforeNavigate({ tabId: 62, frameId: 0, url: "https://www.example.com/" });
    expect((await observations(62)).context.loadError).toBe("net::ERR_NAME_NOT_RESOLVED");

    await fake.fireCommitted({ tabId: 62, frameId: 0, url: "https://www.example.com/", documentId: "LOADED" });
    expect((await observations(62)).context.loadError ?? null).toBeNull();
  });

  it("reports an unwatched dataLayer as a gap only on a page where a Google tag loaded", async () => {
    // 20 of the 60 corpus sites had no Google tag. Listing the capability as failed on each
    // would put the bundle at odds with the popup, which correctly says nothing.
    await fake.fireBeforeNavigate({ tabId: 63, frameId: 0, url: "https://www.marketplace-a.example/" });
    await fake.sendFromTab(63, { type: "capabilities", capabilities: { dataLayer: false } });
    expect((await observations(63)).capabilities.dataLayer).toBe(true);

    await fake.fireBeforeNavigate({ tabId: 64, frameId: 0, url: "https://www.apparel-c.example/" });
    await fake.sendFromTab(64, { type: "capabilities", capabilities: { dataLayer: false } });
    await fake.sendFromTab(64, {
      type: "gtm",
      gtm: { present: true, containerIds: ["GTM-XAPC100"], gtagIds: [], consentMode: null },
    });
    expect((await observations(64)).capabilities.dataLayer).toBe(false);

    // apparel-c.example's own case: the consent store was read, so Consent Mode was observed without
    // the dataLayer, and the bundle says so as the popup does.
    await fake.sendFromTab(64, {
      type: "gtm",
      gtm: {
        present: true,
        containerIds: ["GTM-XAPC100"],
        gtagIds: [],
        consentMode: null,
        effectiveConsent: { ad_storage: { default: false, update: false, implicit: true } },
      },
    });
    expect((await observations(64)).capabilities.dataLayer).toBe(true);
  });
});

describe("leaving for a page that is not tracked", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  it("does not write back the changes the page being left still had queued", async () => {
    // Clearing the tab takes its queue with it. A queue left behind would have the next
    // flush apply the old page's last requests to a fresh state, under no site, and write it
    // to the store.
    const PX = "https://securepubads.g.doubleclick.net/px";
    await fake.fireBeforeNavigate({ tabId: 61, frameId: 0, url: "https://news.example/" });
    await fake.fireCommitted({ tabId: 61, frameId: 0, url: "https://news.example/" });
    await new Promise((r) => setTimeout(r, 200));
    await fake.fireSendHeaders({ tabId: 61, requestId: "late", url: PX, type: "image", requestHeaders: [] });
    await fake.fireBeforeNavigate({ tabId: 61, frameId: 0, url: "chrome://newtab/" });
    await new Promise((r) => setTimeout(r, 300));

    expect(fake.sessionStore()["tab:61"]).toBeUndefined();
  });
});

describe("a prerendered page is captured as the page it becomes", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  // The events in the order Chrome 155 sends them for a page prerendered from another one
  // and then shown: the prerender runs in the tab under frame 6 with documentLifecycle
  // "prerender", and its activation is a top-level navigation that commits the same document
  // with no request and no new content-script report.
  const TAB = 95;
  const A = "https://www.shop-a.example/";
  const B = "https://www.shop-a.example/sale/";
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const prerendering = { frameId: 6, documentLifecycle: "prerender" } as const;
  let requestIds = 0;
  const request = (url: string, type: string, from: object) =>
    fake.fireSendHeaders({ tabId: TAB, requestId: `r${++requestIds}`, url, type, ...from });
  const signalState = { type: "signal-state", source: "this-extension", readTracking: "active", value: true };

  async function loadA(): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: A });
    await request(A, "main_frame", { frameId: 0, documentLifecycle: "active" });
    await fake.fireCommitted({ tabId: TAB, frameId: 0, url: A, documentId: "DOC_A" });
    await fake.sendFromTab(TAB, signalState, { frameId: 0, documentId: "DOC_A", documentLifecycle: "active" });
    await request("https://cdn.shop-a.example/a.js", "script", { frameId: 0, documentId: "DOC_A", documentLifecycle: "active" });
  }

  async function prerenderB(): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: TAB, url: B, parentFrameId: -1, ...prerendering });
    await request(B, "main_frame", prerendering);
    await fake.fireCommitted({ tabId: TAB, url: B, parentFrameId: -1, documentId: "DOC_B", ...prerendering });
    await fake.sendFromTab(TAB, signalState, { documentId: "DOC_B", ...prerendering });
    await request("https://www.google-analytics.com/g/collect?v=2", "ping", { documentId: "DOC_B", ...prerendering });
    // A frame of the prerendered page, and a request from inside it.
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 7, parentFrameId: 6, url: "https://js.stripe.com/frame", documentLifecycle: "prerender" });
    await request("https://js.stripe.com/frame", "sub_frame", { frameId: 7, parentFrameId: 6, documentLifecycle: "prerender" });
    await fake.fireCommitted({ tabId: TAB, frameId: 7, parentFrameId: 6, url: "https://js.stripe.com/frame", documentId: "DOC_FRAME", parentDocumentId: "DOC_B", documentLifecycle: "prerender" });
    await request("https://m.stripe.com/6", "xmlhttprequest", { frameId: 7, documentId: "DOC_FRAME", documentLifecycle: "prerender" });
  }

  async function showB(): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: B, documentLifecycle: "active" });
    await fake.fireCommitted({ tabId: TAB, frameId: 0, url: B, documentId: "DOC_B", documentLifecycle: "active" });
    await request("https://www.google-analytics.com/g/collect?v=2&after=1", "ping", { frameId: 0, documentId: "DOC_B", documentLifecycle: "active" });
  }

  type Obs = {
    context: { finalUrl: string; loadObserved?: boolean; incompleteReasons?: string[] };
    signal: { source: string; totalRequestCount: number };
    network: { url: string }[];
  };
  const observations = async () => (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as Obs;

  it("keeps what the prerender did off the page on screen", async () => {
    await loadA();
    await prerenderB();
    await settle();
    const obs = await observations();
    expect(obs.network.map((o) => o.url)).toEqual([A, "https://cdn.shop-a.example/a.js"]);
    expect(obs.signal.totalRequestCount).toBe(2);
  });

  it("hands the prerender's capture to the page when it is shown, and keeps what it does after", async () => {
    // Before the fix the activation's reset retired the prerendered document as one of A's,
    // so the page shown had no requests and no signal report, and the view stayed pending.
    await loadA();
    await prerenderB();
    await showB();
    await settle();
    const obs = await observations();
    expect(obs.context.finalUrl).toBe(B);
    expect(obs.context.loadObserved).toBe(true);
    expect(obs.context.incompleteReasons).toEqual([]);
    expect(obs.signal.source).toBe("this-extension");
    expect(obs.network.map((o) => o.url)).toEqual([
      B,
      "https://www.google-analytics.com/g/collect?v=2",
      "https://js.stripe.com/frame",
      "https://m.stripe.com/6",
      "https://www.google-analytics.com/g/collect?v=2&after=1",
    ]);
    expect(obs.signal.totalRequestCount).toBe(5);
  });

  it("drops a prerender's frame's unload writes on the page after, as any frame's", async () => {
    await loadA();
    await prerenderB();
    await showB();
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: A });
    await fake.fireCommitted({ tabId: TAB, frameId: 0, url: A, documentId: "DOC_A2" });
    await request("https://m.stripe.com/6?unload=1", "beacon", { frameId: 7, documentId: "DOC_FRAME", documentLifecycle: "pending_deletion" });
    await settle();
    expect((await observations()).network.map((o) => o.url)).toEqual([]);
  });

  it("says the capture is incomplete when the worker that held the prerender stopped", async () => {
    await loadA();
    await prerenderB();
    await new Promise((r) => setTimeout(r, 1_300));
    fake.reclaimWorker();
    vi.resetModules();
    await import("../src/background/sw.js");
    await showB();
    await settle();
    const obs = await observations();
    expect(obs.context.incompleteReasons).toContain("prerender-lost");
    expect(obs.network.map((o) => o.url)).toEqual(["https://www.google-analytics.com/g/collect?v=2&after=1"]);
  });

  it("says so too when the worker stopped before the prerendered page committed", async () => {
    await loadA();
    await fake.fireBeforeNavigate({ tabId: TAB, url: B, parentFrameId: -1, ...prerendering });
    await request(B, "main_frame", prerendering);
    await new Promise((r) => setTimeout(r, 1_300));
    fake.reclaimWorker();
    vi.resetModules();
    await import("../src/background/sw.js");
    await fake.fireCommitted({ tabId: TAB, url: B, parentFrameId: -1, documentId: "DOC_B", ...prerendering });
    await fake.sendFromTab(TAB, signalState, { documentId: "DOC_B", ...prerendering });
    await showB();
    await settle();
    expect((await observations()).context.incompleteReasons).toContain("prerender-lost");
  });

  it("leaves a normal navigation's capture complete", async () => {
    await loadA();
    await prerenderB();
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: "https://www.other.example/" });
    await request("https://www.other.example/", "main_frame", { frameId: 0, documentLifecycle: "active" });
    await fake.fireCommitted({ tabId: TAB, frameId: 0, url: "https://www.other.example/", documentId: "DOC_C" });
    await settle();
    const obs = await observations();
    expect(obs.context.incompleteReasons).toEqual([]);
    expect(obs.network.map((o) => o.url)).toEqual(["https://www.other.example/"]);
  });
});

describe("a page restored from the back/forward cache", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  // The events in the order Chrome 155 sends them for P1, then P2, then back to P1 restored
  // from the back/forward cache: the restore commits P1's own document again, with no
  // request and no content-script report.
  const TAB = 96;
  const P1 = "https://www.shop-b.example/";
  const P2 = "https://www.shop-b.example/cart/";
  const P3 = "https://www.shop-b.example/help/";
  const settle = () => new Promise((r) => setTimeout(r, 200));
  let requestIds = 0;
  const request = (url: string, type: string, from: object) =>
    fake.fireSendHeaders({ tabId: TAB, requestId: `b${++requestIds}`, url, type, ...from });
  const signalState = { type: "signal-state", source: "this-extension", readTracking: "active", value: true };

  async function load(url: string, documentId: string): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url });
    await request(url, "main_frame", { frameId: 0, documentLifecycle: "active" });
    await fake.fireCommitted({ tabId: TAB, frameId: 0, url, documentId });
    await fake.sendFromTab(TAB, signalState, { frameId: 0, documentId, documentLifecycle: "active" });
    await request(`${url}app.js`, "script", { frameId: 0, documentId, documentLifecycle: "active" });
  }

  type Obs = {
    context: { finalUrl: string; loadObserved?: boolean; restoredFromCache?: boolean };
    signal: { source: string; propertyValue: unknown; totalRequestCount: number };
    network: { url: string }[];
    confirmationNotice: string;
    confirmationText?: string;
  };
  const observations = async () => (await fake.sendFromPopup({ type: "get-observations", tabId: TAB })) as Obs;
  // A miss is the last timed scan's unless `final` says otherwise.
  const confirmation = (documentId: string, state: "detected" | "not-detected" | "not-checked", final = state !== "detected") =>
    fake.sendFromTab(
      TAB,
      {
        type: "confirmation-notice",
        state,
        evidence: state === "detected" ? "Shop Opt-Out Request Honored Footer" : null,
        phrase: state === "detected" ? "Opt-Out Request Honored" : null,
        patternIndex: state === "detected" ? 0 : null,
        final,
      },
      { frameId: 0, documentId, documentLifecycle: "active" },
    );

  it("stays undetermined through a miss until the last timed scan reports one", async () => {
    await load(P1, "DOC_P1");
    await confirmation("DOC_P1", "not-detected", false);
    await confirmation("DOC_P1", "not-detected", false);
    await settle();
    expect((await observations()).confirmationNotice).toBe("indeterminate");
    await confirmation("DOC_P1", "not-detected", true);
    await settle();
    expect((await observations()).confirmationNotice).toBe("not-detected");
  });

  it("records a page whose scan was turned off as not checked, not as a miss", async () => {
    await load(P1, "DOC_P1");
    await confirmation("DOC_P1", "not-checked");
    await settle();
    expect((await observations()).confirmationNotice).toBe("not-checked");
  });

  it("keeps a match against a later miss, and gives the page's words to the view", async () => {
    await load(P1, "DOC_P1");
    await confirmation("DOC_P1", "detected");
    await confirmation("DOC_P1", "not-detected", true);
    await settle();
    const obs = await observations();
    expect(obs.confirmationNotice).toBe("detected");
    expect(obs.confirmationText).toBe("Opt-Out Request Honored");
  });

  it("upgrades a page the timed scans missed when the watcher finds the notice later", async () => {
    await load(P1, "DOC_P1");
    await confirmation("DOC_P1", "not-detected", true);
    await confirmation("DOC_P1", "detected");
    await settle();
    const obs = await observations();
    expect(obs.confirmationNotice).toBe("detected");
    expect(obs.confirmationText).toBe("Opt-Out Request Honored");
  });

  it("says the load was not observed, and keeps the page's own signal report", async () => {
    // Before, the reset left an empty capture that no report would ever fill, so the view
    // stayed pending, and the status read "signal is not set".
    await load(P1, "DOC_P1");
    await load(P2, "DOC_P2");
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: P1 });
    await fake.fireCommitted({ tabId: TAB, frameId: 0, url: P1, documentId: "DOC_P1" });
    await request("https://www.shop-b.example/api/after", "xmlhttprequest", { frameId: 0, documentId: "DOC_P1", documentLifecycle: "active" });
    await settle();
    const obs = await observations();
    expect(obs.context.finalUrl).toBe(P1);
    expect(obs.context.loadObserved).toBe(false);
    expect(obs.context.restoredFromCache).toBe(true);
    expect(obs.signal.source).toBe("this-extension");
    expect(obs.signal.propertyValue).toBe(true);
    expect(obs.network.map((o) => o.url)).toEqual(["https://www.shop-b.example/api/after"]);
  });

  it("keeps the result of the restored page's confirmation scan", async () => {
    // The scan runs as a page loads, and a restored page is resumed, so no scan reports
    // again. Before, the row stayed at "checking" for as long as the tab was on the page.
    await load(P1, "DOC_P1");
    await confirmation("DOC_P1", "detected");
    await load(P2, "DOC_P2");
    await confirmation("DOC_P2", "not-detected");
    expect((await observations()).confirmationNotice).toBe("not-detected");
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: P1 });
    await fake.fireCommitted({ tabId: TAB, frameId: 0, url: P1, documentId: "DOC_P1" });
    await settle();
    const obs = await observations();
    expect(obs.context.restoredFromCache).toBe(true);
    expect(obs.confirmationNotice).toBe("detected");
    expect(obs.confirmationText).toBe("Opt-Out Request Honored");
  });

  it("treats a page loaded again, with a new document, as a normal load", async () => {
    await load(P1, "DOC_P1");
    await load(P2, "DOC_P2");
    await load(P1, "DOC_P1_AGAIN");
    await settle();
    const obs = await observations();
    expect(obs.context.loadObserved).toBe(true);
    expect(obs.context.restoredFromCache).toBeUndefined();
    expect(obs.signal.totalRequestCount).toBe(2);
  });

  it("does not carry the restore to the page after it", async () => {
    await load(P1, "DOC_P1");
    await load(P2, "DOC_P2");
    await fake.fireBeforeNavigate({ tabId: TAB, frameId: 0, url: P1 });
    await fake.fireCommitted({ tabId: TAB, frameId: 0, url: P1, documentId: "DOC_P1" });
    await load(P3, "DOC_P3");
    await settle();
    const obs = await observations();
    expect(obs.context.loadObserved).toBe(true);
    expect(obs.context.restoredFromCache).toBeUndefined();
  });

  it("drops what a cached page two pages back sends, as the page before's", async () => {
    // Only the page left last has its documents retired, so a cached page further back
    // was counted on the page on screen.
    await load(P1, "DOC_P1");
    await load(P2, "DOC_P2");
    await load(P3, "DOC_P3");
    await request("https://www.google-analytics.com/g/collect?late=1", "ping", { frameId: 0, documentId: "DOC_P1", documentLifecycle: "cached" });
    await fake.sendFromTab(TAB, { type: "delivery-gap" }, { frameId: 0, documentId: "DOC_P1", documentLifecycle: "cached" });
    await settle();
    const obs = (await observations()) as Obs & { context: { incompleteReasons?: string[] } };
    expect(obs.network.map((o) => o.url)).toEqual([P3, `${P3}app.js`]);
    expect(obs.context.incompleteReasons).toEqual([]);
  });
});

describe("a top-level navigation that ends without a commit leaves the page on screen its record", () => {
  // A link that ends as a download, a 204 or a Stop: Chrome fires onBeforeNavigate, which
  // resets the tab, and the navigation ends as net::ERR_ABORTED with the page still showing.
  beforeEach(async () => {
    await loadWorker();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const SIGNED = [{ name: "Sec-GPC", value: "1" }];
  const A = "https://www.example-news.com/story";
  const AD = "https://ad.doubleclick.net/pixel";
  type Got = {
    context: { finalUrl: string; topSite: string; scanId?: string };
    network: { url: string }[];
    tallies: { totalRequests: number; adCookieKeys: string[] };
  };
  const observations = async (tab: number) => (await fake.sendFromPopup({ type: "get-observations", tabId: tab })) as Got;

  async function loadA(tab: number): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: tab, frameId: 0, url: A });
    await fake.fireSendHeaders({ tabId: tab, frameId: 0, requestId: `a-${tab}`, url: A, type: "main_frame", requestHeaders: SIGNED });
    await fake.fireCommitted({ tabId: tab, frameId: 0, url: A, documentId: "DA" });
    await adRequest(tab, "px-1");
    await settle();
  }
  async function adRequest(tab: number, requestId: string): Promise<void> {
    await fake.fireSendHeaders({ tabId: tab, frameId: 0, documentId: "DA", requestId, url: AD, type: "image", requestHeaders: SIGNED });
    await fake.fireHeadersReceived({
      tabId: tab, frameId: 0, documentId: "DA", requestId, url: AD, statusCode: 200, type: "image",
      responseHeaders: [{ name: "Set-Cookie", value: `IDE=${requestId}; Domain=.doubleclick.net; Path=/; Max-Age=3600` }],
    });
  }
  async function abandoned(tab: number, url: string, requestId: string): Promise<void> {
    await fake.fireBeforeNavigate({ tabId: tab, frameId: 0, url });
    await fake.fireSendHeaders({ tabId: tab, frameId: 0, requestId, url, type: "main_frame", requestHeaders: SIGNED });
  }

  it("page A keeps its counts, its address and its scan after a download, and counts what it does next", async () => {
    await loadA(80);
    // The cookie's jar check answers first: a key still waiting is shown by no reader.
    await jarAnswered(80);
    const before = await observations(80);
    expect(before.tallies.totalRequests).toBe(2);
    expect(before.tallies.adCookieKeys).toEqual(["IDE\u0000.doubleclick.net"]);
    expect(before.network.map((r) => r.url)).toEqual([A, AD]);

    await abandoned(80, "https://www.example-news.com/report.pdf", "zip");
    await fake.fireNavigationError({ tabId: 80, frameId: 0, url: "https://www.example-news.com/report.pdf", error: "net::ERR_ABORTED" });
    await settle();

    const after = await observations(80);
    expect(after.context.finalUrl).toBe(A);
    expect(after.context.topSite).toBe("www.example-news.com");
    expect(after.context.scanId).toBe(before.context.scanId);
    expect(after.tallies.totalRequests).toBe(2);
    expect(after.tallies.adCookieKeys).toEqual(before.tallies.adCookieKeys);
    expect(after.network.map((r) => r.url)).toEqual([A, AD]);

    // A's document is no longer retired: its next request is A's again.
    await adRequest(80, "px-2");
    await settle();
    expect((await observations(80)).tallies.totalRequests).toBe(3);
  });

  it("keeps the next page's navigation when the abort of the one it replaced arrives after its start", async () => {
    await loadA(81);
    const C = "https://www.example-shop.com/";
    await abandoned(81, "https://www.example-news.com/b", "b");
    await abandoned(81, C, "c");
    await fake.fireNavigationError({ tabId: 81, frameId: 0, url: "https://www.example-news.com/b", error: "net::ERR_ABORTED" });
    await fake.fireCommitted({ tabId: 81, frameId: 0, url: C, documentId: "DC" });
    await settle();
    const got = await observations(81);
    expect(got.context.finalUrl).toBe(C);
    expect(got.network.map((r) => r.url)).toEqual([C]);
    expect(got.tallies.adCookieKeys).toEqual([]);
  });

  it("gives A its record back when both navigations that replaced each other end without a commit", async () => {
    await loadA(82);
    await abandoned(82, "https://www.example-news.com/b", "b");
    await abandoned(82, "https://www.example-news.com/c", "c");
    await fake.fireNavigationError({ tabId: 82, frameId: 0, url: "https://www.example-news.com/b", error: "net::ERR_ABORTED" });
    await fake.fireNavigationError({ tabId: 82, frameId: 0, url: "https://www.example-news.com/c", error: "net::ERR_ABORTED" });
    await settle();
    const got = await observations(82);
    expect(got.context.finalUrl).toBe(A);
    expect(got.network.map((r) => r.url)).toEqual([A, AD]);
  });

  it("starts the next page afresh after an abandoned navigation, and holds nothing of A past its commit", async () => {
    await loadA(83);
    await abandoned(83, "https://www.example-news.com/report.pdf", "zip");
    await fake.fireNavigationError({ tabId: 83, frameId: 0, url: "https://www.example-news.com/report.pdf", error: "net::ERR_ABORTED" });
    const C = "https://www.example-shop.com/";
    await abandoned(83, C, "c");
    await fake.fireCommitted({ tabId: 83, frameId: 0, url: C, documentId: "DC" });
    await settle();
    let got = await observations(83);
    expect(got.context.finalUrl).toBe(C);
    expect(got.network.map((r) => r.url)).toEqual([C]);
    // A navigation from C that is abandoned leaves C, not A.
    await abandoned(83, "https://www.example-shop.com/file.zip", "zip2");
    await fake.fireNavigationError({ tabId: 83, frameId: 0, url: "https://www.example-shop.com/file.zip", error: "net::ERR_ABORTED" });
    await settle();
    got = await observations(83);
    expect(got.context.finalUrl).toBe(C);
    expect(got.network.map((r) => r.url)).toEqual([C]);
  });

  it("a real error leaves its error page, and an abort after it restores nothing older", async () => {
    await loadA(84);
    const bad = "https://gpc-check.invalid/";
    await abandoned(84, bad, "bad");
    await fake.fireNavigationError({ tabId: 84, frameId: 0, url: bad, error: "net::ERR_NAME_NOT_RESOLVED" });
    await abandoned(84, "https://www.example-news.com/report.pdf", "zip");
    await fake.fireNavigationError({ tabId: 84, frameId: 0, url: "https://www.example-news.com/report.pdf", error: "net::ERR_ABORTED" });
    await settle();
    const got = (await observations(84)) as Got & { context: { loadError?: string | null } };
    expect(got.context.finalUrl).toBe(bad);
    expect(got.context.loadError).toBe("net::ERR_NAME_NOT_RESOLVED");
  });
});

describe("a batch of queued changes", () => {
  beforeEach(async () => {
    await loadWorker();
  });

  it("applies and writes the changes after one that throws", async () => {
    const { updateTabState, settleTab, getTabState } = await import("../src/background/state.js");
    await updateTabState(85, (s) => {
      s.finalUrl = "https://www.example.com/first";
    });
    await updateTabState(85, () => {
      throw new Error("a change that fails");
    });
    await updateTabState(85, (s) => {
      s.topSite = "www.example.com";
    });
    await settleTab(85);
    const s = await getTabState(85);
    expect(s.finalUrl).toBe("https://www.example.com/first");
    expect(s.topSite).toBe("www.example.com");
    await new Promise((r) => setTimeout(r, 50));
    const stored = fake.sessionStore()["tab:85"] as { topSite: string };
    expect(stored.topSite).toBe("www.example.com");
  });
});

describe("who may ask for a tab's record or change settings", () => {
  // Only this extension's pages: the popup and the side panel (no tab), or an extension page
  // open in a tab. A content script gets at most its own tab's record.
  beforeEach(async () => {
    await loadWorker();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    const url = "https://www.example-news.com/";
    await fake.fireBeforeNavigate({ tabId: 7, frameId: 0, url });
    await fake.fireSendHeaders({ tabId: 7, frameId: 0, requestId: "doc-7", url, type: "main_frame", requestHeaders: [{ name: "Sec-GPC", value: "1" }] });
    await fake.fireCommitted({ tabId: 7, frameId: 0, url, documentId: "D7" });
    await new Promise((r) => setTimeout(r, 200));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  type Got = { context: { topSite: string } } | null;
  const PAGE = { frameId: 0, documentId: "D8", url: "https://www.example-shop.com/" };

  it("answers the popup and an extension page open in a tab for any tab", async () => {
    expect(((await fake.sendFromPopup({ type: "get-observations", tabId: 7 })) as Got)?.context.topSite).toBe("www.example-news.com");
    const inTab = (await fake.sendFromTab(9, { type: "get-observations", tabId: 7 }, { url: "chrome-extension://fake-extension/popup.html?host=panel" })) as Got;
    expect(inTab?.context.topSite).toBe("www.example-news.com");
  });

  it("answers a content script for its own tab only", async () => {
    expect(await fake.sendFromTab(8, { type: "get-observations", tabId: 7 }, PAGE)).toBeNull();
    // An address that only mentions the extension's is not under it.
    const spoof = { ...PAGE, url: "https://www.example-shop.com/?chrome-extension://fake-extension/" };
    expect(await fake.sendFromTab(8, { type: "get-observations", tabId: 7 }, spoof)).toBeNull();
    const own = { frameId: 0, documentId: "D7", url: "https://www.example-news.com/" };
    expect(((await fake.sendFromTab(7, { type: "get-observations", tabId: 7 }, own)) as Got)?.context.topSite).toBe("www.example-news.com");
    expect(((await fake.sendFromTab(7, { type: "get-observations" }, own)) as Got)?.context.topSite).toBe("www.example-news.com");
  });

  it("acts on settings-changed from an extension page and not from a content script", async () => {
    // Sending is on by default. Remove the header rule behind the worker's back: only a
    // reconcile, which settings-changed asks for, puts it back.
    await fake.sendFromPopup({ type: "settings-changed" });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(true);
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [1] });
    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(false);

    await fake.sendFromTab(8, { type: "settings-changed" }, PAGE);
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(false);

    await fake.sendFromTab(9, { type: "settings-changed" }, { url: "chrome-extension://fake-extension/popup.html" });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.dynamicRules().some((r) => r.id === 1)).toBe(true);
  });
});
