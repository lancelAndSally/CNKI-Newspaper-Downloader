# CNKI Multi-day Item Download and Resume Cursor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add safe per-item download actions to multi-day results and let users resume a CAPTCHA-paused date from a chosen article while marking skipped articles as manually handled.

**Architecture:** Extend the verification gate to resolve an explicit resume target, then move the existing multi-day executor cursor without rebuilding the queue. Add a distinct `manual_done` terminal status and a pure UI action-descriptor helper consumed by the multi-day renderer; run one-off multi-day item downloads only while the main queue is idle.

**Tech Stack:** Tampermonkey userscript, JavaScript, browser DOM/Promises, Node.js built-in test runner.

**Spec:** `docs/superpowers/specs/2026-11-20-cnki-multiday-item-resume-design.md`

## Global Constraints

- Never solve, inspect, or bypass a CAPTCHA; only an explicit user action selects the continuation point.
- Never run a one-off item concurrently with an active, paused, or verification-waiting queue.
- Never re-download successful articles before the selected resume target.
- Keep all continuation state in the current page memory.
- Preserve CNKI host, context, access-control, signature, and PDF validation checks.
- This project is not a Git repository; use test-first changes and full-suite verification instead of commits.

## Review Focus

- A resume target equal to the blocked item retries that item and marks nothing manual.
- A later target marks exactly the half-open range `[blockedIndex,targetIndex)` as `manual_done` and processes the target next.
- An earlier, missing, cross-date, or stale-paper target cannot resume the gate.
- Cancellation while choosing a target still unblocks and cancels later work.
- Multi-day per-item controls remain visible but disabled while any queue is running.

---

### Task 1: Add manual-complete status and executor cursor resume

**Files:**
- Modify: `tests/multiday.test.js`
- Modify: `cnki-newspaper-pdf.user.js:2525-2810`

**Interfaces:**
- Extends: `createVerificationGate(...).resume(currentPaperContext, action)`.
- Consumes: `{ type: 'resume-from', itemIndex: number }` from `waitForVerification`.
- Produces: `manual_done` item status and `manualDone` summary count.

- [x] **Step 1: Write failing executor and verification-gate tests**

  Test current-item retry, later-item cursor jump, exact skipped range, invalid backward/out-of-range target, repeated CAPTCHA at the selected target, and cancellation.

- [x] **Step 2: Run focused tests and verify RED**

  Run: `node --test --test-name-pattern='CAPTCHA resume target|verification gate resume target' tests/multiday.test.js`

  Expected: FAIL because the gate and executor only support the string `retry` action.

- [x] **Step 3: Implement target-aware gate, cursor movement, and `manual_done` summaries**

  Keep the existing item loop, validate the target, mark only skipped items manually handled, move the loop cursor to the target, and include the new status in terminal/cancellation and summary logic.

- [x] **Step 4: Run focused and full tests**

  Run: `npm test`

  Expected: all tests pass with existing ordered retry behavior unchanged.

### Task 2: Add multi-day item actions and safe one-off download

**Files:**
- Modify: `tests/multiday.test.js`
- Modify: `cnki-newspaper-pdf.user.js:3200-3810`

**Interfaces:**
- Produces: `multiDayItemActionDescriptors(item, context) -> action[]`.
- Produces: `runMultiDayItem(jobDate, itemId)` using existing download/context checks.
- Consumes: Task 1 target-aware verification gate and `manual_done` status.

- [x] **Step 1: Write failing action-descriptor tests**

  Assert download/retry visibility, running-queue disablement, current/later resume labels, exclusion of earlier/completed items, and stable job/item identifiers.

- [x] **Step 2: Run focused tests and verify RED**

  Run: `node --test --test-name-pattern='multi-day item actions' tests/multiday.test.js`

  Expected: FAIL because the action helper does not exist.

- [x] **Step 3: Implement renderer actions, click handling, and idle one-off queue**

  Render from the pure descriptors, route resume selection through the guarded gate, and route idle downloads through the existing processor with multi-day paper context.

- [x] **Step 4: Run focused and full tests**

  Run: `npm test`

  Expected: all tests pass and no running queue can start a concurrent item.

### Task 3: Update version, documentation, and package

**Files:**
- Modify: `cnki-newspaper-pdf.user.js`
- Modify: `README.md`
- Modify: `package.json`
- Update: `/Users/lyz/Documents/Codex/2026-11-18/referenced-chatgpt-conversation-this-is-an-2/outputs/cnki-newspaper-pdf.user.js`
- Create: `/Users/lyz/Documents/Codex/2026-11-18/referenced-chatgpt-conversation-this-is-an-2/outputs/CNKI-Newspaper-Downloader-v1.3.0.zip`

**Interfaces:**
- Consumes: Tasks 1–2 behavior and UI labels.
- Produces: installable v1.3.0 userscript and three-file archive.

- [x] **Step 1: Set version to 1.3.0 and document both workflows**

  Explain disabled concurrent actions, `已手动处理`, resume selection, and unchanged CAPTCHA/access-control limitations.

- [x] **Step 2: Run final verification**

  Run: `npm run check && npm test`

  Expected: syntax passes and the complete test suite has zero failures.

- [x] **Step 3: Package and inspect outputs**

  Copy the verified script/README/package, build the v1.3.0 ZIP, compare script bytes, validate the archive, and record SHA-256 values.

