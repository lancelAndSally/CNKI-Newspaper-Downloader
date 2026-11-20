# CNKI Newspaper Cross-Month Multi-Day Download Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a cross-month and cross-year mode that discovers a newspaper's real publication dates and serially downloads every lawfully accessible article PDF for the selected dates without making the user switch dates on the CNKI page.

**Architecture:** Keep the existing single-day path intact. Add pure date/range/context helpers, discover opaque date tokens from CNKI's same-origin year/date-tree responses, then stream one selected date at a time through a per-date scanner and the existing article download worker. Multi-day validity is tied to a newspaper-only fingerprint so changing the visible date is harmless while changing newspapers stops the task.

**Tech Stack:** Tampermonkey userscript, browser DOM and `GM_xmlhttpRequest`, JavaScript, Node.js built-in test runner.

**Spec:** `docs/superpowers/specs/2026-11-19-cnki-newspaper-multiday-design.md`

## Global Constraints

- Do not bypass login, payment, CAPTCHA, quota, institution permissions, or access controls.
- Reuse only opaque date tokens and official PDF controls returned by CNKI; never synthesize tokens, signatures, or PDF URLs.
- Keep all discovery, list-page reads, and downloads serial and retain the existing pacing/retry settings.
- Keep current single-day selection and single-item behavior unchanged.
- Limit one requested calendar range to 366 days and 120 actual publication dates; warn above 31 selected dates.
- Keep date tokens and signed article/PDF URLs in memory only; version 1 does not resume after a page reload.
- Keep the existing 50-list-page cap independently for each date.
- This directory is not a Git repository, so there are no commit steps.

## Review Focus

- Date tokens containing `+`, `/`, `=`, or `%` must remain opaque and be encoded exactly once in CNKI form bodies; Task 2 adds this test.
- Two different tokens for the same ISO date must stop discovery with a clear conflict error rather than selecting one; Task 2 adds this test.
- The same `sourceId` or article URL on two different dates must remain two items, while same-date pagination duplicates still merge; Task 1 adds this test.
- Changing the visible date must not stop a multi-day task, while changing `classid`, `py`, newspaper name, or detail URL must stop it; Task 1 adds this test.
- Login, payment, CAPTCHA, forbidden, quota, off-host, or persistent rate-limit responses must stop every later date, while an ordinary date/network failure must be recorded and allow the next date; Task 3 adds this test.

---

### Task 1: Date, range, newspaper-context, and cross-date identity model

**Files:**
- Create: `tests/multiday.test.js`
- Modify: `cnki-newspaper-pdf.user.js:39-86,399-489,596-614,947-1010,2554-2582`

**Interfaces:**
- Produces: `parseIsoDate(value) -> Date|null`, `normalizeDateRange(startDate, endDate, maxSpanDays) -> {startDate,endDate,startMs,endMs,spanDays}`, `buildPaperContext(root, pageContext) -> {detailUrl,classid,py,pname,paperFingerprint}`, `paperContextMatches(expected,current) -> boolean`, and date-aware `itemIdentityKeys(item, includeDate)`/`mergeItems(items, options)`.
- Preserves: existing `pageContextMatches(expected,current)` and default same-day `mergeItems(items)` behavior.

- [x] **Step 1: Write failing date/range tests**

  Add tests for strict UTC `YYYY-MM-DD`, invalid dates including `2025-02-29`, valid `2024-02-29`, reversed ranges, a cross-year range, the inclusive 366-day ceiling, and a 367-day rejection.

- [x] **Step 2: Run the focused tests and verify they fail**

  Run: `node --test --test-name-pattern='multi-day date|multi-day range' tests/multiday.test.js`

  Expected: FAIL because `parseIsoDate` and `normalizeDateRange` are not exported.

- [x] **Step 3: Implement and export the date/range helpers**

  Use UTC calendar arithmetic only; invalid or out-of-order input must raise `AssistantError('invalid_range', ...)`, and over-limit input must raise `AssistantError('range_too_large', ...)`.

- [x] **Step 4: Write failing newspaper-context and identity tests**

  Assert that visible-date changes preserve `paperContextMatches`, newspaper changes reject it, same-date duplicates merge, and identical `sourceId`/URL values on different dates remain separate when `{ includeDate: true }` is supplied.

- [x] **Step 5: Run the focused tests and verify they fail**

  Run: `node --test --test-name-pattern='paper context|cross-date identity' tests/multiday.test.js`

  Expected: FAIL because the newspaper-only context and date-aware identity mode do not exist.

- [x] **Step 6: Implement and export the context and identity helpers**

  `paperFingerprint` must include canonical detail URL, `classid`, `py`, and `pname`, but never visible date/dateToken. Date-aware keys must prefix source/article/download/fallback identity with the normalized ISO date.

- [x] **Step 7: Run focused and full tests**

  Run: `npm test`

  Expected: all existing tests plus the new Task 1 tests pass.

### Task 2: Discover real publication dates across months and years

**Files:**
- Modify: `tests/multiday.test.js`
- Create: `tests/fixtures/date-tree-2025.html`
- Create: `tests/fixtures/date-tree-2026.html`
- Modify: `cnki-newspaper-pdf.user.js:39-86,985-1126,2554-2582`

**Interfaces:**
- Consumes: `normalizeDateRange`, `buildPaperContext`, and `paperContextMatches` from Task 1.
- Produces: `buildYearGroupRequest(paperContext)`, `buildDateGroupRequest(paperContext, year)`, `extractAvailableDates(root, sourceYear)`, `selectAvailableDates(descriptors, range, maxDates)`, `discoverAvailableDates(paperContext, range, signal)`, and a reusable same-origin HTML form request helper.

- [x] **Step 1: Add failing request-builder tests**

  Assert exact HTTPS CNKI endpoints `/knavi/newspapers/year/group` and `/knavi/newspapers/data/group`, required fields `classid`, `py`, and `year`, rejection of missing paper fields/off-host bases, and no date-token construction.

- [x] **Step 2: Run the request-builder tests and verify they fail**

  Run: `node --test --test-name-pattern='date discovery request' tests/multiday.test.js`

  Expected: FAIL because the request builders are missing.

- [x] **Step 3: Implement and export the request builders**

  Return `{ endpoint, body }` where `body` is `URLSearchParams`; allow only CNKI HTTPS endpoints and retain the current detail page origin.

- [x] **Step 4: Add failing extraction/selection tests and fixtures**

  Cover cross-month and cross-year results, disabled/missing-token links, ascending sort, duplicate equality, conflicting same-date tokens, endpoints outside the requested range, special opaque tokens `A+B/C==%25`, the 120-date ceiling, and the warning threshold above 31 dates.

- [x] **Step 5: Run the extraction/selection tests and verify they fail**

  Run: `node --test --test-name-pattern='available publication dates|opaque date token|date token conflict' tests/multiday.test.js`

  Expected: FAIL because extraction and selection functions are missing.

- [x] **Step 6: Implement and export extraction/selection**

  Read ISO text plus the link's existing `value` attribute only. Return `{date,dateToken,year,month,selected:true,sourceYear}` records, reject conflicting tokens, and never silently truncate over-limit selections.

- [x] **Step 7: Implement `discoverAvailableDates`**

  Fetch only the years intersecting the validated range, wait at least `LIST_REQUEST_INTERVAL_MS` between year responses, parse each response with `parseHtmlDocument`, stop on access-control/off-host/context-change errors, and make cancellation abort the active request and prevent all later requests.

- [x] **Step 8: Run focused and full tests**

  Run: `npm test`

  Expected: all tests pass, including exact once-only encoding of special date tokens.

### Task 3: Stream each date through independent list scanning and article downloads

**Files:**
- Modify: `tests/multiday.test.js`
- Create: `tests/fixtures/date-articles-page-1.html`
- Create: `tests/fixtures/date-articles-page-2.html`
- Create: `tests/fixtures/date-articles-empty.html`
- Modify: `cnki-newspaper-pdf.user.js:985-1218,1903-2131`

**Interfaces:**
- Consumes: paper context and selected date descriptors from Tasks 1–2; existing `extractArticleItems`, `extractDirectPdfItems`, `processItemWithRetries`, pause/cancel state, and PDF/access-control decisions.
- Produces: `buildDateArticlesRequest(paperContext,dateDescriptor,pageIndex,pageSize)`, `scanDateArticles(paperContext,dateDescriptor,signal)`, `summarizeDateJob(job)`, and `runMultiDayQueue()`.

- [x] **Step 1: Add failing per-date request and pagination tests**

  Assert that each request carries its own unmodified date token, first-page response determines only that date's page count, a two-page date cannot contaminate the next date, and each date independently respects `MAX_LIST_PAGES`.

- [x] **Step 2: Run focused tests and verify they fail**

  Run: `node --test --test-name-pattern='per-date article request|per-date pagination' tests/multiday.test.js`

  Expected: FAIL because the explicit-date scanner does not exist.

- [x] **Step 3: Refactor the single-day list code into `buildDateArticlesRequest` and `scanDateArticles`**

  Keep `scanSelectedDate()` as a compatibility wrapper using the currently selected descriptor. For each explicit date, fetch page 1 first, derive that response's count, read later pages serially, assign the explicit ISO date to every article, and use `mergeItems(items,{includeDate:true})`.

- [x] **Step 4: Add failing multi-day state/ordering/error tests**

  Assert date-ascending/article-site ordering, empty-date continuation, ordinary date-error continuation, access-control global stop, no next-date request after cancel, pause blocking the next item/date, and aggregate `done/error/cancelled` counts.

- [x] **Step 5: Run focused tests and verify they fail**

  Run: `node --test --test-name-pattern='multi-day queue|multi-day access stop|multi-day cancellation' tests/multiday.test.js`

  Expected: FAIL because the date-job state machine and executor are missing.

- [x] **Step 6: Implement the multi-day runtime state and streaming executor**

  Add `runtime.paperContext`, `runtime.dateCatalog`, `runtime.dateJobs`, and `runtime.multiDay`. For each selected date: verify `paperFingerprint`, scan it just in time, download its eligible articles serially with the existing retry/pacing worker, collapse the finished job, then wait before the next date. Keep signed links only until that date finishes.

- [x] **Step 7: Adapt queue validity, pause, and cancellation**

  Single-day queues continue using the full fingerprint. Multi-day queues use `paperContextMatches`; cancellation aborts active discovery/list/download work, and both task modes share one pause/cancel control without starting work twice.

- [x] **Step 8: Run focused and full tests**

  Run: `npm test`

  Expected: all multi-day state/error tests and all existing single-day/download tests pass.

### Task 4: Add the cross-month date picker and date-level progress UI

**Files:**
- Modify: `tests/multiday.test.js`
- Modify: `cnki-newspaper-pdf.user.js:2178-2553`

**Interfaces:**
- Consumes: `runtime.dateCatalog`, `runtime.dateJobs`, `runtime.multiDay`, `discoverAvailableDates`, and `runMultiDayQueue`.
- Produces: `groupDatesByMonth(descriptors)`, `buildMultiDaySummary(multiDay,dateJobs)`, mode/date/month/range actions, and the rendered multi-day controls.

- [x] **Step 1: Add failing grouping and summary tests**

  Assert stable month grouping across a year boundary, selected/total counts, warning text above 31 dates, current-date progress, and aggregate completed/failed/manual counts.

- [x] **Step 2: Run focused tests and verify they fail**

  Run: `node --test --test-name-pattern='date month grouping|multi-day summary' tests/multiday.test.js`

  Expected: FAIL because the UI model helpers are missing.

- [x] **Step 3: Implement and export the UI model helpers**

  The helpers must be pure so the Node tests do not need a browser DOM.

- [x] **Step 4: Add multi-day controls to the shadow DOM**

  Add `单日/多日`, start/end date inputs, `读取可用日期`, range and per-month select/deselect controls, publication-date checkboxes, `开始多日下载`, and the warning/summary/date-job cards. Hide multi-day-only controls in single-day mode and retain the current single-day toolbar unchanged.

- [x] **Step 5: Wire UI events and rendering**

  Validate input before discovery, default all discovered dates to selected, disable destructive mode/range changes while running, keep completed date cards collapsed, keep the current date expanded, and make clear/cancel reset only the active mode's transient state.

- [x] **Step 6: Verify syntax and regression tests**

  Run: `npm run check && npm test`

  Expected: syntax check passes and all tests pass.

### Task 5: Version, documentation, packaging, and browser acceptance

**Files:**
- Modify: `cnki-newspaper-pdf.user.js:1-21`
- Modify: `package.json`
- Modify: `README.md`
- Create or update: `/Users/lyz/Documents/Codex/2026-11-18/referenced-chatgpt-conversation-this-is-an-2/outputs/cnki-newspaper-pdf.user.js`
- Create or update: `/Users/lyz/Documents/Codex/2026-11-18/referenced-chatgpt-conversation-this-is-an-2/outputs/CNKI-Newspaper-Downloader-v1.2.0.zip`

**Interfaces:**
- Consumes: all implemented and verified behavior from Tasks 1–4.

- [x] **Step 1: Update version and user documentation**

  Set userscript and package version to `1.2.0`. Document cross-month/cross-year selection, the 366/120/31 limits, serial processing, browser multi-download permission, no reload resume, and access-control boundaries.

- [x] **Step 2: Run final automated verification**

  Run: `npm run check && npm test`

  Expected: userscript syntax passes and the complete suite passes with zero failures.

- [x] **Step 3: Perform browser acceptance on a small real range**

  On one CNKI newspaper, discover 3–5 publication dates spanning two adjacent months, deselect all but two dates, start the task, and verify that no manual CNKI date switch is required. Confirm visible-date changes do not stop it, changing newspapers does stop it, article files use the correct publication dates, and access/CAPTCHA prompts stop later work.

  User chose to copy/install the finished script manually, so this step is recorded as explicitly delegated user acceptance rather than an agent-run browser acceptance. The automated fixtures and queue tests pass, but live CNKI/Tampermonkey behavior remains to be confirmed by the user's small-range test.

- [x] **Step 4: Package user-facing deliverables**

  Copy the verified userscript to `outputs/`, build `CNKI-Newspaper-Downloader-v1.2.0.zip`, and inspect the archive contents before handoff.

