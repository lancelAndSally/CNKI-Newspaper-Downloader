'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../cnki-newspaper-pdf.user.js');

function fixtureDateRoot(filename) {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', filename), 'utf8');
  const anchors = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/giu)) {
    const rawAttributes = match[1];
    const attributes = new Map();
    for (const attribute of rawAttributes.matchAll(/([\w-]+)(?:="([^"]*)")?/gu)) {
      attributes.set(attribute[1].toLowerCase(), attribute[2] === undefined ? '' : attribute[2]);
    }
    const hiddenByAncestor = /<dd\s+hidden>\s*$/iu.test(html.slice(0, match.index).split('\n').at(-1) || '');
    anchors.push({
      textContent: match[2].replace(/<[^>]+>/gu, '').trim(),
      getAttribute(name) {
        return attributes.has(String(name).toLowerCase())
          ? attributes.get(String(name).toLowerCase())
          : null;
      },
      hasAttribute(name) {
        return attributes.has(String(name).toLowerCase());
      },
      closest(selector) {
        return hiddenByAncestor && String(selector).includes('[hidden]') ? {} : null;
      }
    });
  }
  return {
    querySelectorAll(selector) {
      assert.equal(selector, 'a[value]');
      return anchors;
    }
  };
}

function fixtureArticlePage(filename) {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', filename), 'utf8');
  const values = {};
  for (const match of html.matchAll(/<input\s+id="([^"]+)"\s+value="([^"]*)">/giu)) {
    values[`#${match[1]}`] = match[2];
  }
  const items = [...html.matchAll(/<article\s+data-source-id="([^"]+)"\s+data-title="([^"]+)"><\/article>/giu)]
    .map((match) => ({ sourceId: match[1], title: match[2] }));
  return {
    items,
    querySelector(selector) {
      return Object.hasOwn(values, selector) ? { value: values[selector] } : null;
    }
  };
}

test('multi-day date parsing accepts only real strict ISO calendar dates in UTC', () => {
  const leapDay = core.parseIsoDate('2024-02-29');
  assert.equal(leapDay instanceof Date, true);
  assert.equal(leapDay.toISOString(), '2024-02-29T00:00:00.000Z');
  assert.equal(core.parseIsoDate('2025-02-29'), null);
  assert.equal(core.parseIsoDate('2024-2-29'), null);
  assert.equal(core.parseIsoDate(' 2024-02-29 '), null);
  assert.equal(core.parseIsoDate('2024-02-29T00:00:00Z'), null);
});

test('multi-day range uses inclusive UTC days and enforces the 366-day ceiling', () => {
  assert.deepEqual(
    core.normalizeDateRange('2025-12-31', '2026-01-02', 366),
    {
      startDate: '2025-12-31',
      endDate: '2026-01-02',
      startMs: Date.UTC(2025, 11, 31),
      endMs: Date.UTC(2026, 0, 2),
      spanDays: 3
    }
  );
  assert.equal(core.normalizeDateRange('2024-01-01', '2024-12-31', 366).spanDays, 366);
  assert.throws(
    () => core.normalizeDateRange('2024-01-02', '2024-01-01', 366),
    (error) => error && error.code === 'invalid_range'
  );
  assert.throws(
    () => core.normalizeDateRange('2025-02-29', '2025-03-01', 366),
    (error) => error && error.code === 'invalid_range'
  );
  assert.throws(
    () => core.normalizeDateRange('2024-01-01', '2025-01-01', 366),
    (error) => error && error.code === 'range_too_large'
  );
});

function paperRoot({ baseURI, classid, py, pname }) {
  const values = {
    '#classid': classid,
    '#pykm': py,
    '#shareChName': pname
  };
  return {
    baseURI,
    querySelector(selector) {
      return Object.hasOwn(values, selector) ? { value: values[selector] } : null;
    }
  };
}

test('paper context ignores the visible date but rejects a different newspaper identity', () => {
  const root = paperRoot({
    baseURI: 'https://navi.cnki.net/knavi/detail?p=signed-paper#date',
    classid: 'N001',
    py: 'RMRB',
    pname: '人民日报'
  });
  const first = core.buildPaperContext(root, {
    baseUrl: root.baseURI,
    newspaper: '人民日报',
    date: '2026-01-31',
    dateToken: 'token-one'
  });
  const nextVisibleDate = core.buildPaperContext(root, {
    baseUrl: root.baseURI,
    newspaper: '人民日报',
    date: '2026-02-01',
    dateToken: 'token-two'
  });
  const differentPaper = core.buildPaperContext(
    paperRoot({
      baseURI: 'https://navi.cnki.net/knavi/detail?p=other-paper',
      classid: 'N002',
      py: 'GMRB',
      pname: '光明日报'
    }),
    { baseUrl: 'https://navi.cnki.net/knavi/detail?p=other-paper', newspaper: '光明日报' }
  );

  assert.equal(first.detailUrl, 'https://navi.cnki.net/knavi/detail?p=signed-paper');
  assert.equal(first.classid, 'N001');
  assert.equal(first.py, 'RMRB');
  assert.equal(first.pname, '人民日报');
  assert.equal(core.paperContextMatches(first, nextVisibleDate), true);
  assert.equal(core.paperContextMatches(first, differentPaper), false);
});

test('cross-date identity keeps reused article identifiers separate and still merges same-date pagination duplicates', () => {
  const common = {
    sourceId: 'REUSED-ID',
    title: '同一标识文章',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=reused',
    pageNo: '001'
  };
  const dayOne = core.rowDescriptorToItem(common, {
    date: '2026-01-31',
    newspaper: '人民日报'
  });
  const dayTwo = core.rowDescriptorToItem(common, {
    date: '2026-02-01',
    newspaper: '人民日报'
  });
  const enrichedDayOne = core.rowDescriptorToItem({
    ...common,
    explicitPdfUrl: 'https://kns.cnki.net/download?id=signed',
    explicitPdfLabel: 'PDF下载'
  }, {
    date: '2026-01-31',
    newspaper: '人民日报'
  });

  const merged = core.mergeItems([dayOne, dayTwo, enrichedDayOne], { includeDate: true });
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((item) => item.date), ['2026-01-31', '2026-02-01']);
  assert.equal(merged[0].downloadUrl, 'https://kns.cnki.net/download?id=signed');
  assert.equal(core.mergeItems([dayOne, enrichedDayOne]).length, 1);
});

test('date discovery requests use only the CNKI year and date-group endpoints with required paper fields', () => {
  const paper = {
    detailUrl: 'https://navi.cnki.net/knavi/detail?p=signed-paper',
    classid: 'N+001',
    py: 'RM/RB',
    pname: '人民日报',
    paperFingerprint: 'paper-one'
  };
  const years = core.buildYearGroupRequest(paper);
  assert.equal(years.endpoint, 'https://navi.cnki.net/knavi/newspapers/year/group');
  assert.equal(years.body.toString(), 'classid=N%2B001&py=RM%2FRB');
  assert.deepEqual(Object.fromEntries(years.body), { classid: 'N+001', py: 'RM/RB' });

  const dates = core.buildDateGroupRequest(paper, 2026);
  assert.equal(dates.endpoint, 'https://navi.cnki.net/knavi/newspapers/data/group');
  assert.equal(dates.body.toString(), 'classid=N%2B001&py=RM%2FRB&year=2026');
  assert.deepEqual(Object.fromEntries(dates.body), { classid: 'N+001', py: 'RM/RB', year: '2026' });
  assert.equal(dates.body.has('date'), false);

  assert.throws(
    () => core.buildDateGroupRequest({ ...paper, classid: '' }, 2026),
    (error) => error && error.code === 'paper_context_invalid'
  );
  assert.throws(
    () => core.buildYearGroupRequest({ ...paper, detailUrl: 'https://cnki.net.evil.example/detail' }),
    (error) => error && error.code === 'paper_context_invalid'
  );
});

test('date form response treats redirects as terminal and preserves Retry-After for rate limits', () => {
  const redirected = core.decideHtmlFormResponse({
    status: 302,
    finalUrl: 'https://navi.cnki.net/knavi/newspapers/data/group',
    requestUrl: 'https://navi.cnki.net/knavi/newspapers/data/group',
    responseType: 'basic',
    html: ''
  });
  assert.deepEqual(
    { ok: redirected.ok, code: redirected.code, stopQueue: redirected.stopQueue },
    { ok: false, code: 'off_host', stopQueue: true }
  );

  const opaqueRedirect = core.decideHtmlFormResponse({
    status: 0,
    finalUrl: '',
    requestUrl: 'https://navi.cnki.net/knavi/newspapers/data/group',
    responseType: 'opaqueredirect',
    html: ''
  });
  assert.equal(opaqueRedirect.code, 'off_host');
  assert.equal(opaqueRedirect.stopQueue, true);

  const limited = core.decideHtmlFormResponse({
    status: 429,
    finalUrl: 'https://navi.cnki.net/knavi/newspapers/data/group',
    requestUrl: 'https://navi.cnki.net/knavi/newspapers/data/group',
    retryAfter: '20',
    nowMs: Date.parse('2026-11-19T00:00:00Z'),
    html: ''
  });
  assert.equal(limited.code, 'rate_limit');
  assert.equal(limited.retryable, true);
  assert.equal(limited.retryAfterMs, 20_000);
});

test('date-list retry scheduling honors Retry-After before exponential backoff', () => {
  assert.equal(core.computeRetryDelay({ retryAfterMs: 20_000 }, 1, 0), 20_000);
  assert.equal(core.computeRetryDelay({ retryAfterMs: 500 }, 3, 0), 6_000);
  assert.equal(core.computeRetryDelay({}, 2, 250), 3_250);
});

test('available publication dates are extracted from real links, filtered by range, sorted, and deduplicated', () => {
  const descriptors = [
    ...core.extractAvailableDates(fixtureDateRoot('date-tree-2026.html'), 2026),
    ...core.extractAvailableDates(fixtureDateRoot('date-tree-2025.html'), 2025)
  ];
  const range = core.normalizeDateRange('2025-12-31', '2026-02-01', 366);
  const selected = core.selectAvailableDates(descriptors, range, 120);

  assert.deepEqual(selected.map((entry) => entry.date), [
    '2025-12-31',
    '2026-01-01',
    '2026-02-01'
  ]);
  assert.deepEqual(selected.map((entry) => entry.month), ['2025-12', '2026-01', '2026-02']);
  assert.equal(selected.every((entry) => entry.selected === true), true);
  assert.equal(selected.find((entry) => entry.date === '2026-01-01').sourceYear, 2026);
});

test('opaque date token characters survive extraction and selection unchanged', () => {
  const descriptors = core.extractAvailableDates(fixtureDateRoot('date-tree-2026.html'), 2026);
  const selected = core.selectAvailableDates(
    descriptors,
    core.normalizeDateRange('2026-01-01', '2026-01-01', 366),
    120
  );
  assert.equal(selected.length, 1);
  assert.equal(selected[0].dateToken, 'A+B/C==%25');
});

test('date token conflict and the actual-publication-date ceiling fail instead of silently choosing or truncating', () => {
  const range = core.normalizeDateRange('2026-01-01', '2026-12-31', 366);
  assert.throws(
    () => core.selectAvailableDates([
      { date: '2026-01-01', dateToken: 'token-one', sourceYear: 2026 },
      { date: '2026-01-01', dateToken: 'token-two', sourceYear: 2026 }
    ], range, 120),
    (error) => error && error.code === 'date_token_conflict'
  );

  const tooMany = Array.from({ length: 121 }, (_value, index) => {
    const date = new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10);
    return { date, dateToken: `token-${index}`, sourceYear: 2026 };
  });
  assert.throws(
    () => core.selectAvailableDates(tooMany, range, 120),
    (error) => error && error.code === 'too_many_dates'
  );

  const thirtyTwo = core.selectAvailableDates(tooMany.slice(0, 32), range, 120);
  assert.equal(thirtyTwo.length, 32);
});

test('publication date discovery requests every intersecting year serially and returns only selected real dates', async () => {
  const calls = [];
  const waits = [];
  const paper = {
    detailUrl: 'https://navi.cnki.net/knavi/detail?p=signed-paper',
    classid: 'N001',
    py: 'RMRB',
    pname: '人民日报',
    paperFingerprint: 'paper-one'
  };
  const range = core.normalizeDateRange('2025-12-31', '2026-02-01', 366);
  const dates = await core.discoverAvailableDates(paper, range, new AbortController().signal, {
    async requestHtml(request) {
      calls.push({ endpoint: request.endpoint, year: request.body.get('year') });
      return request.body.get('year');
    },
    parseHtml(year) {
      return fixtureDateRoot(`date-tree-${year}.html`);
    },
    async sleep(milliseconds) {
      waits.push(milliseconds);
    }
  });

  assert.deepEqual(calls, [
    { endpoint: 'https://navi.cnki.net/knavi/newspapers/data/group', year: '2025' },
    { endpoint: 'https://navi.cnki.net/knavi/newspapers/data/group', year: '2026' }
  ]);
  assert.deepEqual(waits, [800]);
  assert.deepEqual(dates.map((entry) => entry.date), ['2025-12-31', '2026-01-01', '2026-02-01']);
});

test('publication date discovery does not issue requests after cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  let requestCount = 0;
  await assert.rejects(
    core.discoverAvailableDates(
      {
        detailUrl: 'https://navi.cnki.net/knavi/detail?p=signed-paper',
        classid: 'N001',
        py: 'RMRB',
        pname: '人民日报',
        paperFingerprint: 'paper-one'
      },
      core.normalizeDateRange('2025-12-31', '2026-02-01', 366),
      controller.signal,
      {
        async requestHtml() {
          requestCount += 1;
          return '';
        }
      }
    ),
    (error) => error && error.code === 'cancelled'
  );
  assert.equal(requestCount, 0);
});

test('publication date discovery rejects unrecognized 200 markup but accepts an explicit empty state', async () => {
  const paper = {
    detailUrl: 'https://navi.cnki.net/knavi/detail?p=signed-paper',
    classid: 'N001',
    py: 'RMRB',
    pname: '人民日报',
    paperFingerprint: 'paper-one'
  };
  const range = core.normalizeDateRange('2026-01-01', '2026-01-02', 366);
  const unknownRoot = {
    textContent: '<html><title>unexpected</title></html>',
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };
  await assert.rejects(
    core.discoverAvailableDates(paper, range, new AbortController().signal, {
      async requestHtml() { return 'unexpected'; },
      parseHtml() { return unknownRoot; }
    }),
    (error) => error && error.code === 'date_tree_unrecognized'
  );

  const emptyRoot = {
    textContent: '暂无出版日期',
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };
  const dates = await core.discoverAvailableDates(paper, range, new AbortController().signal, {
    async requestHtml() { return 'empty'; },
    parseHtml() { return emptyRoot; }
  });
  assert.deepEqual(dates, []);
});

test('per-date article request carries the opaque token once and all required list fields', () => {
  const request = core.buildDateArticlesRequest(
    {
      detailUrl: 'https://navi.cnki.net/knavi/detail?p=signed-paper',
      classid: 'N+001',
      py: 'RM/RB',
      pname: '人民日报',
      paperFingerprint: 'paper-one'
    },
    { date: '2026-01-01', dateToken: 'A+B/C==%25' },
    2,
    20
  );

  assert.equal(request.endpoint, 'https://navi.cnki.net/knavi/newspapers/date/articles');
  assert.equal(request.date, '2026-01-01');
  assert.equal(request.dateToken, 'A+B/C==%25');
  assert.deepEqual(Object.fromEntries(request.body), {
    classid: 'N+001',
    py: 'RM/RB',
    pageIndex: '2',
    pageSize: '20',
    date: 'A+B/C==%25',
    pname: '人民日报'
  });
  assert.equal(
    request.body.toString(),
    'classid=N%2B001&py=RM%2FRB&pageIndex=2&pageSize=20&date=A%2BB%2FC%3D%3D%2525&pname=%E4%BA%BA%E6%B0%91%E6%97%A5%E6%8A%A5'
  );
});

test('per-date pagination is derived from each first response and never leaks into the next date', async () => {
  const calls = [];
  const paper = {
    detailUrl: 'https://navi.cnki.net/knavi/detail?p=signed-paper',
    classid: 'N001',
    py: 'RMRB',
    pname: '人民日报',
    paperFingerprint: 'paper-one'
  };
  const pages = {
    'token-one:1': fixtureArticlePage('date-articles-page-1.html'),
    'token-one:2': fixtureArticlePage('date-articles-page-2.html'),
    'token-two:1': fixtureArticlePage('date-articles-empty.html')
  };
  const dependencies = {
    async requestHtml(request) {
      const key = `${request.dateToken}:${request.pageIndex}`;
      calls.push(key);
      return key;
    },
    parseHtml(key) {
      return pages[key];
    },
    extractItems(root, context) {
      return root.items.map((item) => ({ ...item, id: `${context.date}:${item.sourceId}`, date: context.date }));
    },
    async sleep() {}
  };

  const first = await core.scanDateArticles(
    paper,
    { date: '2026-01-31', dateToken: 'token-one' },
    new AbortController().signal,
    dependencies
  );
  const second = await core.scanDateArticles(
    paper,
    { date: '2026-02-01', dateToken: 'token-two' },
    new AbortController().signal,
    dependencies
  );

  assert.deepEqual(calls, ['token-one:1', 'token-one:2', 'token-two:1']);
  assert.equal(first.pageCount, 2);
  assert.deepEqual(first.items.map((item) => item.sourceId), ['A-1', 'A-2', 'A-3']);
  assert.equal(second.pageCount, 1);
  assert.deepEqual(second.items, []);
});

test('per-date pagination applies the 50-page cap independently', async () => {
  const requestedPages = [];
  const result = await core.scanDateArticles(
    {
      detailUrl: 'https://navi.cnki.net/knavi/detail?p=signed-paper',
      classid: 'N001',
      py: 'RMRB',
      pname: '人民日报',
      paperFingerprint: 'paper-one'
    },
    { date: '2026-02-02', dateToken: 'many-pages' },
    new AbortController().signal,
    {
      async requestHtml(request) {
        requestedPages.push(request.pageIndex);
        return String(request.pageIndex);
      },
      parseHtml(page) {
        return {
          items: [],
          querySelector(selector) {
            if (selector === '#pageCount') return { value: page === '1' ? '51' : '51' };
            if (selector === '#maxCount') return { value: '1020' };
            return null;
          }
        };
      },
      extractItems() {
        return [];
      },
      async sleep() {}
    }
  );

  assert.equal(requestedPages.length, 50);
  assert.equal(requestedPages[0], 1);
  assert.equal(requestedPages.at(-1), 50);
  assert.equal(result.pageCount, 51);
  assert.equal(result.cappedPageCount, 51);
  assert.equal(result.pagesRead, 50);
});

test('per-date scanning rejects unrecognized 200 markup but accepts an explicit empty list', async () => {
  const paper = {
    detailUrl: 'https://navi.cnki.net/knavi/detail?p=signed-paper',
    classid: 'N001',
    py: 'RMRB',
    pname: '人民日报',
    paperFingerprint: 'paper-one'
  };
  const descriptor = { date: '2026-01-01', dateToken: 'one' };
  const unknownRoot = {
    textContent: '<html><title>unexpected</title></html>',
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  await assert.rejects(
    core.scanDateArticles(paper, descriptor, new AbortController().signal, {
      async requestHtml() { return 'unexpected'; },
      parseHtml() { return unknownRoot; },
      extractItems() { return []; }
    }),
    (error) => error && error.code === 'article_list_unrecognized'
  );

  const emptyRoot = {
    textContent: '暂无数据',
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  const result = await core.scanDateArticles(paper, descriptor, new AbortController().signal, {
    async requestHtml() { return 'empty'; },
    parseHtml() { return emptyRoot; },
    extractItems() { return []; }
  });
  assert.deepEqual(result.items, []);
  assert.equal(result.pageCount, 1);
});

test('multi-day queue reports a date whose list was truncated at the 50-page safety cap', async () => {
  const result = await core.executeMultiDayJobs([
    { date: '2026-01-01', dateToken: 'many-pages', selected: true }
  ], {
    async scanDate() {
      return {
        items: [{ id: 'A', status: 'pending' }],
        pageCount: 51,
        pagesRead: 50,
        cappedPageCount: 51
      };
    },
    async processItem(item) {
      item.status = 'done';
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  const job = result.dateJobs[0];
  assert.equal(job.status, 'done');
  assert.equal(job.truncated, true);
  assert.equal(job.pagesRead, 50);
  assert.equal(job.pageCount, 51);
  assert.equal(job.message.includes('50/51'), true);
});

test('multi-day manual items retain a safe save or open action after the date finishes', async () => {
  const result = await core.executeMultiDayJobs([
    { date: '2026-01-01', dateToken: 'one', selected: true }
  ], {
    async scanDate() {
      return {
        items: [{
          id: 'manual-item',
          title: '需手动文章',
          status: 'pending',
          articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=signed'
        }]
      };
    },
    async processItem(item) {
      item.status = 'manual';
      item.manualUrl = item.articleUrl;
    },
    async waitForResume() {},
    async waitBetweenItems() {},
    releaseItems(job) {
      return job.items.filter((item) => item.status === 'manual');
    }
  });

  const retained = result.dateJobs[0].items;
  assert.equal(retained.length, 1);
  assert.deepEqual(core.manualItemAction(retained[0]), {
    kind: 'open',
    href: 'https://kns.cnki.net/kcms2/article/abstract?v=signed',
    download: ''
  });
  assert.deepEqual(core.manualItemAction({
    manualBlobUrl: 'blob:https://navi.cnki.net/verified',
    filename: 'verified.pdf',
    manualUrl: 'https://kns.cnki.net/article'
  }), {
    kind: 'save',
    href: 'blob:https://navi.cnki.net/verified',
    download: 'verified.pdf'
  });
});

test('compact result item retains display and safe-action fields but removes transient download state', () => {
  const original = {
    id: 'article-one',
    sourceId: 'source-one',
    type: 'article',
    date: '2026-11-02',
    newspaper: '北京日报',
    title: '测试文章',
    author: '作者',
    pageNo: '003',
    column: '要闻',
    status: 'error',
    message: '下载失败',
    filename: '测试文章.pdf',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=signed',
    manualUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=signed',
    manualBlobUrl: 'blob:https://navi.cnki.net/verified',
    downloadUrl: 'https://kns.cnki.net/download?id=temporary',
    downloadMode: 'direct',
    downloadSourceUrl: 'https://kns.cnki.net/source?temporary=1',
    selected: true,
    progress: 67,
    attempts: 2,
    _sizeLimitExceeded: false
  };

  const snapshot = core.compactResultItem(original);
  assert.deepEqual(snapshot, {
    id: 'article-one',
    sourceId: 'source-one',
    type: 'article',
    date: '2026-11-02',
    newspaper: '北京日报',
    title: '测试文章',
    author: '作者',
    pageNo: '003',
    column: '要闻',
    status: 'error',
    message: '下载失败',
    filename: '测试文章.pdf',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=signed',
    manualUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=signed',
    manualBlobUrl: 'blob:https://navi.cnki.net/verified'
  });
  assert.equal(Object.hasOwn(snapshot, 'downloadUrl'), false);
  assert.deepEqual(core.manualItemAction(snapshot), {
    kind: 'save',
    href: 'blob:https://navi.cnki.net/verified',
    download: '测试文章.pdf'
  });
});

test('article result actions never retain a temporary PDF URL as the original page', () => {
  const temporaryPdf = 'https://bar.cnki.net/bar/download/order?id=temporary-token';
  const articleUrl = 'https://kns.cnki.net/kcms2/article/abstract?v=article-token';
  const rowWithoutArticle = core.rowDescriptorToItem({
    title: '仅有 PDF 的条目',
    explicitPdfUrl: temporaryPdf,
    explicitPdfLabel: 'PDF下载'
  }, {
    baseUrl: 'https://navi.cnki.net/knavi/detail?p=paper-token',
    date: '2026-11-02',
    newspaper: '北京日报'
  });
  assert.equal(rowWithoutArticle.manualUrl, '');

  assert.equal(typeof core.directCandidateToItem, 'function');
  const direct = core.directCandidateToItem({
    rawUrl: temporaryPdf,
    articleUrl,
    title: '带原页的直接 PDF',
    label: 'PDF下载',
    type: 'article'
  }, {
    baseUrl: 'https://navi.cnki.net/knavi/detail?p=paper-token',
    date: '2026-11-02',
    newspaper: '北京日报'
  });
  assert.equal(direct.manualUrl, articleUrl);

  const snapshot = core.compactResultItem({
    id: 'legacy-pdf-only',
    title: '旧结果',
    status: 'error',
    downloadUrl: temporaryPdf,
    manualUrl: temporaryPdf
  });
  assert.equal(Object.hasOwn(snapshot, 'manualUrl'), false);
  assert.equal(core.manualItemAction(snapshot), null);
});

test('completed date retains every article result after compact release', async () => {
  const statuses = new Map([
    ['A', 'done'],
    ['B', 'error'],
    ['C', 'manual'],
    ['D', 'cancelled']
  ]);
  const result = await core.executeMultiDayJobs([
    { date: '2026-11-02', dateToken: 'one', selected: true }
  ], {
    async scanDate() {
      return {
        items: [...statuses.keys()].map((id) => ({
          id,
          title: `article-${id}`,
          status: 'pending',
          articleUrl: `https://kns.cnki.net/kcms2/article/abstract?v=${id}`,
          downloadUrl: `https://kns.cnki.net/download?id=${id}`
        }))
      };
    },
    async processItem(item) {
      item.status = statuses.get(item.id);
      item.message = `result-${item.id}`;
    },
    async waitForResume() {},
    async waitBetweenItems() {},
    releaseItems(job) {
      return job.items.map(core.compactResultItem);
    }
  });

  const job = result.dateJobs[0];
  assert.deepEqual(job.items.map((item) => item.status), ['done', 'error', 'manual', 'cancelled']);
  assert.equal(job.items.every((item) => !Object.hasOwn(item, 'downloadUrl')), true);
  assert.deepEqual(
    { completed: job.completed, failed: job.failed, manual: job.manual, cancelled: job.cancelled },
    { completed: 1, failed: 1, manual: 1, cancelled: 1 }
  );
});

test('date job expansion includes current, verification, and user-expanded dates only', () => {
  const expanded = new Set(['2026-11-02']);
  assert.equal(core.dateJobIsExpanded('2026-11-01', '2026-11-01', expanded, ''), true);
  assert.equal(core.dateJobIsExpanded('2026-11-02', '2026-11-01', expanded, ''), true);
  assert.equal(core.dateJobIsExpanded('2026-11-03', '2026-11-01', expanded, '2026-11-03'), true);
  assert.equal(core.dateJobIsExpanded('2026-11-04', '2026-11-01', expanded, '2026-11-03'), false);
});

test('multi-day item actions expose an idle download and disable it while the queue is running', () => {
  assert.equal(typeof core.multiDayItemActionDescriptors, 'function');
  const item = {
    id: 'B',
    title: 'article-B',
    status: 'pending',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=B'
  };
  assert.deepEqual(core.multiDayItemActionDescriptors(item, {
    jobDate: '2026-11-02',
    itemIndex: 1,
    queueRunning: false,
    awaitingVerification: null
  }), [{
    kind: 'download',
    action: 'multi-single',
    label: '下载本项',
    disabled: false,
    jobDate: '2026-11-02',
    itemId: 'B'
  }]);
  assert.deepEqual(core.multiDayItemActionDescriptors(item, {
    jobDate: '2026-11-02',
    itemIndex: 1,
    queueRunning: true,
    awaitingVerification: null
  }), [{
    kind: 'download',
    action: 'multi-single',
    label: '下载本项',
    disabled: true,
    jobDate: '2026-11-02',
    itemId: 'B'
  }]);
});

test('multi-day item actions label retries and hide downloads for completed items', () => {
  assert.equal(typeof core.multiDayItemActionDescriptors, 'function');
  const context = {
    jobDate: '2026-11-02',
    itemIndex: 1,
    queueRunning: false,
    awaitingVerification: null
  };
  const retry = core.multiDayItemActionDescriptors({
    id: 'B',
    status: 'error',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=B'
  }, context);
  assert.equal(retry[0].label, '重试本项');
  assert.deepEqual(core.multiDayItemActionDescriptors({
    id: 'B',
    status: 'done',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=B'
  }, context), []);
  assert.deepEqual(core.multiDayItemActionDescriptors({
    id: 'B',
    status: 'manual_done',
    articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=B'
  }, context), []);
});

test('multi-day item actions offer resume only from the blocked article or a later article', () => {
  assert.equal(typeof core.multiDayItemActionDescriptors, 'function');
  const waiting = {
    date: '2026-11-02',
    itemId: 'B',
    itemIndex: 1,
    itemCount: 4
  };
  const item = (id) => ({
    id,
    status: 'pending',
    articleUrl: `https://kns.cnki.net/kcms2/article/abstract?v=${id}`
  });
  const actionsAt = (id, itemIndex) => core.multiDayItemActionDescriptors(item(id), {
    jobDate: '2026-11-02',
    itemIndex,
    queueRunning: true,
    awaitingVerification: waiting
  });

  assert.equal(actionsAt('A', 0).some((action) => action.kind === 'resume'), false);
  assert.deepEqual(actionsAt('B', 1).find((action) => action.kind === 'resume'), {
    kind: 'resume',
    action: 'resume-from-item',
    label: '重试本篇并继续',
    disabled: false,
    jobDate: '2026-11-02',
    itemId: 'B'
  });
  assert.deepEqual(actionsAt('D', 3).find((action) => action.kind === 'resume'), {
    kind: 'resume',
    action: 'resume-from-item',
    label: '从此篇继续',
    disabled: false,
    jobDate: '2026-11-02',
    itemId: 'D'
  });
  assert.equal(core.multiDayItemActionDescriptors(item('D'), {
    jobDate: '2026-11-03',
    itemIndex: 0,
    queueRunning: true,
    awaitingVerification: waiting
  }).some((action) => action.kind === 'resume'), false);
});

test('multi-day item actions resolve only an idle downloadable job item', () => {
  assert.equal(typeof core.resolveMultiDayItemRequest, 'function');
  const dateJobs = [{
    date: '2026-11-02',
    items: [
      { id: 'A', status: 'done', articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=A' },
      { id: 'B', status: 'error', articleUrl: 'https://kns.cnki.net/kcms2/article/abstract?v=B' }
    ]
  }];
  const ready = core.resolveMultiDayItemRequest(dateJobs, '2026-11-02', 'B', false);
  assert.equal(ready.ok, true);
  assert.equal(ready.job, dateJobs[0]);
  assert.equal(ready.item, dateJobs[0].items[1]);
  assert.equal(ready.itemIndex, 1);
  assert.equal(core.resolveMultiDayItemRequest(dateJobs, '2026-11-02', 'B', true).code, 'busy');
  assert.equal(core.resolveMultiDayItemRequest(dateJobs, '2026-11-02', 'A', false).code, 'complete');
  assert.equal(core.resolveMultiDayItemRequest(dateJobs, '2026-11-03', 'B', false).code, 'missing');
});

test('multi-day item actions summary distinguishes manually handled articles from unresolved manual items', () => {
  assert.equal(typeof core.statusLabel, 'function');
  assert.equal(core.statusLabel('manual_done'), '已手动处理');
  const summary = core.buildMultiDaySummary({
    availableDates: 1,
    selectedDates: 1,
    currentDate: '2026-11-02'
  }, [{
    date: '2026-11-02',
    status: 'done',
    completed: 2,
    manualDone: 3,
    failed: 1,
    manual: 1
  }]);
  assert.equal(summary.articleManualDone, 3);
  assert.equal(
    summary.text,
    '日期 1/1 · 当前 2026-11-02 · 文章完成 2 · 手动完成 3 · 失败 1 · 需手动 1'
  );
});

test('row-level verification resume requires an explicit same-date article and never becomes global retry', () => {
  assert.equal(typeof core.resolveVerificationResumeAction, 'function');
  const waiting = {
    date: '2026-11-02',
    itemId: 'B',
    itemIndex: 1,
    itemCount: 3,
    title: 'article-B'
  };
  const jobs = [{
    date: '2026-11-02',
    items: [
      { id: 'A', title: 'article-A' },
      { id: 'B', title: 'article-B' },
      { id: 'C', title: 'article-C' }
    ]
  }];

  assert.deepEqual(
    core.resolveVerificationResumeAction(waiting, jobs, { type: 'retry-current' }),
    { ok: true, action: 'retry', targetTitle: 'article-B' }
  );
  assert.equal(core.resolveVerificationResumeAction(waiting, jobs, {
    type: 'resume-from-item',
    jobDate: '2026-11-02',
    itemId: ''
  }).code, 'missing-target');
  assert.equal(core.resolveVerificationResumeAction(waiting, jobs, {
    type: 'resume-from-item',
    jobDate: '2026-11-03',
    itemId: 'C'
  }).code, 'date-mismatch');
  assert.deepEqual(core.resolveVerificationResumeAction(waiting, jobs, {
    type: 'resume-from-item',
    jobDate: '2026-11-02',
    itemId: 'C'
  }), {
    ok: true,
    action: { type: 'resume-from', itemIndex: 2 },
    targetTitle: 'article-C'
  });
});

test('a compacted failed direct-only article keeps retry and reacquires a fresh same-date URL', () => {
  assert.equal(typeof core.reacquireDateItem, 'function');
  const compact = core.compactResultItem({
    id: 'old-id',
    sourceId: 'stable-source',
    type: 'article',
    date: '2026-11-02',
    title: 'direct-only',
    status: 'error',
    message: 'temporary failure',
    downloadUrl: 'https://kns.cnki.net/kcms2/download?token=old',
    manualUrl: 'https://kns.cnki.net/kcms2/download?token=old'
  });
  assert.equal(compact.downloadUrl, undefined);
  assert.equal(compact.manualUrl, undefined);
  assert.deepEqual(core.multiDayItemActionDescriptors(compact, {
    jobDate: '2026-11-02',
    itemIndex: 0,
    queueRunning: false,
    awaitingVerification: null
  }), [{
    kind: 'download',
    action: 'multi-single',
    label: '重试本项',
    disabled: false,
    jobDate: '2026-11-02',
    itemId: 'old-id'
  }]);

  const jobs = [{ date: '2026-11-02', items: [compact] }];
  const request = core.resolveMultiDayItemRequest(jobs, '2026-11-02', 'old-id', false);
  assert.equal(request.ok, true);
  assert.equal(request.needsRefresh, true);

  const refreshed = core.reacquireDateItem(compact, [{
    id: 'new-signed-id',
    sourceId: 'stable-source',
    type: 'article',
    date: '2026-11-02',
    title: 'direct-only',
    status: 'ready',
    downloadUrl: 'https://kns.cnki.net/kcms2/download?token=fresh'
  }]);
  assert.equal(refreshed.id, 'old-id');
  assert.equal(refreshed.downloadUrl, 'https://kns.cnki.net/kcms2/download?token=fresh');
  assert.equal(refreshed.status, 'ready');
});

test('multi-day queue keeps date and site order, continues after empty or ordinary date errors, and aggregates results', async () => {
  const order = [];
  const networkError = Object.assign(new Error('temporary'), { code: 'network', stopQueue: false });
  const result = await core.executeMultiDayJobs([
    { date: '2026-02-02', dateToken: 'two', selected: true },
    { date: '2026-01-31', dateToken: 'first', selected: true },
    { date: '2026-02-01', dateToken: 'empty', selected: true },
    { date: '2026-02-03', dateToken: 'broken', selected: true }
  ], {
    async scanDate(descriptor) {
      order.push(`scan:${descriptor.date}`);
      if (descriptor.dateToken === 'empty') return { items: [] };
      if (descriptor.dateToken === 'broken') throw networkError;
      return {
        items: descriptor.dateToken === 'first'
          ? [{ id: 'A', status: 'pending' }, { id: 'B', status: 'pending' }]
          : [{ id: 'C', status: 'pending' }]
      };
    },
    async processItem(item, job) {
      order.push(`download:${job.date}:${item.id}`);
      item.status = item.id === 'B' ? 'manual' : 'done';
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  assert.deepEqual(order, [
    'scan:2026-01-31',
    'download:2026-01-31:A',
    'download:2026-01-31:B',
    'scan:2026-02-01',
    'scan:2026-02-02',
    'download:2026-02-02:C',
    'scan:2026-02-03'
  ]);
  assert.deepEqual(result.dateJobs.map((job) => job.status), ['done', 'empty', 'done', 'error']);
  assert.deepEqual(
    {
      completedDates: result.completedDates,
      failedDates: result.failedDates,
      completed: result.completed,
      failed: result.failed,
      manual: result.manual,
      stopped: result.stopped,
      cancelled: result.cancelled
    },
    { completedDates: 3, failedDates: 1, completed: 2, failed: 0, manual: 1, stopped: false, cancelled: false }
  );
});

test('multi-day access stop prevents every later date from starting', async () => {
  const scans = [];
  const login = Object.assign(new Error('login required'), { code: 'login', stopQueue: true });
  const result = await core.executeMultiDayJobs([
    { date: '2026-01-01', dateToken: 'ok', selected: true },
    { date: '2026-01-02', dateToken: 'login', selected: true },
    { date: '2026-01-03', dateToken: 'must-not-run', selected: true }
  ], {
    async scanDate(descriptor) {
      scans.push(descriptor.dateToken);
      if (descriptor.dateToken === 'login') throw login;
      return { items: [] };
    },
    async processItem() {},
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  assert.deepEqual(scans, ['ok', 'login']);
  assert.equal(result.stopped, true);
  assert.equal(result.stopCode, 'login');
  assert.deepEqual(result.dateJobs.map((job) => job.status), ['empty', 'error', 'pending']);
});

test('multi-day access stop treats a persistent rate limit as global after its retry layer gives up', async () => {
  const scans = [];
  const limited = Object.assign(new Error('rate limited'), { code: 'rate_limit', stopQueue: false });
  const result = await core.executeMultiDayJobs([
    { date: '2026-01-01', dateToken: 'limited', selected: true },
    { date: '2026-01-02', dateToken: 'must-not-run', selected: true }
  ], {
    async scanDate(descriptor) {
      scans.push(descriptor.dateToken);
      throw limited;
    },
    async processItem() {},
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  assert.deepEqual(scans, ['limited']);
  assert.equal(result.stopped, true);
  assert.equal(result.stopCode, 'rate_limit');
});

test('multi-day access stop treats an off-host article redirect as terminal even when the item error was marked manual', async () => {
  const scans = [];
  const offHost = Object.assign(new Error('off host'), {
    code: 'off_host',
    stopQueue: false,
    manual: true
  });
  const result = await core.executeMultiDayJobs([
    { date: '2026-01-01', dateToken: 'first', selected: true },
    { date: '2026-01-02', dateToken: 'must-not-run', selected: true }
  ], {
    async scanDate(descriptor) {
      scans.push(descriptor.dateToken);
      return { items: [{ id: descriptor.dateToken, status: 'pending' }] };
    },
    async processItem() {
      throw offHost;
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  assert.deepEqual(scans, ['first']);
  assert.equal(result.stopped, true);
  assert.equal(result.stopCode, 'off_host');
});

test('CAPTCHA verification waits, retries the same article, and preserves download order', async () => {
  const events = [];
  const attempts = new Map();
  let releaseVerification;
  let signalVerification;
  const verificationEntered = new Promise((resolve) => {
    signalVerification = resolve;
  });
  const captcha = Object.assign(new Error('captcha required'), { code: 'captcha', stopQueue: true });
  const running = core.executeMultiDayJobs([
    { date: '2026-11-01', dateToken: 'first', selected: true },
    { date: '2026-11-02', dateToken: 'second', selected: true }
  ], {
    async scanDate(job) {
      events.push(`scan:${job.date}`);
      return {
        items: job.dateToken === 'first'
          ? [{ id: 'A', status: 'pending' }, { id: 'B', status: 'pending' }, { id: 'C', status: 'pending' }]
          : [{ id: 'D', status: 'pending' }]
      };
    },
    async processItem(item, job) {
      const attempt = (attempts.get(item.id) || 0) + 1;
      attempts.set(item.id, attempt);
      events.push(`download:${job.date}:${item.id}:${attempt}`);
      if (item.id === 'B' && attempt === 1) throw captcha;
      item.status = 'done';
    },
    async waitForVerification(error, context) {
      assert.equal(error.code, 'captcha');
      assert.equal(context.item.id, 'B');
      assert.equal(context.item.status, 'verification');
      signalVerification();
      return new Promise((resolve) => {
        releaseVerification = resolve;
      });
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  const firstState = await Promise.race([
    verificationEntered.then(() => 'waiting'),
    running.then(() => 'finished')
  ]);
  assert.equal(firstState, 'waiting');
  assert.deepEqual(events, [
    'scan:2026-11-01',
    'download:2026-11-01:A:1',
    'download:2026-11-01:B:1'
  ]);
  releaseVerification('retry');
  const result = await running;
  assert.deepEqual(events, [
    'scan:2026-11-01',
    'download:2026-11-01:A:1',
    'download:2026-11-01:B:1',
    'download:2026-11-01:B:2',
    'download:2026-11-01:C:1',
    'scan:2026-11-02',
    'download:2026-11-02:D:1'
  ]);
  assert.equal(attempts.get('A'), 1);
  assert.equal(result.stopped, false);
  assert.equal(result.completed, 4);
});

test('CAPTCHA verification waits again when the retried article is challenged twice', async () => {
  const attempts = [];
  const gates = [];
  const captcha = Object.assign(new Error('captcha required'), { code: 'captcha', stopQueue: true });
  const waitForGateCount = async (count) => {
    for (let index = 0; index < 30 && gates.length < count; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(gates.length, count);
  };
  const running = core.executeMultiDayJobs([
    { date: '2026-11-01', dateToken: 'first', selected: true }
  ], {
    async scanDate() {
      return { items: [{ id: 'B', status: 'pending' }, { id: 'C', status: 'pending' }] };
    },
    async processItem(item) {
      attempts.push(item.id);
      if (item.id === 'B' && attempts.filter((id) => id === 'B').length < 3) throw captcha;
      item.status = 'done';
    },
    async waitForVerification() {
      return new Promise((resolve) => gates.push(resolve));
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  await waitForGateCount(1);
  assert.deepEqual(attempts, ['B']);
  gates[0]('retry');
  await waitForGateCount(2);
  assert.deepEqual(attempts, ['B', 'B']);
  gates[1]('retry');
  const result = await running;
  assert.deepEqual(attempts, ['B', 'B', 'B', 'C']);
  assert.equal(result.completed, 2);
});

test('CAPTCHA resume target marks only skipped articles handled and processes the selected article next', async () => {
  const events = [];
  const captcha = Object.assign(new Error('captcha required'), { code: 'captcha', stopQueue: true });
  const result = await core.executeMultiDayJobs([
    { date: '2026-11-01', dateToken: 'first', selected: true }
  ], {
    async scanDate() {
      return {
        items: ['A', 'B', 'C', 'D', 'E'].map((id) => ({ id, title: `article-${id}`, status: 'pending' }))
      };
    },
    async processItem(item) {
      events.push(item.id);
      if (item.id === 'B') throw captcha;
      item.status = 'done';
    },
    async waitForVerification(_error, context) {
      assert.equal(context.itemIndex, 1);
      return { type: 'resume-from', itemIndex: 4 };
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  assert.deepEqual(events, ['A', 'B', 'E']);
  assert.deepEqual(
    result.dateJobs[0].items.map((item) => [item.id, item.status]),
    [
      ['A', 'done'],
      ['B', 'manual_done'],
      ['C', 'manual_done'],
      ['D', 'manual_done'],
      ['E', 'done']
    ]
  );
  assert.equal(result.completed, 2);
  assert.equal(result.manualDone, 3);
  assert.equal(result.manual, 0);
  assert.equal(result.failed, 0);
});

test('CAPTCHA resume target equal to the blocked article retries it and can wait again', async () => {
  const attempts = [];
  const captcha = Object.assign(new Error('captcha required'), { code: 'captcha', stopQueue: true });
  let waits = 0;
  const result = await core.executeMultiDayJobs([
    { date: '2026-11-01', dateToken: 'first', selected: true }
  ], {
    async scanDate() {
      return { items: [{ id: 'B', status: 'pending' }, { id: 'C', status: 'pending' }] };
    },
    async processItem(item) {
      attempts.push(item.id);
      if (item.id === 'B' && attempts.filter((id) => id === 'B').length < 3) throw captcha;
      item.status = 'done';
    },
    async waitForVerification(_error, context) {
      waits += 1;
      return { type: 'resume-from', itemIndex: context.itemIndex };
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  assert.deepEqual(attempts, ['B', 'B', 'B', 'C']);
  assert.equal(waits, 2);
  assert.equal(result.completed, 2);
  assert.equal(result.manualDone, 0);
});

test('CAPTCHA resume target rejects backward and out-of-range indexes without starting later work', async () => {
  for (const targetIndex of [0, 3]) {
    const events = [];
    const captcha = Object.assign(new Error('captcha required'), { code: 'captcha', stopQueue: true });
    const result = await core.executeMultiDayJobs([
      { date: '2026-11-01', dateToken: 'first', selected: true }
    ], {
      async scanDate() {
        return { items: ['A', 'B', 'C'].map((id) => ({ id, status: 'pending' })) };
      },
      async processItem(item) {
        events.push(item.id);
        if (item.id === 'B') throw captcha;
        item.status = 'done';
      },
      async waitForVerification() {
        return { type: 'resume-from', itemIndex: targetIndex };
      },
      async waitForResume() {},
      async waitBetweenItems() {}
    });

    assert.deepEqual(events, ['A', 'B']);
    assert.equal(result.stopped, true);
    assert.equal(result.stopCode, 'resume_invalid');
    assert.equal(result.manualDone, 0);
  }
});

test('CAPTCHA verification cancellation finalizes the blocked and later work', async () => {
  const controller = new AbortController();
  let signalVerification;
  const verificationEntered = new Promise((resolve) => {
    signalVerification = resolve;
  });
  const captcha = Object.assign(new Error('captcha required'), { code: 'captcha', stopQueue: true });
  const cancelled = Object.assign(new Error('cancelled'), { code: 'cancelled' });
  const running = core.executeMultiDayJobs([
    { date: '2026-11-01', dateToken: 'first', selected: true },
    { date: '2026-11-02', dateToken: 'second', selected: true }
  ], {
    signal: controller.signal,
    async scanDate() {
      return { items: [{ id: 'B', status: 'pending' }, { id: 'C', status: 'pending' }] };
    },
    async processItem() {
      throw captcha;
    },
    async waitForVerification() {
      signalVerification();
      return new Promise((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(cancelled), { once: true });
      });
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  const firstState = await Promise.race([
    verificationEntered.then(() => 'waiting'),
    running.then(() => 'finished')
  ]);
  assert.equal(firstState, 'waiting');
  controller.abort();
  const result = await running;
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.dateJobs.map((job) => job.status), ['cancelled', 'cancelled']);
  assert.deepEqual(result.dateJobs[0].items.map((item) => item.status), ['cancelled', 'cancelled']);
});

test('CAPTCHA verification hook is not offered for other terminal access errors', async () => {
  let verificationCalls = 0;
  const forbidden = Object.assign(new Error('forbidden'), { code: 'forbidden', stopQueue: true });
  const result = await core.executeMultiDayJobs([
    { date: '2026-11-01', dateToken: 'first', selected: true },
    { date: '2026-11-02', dateToken: 'second', selected: true }
  ], {
    async scanDate() {
      return { items: [{ id: 'A', status: 'pending' }] };
    },
    async processItem() {
      throw forbidden;
    },
    async waitForVerification() {
      verificationCalls += 1;
      return 'retry';
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  assert.equal(verificationCalls, 0);
  assert.equal(result.stopped, true);
  assert.equal(result.stopCode, 'forbidden');
  assert.deepEqual(result.dateJobs.map((job) => job.status), ['error', 'pending']);
});

test('verification gate resolves once and a later challenge gets an independent gate', async () => {
  const paper = { paperFingerprint: 'detail|N001|BJRB|北京日报' };
  const first = core.createVerificationGate(paper, {
    date: '2026-11-02',
    itemId: 'B',
    title: '验证码文章'
  });
  assert.equal(first.state.date, '2026-11-02');
  assert.equal(first.resume({ ...paper }), true);
  assert.equal(first.resume({ ...paper }), false);
  assert.equal(await first.promise, 'retry');

  const second = core.createVerificationGate(paper, { date: '2026-11-02', itemId: 'B' });
  assert.notEqual(second, first);
  assert.equal(second.resume({ ...paper }), true);
  assert.equal(await second.promise, 'retry');
});

test('verification gate resume target returns a valid selected index and rejects invalid indexes', async () => {
  const paper = { paperFingerprint: 'detail|N001|BJRB|北京日报' };
  const valid = core.createVerificationGate(paper, {
    date: '2026-11-02',
    itemId: 'B',
    itemIndex: 1,
    itemCount: 4
  });
  assert.equal(valid.resume(paper, { type: 'resume-from', itemIndex: 3 }), true);
  assert.deepEqual(await valid.promise, { type: 'resume-from', itemIndex: 3 });

  for (const itemIndex of [0, 4, 1.5]) {
    const invalid = core.createVerificationGate(paper, {
      date: '2026-11-02',
      itemId: 'B',
      itemIndex: 1,
      itemCount: 4
    });
    assert.equal(invalid.resume(paper, { type: 'resume-from', itemIndex }), false);
    await assert.rejects(invalid.promise, (error) => error && error.code === 'resume_invalid');
  }
});

test('verification gate cancellation rejects the pending wait exactly once', async () => {
  const paper = { paperFingerprint: 'detail|N001|BJRB|北京日报' };
  const gate = core.createVerificationGate(paper, { date: '2026-11-02', itemId: 'B' });
  const cancelled = Object.assign(new Error('cancelled'), { code: 'cancelled' });
  const rejected = assert.rejects(gate.promise, (error) => error && error.code === 'cancelled');
  assert.equal(gate.cancel(cancelled), true);
  assert.equal(gate.cancel(cancelled), false);
  await rejected;
});

test('verification context mismatch rejects continuation instead of retrying the article', async () => {
  const expected = { paperFingerprint: 'detail|N001|BJRB|北京日报' };
  const different = { paperFingerprint: 'detail|N002|GMRB|光明日报' };
  const gate = core.createVerificationGate(expected, { date: '2026-11-02', itemId: 'B' });
  const rejected = assert.rejects(
    gate.promise,
    (error) => error && error.code === 'stale' && error.stopQueue === true
  );
  assert.equal(gate.resume(different), false);
  await rejected;
  assert.equal(gate.resume(expected), false);
});

test('multi-day cancellation after one article prevents the next article and every later date', async () => {
  const controller = new AbortController();
  const events = [];
  const result = await core.executeMultiDayJobs([
    { date: '2026-01-01', dateToken: 'first', selected: true },
    { date: '2026-01-02', dateToken: 'second', selected: true }
  ], {
    signal: controller.signal,
    async scanDate(descriptor) {
      events.push(`scan:${descriptor.date}`);
      return { items: [{ id: 'A', status: 'pending' }, { id: 'B', status: 'pending' }] };
    },
    async processItem(item, job) {
      events.push(`download:${job.date}:${item.id}`);
      item.status = 'done';
      controller.abort();
    },
    async waitForResume() {},
    async waitBetweenItems() {}
  });

  assert.deepEqual(events, ['scan:2026-01-01', 'download:2026-01-01:A']);
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.dateJobs.map((job) => job.status), ['cancelled', 'cancelled']);
});

test('multi-day cancellation thrown from a wait boundary still finalizes every unfinished date', async () => {
  const cancelled = Object.assign(new Error('cancelled'), { code: 'cancelled' });
  let waits = 0;
  const result = await core.executeMultiDayJobs([
    { date: '2026-01-01', dateToken: 'empty', selected: true },
    { date: '2026-01-02', dateToken: 'must-not-run', selected: true }
  ], {
    async scanDate() {
      return { items: [] };
    },
    async processItem() {},
    async waitForResume() {},
    async waitBetweenItems() {
      waits += 1;
      throw cancelled;
    }
  });

  assert.equal(waits, 1);
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.dateJobs.map((job) => job.status), ['empty', 'cancelled']);
});

test('multi-day queue waits at a pause boundary before starting the next date', async () => {
  let paused = false;
  let releasePause;
  const resumePromise = new Promise((resolve) => {
    releasePause = resolve;
  });
  const scans = [];
  const running = core.executeMultiDayJobs([
    { date: '2026-01-01', dateToken: 'first', selected: true },
    { date: '2026-01-02', dateToken: 'second', selected: true }
  ], {
    async scanDate(descriptor) {
      scans.push(descriptor.dateToken);
      if (descriptor.dateToken === 'first') paused = true;
      return { items: [] };
    },
    async processItem() {},
    async waitForResume() {
      if (paused) await resumePromise;
    },
    async waitBetweenItems() {}
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(scans, ['first']);
  paused = false;
  releasePause();
  const result = await running;
  assert.deepEqual(scans, ['first', 'second']);
  assert.equal(result.completedDates, 2);
});

test('multi-day queue context tolerates a visible-date change but single-day context does not', () => {
  const firstPage = { fingerprint: 'paper|2026-01-01|token-one' };
  const nextPage = { fingerprint: 'paper|2026-02-01|token-two' };
  const paper = { paperFingerprint: 'detail|N001|RMRB|人民日报' };
  const otherPaper = { paperFingerprint: 'detail|N002|GMRB|光明日报' };

  assert.equal(core.queueContextMatches('single', firstPage, paper, nextPage, paper), false);
  assert.equal(core.queueContextMatches('multi', firstPage, paper, nextPage, paper), true);
  assert.equal(core.queueContextMatches('multi', firstPage, paper, nextPage, otherPaper), false);
});

test('mode state keeps single-day items paired with their original fingerprint across multi-day discovery', () => {
  const state = {
    mode: 'single',
    items: [{ id: 'day-a-article' }],
    context: { fingerprint: 'paper|day-a' },
    stale: false,
    singleDay: { items: [], context: null, stale: false }
  };
  core.transitionModeState(state, 'multi', { fingerprint: 'paper|day-a' });
  assert.deepEqual(state.singleDay.items.map((item) => item.id), ['day-a-article']);
  assert.equal(state.singleDay.context.fingerprint, 'paper|day-a');
  assert.deepEqual(state.items, []);

  state.items = [{ id: 'multi-day-active' }];
  state.context = { fingerprint: 'paper|day-b' };
  core.transitionModeState(state, 'single', { fingerprint: 'paper|day-b' });
  assert.deepEqual(state.items.map((item) => item.id), ['day-a-article']);
  assert.equal(state.context.fingerprint, 'paper|day-a');
  assert.equal(state.stale, true);
});

test('date month grouping is stable across a year boundary and reports selection counts', () => {
  const groups = core.groupDatesByMonth([
    { date: '2026-01-02', month: '2026-01', selected: false },
    { date: '2025-12-31', month: '2025-12', selected: true },
    { date: '2026-01-01', month: '2026-01', selected: true }
  ]);

  assert.deepEqual(groups.map((group) => group.month), ['2025-12', '2026-01']);
  assert.deepEqual(groups[0].dates.map((entry) => entry.date), ['2025-12-31']);
  assert.deepEqual(groups[1].dates.map((entry) => entry.date), ['2026-01-01', '2026-01-02']);
  assert.deepEqual(groups.map((group) => [group.selectedCount, group.total]), [[1, 1], [1, 2]]);
});

test('multi-day summary warns above 31 selected dates and aggregates date and article progress', () => {
  const waiting = core.buildMultiDaySummary({
    availableDates: 35,
    selectedDates: 32,
    currentDate: ''
  }, []);
  assert.equal(waiting.warning.includes('32'), true);
  assert.equal(waiting.text, '已选 32/35 个出版日');

  const active = core.buildMultiDaySummary({
    availableDates: 4,
    selectedDates: 4,
    currentDate: '2026-01-02'
  }, [
    { date: '2026-01-01', status: 'done', completed: 2, failed: 1, manual: 0 },
    { date: '2026-01-02', status: 'downloading', completed: 1, failed: 0, manual: 1 },
    { date: '2026-01-03', status: 'empty', completed: 0, failed: 0, manual: 0 },
    { date: '2026-01-04', status: 'error', completed: 0, failed: 0, manual: 0 }
  ]);
  assert.deepEqual(
    {
      completedDates: active.completedDates,
      failedDates: active.failedDates,
      articleCompleted: active.articleCompleted,
      articleFailed: active.articleFailed,
      articleManual: active.articleManual
    },
    { completedDates: 2, failedDates: 1, articleCompleted: 3, articleFailed: 1, articleManual: 1 }
  );
  assert.equal(active.text, '日期 2/4 · 当前 2026-01-02 · 文章完成 3 · 手动完成 0 · 失败 1 · 需手动 1');
});
