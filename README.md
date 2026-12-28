# OpsDeck

One person runs this company. The work used to live in chat threads, shared docs and people's heads — by morning, nobody could say what was actually done, what was waiting, and what was broken. OpsDeck is the one board that answers all three: the AI operator and her working lanes write their own results back as they finish, so the board shows what happened, not what someone remembered to type.

这家公司实际上是一个人在跑。以前活儿散在聊天记录、共享文档和各人脑子里 — 到了早上，没人说得清昨天到底做完了什么、什么还卡着、什么坏了。OpsDeck 就是一块回答这三个问题的板：AI 运营和她的各条工作线完工后自己把结果写回板上，板上显示的是真发生过的事，不是事后凭记忆补的。

## The seven pages

Grouped, Semi-style left rail — daily work first, topics second, records last:

| Page | 这页回答什么问题 — what this page answers |
| --- | --- |
| **今天** Today | 今天要做什么、已经做完了什么 — What needs doing today, and what is already done |
| **待拍板** Awaiting decisions | 哪些事卡在决策人那里、卡了多久 — What is blocked on a decision-maker, and for how many days |
| **状态** Status | 四个网站和服务器还活着吗、舰队里的程序都在什么状态 — Are the websites and servers still alive, and what state is every program in the fleet in |
| **增长** Growth | Foxuma 在长吗、Founding 还剩几席 — Is Foxuma growing, and how many Founding seats are left |
| **回国** China trip | 走之前要清什么、在华要办什么、航班什么状态 — What to clear before departure, what to handle in China, and the flight status |
| **历史** History | 做完的事去哪查、哪天做的 — Where finished work goes, and on which day it was done |
| **Tina 面板** Tina Control Panel | Tina 自己健不健康 — 记忆与系统文件、空间、技能、定时任务、联动服务、邮件与 AI 席位用量，每项带健康判定 — Tina's own health check: memory and system files, spaces, skills, scheduled jobs, linked services, mail and AI-seat usage, each with a health verdict |

Each new page carries a one-line purpose statement at its top and its own **data-updated timestamp** (the newest write-back in that page's section) — a page is only as fresh as its lane's last write, and the board says so.

## Architecture

架构一句话：所有工作线都通过同一组动作往同一张表里写，没有第二条写路径；每个页面看到的视图都从同一批数据当场算出，所以页面之间不会互相矛盾；数字只来自源头记录，喂数还没到就如实标「尚未同步」——这块板从不编数字填空。

- **Board actions are the only write path.** Every lane — bookkeeping, product, outreach, monitoring — updates the board through the same small set of typed actions (`addItem`, `updateItem`, `closeItem`, `appendDoneToday`, …) against one items table. There is no second write path, no hand-edited state, and no page-private database.
- **Nightly reset.** A scheduled job archives the day's completed work into History shortly after midnight (Toronto time) and starts 今天 clean. Nothing is deleted — done work moves, it doesn't vanish.
- **Read models are derived, not stored.** Each page's view (open items, this week's cleared decisions, growth lanes) is computed from the same item rows at read time, so pages can never disagree with each other.
- **Data discipline.** Numbers on this board only ever come from source ledgers and registers — the accounting system's own reports, the product's own database counts, the bank-feed register. A page whose verified feed has not landed yet shows an honest **“尚未同步 / Not synced yet”** state. The board never invents a number to fill a space: an empty page with a truthful label beats a populated page with a guess.
- **Secrets stay out.** No credentials, payment details, or third-party personal data live in the board; it holds operational state, not the underlying records.

## A note on this repository

This repo is the **sanitized public twin** of the live board. The live OpsDeck runs on real operational data — real amounts, real client names, real people's names — and none of that is published here. Demo seeds, example sites, and the fictional demo tenant (“Maple & Grain”) stand in for the real feeds, so the code, layout, and conventions can be read exactly as they run, without the data.

**Screenshots:** none are included, deliberately. The live board's screens contain real operational data, and captures are only ever published from a fully fictional dataset — until a mock-data capture harness exists, this README describes the pages instead of picturing them.

## Tech

- Client: React + TypeScript, with a Semi Design–informed component layer (grouped left rail, tables, tags, deadline chips), bilingual （中文 / English) throughout.
- Server: typed action layer over a single SQLite database (Drizzle schema + migrations), Toronto-time day boundaries everywhere.
- One artifact, one board: the seven pages are tabs of a single app, not seven apps.

## Version notes

**v2.8 (2026-12-28)**

- **The decisions strip is now permanent on page 1.** It used to render only when something was waiting; now the card always sits at the top of the Today page — populated, it is the same accent card as before (count badge, answer / dismiss / undo flows untouched), and empty it renders the same card in a quiet variant: the section title plus a calm “暂无待拍板 / No decisions pending”, no count badge, with a just-answered verdict and its undo living inside the card instead of on a standalone thin line. Its content rule is part of the feature: the strip is fed only by the daily decision summary with genuinely new items that need the owner's call — parked, never-re-raise items never enter it.
- **A new 本周钱况 (this week's money) strip sits directly under it.** It reads exactly two aggregate rows out of the board's money section — deposits still to collect and completion balances, written by the weekly collections feed — and shows each CAD figure in the board's money caliber (thousands separators, two decimals) with an “as of” date parsed from the rows' own notes. A missing row or a missing figure reads 尚未同步 — never $0, never a guessed number. The dormant money pipeline (retired as a page in v1.9.1, field-completed in v1.9.2) finally has its surface: two numbers, no page.
- **Also landed since the v2.5 sync** (intermediate releases, folded into this export): page 1 polls a lightweight change stamp every 25 s and refetches board data only when something actually changed, replacing the blanket 60-second refresh; the four personal-device program rows were removed from the registry, with a one-time idempotent cleanup action for their stored state; a row's blocked state is now derived from everything the item itself says (a held marker in the detail counts, not just an exact “blocked” status); the decision and money lists are handed over in due-date order from the server, so no feed can drift back into stored order; and form inputs take their limits from the actions' own request schemas, with an empty title producing an inline error instead of a silently disabled button.

**v2.5 (2026-11-17)**

- **A seventh page: Tina Control Panel.** The board gains a page that watches the watcher — the AI operator's own health: memory and system files, spaces, skills, scheduled jobs, linked services, mail checks and AI-seat usage, filed as weekly snapshots through a new `reportControlPanel` action (migration 0013 adds the snapshots table). Each quantity carries a plain health verdict, the headline numbers get a week-by-week trend, and a 「该整理了」 cleanup list carries a suggested action per row (close / delete / keep) that the owner applies with a tap — cleanup rows ride the same items table via a new `panel` section, no second write path. Until the first snapshot lands, the page says 尚未同步 and shows no numbers at all.
- **Status page cleanup.** The programs area's group headers now count only true anomalies — unverified rows and deliberate offs are no longer folded into an "abnormal" total; a stale verification reads as a quiet age instead of an alarm, offs sink to the bottom of their group, and every program row collapses to one line by default. The page got roughly 40% shorter without losing a single row.

**v2.4 (2026-11-16)**

- **The lists became clickable.** Rows on the deadline and decisions pages open a detail panel with full create / edit / mark-done / delete against the same items table — the board's own source, no new write path. Migration 0012 stamps how each row was closed (`closed_kind`), so "marked done" and "deleted" stay distinguishable afterwards, and a recently-closed list makes undoing a misclick trivial.


**v2.3.1 (2026-11-13)**

- **The shell drops one size.** The navigation rail narrows (240px → 208px) and its rows shorten (40px → 36px on desktop, at 13px type); the phone grid rows go 36px → 32px — the board's own 32px tap floor, never below it — while the count badges stay 11px so nothing gets harder to read. The top bar loses vertical padding (12/8px → 8/6px) and the hero count drops one type step (30px → 24px): the header sits about 10px shorter, and the reclaimed width and height go to the content column. Active/hover feedback, the 3×2 phone grid, and the no-sideways-scroll rule are unchanged, and no data, action, or feed is touched. The final shell numbers are written into the Semi baseline, so future shells are built to them.
- **One correction to v2.3's fold.** The three website-body program rows are removed from the registry outright (41 → 38) — folded or not, they duplicated the website status card, and website status now lives only in that card. The folded card holds the hosted third-party shell alone (1/1); the removed rows' stored state and audit history are kept, simply unlisted.

**v2.3 (2026-11-13)**

- **Subtraction first.** Every page was re-audited against one ruler — is it ours, is it actually used, does it need to be seen? The three website-body program rows duplicated the website status cards directly above them, and one hosted third-party shell is not board content; all four move into a new folded card at the end of the Programs section: collapsed by default behind its "4/4 normal" summary, anomalies still float out of it, one click restores every row. The footer's four outward profile links (portfolio / GitHub / Typebook / file sharing) are gone — every page's footer is now the single version line. Nothing was deleted: the cuts are surface-level and reversible, and the data underneath is untouched.
- **Programs regrouped by whose they are.** The old control-category groups （状态只读 / 必须常开 / 可按需开关 / 设备） give way to four cards by primary use: 公司 (22 — fleet infrastructure, the work hub, model runtimes, drive mirrors, backups, document services), 个人 (9 — the game server and its kit, the proxy nodes, personal tools; the proxy start-by-default switch rides in this card's header), 设备 (6, unchanged), and the folded card (4). Each program sits in exactly one card; group headers keep the v2.2 summary style — one "N/N normal" line, anomalies expanded on top.
- **待拍板 leaves the long scroll.** The waiting-on-decision list becomes age-bucket cards side by side (this build: "waiting 7–13 days" and "under 7 days"); the buckets are consecutive slices of the same aging order, so reading across the cards reproduces the old list exactly — waited-days badges, hard-date badges, and the cleared-this-week strip unchanged.
- **One layout law, board-wide.** Every page is a 2–3 column card grid — no single-column long lists anywhere: the growth cards and the history day-cards join 3-column grids, the trip page puts its flight card and key dates side by side, and the status page keeps its website/server cards beside the 2-column program grid. At phone width the navigation rail becomes a 3×2 grid instead of a horizontal scroll — the last overflow on the board is gone.
- **Visual alignment pass.** The other five pages align to the Today page's card spec and spacing ramp; motion is unified into a single theme token (200 ms on an ease-out entry curve) instead of per-element values. As in v2.2: presentation only — the registry, the control chain, and the data are untouched.

**v2.2 (2026-11-13)**

- **Status page slimmed to conclusions.** A program row's face is now its name, its state, and its controls — the evidence line, the last-verified time, and the audit detail move behind a per-row expand. A row that is down, unverified, or stale (no verified report in 24 hours) expands itself and floats to the top of its group; every group header carries an "N/N normal · N anomalies" summary and can fold shut, with anomalies staying visible even while folded. A normal row shows no timestamp anywhere on the page face.
- **One home per datum, corrected.** The deadline list, the weather, the exchange rate, and Spotify leave the status page — that page is websites/servers, programs, and devices only. The deadlines return to the Today page as the full inline list (the morning glance beat the dedupe rule); weather, the rate, and Spotify shrink to a one-line environment strip at the bottom of Today — condition and temperature for Toronto and for the destination, the CAD→CNY rate, and Spotify's state with play/pause.
- **Weather phrases render as natural Chinese.** The English source phrases map through a compositional table — exact phrases, sky-condition nouns, modifiers, time-of-day suffixes — with precipitation-probability and phrase-composition rules, instead of a word-for-word gloss; anything unmapped falls back to the source text rather than a guess.
- Presentation only, as in v2.1: data, action contracts, and program-button behavior are untouched.

**v2.1 (2026-11-13)**

- **Polish pass: one home per datum, one spec per element, no dead space.** Mark's two review notes — "messages must not appear twice, keep it consistent and clean" and "compact — there is too much dead space" — drive the whole release. Data, action contracts, and program-button behavior are untouched; this is presentation only.
- **Dedupe.** The deadlines list now lives only on the status page (the today page keeps a one-line link row: count + nearest item); the trip countdown strip on page 1 is a single line (label + days + link) and the trip page is the trip's only home; weather, the exchange rate, and Spotify render only on the status page, with the header keeping just a dataless status chip that links there; the trip page's ad-hoc destination weather strip is replaced by the same weather-line component the status card uses, so the destination renders in exactly one shape (its 7-day forecast grid stays — it exists nowhere else).
- **Status page order:** status cards → 程序 (Programs) → deadlines → weather / FX / Spotify at the bottom.
- **History page density:** day groups fold shut by default (date + count + a one-line summary); expanded days are calm plain rows — the wall of green chips is gone.
- **Consistency:** one section-heading spec, one badge spec for every chip board-wide, program group subheads unified.
- **Compact:** one spacing scale in the theme, applied board-wide through the shared card class and the stack/gap utilities; the page-1 three-column grid no longer equal-height-stretches its cards, so card height hugs its content.

**v2.0 (2026-11-13)**

- **Design overhaul: navigation moves into a Semi-style left rail.** The pages keep their groups （日常 / 专题 / 记录）, each tab carrying the board's one inline-SVG line-icon set; at phone width the rail collapses to a single horizontally scrollable tab row — it never wraps and never hides a page behind a hamburger. The header keeps only the brand, the key status chips, refresh, and the preference controls; the weather, the CAD→CNY rate, and Spotify move off the header into info cards on the status page. The framework's emoji and ad-hoc glyphs in labels are gone board-wide — item data text itself is untouched.
- **The status page gains the 程序区 (Programs).** The fleet's program registry is hard-coded in server code: which controls a program may expose is a structural property of the code, never of the data, so no feed or row can widen a program's control surface. Read-only rows render no buttons at all; always-on programs get restart (or run-now for scheduled tasks) and never a stop; on-demand programs get start / stop / restart; devices get restart only, never power-off. A button press only *registers* a request (`requestProgramControl`) — the board runtime cannot reach the machines, so Tina's lane executes the request over SSH and `reportProgramResult` writes the verified state back; until that report lands, the row shows 已登记 · 待执行 and the displayed state does not move. Every request and every result is appended to an audit trail shown on the page, and the proxy pair shares one group-level 默认自启 (start-by-default) switch through the same request/report path. A program that has never been verified renders 未核验 — never a guessed state. Two programs whose restart can disturb people (a game server, and the machine hosting it) pass an announce-first confirmation before a request is even filed.

**v1.9.2 (2026-11-13)**

- **Money rows gained a real numeric `amount` field, end to end.** The actions had accepted an amount argument all along, but with no column behind it the value silently vanished — read-backs returned nothing. Migration 0010 adds `items.amount` (numeric, nullable); `addItem` / `updateItem` now persist it and `getBoard` returns `amount: number | null` on every row (null outside the money section). The page set is unchanged at six and the CFO display remains retired — the money pipeline is dormant, but now field-complete for whatever surface uses it next. The one-word fix to a stale “seven pages” code comment rides along in this sync's export copy.

**v1.9.1 (2026-11-13)**

- **CFO page retired, one day after it shipped, on Mark's call** — collections are not his job and he never opened it, so the page answered a question he doesn't ask. The tab and the page are removed; the board is six pages. Only the display is gone: the money data pipeline — the server-side `money` section, its rows, and the write-back actions the bookkeeping lane feeds — is retained dormant server-side, ready to power another surface if one is ever wanted.

**v1.9.0 (2026-11-13)**

- **Renamed: Tina Ops Board → OpsDeck.** Outward references only — the app title, header wordmark, page titles, and this repo. Internal identifiers (data keys, action names) are unchanged on purpose.
- **Three new pages:** 待拍板 (everything waiting on a decision, sorted by drag days, with a “cleared this week” strip), CFO (receivables / payables over the next 30 days, totals summed only from written-back rows), and 增长 (Founding seats, funnel, outreach — fed by verified counts only).
- **回国 expanded in place:** the trip checklist gains a flight card, a key-dates strip with live day-count badges, and the destination weather card.
- **Navigation:** the flat tab row becomes grouped Semi-style tabs （日常 / 专题 / 记录）, one line at every width, scrolling horizontally on narrow screens with the active tab kept in view.
- **Every page footer** now reads, in one line: the version stamp below.


## License

This project was previously released under the MIT License. It is now source-available under the PolyForm Noncommercial License 1.0.0 — free for personal and noncommercial use; commercial use requires a separate license from the author. See [LICENSE](LICENSE).

For a commercial license, contact Ze (Mark) Song via https://github.com/marksong0917.
---

OpsDeck · v2.8 · Built by Tina for Mark
