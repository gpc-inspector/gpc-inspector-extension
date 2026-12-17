// SPDX-License-Identifier: GPL-3.0-only
import { describe, it, expect } from "vitest";
import messagesJson from "../public/_locales/en/messages.json" with { type: "json" };
import { redact, sealBundle, SCHEMA_VERSION } from "@gpc-inspector/schema";
import type { EvidenceBundle, ObservationSet } from "@gpc-inspector/schema";
import {
  EXPORT_BUTTONS,
  exportFile,
  openPendingExport,
  type ExportMakers,
} from "../src/ui/export-screen.js";
import { summaryMarkdown, type Translate } from "../src/ui/summary-markdown.js";
import { buildReport } from "../src/ui/feedback.js";
import { getClassifier, getFunctionalCookies, getOwnerNames } from "../src/background/classifier.js";
import { classifiedInput } from "../src/ui/view-input.js";
import { buildPopupView } from "../src/ui/view-model.js";
import { FIXTURES } from "../harness/fixtures.mjs";

/**
 * The download screen's three buttons. Cookie values reach a file only from the button that
 * says so, and each opening of the screen saves the record it was opened with.
 */

// The harness's ad-dense page (harness/fixtures.mjs), with a secret in every cookie value
// and one more query parameter on a request address, so a leak is a substring and not a
// guess.
const SECRET = "sess_9f8e7d6c5b4a";
const QUERY = "uid=tok_31415926";

function capture(): ObservationSet {
  const page = FIXTURES["heavy"]?.();
  if (!page) throw new Error("no heavy fixture");
  const obs = JSON.parse(JSON.stringify(page).replaceAll('"REDACTED"', JSON.stringify(SECRET))) as ObservationSet;
  const [first, ...rest] = obs.network;
  const url = `${first!.url}${first!.url.includes("?") ? "&" : "?"}${QUERY}`;
  return { ...obs, network: [{ ...first!, url }, ...rest] };
}

const messages = messagesJson as unknown as Record<string, { message: string; placeholders?: Record<string, { content: string }> }>;
const t: Translate = (key, substitution) => {
  const entry = messages[key];
  if (entry === undefined) return "";
  const subs = substitution === undefined ? [] : typeof substitution === "string" ? [substitution] : substitution;
  let out = entry.message;
  for (const [name, def] of Object.entries(entry.placeholders ?? {})) {
    const index = Number(def.content.replace("$", "")) - 1;
    out = out.replaceAll(`$${name.toUpperCase()}$`, subs[index] ?? "");
  }
  return out;
};

/** As popup.ts makes the files: its sealer's masking, and the summary of the Overview's view. */
const makers: ExportMakers = {
  seal: (obs, masked): Promise<EvidenceBundle> => {
    const observations = masked ? redact(obs) : obs;
    return sealBundle({
      schemaVersion: SCHEMA_VERSION,
      scanId: obs.context.scanId ?? "none",
      createdAt: obs.context.capturedAt,
      provenance: {
        schemaVersion: SCHEMA_VERSION, ruleSetVersion: "1.0.0", ruleSetHash: "",
        listSource: "disconnect", listVersion: "test", listHash: "",
      },
      redacted: masked ? "redacted" : "unmasked",
      observations,
      findings: [],
    });
  },
  summary: (obs, bundle) => {
    const functional = getFunctionalCookies();
    const input = classifiedInput(obs, {
      classifier: getClassifier(),
      owners: getOwnerNames(),
      isListedFunctional: (name) => functional.lists(name),
    });
    const view = buildPopupView({ ...input, pending: false, sendingSignal: true, signalKnown: true, checkWellKnownEnabled: true });
    return summaryMarkdown(view, t, {
      extensionVersion: "1.0.0",
      list: "disconnect test",
      capturedAt: bundle.createdAt,
      scanId: bundle.scanId,
      recordHash: bundle.bundleHash,
      limitationsUrl: "https://example.org/limitations",
    });
  },
};

const button = (id: string) => {
  const b = EXPORT_BUTTONS.find((x) => x.id === id);
  if (b === undefined) throw new Error(`no button ${id}`);
  return b;
};

describe("each button saves its own file", () => {
  it("the summary button saves the Markdown summary", async () => {
    const out = await exportFile(openPendingExport(capture()), button("export-summary").file, makers);
    expect(out.type).toBe("text/markdown");
    expect(out.name).toMatch(/^gpc-inspector-summary-example-news\.com-\d{4}-\d{2}-\d{2}\.md$/);
    expect(out.text).toContain("# GPC Inspector findings for");
  });

  it("the log button saves the record without values", async () => {
    const out = await exportFile(openPendingExport(capture()), button("export-save").file, makers);
    expect(out.type).toBe("application/json");
    expect(out.name).toMatch(/^gpc-inspector-log-example-news\.com-\d{4}-\d{2}-\d{2}\.json$/);
    const bundle = JSON.parse(out.text) as EvidenceBundle;
    expect(bundle.redacted).toBe("redacted");
    expect(out.text).not.toContain(SECRET);
    expect(out.text).not.toContain(QUERY);
  });

  it("only the values button saves the record with values, and says so in its name", async () => {
    const out = await exportFile(openPendingExport(capture()), button("export-save-values").file, makers);
    expect(out.type).toBe("application/json");
    expect(out.name).toMatch(/^gpc-inspector-log-example-news\.com-\d{4}-\d{2}-\d{2}-sensitive\.json$/);
    const bundle = JSON.parse(out.text) as EvidenceBundle;
    expect(bundle.redacted).toBe("unmasked");
    expect(out.text).toContain(SECRET);
    expect(out.text).toContain(QUERY);
  });

  it("names one scan in all three files", async () => {
    const obs = capture();
    const { scanId: _dropped, ...context } = obs.context;
    const pending = openPendingExport({ ...obs, context }, () => "scan-1");
    for (const b of EXPORT_BUTTONS) {
      const out = await exportFile(pending, b.file, makers);
      expect(out.text).toContain("scan-1");
    }
  });

  it("has the values button last, and the summary first", () => {
    expect(EXPORT_BUTTONS.map((b) => b.id)).toEqual(["export-summary", "export-save", "export-save-values"]);
  });

  it("has a label and a hint in the messages for every button", () => {
    for (const b of EXPORT_BUTTONS) {
      expect(messages[b.labelKey]?.message).toBeTruthy();
      expect(messages[b.hintKey]?.message).toBeTruthy();
    }
  });
});

describe("cookie values never reach the summary", () => {
  it("holds no value and no query string, from a record that has both", async () => {
    const obs = capture();
    // Not vacuous: the record holds the secret, and the summary names cookies.
    expect(JSON.stringify(obs)).toContain(SECRET);
    const out = await exportFile(openPendingExport(obs), "summary", makers);
    expect(out.text).toContain("`IDE`");
    expect(out.text).not.toContain(SECRET);
    expect(out.text).not.toContain(QUERY);
  });

  it("names the hash of the masked record in its footer", async () => {
    const pending = openPendingExport(capture());
    const summary = await exportFile(pending, "summary", makers);
    const masked = JSON.parse((await exportFile(pending, "record", makers)).text) as EvidenceBundle;
    expect(summary.text).toContain(masked.bundleHash);
  });
});

describe("the summary is made from the masked record", () => {
  // Two things masking removes that the summary shows a row for: the query of the address
  // the published file was served from (a same-site redirect can add one), and a
  // privacy-string parameter that is not a string, which can hold anything a vendor put in it.
  const FILE_TOKEN = "tok_wk_27182818";
  const WIRE_TOKEN = "tok_wire_16180339";

  function planted(): ObservationSet {
    const obs = capture();
    return {
      ...obs,
      wellKnown: { ...obs.wellKnown!, url: `${obs.wellKnown!.url}?src=${FILE_TOKEN}` },
      gpp: { ...obs.gpp!, invalidWire: [{ value: `DBAB~${WIRE_TOKEN}`, hosts: ["s.seedtag.com"], placeholder: false }] },
    };
  }

  it("keeps both out of the summary, the log and the finding report, and in the file with values", async () => {
    const pending = openPendingExport(planted());
    const summary = (await exportFile(pending, "summary", makers)).text;
    const log = (await exportFile(pending, "record", makers)).text;
    const sensitive = (await exportFile(pending, "record-with-values", makers)).text;
    // As the "Finding looks wrong" button builds its report: the masked bundle's record.
    const bundle = await makers.seal(pending.obs, true);
    const report = JSON.stringify(
      buildReport("https://github.com/example/repo", {
        kind: "finding",
        environment: { extensionVersion: "1.0.0", browser: "Chrome", os: "mac", listSource: "disconnect", listVersion: "test" },
        observations: bundle.observations,
        bundle,
      }),
    );
    for (const [name, text] of [["summary", summary], ["log", log], ["report", report]] as const) {
      expect({ name, file: text.includes(FILE_TOKEN), wire: text.includes(WIRE_TOKEN) }).toEqual({ name, file: false, wire: false });
    }
    expect(sensitive).toContain(FILE_TOKEN);
    expect(sensitive).toContain(WIRE_TOKEN);
    // The rows are still there, masked: the file's address, and the line for the value.
    expect(summary).toContain("`www.example-news.com/.well-known/gpc.json`");
    expect(summary).toContain("A request to s.seedtag.com carried a value that is not a GPP string: `[redacted]`");
  });
});

describe("a save can always be made again", () => {
  it("keeps nothing about what was saved, so no button can be left saying it was", () => {
    // A link hands the file to the browser, which never says whether it was saved or its
    // save dialog was cancelled. The opening holds the record and nothing else.
    expect(Object.keys(openPendingExport(capture()))).toEqual(["obs"]);
  });

  it("saves the same file again from the same opening", async () => {
    const pending = openPendingExport(capture());
    const first = await exportFile(pending, "record-with-values", makers);
    const again = await exportFile(pending, "record-with-values", makers);
    expect(again).toEqual(first);
  });

  it("saves the record it was opened with, not one from an earlier opening", async () => {
    const earlier = openPendingExport({ ...capture(), context: { ...capture().context, topSite: "earlier.example" } });
    await exportFile(earlier, "record-with-values", makers);
    const now = openPendingExport(capture());
    const out = await exportFile(now, "record", makers);
    expect(out.name).toContain("example-news.com");
    expect(JSON.parse(out.text).redacted).toBe("redacted");
  });
});
