# CNKI Newspaper CAPTCHA Resume Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep every completed article result visible and let a multi-day queue pause on a detected CAPTCHA, then retry the same article and continue in order after explicit user confirmation.

**Architecture:** Extend the existing streaming multi-day executor with an injected manual-verification wait hook; only `captcha` enters that hook, while other terminal access errors keep their current stop behavior. Compact completed items into display snapshots that retain status and safe actions but remove transient PDF download URLs, and render their rows only while the date card is expanded.

**Tech Stack:** Tampermonkey userscript, browser DOM/Promises, JavaScript, Node.js built-in test runner.

**Spec:** `docs/superpowers/specs/2026-11-19-cnki-newspaper-captcha-resume-design.md`

## Global Constraints

- Never solve, click, poll, or bypass a CAPTCHA; continuation requires an explicit user click after manual verification.
- Retry the CAPTCHA-blocked article before any later article or date, without repeating earlier successful articles.
- Keep login, payment, forbidden, quota, off-host, source-invalid, and persistent rate-limit outcomes terminal.
- Keep continuation state only in the current page memory; page reload does not resume it.
- Completed result snapshots must not retain transient `downloadUrl` or internal native-download state.
- This project directory is not a Git repository, so every task uses focused and full-suite verification instead of commits.

## Review Focus

- Cancellation while waiting for verification must unblock the Promise and finalize the current and later work as cancelled; Task 2 adds this test.
- Repeated CAPTCHAs on the same article must wait again without advancing; Task 2 adds this test.
- A successful article before the CAPTCHA must never run again after continuation; Task 2 adds this test.
- Changing newspapers while waiting must reject continuation and stop safely; Task 3 adds a context-guard test.
- Non-CAPTCHA terminal errors must never expose or use the verification continuation path; Task 2 adds this test.

---

### Task 1: Preserve compact article results for completed dates

**Files:**
- Modify: `tests/multiday.test.js`
- Modify: `cnki-newspaper-pdf.user.js:2500-3250`

**Interfaces:**
- Produces: `compactResultItem(item) -> displayItem`, `dateJobIsExpanded(jobDate,currentDate,expandedDates,verificationDate) -> boolean`.
- Preserves: stored `completed/failed/manual/cancelled` counts and `manualItemAction(item)` safety checks.

- [x] **Step 1: Write failing snapshot and visibility tests**

  Assert that success, error, manual, and cancelled items all remain after `releaseItems`; `compactResultItem` retains titles/status/messages/original-page or Blob actions, removes `downloadUrl` and internal fields, and current/verification/user-expanded dates render while collapsed completed dates do not.

- [x] **Step 2: Run focused tests and verify RED**

  Run: `node --test --test-name-pattern='compact result|completed date retains|date job expansion' tests/multiday.test.js`

  Expected: FAIL because the helpers do not exist and the runtime release callback drops non-manual items.

- [x] **Step 3: Implement compact snapshots and expansion state**

  Add the two exported pure helpers, change the multi-day `releaseItems` callback to return every item through `compactResultItem`, add `runtime.expandedDates`, and render article rows only for current, verification-waiting, or explicitly expanded date cards.

- [x] **Step 4: Run focused and full tests**

  Run: `npm test`

  Expected: all tests pass and completed-date statistics remain unchanged.

### Task 2: Pause the executor on CAPTCHA and retry the same article

**Files:**
- Modify: `tests/multiday.test.js`
- Modify: `cnki-newspaper-pdf.user.js:2500-2720`

**Interfaces:**
- Consumes: existing `executeMultiDayJobs(dateDescriptors, options)` and cancellation finalizer.
- Adds option: `waitForVerification(error, context) -> Promise<'retry'>`, where `context` contains `{job,item,dateIndex,itemIndex,jobs}`.
- Produces: in-place retry of the same item only after the hook resolves.

- [x] **Step 1: Write failing ordered-resume tests**

  Cover `A success -> B CAPTCHA -> wait -> B retry -> C -> next date`, assert no later work starts before confirmation and A runs once; cover repeated CAPTCHA waits, cancellation while waiting, and ordinary/non-CAPTCHA terminal outcomes.

- [x] **Step 2: Run focused tests and verify RED**

  Run: `node --test --test-name-pattern='CAPTCHA verification' tests/multiday.test.js`

  Expected: FAIL because CAPTCHA currently returns a stopped result immediately.

- [x] **Step 3: Implement the manual-verification hook**

  Wrap each item attempt in an inner retry loop. For `captcha` only, set item/job to verification-waiting, await the hook, reset the same item to pending, and retry it; route hook cancellation through `cancelFrom(dateIndex)`. Keep every other terminal outcome unchanged.

- [x] **Step 4: Run focused and full tests**

  Run: `npm test`

  Expected: ordered continuation, repeat waiting, cancellation, and terminal-error tests all pass with no regressions.

### Task 3: Add the verification controls, context guard, docs, and package

**Files:**
- Modify: `tests/multiday.test.js`
- Modify: `cnki-newspaper-pdf.user.js:35-115,2780-3750`
- Modify: `README.md`
- Modify: `package.json`
- Update: `/Users/lyz/Documents/Codex/2026-11-18/referenced-chatgpt-conversation-this-is-an-2/outputs/cnki-newspaper-pdf.user.js`
- Update: `/Users/lyz/Documents/Codex/2026-11-18/referenced-chatgpt-conversation-this-is-an-2/outputs/CNKI-Newspaper-Downloader-v1.2.1.zip`

**Interfaces:**
- Consumes: Task 2's `waitForVerification` hook.
- Produces: `waitForManualVerification`, `resumeAfterVerification`, an `awaitingVerification` runtime state, and the “验证完成，重试并继续” UI action.

- [x] **Step 1: Write failing verification-gate tests**

  Test one-shot resolve, repeated gate creation, cancel rejection, and paper-context mismatch rejection without resolving as retry.

- [x] **Step 2: Run focused tests and verify RED**

  Run: `node --test --test-name-pattern='verification gate|verification context' tests/multiday.test.js`

  Expected: FAIL because the gate helpers do not exist.

- [x] **Step 3: Implement runtime gate and UI**

  Keep `queue.running=true` while waiting; show the original-page action, “验证完成，重试并继续”, and cancel. On continuation verify `paperContextMatches`, resolve the hook once, and clear the gate; cancellation rejects it and prevents later work. Disable ordinary pause while verification is waiting.

- [x] **Step 4: Update version and documentation**

  Set userscript/package/README to `1.2.1`; document retained date details, manual verification continuation, no automatic CAPTCHA handling, and loss of continuation after refresh.

- [x] **Step 5: Run final verification and package**

  Run: `npm run check && npm test`

  Expected: syntax passes and the complete suite has zero failures. Copy the verified script/README/package to `outputs`, build the three-file v1.2.1 ZIP, compare source/output bytes, inspect the archive, and record SHA-256 values.
