# Changelog

All notable changes to GPC Inspector are recorded here, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow the rules in
docs/MAINTAINING.md: a patch version for fixes, `1.x.0` for features. Each version is a tag,
and its GitHub release carries the same notes.

## Unreleased

## 1.2.1 (2026-12-21)

### Changed

- The published-file check no longer requests `/.well-known/gpc.json` from Edge's Add-ons
  store, as it already did not from the Chrome Web Store. The popup shows a store's pages as
  ones it cannot inspect, so a reading there is never shown.
  ([#90](https://github.com/gpc-inspector/gpc-inspector-extension/pull/90))
- The Download findings screen, the finding report and a request kept while the extension
  was idle say "URL" and "query string/parameters" in place of "address", "query" and
  "query string". PRIVACY.md uses the same terms.
  ([#102](https://github.com/gpc-inspector/gpc-inspector-extension/pull/102))

### Fixed

- A cookie written with an expiry the browser ignores, such as `expires=0`, is now counted.
  The browser keeps such a cookie for the session, and the extension read the value as a
  date in the past and took the write for a deletion. Cookie dates and `Max-Age` are now read
  by the browser's own rules, in `Set-Cookie` headers and in scripts' writes, so some pages
  show more cookies than before.
  ([#107](https://github.com/gpc-inspector/gpc-inspector-extension/pull/107))
- A page whose monitoring script checks whether `XMLHttpRequest` was replaced could stay
  loading for as long as the extension was on. The extension's wrapper around
  `XMLHttpRequest.open` now reads as the browser's own method.
  ([#107](https://github.com/gpc-inspector/gpc-inspector-extension/pull/107))
- The line under each button on the Download findings screen, which says what its file
  holds, is drawn in the secondary text color. It measured 2.87:1 against its background in
  light mode and 3.40:1 in dark, below the 4.5:1 WCAG asks of text, and now measures 5.43:1
  and 6.15:1.
  ([#103](https://github.com/gpc-inspector/gpc-inspector-extension/pull/103))
- Masked exports now leave out three things they kept: the query of the address the
  published GPC file was served from, in the log, the summary and a finding report; a
  privacy-string parameter that is not a valid string, in the summary, which is now made
  from the masked record and shows `[redacted]` in its place; and every cookie value after
  the first in a `Set-Cookie` header that holds one cookie to a line.
  ([#99](https://github.com/gpc-inspector/gpc-inspector-extension/pull/99))
- The line under "Save log with sensitive information (JSON)" no longer says the file adds
  `Cookie` and `Authorization` header values, which no capture keeps. It says the file adds
  cookie values and full URLs including query strings/parameters, and that anyone with the
  file can sign in as you. PRIVACY.md and docs/LIMITATIONS.md are corrected the same way.
  ([#102](https://github.com/gpc-inspector/gpc-inspector-extension/pull/102))
- Findings copied for a "Finding looks wrong" report and cut to fit GitHub's limit now say
  they are an excerpt. They kept the `bundleHash` of the whole log, which a part of it can
  never match, so checking the paste made it look altered. An excerpt has `"excerpt": true`
  and no `bundleHash`, and `excerptOf` names the hash and scan of the file it came from.
  Findings that fit are still copied whole, and saved files do not change.
  ([#106](https://github.com/gpc-inspector/gpc-inspector-extension/pull/106))

## 1.2.0 (2026-11-11)

### Changed

- The loaded-by line under a vendor reads "loaded by the site" in place of "loaded by the
  site itself", matching "also by the site". The "Cannot determine" help for a vendor the
  site loaded says "the site's first-party JavaScript" in place of "the site's own
  JavaScript", and the First party panel says "this site's responses" in place of "this
  site's own responses".
  ([#82](https://github.com/gpc-inspector/gpc-inspector-extension/pull/82))
- The "beta" mark on the "GPC confirmation shown on page" row stands after the label, not
  after "yes", since it describes the check and not its answer. The saved summary writes it
  the same way: "GPC confirmation shown on page (beta): yes".
  ([#81](https://github.com/gpc-inspector/gpc-inspector-extension/pull/81))
- The Google Consent Mode row in Privacy strings counts denied consent types: its closed
  value reads "N of 4 consent types denied" in place of the granted count. A consent type
  the site never set is shown as not set and counted on neither side, since Google
  documents no default for it and its tags run unrestricted for one; only a denied type
  restricts them. When some consent types are set and others are not, a note under Consent
  types says so. The record is unchanged.
  ([#75](https://github.com/gpc-inspector/gpc-inspector-extension/pull/75))
- On a page where no Google tag ran, the Google Consent Mode row reads "not present", like
  the GPP, US Privacy and TCF rows, in place of "no Google tags". A Google tag here is Tag
  Manager or gtag.js. A page can run other Google scripts that have no Consent Mode, such as
  classic Google Analytics (ga.js), and the old value read as a contradiction there.
  ([#77](https://github.com/gpc-inspector/gpc-inspector-extension/pull/77))
- The three lists that ship inside the extension are refreshed: Disconnect's list from
  2026-08-14 to 2026-11-02, the Open Cookie Database from commit `749c37c` (2026-08-21) to
  `8181383` (2026-10-16), and the Public Suffix List from 2026-09-24 to 2026-10-31. Under
  Disconnect's new list, requests to `optimizely.com` read as Content rather than
  Advertising (`logx.optimizely.com` as Analytics), and requests to `ipify.org` as Content
  rather than Analytics, so they leave the advertising and analytics rows and counts. The
  Open Cookie Database now lists `AWSALBAPP-` and `aws-waf-token`, which the extension had
  added on its own; they are taken from the database.
  ([#74](https://github.com/gpc-inspector/gpc-inspector-extension/pull/74))

### Fixed

- A vendor's or a domain's panel marked a cookie "sent back" when another cookie of the same
  name went back to a different host of the vendor. The record now keeps the host each name
  went back to (`cookiesReturnedTo`, schema 1.45.0), and only a cookie whose domain covers
  that host is marked, in the popup, the side panel and the saved summary. A name carried on
  the request whose response set a cookie for that host was another cookie's, and marks
  neither. A record saved before this marks a name's cookie only where one cookie of the
  name could have gone; LIMITATIONS.md says when that can be wrong.
  ([#37](https://github.com/gpc-inspector/gpc-inspector-extension/issues/37), [#76](https://github.com/gpc-inspector/gpc-inspector-extension/pull/76), [#79](https://github.com/gpc-inspector/gpc-inspector-extension/pull/79))
- Requests a page asked the browser to fetch ahead of a click, with speculation rules or
  `<link rel=prefetch>`, were recorded as the page's own: counted in its totals and its
  domains, and a speculation-rules prefetch could stand for the page's document. Since
  1.1.0, one made after the page loaded also started the record over, empty, under the
  prefetched address, and the popup asked for a reload. They are now listed in a group of
  their own on the Requests tab, "Fetched ahead of a click", and count nowhere. A cookie one
  set counts on the page opened from it in the same tab, where Chrome reports none. The
  observation set marks them (`prefetch`, schema 1.46.0).
  ([#63](https://github.com/gpc-inspector/gpc-inspector-extension/issues/63), [#78](https://github.com/gpc-inspector/gpc-inspector-extension/pull/78))
- A page that decorated `__tcfapi`, `__gpp` or `__uspapi` (read the function, then assigned
  one that calls it) sent every call of the API into endless recursion until the stack
  overflowed, since every read handed back one shared wrapper that called whatever was
  assigned last. Each assigned function now has a wrapper of its own, a function read before
  a reassignment keeps calling the one current when it was read, and a call through such
  layers is recorded once.
  ([#83](https://github.com/gpc-inspector/gpc-inspector-extension/pull/83))
- Recording a consent API call or a dataLayer push could throw into the page's own call: a
  page whose `Error.prepareStackTrace` returned something other than a string made every
  consent API call throw, and a dataLayer push threw before the page's push ran. Every step
  of the recording is now guarded and the page's function is called regardless. A pushed
  object claiming a `length` is read only when that length is a small argument count, and a
  frozen or sealed dataLayer is left as it was and reported as not observable.
  ([#83](https://github.com/gpc-inspector/gpc-inspector-extension/pull/83))
- The headline count, the cookies under each vendor and domain, the Tag containers rows and
  the Requests tab's counted names decided between the visit with the signal on and the one
  with it off by whether anything owned the page property, while the tallies sort cookies by
  whether their request carried `Sec-GPC`. Two loads read the wrong side and said no
  cookies were set: one where the browser or another extension owns the property, reads
  false and no header went out, and one where the header went out and the property was
  missed. All of them now read the visit by one rule, the one the toolbar icon states: the
  signal was on when the page property read true or the request that fetched the page
  carried `Sec-GPC`.
  ([#84](https://github.com/gpc-inspector/gpc-inspector-extension/pull/84))
- A link that ended as a download, a response with no content, or a press of Stop reset the
  tab when the navigation started, and nothing gave the record back when it ended without a
  commit: the page still on screen lost its capture, what it did next was not counted, and
  the popup described the address it never went to. The record of the page on screen is now
  held until the navigation commits, and given back when it ends as an abort with no other
  navigation in flight. A commit, and a navigation that replaces one in flight, start the
  next page as before.
  ([#85](https://github.com/gpc-inspector/gpc-inspector-extension/pull/85))
- One change to a tab's record that failed when its batch was applied dropped the changes
  queued after it and the write that carried them. Each change is now applied on its own.
  ([#85](https://github.com/gpc-inspector/gpc-inspector-extension/pull/85))
- Copy on the Requests tab wrote each address with its query string and fragment, which can
  carry a session identifier, while it already left out cookie values for that reason. It
  now writes each address as the masked report does: without the query or fragment, a tag
  manager's container id aside. The `query-not-kept` mark on a row kept past a reclaim is
  gone from the copy, since no row's query is copied. PRIVACY.md says what Copy puts on the
  clipboard.
  ([#86](https://github.com/gpc-inspector/gpc-inspector-extension/pull/86))
- The worker answered a request for any tab's record, retained cookie values included, and
  a request to apply the settings, from any sender, a content script in any web page among
  them. Only the extension's own pages (the popup, the side panel, or an extension page open
  in a tab) may now ask for another tab's record or apply settings; a content script gets at
  most its own tab's record.
  ([#87](https://github.com/gpc-inspector/gpc-inspector-extension/pull/87))
- A vendor row, the Overview's GPC read lines and a Tag containers row said a vendor that
  asked for the GPP string was not told the reader's choice, on a page where the browser or
  another extension owns the property and it reads false, and the string was silent on GPC.
  The string told the truth there: the page read no signal. Whether a silent string told a
  vendor anything now follows what the page's scripts read, the property, as the
  gpc-vs-gpp finding already does, and no longer whether anything owns it.
  ([#88](https://github.com/gpc-inspector/gpc-inspector-extension/pull/88))

## 1.1.0 (2026-10-30)

### Changed

- The page property `navigator.globalPrivacyControl` reads true from the moment the
  extension loads, while "Send GPC" is on. With sending off, on a page nothing else owns the
  property, it is removed before the page's first script runs, so the page reads what the
  browser gives it (undefined in Chrome and Edge), and the extension counts no reads of it;
  the GPC read rows say so. In 1.0.3 the property read `false` with sending off. A browser's
  or another extension's property is wrapped and left at its value, as before, and the lock
  is still applied only while sending and the lock are both on. The observation set records
  the page's own value as "absent" with sending off (schema 1.43.0).
  ([#69](https://github.com/gpc-inspector/gpc-inspector-extension/pull/69), [#70](https://github.com/gpc-inspector/gpc-inspector-extension/pull/70))
- After an install, an update, a reload or a browser start, the extension brings every open
  `http` and `https` tab to the current setting without a reload: a page whose scripts run is
  sent the setting, and a page open before they could run is given them. Where that set the
  property after the page loaded, the popup says so in a line under the status, the GPC read
  rows say only later scripts are counted, and the `signal-not-read` finding is not made. The
  observation set records it (`propertySetLate`, schema 1.44.0). Frames with no address of
  their own, discarded tabs and browser pages are not reached; LIMITATIONS.md has the list.
  ([#70](https://github.com/gpc-inspector/gpc-inspector-extension/pull/70))

### Fixed

- A page that loaded in the moment after the extension was installed, updated, reloaded or
  started with the browser could read `navigator.globalPrivacyControl` as `false` while its
  requests carried `Sec-GPC: 1`, telling the site the reader had turned GPC off. Such a page
  now reads true with the header.
  ([#68](https://github.com/gpc-inspector/gpc-inspector-extension/issues/68), [#69](https://github.com/gpc-inspector/gpc-inspector-extension/pull/69), [#70](https://github.com/gpc-inspector/gpc-inspector-extension/pull/70))
- Where a load still gets one half of the signal and not the other, the popup names the half
  that was missing: "the header was sent, the page property was not set on this load", or
  the mirror at browser startup, each with the reload instruction, in place of "signal is not
  set". Each such load is counted, by the half it missed, and the two counts go on the bug
  report's settings line. The observation set records whether the request that fetched the
  page carried the header (`documentSigned`, schema 1.43.0).
  ([#69](https://github.com/gpc-inspector/gpc-inspector-extension/pull/69))
- The worker reads its script registration back after every change to the sending setting,
  as it reads the header rule back, and shows the `!` badge with a title saying the page
  property cannot be set when the browser did not keep it. Before, a dropped registration
  went unnoticed while the header kept going out.
  ([#69](https://github.com/gpc-inspector/gpc-inspector-extension/pull/69))
- With sending off, a page property another extension defined after this extension's
  scripts had run was reported as no signal: the popup said the signal was not set while the
  page read `true`. The page's report now names that owner and its value.
  ([#70](https://github.com/gpc-inspector/gpc-inspector-extension/pull/70))
- A page loaded in a newly opened tab, from a link that opens one, `window.open` or
  `chrome.tabs.create`, lost its own document request from the record: the browser sends that
  request before it reports the start of the navigation, and the record was reset at that
  report. The request is now on the Requests tab, the cookies its response set are counted,
  and whether it carried `Sec-GPC` is recorded.
  ([#71](https://github.com/gpc-inspector/gpc-inspector-extension/pull/71))

## 1.0.3 (2026-10-29)

### Changed

- The GPP row, the GPP conflict finding and the Read GPC lines read only the sections of a
  GPP string that apply: the one or two the site's consent tool names, or the string's only
  US section when it names none. When no section applies, when none is named and the string
  carries several, or when the one named is not in the string, the row says so and judges
  no section, and a vendor's GPP call is placed under "Cannot determine".
  ([#65](https://github.com/gpc-inspector/gpc-inspector-extension/pull/65))
- The "beta" mark, in Settings and on the confirmation row, is an outlined BETA chip, so it
  is not missed. Four settings have shorter lines under them, and the statement that the
  extension records observations and is not legal advice is now at the foot of Settings.
  ([#66](https://github.com/gpc-inspector/gpc-inspector-extension/pull/66))

## 1.0.2 (2026-10-28)

1.0.2 needs Chrome 119 or later, or Brave or Edge on Chromium 119 or later. 1.0.1 needed
114. A browser before 119 keeps the version it has and receives no more updates.

What you will notice:

- "GPC confirmation shown on page" appears only when the page shows a confirmation, with
  the page's words quoted and a "beta" tag. It no longer says "checking" or "no". A new
  setting turns the scan off.
- More confirmation wordings are recognized, and a negated line, such as "not detected",
  never counts.
- A confirmation inside an open shadow root, where web components draw consent dialogs, is
  read.
- The page is watched for a confirmation for as long as it is open, not for the first minute
  only.
- On a site where the browser limits the extension's access, the popup says so instead of
  asking for a reload. Settings says when the signal is not sent in private windows.
- When another extension replaces `navigator.globalPrivacyControl` after the page loads,
  the popup says another extension owns it and gives the value pages read.
- Frames that inherit the page's origin (`about:blank`, `srcdoc`, `blob:`) get the page
  property, and what scripts do there is recorded.
- A page that calls its consent API many times a second no longer slows down, and the
  extension uses less of the browser's time on busy pages.

### Added

- A setting, "Check page for messaging that the GPC or Opt-Out signal was honored", marked
  "beta", turns the confirmation notice scan on or off. On by default, as before. Off, the
  pages that load after it are not read for a confirmation, and the saved summary says the
  check was turned off. The observation set records such a page as `not-checked`
  (schema 1.42.0). The bug report's settings line carries it.
  ([#58](https://github.com/gpc-inspector/gpc-inspector-extension/pull/58))

### Changed

- "GPC confirmation shown on page" is drawn only when the page shows a confirmation, as
  "yes" with the page's words quoted under it and a "beta" tag. It is no longer drawn as
  "checking" or "no": a site may confirm in a dialog or on a settings page the extension
  cannot see. The hover text on "What this site did" says a confirmation is listed there
  when the page shows one. The saved summary says "not seen on this page", or "still
  checking when this file was saved". The observation set carries the matched words
  (`confirmationText`, schema 1.41.0).
  ([#50](https://github.com/gpc-inspector/gpc-inspector-extension/issues/50))
- The extension needs Chrome 119 or later (before, 114), the version from which the
  browser runs a registered script in frames that inherit the page's origin.
  ([#44](https://github.com/gpc-inspector/gpc-inspector-extension/issues/44))
- When a vendor shows "Cannot determine" because the site's own JavaScript read GPC and
  loaded the vendor, its hover text now says just that, and that whether the site passed
  the GPC value on to the vendor cannot be determined. Every "Cannot determine" hover text
  now says the vendor was not observed reading GPC "from the page", the words of the
  column's heading.
  ([#38](https://github.com/gpc-inspector/gpc-inspector-extension/pull/38))

### Fixed

- The confirmation state is no longer recorded as "not detected" after the first scan's miss
  while later scans and the watcher are still running. It stays undetermined until the
  timed scans end, so a summary saved during them no longer says none was seen.
  ([#50](https://github.com/gpc-inspector/gpc-inspector-extension/issues/50))
- The confirmation notice scan recognizes more wordings that name the signal and say it was
  detected or honored, among them "GPC signal detected", "GPC opt-out preference honored",
  "Opt-Out Preference Signal detected and honored" and the status text that consent tools
  document, and the lines "Your opt-out request has been honored." and "Your opt-out
  preference has been honored.". A negated line never counts: "Opt-Out Preference Signal
  not detected" under a "Global Privacy Control" heading counted as a confirmation before,
  and "No Opt-Out Preference Signal has been detected." did too.
  ([#48](https://github.com/gpc-inspector/gpc-inspector-extension/issues/48))
- The confirmation notice scan reads text inside open shadow roots, where web components
  draw consent dialogs, and watches them for changes like the rest of the page. Before, a
  notice inside a shadow root was never seen. Closed shadow roots stay unread. An element
  whose page script redefines its `localName`, as some bot checks' frames do, is read by the
  name the browser gives it and never stops the scan or the timer it runs on.
  ([#47](https://github.com/gpc-inspector/gpc-inspector-extension/issues/47),
  [#61](https://github.com/gpc-inspector/gpc-inspector-extension/pull/61))
- The confirmation notice scan watches the page for as long as it is open, not for the first
  minute only, so a notice that appears later, such as in a privacy settings dialog the
  reader opens, is seen. The watch stops once the page has been hidden for a minute and
  starts again when it is visible.
  ([#49](https://github.com/gpc-inspector/gpc-inspector-extension/issues/49))
- On a site the browser does not let the extension act on (its Site access setting is "On
  click" or "On specific sites", or a policy blocks the host), the popup says the extension
  was not allowed on the site when the page loaded and how to change that, and the toolbar
  icon is gray. Before, it said "reload the page to apply", which alone never helped there.
  Settings says when the signal is sent only on some sites, and when it is not sent in
  private windows because the extension is not allowed there.
  ([#45](https://github.com/gpc-inspector/gpc-inspector-extension/issues/45))
- When another extension's script replaces `navigator.globalPrivacyControl` after the page
  loads, the popup names another extension as the owner and the value pages read, and says
  reads could not be observed. Before, it kept saying the signal was set by this extension
  while pages read the other value, and their reads were no longer counted. A frame that
  loads later no longer overwrites what the top document reported.
  ([#46](https://github.com/gpc-inspector/gpc-inspector-extension/issues/46))
- With "Send GPC" on, `navigator.globalPrivacyControl` is set in frames with no address of
  their own: an `about:blank` frame filled by script, a `srcdoc` frame and a `blob:` frame.
  Before, scripts there read `undefined` while their requests carried `Sec-GPC: 1`, and
  their reads were not counted. Reads, cookie writes and consent calls there are now
  recorded like any other frame's, under the site the frame runs under.
  ([#44](https://github.com/gpc-inspector/gpc-inspector-extension/issues/44))
- On the HTTP Requests tab, a domain's row shows only whole cookie names and then "+N" for
  the rest, and the count is never cut off. Opening the domain lists every cookie name it
  set on one "Cookies set" line, above its requests. Before, long names could hide the
  count, and the names were spread across the requests that set them.
  ([#35](https://github.com/gpc-inspector/gpc-inspector-extension/issues/35))
- A page the reader comes back to, restored from the browser's back/forward cache, keeps
  the result of its confirmation notice scan. Before, the "GPC confirmation shown on page"
  row said "checking" for as long as the tab stayed on that page: the scan runs as a page
  loads, and a restored page is resumed, not loaded again.
  ([#41](https://github.com/gpc-inspector/gpc-inspector-extension/pull/41))
- The confirmation notice scan reads the whole of the page's text. Before, it stopped at
  200,000 characters, and a notice in the footer of a page with more text than that, such
  as a long feed, was reported as not shown.
  ([#41](https://github.com/gpc-inspector/gpc-inspector-extension/pull/41))
- When a vendor or a domain set two cookies of the same name for different domains, its
  panel now shows each cookie's domain after its name, as the row does, so you can tell
  which line is which. The saved summary names them the same way in its "sent back" and
  "removed" lines.
  ([#36](https://github.com/gpc-inspector/gpc-inspector-extension/issues/36))
- A page that calls its consent API in a tight loop no longer slows down. Each call was
  sent to the service worker as its own message. The first call of each kind is still sent
  at once, and later ones are merged and sent four times a second. A US Privacy, GPP or TCF
  payload equal to the last one is not sent again. The counts in the record are unchanged.
  ([#60](https://github.com/gpc-inspector/gpc-inspector-extension/pull/60))
- The toolbar icon is set only when its state changes. It was set again on every badge
  update and on every frame's report, and each set made the browser reload the images.
  That was most of the service worker's time on a busy page.
  ([#60](https://github.com/gpc-inspector/gpc-inspector-extension/pull/60))

## 1.0.1 (2026-10-18)

### Changed

- With "Send GPC" on, the page property `navigator.globalPrivacyControl` reads `true` even
  where the browser has it off, or another extension whose script ran first, so the page
  property agrees with the `Sec-GPC: 1` header. Before, the extension set the property only
  when nothing else had, and a page could read `false` while every request carried the
  header. Turning the setting off still never disables a signal the browser or another
  extension sets. The setting is now named "Send GPC".
  ([#31](https://github.com/gpc-inspector/gpc-inspector-extension/pull/31))

### Fixed

- A cookie is labeled "removed" only when the browser no longer holds it. Before, the label
  could stay when the site set the cookie again, when the browser kept the cookie, or when
  the removal named another cookie of the same name. The cookie was always counted and
  listed; only the label was wrong.
  ([#24](https://github.com/gpc-inspector/gpc-inspector-extension/issues/24),
  [#29](https://github.com/gpc-inspector/gpc-inspector-extension/pull/29))

## 1.0.0 (2026-10-12)

1.0.0 replaces 0.1.4, rewritten from the ground up. It shows you what a page did with your
Global Privacy Control (GPC) signal. It runs in Chrome, Brave and Edge, and everything the
extension observes stays on your device.

### Added

- On each page: whether the GPC signal was set, and who set it (the browser, this extension,
  or another extension).
- Whether the page showed a GPC confirmation notice.
- Whether the site publishes `/.well-known/gpc.json` and declares GPC support there.
- What was communicated to vendors through the Global Privacy Platform (GPP), US Privacy
  (USP), the Transparency & Consent Framework (TCF) and Google Consent Mode.
- Which vendors' scripts read GPC from the page.
- Which vendors set third-party cookies while your GPC signal was on, and whether each cookie
  was sent back to the vendor.
- The page's HTTP requests, by company and category, from Disconnect's public list.
- The findings in the popup or in the side panel, which follows you as you browse.
- The summary saved as a Markdown file, and the full log as JSON.
- A "Finding looks wrong" report, opened from the popup.

### Changed

- By default the extension sends the GPC signal when nothing else does: the `Sec-GPC` header
  on requests and the `navigator.globalPrivacyControl` property on pages. It can be turned
  off in Settings. Your setting for sending the signal carries over from 0.1.4.

### Known limits

- A finding is an observation, not a legal conclusion. A page with no findings may still
  share data in ways an extension cannot see. The full list is in
  [docs/LIMITATIONS.md](docs/LIMITATIONS.md).
- A cookie can carry the label "removed" while the browser still holds it
  ([#24](https://github.com/gpc-inspector/gpc-inspector-extension/issues/24)). Fixed under
  "Unreleased".
