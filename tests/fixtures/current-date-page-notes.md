# 当前知网报纸日期页结构记录

检查日期：2026-11-18。以下记录用于维护选择器，不包含可复用的签名参数、账号信息或下载令牌。

## 报纸导航页

- 地址：`https://navi.cnki.net/knavi/newspapers/index`
- 中央级和地方级入口在当前版本是 `a.click`，没有普通 `href`，由页面自己的 `Submit.naviSearch(...)` 处理。
- 当前观察到入口的 `value` 分别是 `0001`（中央级）和 `0002`（地方级）；脚本不依赖这些固定值。
- 报纸卡片使用普通 `/knavi/detail?p=...` 链接；`p` 是页面生成的签名值，脚本不会构造或改写它。

## 报纸详情与日期浏览

- 当前详情地址形态：`/knavi/detail?p=...`。历史资料也出现 `/knavi/newspapers/{报纸代码}/detail?uniplatform=NZKPT`；脚本不依赖固定路由，只看页面结构。
- 报纸名：隐藏字段 `#shareChName`；备用为报纸信息区标题和 `document.title`。
- 年份：`select#yearlist`。
- 日期：`.jcDate li.select .active a`，可见文本为 `YYYY-MM-DD`，`value` 是页面生成的日期参数。脚本只原样使用当前页面提供的值。
- 文章区：`#articleData table.tableStyle`。
- 当前表头：`序号 / 题名 / [操作] / 作者 / 版号 / 栏目 / 下载次数`。
- 当前文章题名链接：`td.name a[href]`，指向 `https://kns.cnki.net/kcms2/article/abstract?...`。
- 当前文章标识：`td.name b[name="encrypt"][id]`。它只用于去重，不用于构造下载地址。
- 分页字段：`#maxCount`、`#pageCount`、`#pageIndex`；每页 20 条。

页面公开脚本 `npaperdetail.js` 使用当前可见字段向同源的 `/knavi/newspapers/date/articles` 发送普通分页请求。助手只有在 `classid / pykm / 日期 value / pageCount` 都存在时才用同一入口读取本日其他列表页；否则退回“只扫描已渲染表格”。

## PDF 判定边界

- 当前日期表格的每一行是“文章”，即使多行共享相同 `版号`，也不能据此推断为一张版面 PDF。
- 当前日期页中观察到的 `.journalshares` / `bar.cnki.net/bar/download/order?...` 控件没有直接说明 PDF 格式，因此脚本不会把它自动当成 PDF。
- 自动候选必须由链接本身提供 PDF 证据，例如可见文字/标题含 `PDF下载`，历史兼容选择器 `#pdfDown`、`[name="pdfDown"]`、`.btn-dlpdf`，或链接明确以 `.pdf` 结尾。
- `整期`、`版面`、`文章` 只根据该下载控件自身标签和所在行判断；不从远处父容器继承类型。
- `javascript:` 控件、隐藏/禁用控件和非 CNKI HTTPS 地址不会自动执行。

## 改版维护入口

- 表格识别：`getHeaderMap()`、`findArticleTables()`、`descriptorFromArticleRow()`。
- PDF 控件识别：`candidateLabel()`、`elementHasPdfEvidence()`、`extractDirectPdfItems()`。
- 页面上下文：`detectPageContext()`、`getDatePaginationRequest()`。
- 访问控制页面：`detectVisibleAccessOverlay()`、`looksLikeAccessBlock()`。

