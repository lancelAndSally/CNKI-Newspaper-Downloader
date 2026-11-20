# CNKI Newspaper PDF Userscript Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a dependency-free Tampermonkey userscript that discovers and downloads only lawfully accessible CNKI newspaper PDFs from a selected newspaper date page.

**Architecture:** A self-contained userscript exports pure helpers under CommonJS for tests and initializes a Shadow DOM UI in Tampermonkey. Current CNKI date rows are collected from the DOM and, when available, the page's ordinary date-pagination endpoint; selected article detail links are resolved serially to explicit PDF controls, validated as PDFs, and saved.

**Tech Stack:** JavaScript ES2020, Tampermonkey APIs, Node.js built-in test runner, HTML/Markdown documentation

**Spec:** `docs/superpowers/specs/2026-11-18-cnki-newspaper-pdf-design.md`

## Global Constraints

- Never bypass login, payment, CAPTCHA, quotas, or access controls.
- Never synthesize CNKI download URLs or signed tokens; follow only visible links and ordinary visible-page pagination.
- Keep network work serial and stop on access-control responses.
- Classify whole issue, layout page, and article only from direct evidence.
- Keep runtime dependencies at zero.

## Review Focus

- A 200 HTML login/CAPTCHA/payment response must never be saved as PDF.
- Multiple articles sharing one `版号` must remain distinct article items.
- Signed query strings must remain byte-for-byte ordered while fragments are ignored for deduplication.
- A page change during a queue must not download stale items.
- Cancellation must abort the active request/download and prevent later items from starting.

---

### Task 1: Pure safety and naming core

**Files:**
- Create: `cnki-newspaper-pdf.user.js`
- Create: `tests/core.test.js`

**Interfaces:**
- Produces: `isAllowedCnkiUrl`, `canonicalDownloadKey`, `classifyPdfCandidate`, `looksLikeAccessBlock`, `hasPdfSignature`, `parseRetryAfter`, `buildFilename`, and `allocateUniqueFilename`.

- [ ] Write failing Node tests for URL preservation/deduplication, classification boundaries, access responses, PDF signature, retry headers, and filename safety/collisions.
- [ ] Run `node --test tests/core.test.js` and verify failure because the userscript module does not exist.
- [ ] Implement the minimal pure helpers in the userscript.
- [ ] Run `node --test tests/core.test.js` and verify all tests pass.

### Task 2: Discovery, queue, validation, and UI

**Files:**
- Modify: `cnki-newspaper-pdf.user.js`
- Create: `tests/models.test.js`

**Interfaces:**
- Consumes: Task 1 helpers.
- Produces: `rowDescriptorToItem`, `mergeItems`, `decideResponse`, Tampermonkey initialization, DOM scanning, same-page pagination, detail resolution, serial queue, and Shadow DOM panel.

- [ ] Write failing tests for article-row modeling, explicit-PDF precedence, duplicate merging, and HTTP/HTML/PDF decisions.
- [ ] Run `node --test tests/models.test.js` and verify the new interfaces are missing.
- [ ] Implement the models and browser runtime, keeping browser objects behind runtime guards.
- [ ] Run `node --test tests/*.test.js` and verify the complete suite passes.
- [ ] Run `node --check cnki-newspaper-pdf.user.js` and verify syntax succeeds.

### Task 3: Installation, manual verification, and limitations

**Files:**
- Create: `README.md`
- Create: `tests/fixtures/current-date-page-notes.md`

**Interfaces:**
- Consumes: completed userscript behavior.
- Produces: Chinese installation, usage, test, troubleshooting, DOM-compatibility, and limitation guidance.

- [ ] Document the verified current selectors and fallback strategy without embedding expiring tokens.
- [ ] Document Tampermonkey install steps, legal-access boundary, whole-issue/layout/article distinction, Chrome automatic-download setting, manual tests, and errors.
- [ ] Run the full test and syntax commands again and inspect the delivered files.

