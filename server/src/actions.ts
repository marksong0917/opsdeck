// Actions for the Tina Ops Board.
//
// The board is maintained by Tina (the user's agent) through these
// actions; the client only reads. There is no external data feed —
// every row is written explicitly by an add/update/close call, or by
// the one-time seed_board action that imports the brief's real items.

import { defineAction, z, type Ctx, type ActionsModule } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import * as schema from "./schema";
import { privileged } from "@space/privileged";

const sectionEnum = z.enum([
  "decisions",
  "today",
  "deadlines",
  "lanes",
  "china",
  "jason",
  "money",
  "growth",
  "panel",
]);

const verdictEnum = z.enum(["yes", "no"]);

const itemShape = z.object({
  id: z.number(),
  section: sectionEnum,
  lane: z.string(),
  title: z.string(),
  detail: z.string(),
  status: z.string(),
  // v1.9.2: real numeric amount (money rows carry the CAD amount
  // here; every other section's rows return null).
  amount: z.number().nullable(),
  dueDate: z.string().nullable(),
  verdict: z.string(),
  sort: z.number(),
  // v1.9.0: per-item stamps so each new page can show its own
  // 数据更新时间 (the newest updatedAt among its rows) and the jason
  // page can date its 本周已清 rows. Additive — older fields untouched.
  closedAt: z.string().nullable(),
  // v2.4: "done" | "delete" | null — how the row was closed, when
  // closeItem was told. Null for open rows and unmarked closures.
  closedKind: z.string().nullable(),
  updatedAt: z.string(),
});

type ItemRow = typeof schema.items.$inferSelect;

function toItem(row: ItemRow): z.infer<typeof itemShape> {
  return {
    id: row.id,
    section: row.section,
    lane: row.lane,
    title: row.title,
    detail: row.detail,
    status: row.status,
    amount: row.amount,
    dueDate: row.dueDate,
    verdict: row.verdict,
    sort: row.sort,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    closedKind: row.closedKind ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function touchMeta(
  ctx: Ctx,
  verdict?: { itemId: number; verdict: "yes" | "no" },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const verdictFields = verdict
    ? {
        lastVerdictItemId: verdict.itemId,
        lastVerdict: verdict.verdict,
        lastVerdictAt: now,
      }
    : {};
  await db
    .insert(schema.boardMeta)
    .values({ id: 1, updatedAt: now, ...verdictFields })
    .onConflictDoUpdate({
      target: schema.boardMeta.id,
      set: { updatedAt: now, ...verdictFields },
    });
}

const okResponse = z.object({ ok: z.literal(true) });

const doneHistoryShape = z.array(
  z.object({ date: z.string(), items: z.array(z.string()) }),
);

type DoneHistory = z.infer<typeof doneHistoryShape>;

function parseDoneHistory(raw: string | undefined | null): DoneHistory {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is { date: string; items: string[] } =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { date?: unknown }).date === "string" &&
        Array.isArray((entry as { items?: unknown }).items) &&
        (entry as { items: unknown[] }).items.every(
          (i) => typeof i === "string",
        ),
    );
  } catch {
    return [];
  }
}

function parseStringList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (entry): entry is string => typeof entry === "string",
      );
    }
  } catch {
    // fall through
  }
  return [];
}

/** Toronto calendar date (YYYY-MM-DD) for an instant. */
function torontoDateKey(instant: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/** Toronto Monday (YYYY-MM-DD) of the week containing an instant —
 * the week key control-panel snapshots are filed under. */
function torontoMondayKey(instant: Date): string {
  const day = new Date(`${torontoDateKey(instant)}T12:00:00Z`);
  const offset = (day.getUTCDay() + 6) % 7; // days since Monday
  day.setUTCDate(day.getUTCDate() - offset);
  return day.toISOString().slice(0, 10);
}

type BoardMetaRow = typeof schema.boardMeta.$inferSelect;

async function loadMetaRow(ctx: Ctx): Promise<BoardMetaRow | undefined> {
  const db = ctx.db<typeof schema>();
  const meta = await db
    .select()
    .from(schema.boardMeta)
    .where(eq(schema.boardMeta.id, 1))
    .limit(1);
  return meta[0];
}

type DoneState = {
  doneToday: string[];
  doneDate: string;
  history: DoneHistory;
};

/** Parse the done-today state out of a board_meta row. */
function doneStateFromMeta(metaRow: BoardMetaRow | undefined): DoneState {
  return {
    doneToday: parseStringList(metaRow?.doneToday),
    doneDate: metaRow?.doneDate ?? "",
    history: parseDoneHistory(metaRow?.doneHistory),
  };
}

/** Merge a finished day's list into its own history bucket, then drop
 * buckets older than the 7-day window (today plus the 6 previous
 * Toronto days; date keys compare correctly as YYYY-MM-DD strings). */
function rollIntoHistory(state: DoneState, todayKey: string): DoneHistory {
  const history = state.history.map((b) => ({
    date: b.date,
    items: [...b.items],
  }));
  if (state.doneToday.length > 0 && state.doneDate) {
    const existing = history.find((b) => b.date === state.doneDate);
    if (existing) {
      existing.items = [...existing.items, ...state.doneToday];
    } else {
      history.unshift({ date: state.doneDate, items: [...state.doneToday] });
    }
  }
  const cutoff = new Date(`${todayKey}T12:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 6);
  const cutoffKey = cutoff.toISOString().slice(0, 10);
  return history
    .filter((b) => b.date >= cutoffKey)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * Normalize done state for "now": a done_today list stamped with a past
 * Toronto date is a finished day — it moves into history under its own
 * date instead of still being presented (or archived) as today's. An
 * unstamped list (doneDate "", written before the stamp existed) is
 * adopted as today's, so no recorded completion is ever dropped.
 */
function rollStaleDone(state: DoneState, todayKey: string): DoneState {
  if (state.doneDate && state.doneDate !== todayKey) {
    return {
      doneToday: [],
      doneDate: todayKey,
      history: rollIntoHistory(state, todayKey),
    };
  }
  return { ...state, doneDate: state.doneDate || todayKey };
}

/** Persist a done state onto the board_meta row (insert-or-update). */
async function saveDoneState(ctx: Ctx, state: DoneState): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const fields = {
    doneToday: JSON.stringify(state.doneToday),
    doneDate: state.doneDate,
    doneHistory: JSON.stringify(state.history),
  };
  await db
    .insert(schema.boardMeta)
    .values({ id: 1, updatedAt: now, ...fields })
    .onConflictDoUpdate({
      target: schema.boardMeta.id,
      set: { updatedAt: now, ...fields },
    });
}

const forecastDayShape = z.object({
  date: z.string().nullable(),
  summary: z.string().nullable(),
  high: z.number().nullable(),
  low: z.number().nullable(),
  precipitationChance: z.number().nullable(),
});

const weatherShape = z.object({
  location: z.string(),
  temperature: z.number().nullable(),
  unit: z.string(),
  description: z.string(),
  feelsLike: z.number().nullable(),
  high: z.number().nullable(),
  low: z.number().nullable(),
  humidity: z.number().nullable(),
  precipitationChance: z.number().nullable(),
  wind: z.string().nullable(),
  sunrise: z.string().nullable(),
  sunset: z.string().nullable(),
  tomorrowSummary: z.string().nullable(),
  tomorrowHigh: z.number().nullable(),
  tomorrowLow: z.number().nullable(),
  uvIndex: z.number().nullable(),
  uvDescription: z.string().nullable(),
  airQualityIndex: z.number().nullable(),
  airQualityDescription: z.string().nullable(),
  forecast: z.array(forecastDayShape),
  alerts: z.array(z.string()),
  fetchedAt: z.string(),
  stale: z.boolean(),
});

const fxShape = z.object({
  rate: z.number(),
  inverse: z.number(),
  sourceDate: z.string().nullable(),
  sourceUpdatedUtc: z.string().nullable(),
  fetchedAt: z.string(),
  stale: z.boolean(),
});

type FxPayload = Omit<z.infer<typeof fxShape>, "fetchedAt" | "stale">;

const FX_TTL_MS = 6 * 60 * 60 * 1000;
const FX_URL = "https://open.er-api.com/v6/latest/CAD";

type WeatherPayload = Omit<z.infer<typeof weatherShape>, "fetchedAt" | "stale">;

const WEATHER_TTL_MS = 60 * 60 * 1000;

/** The weather tool's result shape, validated at runtime (platform
 * v33 types the tool content as generic JSON, so getWeather narrows
 * it through this schema before use — a payload that does not match
 * throws into the same stale-cache fallback as a failed lookup).
 * Mirrors exactly the fields getWeather reads. */
const weatherToolResult = z.object({
  location: z.string(),
  conditions: z.object({
    temperature: z.number().nullable(),
    unit: z.string(),
    description: z.string(),
    feels_like: z.number().nullable().optional(),
    high: z.number().nullable().optional(),
    low: z.number().nullable().optional(),
    humidity_percent: z.number().nullable().optional(),
    precipitation_chance: z.number().nullable().optional(),
    wind: z.string().nullable().optional(),
    sunrise: z.string().nullable().optional(),
    sunset: z.string().nullable().optional(),
    uv_index: z.number().nullable().optional(),
    uv_description: z.string().nullable().optional(),
    air_quality_index: z.number().nullable().optional(),
    air_quality_description: z.string().nullable().optional(),
  }),
  forecast_days: z.array(
    z.object({
      date: z.string().nullable(),
      summary: z.string().nullable(),
      high: z.number().nullable(),
      low: z.number().nullable(),
      precipitation_chance: z.number().nullable().optional(),
    }),
  ),
  alerts: z.array(z.string()).optional(),
});

const STATUS_TTL_MS = 10 * 60 * 1000;

const SITE_DEFS = [
  { key: "example.com", label: "Main website", url: "https://example.com/" },
  { key: "shop.example.com", label: "Online store", url: "https://shop.example.com/" },
  { key: "app.example.com", label: "Web app", url: "https://app.example.com/" },
  { key: "blog.example.com", label: "Blog", url: "https://blog.example.com/" },
] as const;

const siteStatusShape = z.object({
  key: z.string(),
  label: z.string(),
  url: z.string(),
  status: z.enum(["up", "down", "unknown"]),
  httpStatus: z.number().nullable(),
  checkedAt: z.string().nullable(),
});

const serverStatusShape = z.object({
  key: z.string(),
  label: z.string(),
  sub: z.string(),
  status: z.enum(["up", "down", "unknown"]),
  mode: z.enum(["live", "inspection"]),
  checkedAt: z.string().nullable(),
  detail: z.string(),
});

const statusResponse = z.object({
  sites: z.array(siteStatusShape),
  servers: z.array(serverStatusShape),
  checkedAt: z.string().nullable(),
});

type SiteCheckRow = typeof schema.siteChecks.$inferSelect;

async function probeSiteOnce(
  url: string,
): Promise<{ up: boolean; httpStatus: number | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": "TinaOpsBoard/1.0 (status check)" },
    });
    // We only need the status line; don't download the body.
    controller.abort();
    // Redirects are followed above, so the final status decides:
    // any 2xx/3xx counts as up.
    return { up: res.status >= 200 && res.status < 400, httpStatus: res.status };
  } catch {
    return { up: false, httpStatus: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A single failed probe is usually a transient network blip, not an
 * outage: retry once after a short pause. Only a site that fails the
 * retry as well may be marked down, so the board never shows red from
 * one hiccup.
 */
async function probeSite(
  url: string,
): Promise<{ up: boolean; httpStatus: number | null }> {
  const first = await probeSiteOnce(url);
  if (first.up) return first;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return probeSiteOnce(url);
}

// ---------------------------------------------------------------------------
// v2.0 「程序」区 registry (status page). HARD-CODED BY DESIGN: Mark's
// classification (2026-11-13) is a structural red line — which programs
// may expose which controls is decided here in code, never by data, so
// no feed or row can ever widen a program's control surface.
//   readonly — 🔴 status only: the client renders NO buttons, and
//     requestProgramControl rejects every action for these ids.
//   always   — 🟢 must stay on: restart only (or run-now for scheduled
//     tasks, via runLabel); never a stop control anywhere.
//   proxy    — 🟢 proxy pair: restart + ONE group-level 默认自启 toggle
//     (pseudo-id "proxy-group", action autostart-toggle).
//   info     — 📖 read-only information rows (not red-line, still no
//     buttons: hosted third-party shell, supervisor, the websites).
//   toggle   — 🟡 on-demand: start/stop + restart. The FoxShare group
//     is ONE row (foxshare) — one switch drives the whole group.
//   device   — device rows: restart only, never power-off. The cloud server /
//     TV-123 are "device-status" instead: status only.
// confirm: "shout" marks rows whose stop/restart must pass the UI's
// in-game-announcement confirmation step first (Mir2 + Surface).
// ---------------------------------------------------------------------------

const programCategoryEnum = z.enum([
  "readonly",
  "always",
  "proxy",
  "info",
  "toggle",
  "foxshare",
  "device",
  "device-status",
]);

const programActionEnum = z.enum([
  "start",
  "stop",
  "restart",
  "run",
  "autostart-toggle",
]);

type ProgramAction = z.infer<typeof programActionEnum>;
type ProgramCategory = z.infer<typeof programCategoryEnum>;

type ProgramDef = {
  id: string;
  name: string;
  nameEn: string;
  device: string;
  category: ProgramCategory;
  note: string;
  noteEn: string;
  runLabel: boolean;
  confirm: boolean;
};

const PROXY_GROUP_ID = "proxy-group";

const PROGRAM_REGISTRY: ProgramDef[] = [
  // 🔴 状态只读 · 无钮
  { id: "tailscale", name: "Tailscale", nameEn: "Tailscale", device: "全部设备", category: "readonly", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "sshd", name: "sshd", nameEn: "sshd", device: "各 Windows 机", category: "readonly", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "frps", name: "frps", nameEn: "frps", device: "cloud server", category: "readonly", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "frpc", name: "frpc", nameEn: "frpc", device: "Mini PC", category: "readonly", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "cloudflared-mini", name: "Cloudflared 隧道", nameEn: "Cloudflared tunnel", device: "Mini PC", category: "readonly", note: "Hub 的公开门", noteEn: "The Hub's public door", runLabel: false, confirm: false },
  { id: "derper", name: "derper", nameEn: "derper", device: "cloud server", category: "readonly", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "caddy", name: "Caddy", nameEn: "Caddy", device: "cloud server", category: "readonly", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "teamviewer", name: "TeamViewer", nameEn: "TeamViewer", device: "各机", category: "readonly", note: "", noteEn: "", runLabel: false, confirm: false },
  // 🟢 必须常开 · 仅重启键（计划任务为「立即运行」）
  { id: "hub", name: "Hub 本体", nameEn: "Hub", device: "Mini PC", category: "always", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "ollama-mini", name: "Ollama", nameEn: "Ollama", device: "Mini PC", category: "always", note: "本地模型运行时", noteEn: "Local model runtime", runLabel: false, confirm: false },
  { id: "ollama-office", name: "Ollama", nameEn: "Ollama", device: "office server", category: "always", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "gdrive-mini", name: "Google Drive FS 主镜像", nameEn: "Google Drive FS (primary mirror)", device: "Mini PC", category: "always", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "hub-backup-sync", name: "Hub 备份同步任务", nameEn: "Hub backup sync task", device: "Mini PC", category: "always", note: "", noteEn: "", runLabel: true, confirm: false },
  { id: "docker-mini", name: "Docker 引擎", nameEn: "Docker engine", device: "Mini PC", category: "always", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "docker-office", name: "Docker 引擎", nameEn: "Docker engine", device: "office server", category: "always", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "uptime-kuma", name: "uptime-kuma 容器", nameEn: "uptime-kuma container", device: "Mini PC", category: "always", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "mir-backup", name: "Mir 夜间备份任务", nameEn: "Mir nightly backup task", device: "Surface", category: "always", note: "", noteEn: "", runLabel: true, confirm: false },
  // 🟢 代理组 · 重启键 + 组级「默认自启」开关
  { id: "proxy-cloud", name: "云端代理（Xray REALITY + Hysteria2）", nameEn: "Cloud proxy (Xray REALITY + Hysteria2)", device: "cloud server", category: "proxy", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "proxy-mini", name: "Mini PC 家用代理节点", nameEn: "Mini PC home proxy node", device: "Mini PC", category: "proxy", note: "", noteEn: "", runLabel: false, confirm: false },
  // 📖 纯只读 · 非红线
  { id: "closet-studio", name: "Closet Studio 托管壳", nameEn: "Closet Studio hosted shell", device: "Mini PC", category: "info", note: "别人家的产品，我们只托管", noteEn: "Third-party product — we only host it", runLabel: false, confirm: false },
  { id: "ollama-supervisor", name: "Ollama 守护进程", nameEn: "Ollama supervisor", device: "office server", category: "info", note: "", noteEn: "", runLabel: false, confirm: false },
  // 🟡 可按需开关 · 开关键 + 重启键
  { id: "foxshare", name: "FoxShare 组", nameEn: "FoxShare group", device: "cloud server + Mini PC + office server", category: "foxshare", note: "一个开关管全组：云端中继 · 办公 PC 客户端 · 办公室服务器备份通道 · TURN 容器", noteEn: "One switch for the whole group: cloud relay · office PC client · office server backup leg · TURN container", runLabel: false, confirm: false },
  { id: "paperless", name: "Paperless-ngx", nameEn: "Paperless-ngx", device: "office server", category: "toggle", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "open-webui", name: "Open WebUI", nameEn: "Open WebUI", device: "Mini PC 容器", category: "toggle", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "stirling-pdf", name: "Stirling PDF", nameEn: "Stirling PDF", device: "Mini PC 容器", category: "toggle", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "hub-standby", name: "Foxuma 备用 Hub", nameEn: "Foxuma standby Hub", device: "office server", category: "toggle", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "docker-desktop-mini", name: "Docker Desktop 界面", nameEn: "Docker Desktop UI", device: "Mini PC", category: "toggle", note: "仅界面，引擎不动", noteEn: "UI only — the engine is untouched", runLabel: false, confirm: false },
  { id: "docker-desktop-office", name: "Docker Desktop 界面", nameEn: "Docker Desktop UI", device: "office server", category: "toggle", note: "仅界面，引擎不动", noteEn: "UI only — the engine is untouched", runLabel: false, confirm: false },
  { id: "mir2", name: "Mir2 游戏服全套", nameEn: "Mir2 game server (full set)", device: "Surface", category: "toggle", note: "停止 / 重启前先在游戏内喊话公告", noteEn: "Announce in-game before stopping / restarting", runLabel: false, confirm: true },
  // 设备行 · 仅重启键（云服务器 / TV-123 例外：仅状态）
  { id: "dev-mini-pc", name: "Mini PC", nameEn: "Mini PC", device: "设备", category: "device", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "dev-office", name: "Office server", nameEn: "Office server", device: "设备", category: "device", note: "", noteEn: "", runLabel: false, confirm: false },
  { id: "dev-surface", name: "Surface", nameEn: "Surface", device: "设备", category: "device", note: "重启前先在游戏内喊话公告", noteEn: "Announce in-game before restarting", runLabel: false, confirm: true },
  { id: "dev-cloud", name: "Cloud server", nameEn: "Cloud server", device: "设备", category: "device-status", note: "经云厂商面板重启", noteEn: "Restart via the cloud vendor console", runLabel: false, confirm: false },
  { id: "dev-tv123", name: "TV-123", nameEn: "TV-123", device: "设备", category: "device-status", note: "", noteEn: "", runLabel: false, confirm: false },
];

const PROGRAM_BY_ID = new Map(PROGRAM_REGISTRY.map((p) => [p.id, p]));

/** The control actions a program may ever receive — enforced
 * server-side, mirroring exactly what the client renders. */
function allowedProgramActions(programId: string): ProgramAction[] {
  if (programId === PROXY_GROUP_ID) return ["autostart-toggle"];
  const def = PROGRAM_BY_ID.get(programId);
  if (!def) return [];
  switch (def.category) {
    case "always":
      return [def.runLabel ? "run" : "restart"];
    case "proxy":
      return ["restart"];
    case "toggle":
    case "foxshare":
      return ["start", "stop", "restart"];
    case "device":
      return ["restart"];
    default:
      return [];
  }
}

function programNameOf(programId: string): string {
  if (programId === PROXY_GROUP_ID) return "代理组（默认自启）";
  return PROGRAM_BY_ID.get(programId)?.name ?? programId;
}

function programActionLabel(action: string): string {
  switch (action) {
    case "start":
      return "启动";
    case "stop":
      return "停止";
    case "restart":
      return "重启";
    case "run":
      return "立即运行";
    case "autostart-toggle":
      return "默认自启设置";
    default:
      return "核验";
  }
}

const programShape = z.object({
  id: z.string(),
  name: z.string(),
  nameEn: z.string(),
  device: z.string(),
  category: programCategoryEnum,
  note: z.string(),
  noteEn: z.string(),
  runLabel: z.boolean(),
  confirm: z.boolean(),
  state: z
    .object({
      status: z.enum(["up", "down"]),
      verifiedAt: z.string().nullable(),
      evidence: z.string(),
    })
    .nullable(),
  pending: z
    .object({ action: z.string(), requestedAt: z.string() })
    .nullable(),
  lastAudit: z.object({ text: z.string(), at: z.string() }).nullable(),
});

const programAuditShape = z.object({
  id: z.number(),
  programId: z.string(),
  programName: z.string(),
  kind: z.string(),
  action: z.string(),
  text: z.string(),
  at: z.string(),
});

// ---------------------------------------------------------------------------
// v2.5 Tina Control Panel: Tina's own health-check page. The page
// never reads Tina's filesystem — Tina files a weekly snapshot
// through reportControlPanel (Monday digest + on demand) and the page
// renders the latest one with its report stamp, so a stale snapshot
// is visible at a glance. Every metric and list entry carries Tina's
// health verdict ("ok" 正常 | "watch" 注意 | "act" 该处理); the page
// additionally enforces the one hard threshold itself — MEMORY.md
// over 80 KB always reads 该瘦身 whatever the snapshot says.
// ---------------------------------------------------------------------------

const controlHealthEnum = z.enum(["ok", "watch", "act"]);

const controlMetricShape = z.object({
  key: z.string(),
  label: z.string(),
  // Numeric value in the metric's natural unit (bytes for memoryMd,
  // MB for memoryTotal, GB for workspace, plain counts elsewhere) —
  // this is what the trend series plots.
  value: z.number(),
  display: z.string(),
  health: controlHealthEnum,
  note: z.string().default(""),
});

const controlEntryShape = z.object({
  name: z.string(),
  detail: z.string().default(""),
  health: controlHealthEnum,
});

const controlCostShape = z.object({
  name: z.string(),
  display: z.string(),
  health: controlHealthEnum,
  note: z.string().default(""),
  idle: z.boolean().default(false),
});

const controlSnapshotPayload = z.object({
  metrics: z.array(controlMetricShape),
  // Enabled cron jobs that failed in the last 7 days; null = the
  // snapshot did not carry the number (rendered as 待回报, never 0).
  cronFailures7d: z.number().nullable().default(null),
  memoryFiles: z.array(controlEntryShape),
  spaces: z.array(controlEntryShape),
  skills: z.array(controlEntryShape),
  services: z.array(controlEntryShape),
  costs: z.array(controlCostShape),
  mail: z
    .object({
      checkedAt: z.string(),
      summary: z.string(),
      health: controlHealthEnum,
    })
    .nullable()
    .default(null),
});

type ControlSnapshotPayload = z.infer<typeof controlSnapshotPayload>;

/** Metric keys the trend strip plots, in display order. */
const CONTROL_TREND_KEYS = ["memoryMd", "memoryTotal", "cron", "projects"];

const controlPanelResponse = z.object({
  snapshot: z
    .object({
      payload: controlSnapshotPayload,
      reportedAt: z.string(),
      weekKey: z.string(),
    })
    .nullable(),
  trends: z.array(
    z.object({
      key: z.string(),
      points: z.array(
        z.object({ weekKey: z.string(), value: z.number() }),
      ),
    }),
  ),
});

export const Actions = {
  getStatus: defineAction({
    description:
      "Returns live up/down status for the four public websites (probed over HTTPS with redirects followed, 2xx/3xx counts as up, one automatic retry before a site may be marked down, re-probed when the last check is over 10 minutes old) plus server status: the Mini PC follows the web app probe, and the office server shows the assistant's latest recorded inspection. All timestamps are instants the client renders in Toronto time.",
    request: z.object({ force: z.boolean().default(false) }),
    response: statusResponse,
    handler: async (ctx, args): Promise<z.infer<typeof statusResponse>> => {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.siteChecks);
      const byKey = new Map<string, SiteCheckRow>(rows.map((r) => [r.key, r]));
      const freshestSiteAt = SITE_DEFS.reduce<number | null>((acc, def) => {
        const at = byKey.get(def.key)?.checkedAt.getTime() ?? null;
        return at !== null && (acc === null || at < acc) ? at : acc;
      }, null);
      const stale =
        args.force ||
        freshestSiteAt === null ||
        Date.now() - freshestSiteAt > STATUS_TTL_MS;

      if (stale) {
        const now = new Date();
        const probed = await Promise.all(
          SITE_DEFS.map(async (def) => {
            const result = await probeSite(def.url);
            return { def, ...result };
          }),
        );
        for (const p of probed) {
          const status = p.up ? "up" : "down";
          await db
            .insert(schema.siteChecks)
            .values({
              key: p.def.key,
              status,
              httpStatus: p.httpStatus,
              detail: "",
              checkedAt: now,
            })
            .onConflictDoUpdate({
              target: schema.siteChecks.key,
              set: { status, httpStatus: p.httpStatus, detail: "", checkedAt: now },
            });
          byKey.set(p.def.key, {
            key: p.def.key,
            status,
            httpStatus: p.httpStatus,
            detail: "",
            checkedAt: now,
          });
        }
      }

      const toSiteStatus = (
        row: SiteCheckRow | undefined,
      ): "up" | "down" | "unknown" =>
        row?.status === "up" ? "up" : row?.status === "down" ? "down" : "unknown";

      const sites = SITE_DEFS.map((def) => {
        const row = byKey.get(def.key);
        return {
          key: def.key,
          label: def.label,
          url: def.url,
          status: toSiteStatus(row),
          httpStatus: row?.httpStatus ?? null,
          checkedAt: row ? row.checkedAt.toISOString() : null,
        };
      });

      const appSite = byKey.get("app.example.com");
      const officeServer = byKey.get("office-server");
      const servers: z.infer<typeof serverStatusShape>[] = [
        {
          key: "mini-pc",
          label: "Mini PC",
          sub: "home-office mini PC",
          status: toSiteStatus(appSite),
          mode: "live",
          checkedAt: appSite ? appSite.checkedAt.toISOString() : null,
          detail: "Inferred from the web app public endpoint",
        },
        {
          key: "office-server",
          label: "Office server",
          sub: "办公室服务器",
          status: toSiteStatus(officeServer),
          mode: "inspection",
          checkedAt: officeServer ? officeServer.checkedAt.toISOString() : null,
          detail: officeServer?.detail ?? "",
        },
      ];

      const allTimes = [
        ...sites.map((s) => s.checkedAt),
        ...servers.map((s) => s.checkedAt),
      ].filter((t): t is string => t !== null);
      return {
        sites,
        servers,
        checkedAt: allTimes.length > 0 ? allTimes.sort().at(-1) ?? null : null,
      };
    },
  }),

  recordServerCheck: defineAction({
    description:
      "Records Tina's latest inspection result for a server with no public endpoint (office-server), shown on the board's server status card as a 巡检 (inspection) status.",
    request: z.object({
      key: z.enum(["office-server"]),
      status: z.enum(["up", "down"]),
      detail: z.string().default(""),
    }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .insert(schema.siteChecks)
        .values({
          key: args.key,
          status: args.status,
          httpStatus: null,
          detail: args.detail,
          checkedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.siteChecks.key,
          set: {
            status: args.status,
            httpStatus: null,
            detail: args.detail,
            checkedAt: now,
          },
        });
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getWeather: defineAction({
    description:
      "Returns today's weather for Toronto (id 1) and the destination city (id 2) for the board header, refreshing each city from the weather source when its cached snapshot is older than an hour and falling back to the stale snapshot (flagged stale) when a refresh fails.",
    request: z.object({}),
    response: z.object({
      weather: weatherShape.nullable(),
      destination: weatherShape.nullable(),
    }),
    handler: async (
      ctx,
    ): Promise<{
      weather: z.infer<typeof weatherShape> | null;
      destination: z.infer<typeof weatherShape> | null;
    }> => {
      const loadCity = async (
        cacheId: number,
        query: string,
      ): Promise<z.infer<typeof weatherShape> | null> => {
        const db = ctx.db<typeof schema>();
        const cachedRows = await db
          .select()
          .from(schema.weatherCache)
          .where(eq(schema.weatherCache.id, cacheId))
          .limit(1);
        const cached = cachedRows[0];
        let cachedPayload: WeatherPayload | null = null;
        if (cached) {
          try {
            const parsed = JSON.parse(cached.payload) as Partial<WeatherPayload> &
              WeatherPayload;
            if (parsed.temperature !== null && parsed.temperature !== undefined) {
              // Snapshots cached before v1.6.0 lack forecast/UV/AQI —
              // normalize so the response schema always holds.
              cachedPayload = {
                ...parsed,
                uvIndex: parsed.uvIndex ?? null,
                uvDescription: parsed.uvDescription ?? null,
                airQualityIndex: parsed.airQualityIndex ?? null,
                airQualityDescription: parsed.airQualityDescription ?? null,
                forecast: Array.isArray(parsed.forecast) ? parsed.forecast : [],
              };
            }
          } catch {
            cachedPayload = null;
          }
        }
        if (
          cached &&
          cachedPayload &&
          // Snapshots cached before v1.6.0 carry no forecast array —
          // treat those as expired so the 7-day forecast lands on the
          // first load after the upgrade instead of an hour later.
          cachedPayload.forecast.length > 0 &&
          Date.now() - cached.fetchedAt.getTime() < WEATHER_TTL_MS
        ) {
          return {
            ...cachedPayload,
            fetchedAt: cached.fetchedAt.toISOString(),
            stale: false,
          };
        }
        try {
          const result = await ctx.tool.weather(query, {
            language_code: "en",
          });
          const parsedResult = weatherToolResult.safeParse(result.content);
          if (!parsedResult.success) {
            throw new Error("weather lookup returned an unexpected shape");
          }
          const w = parsedResult.data;
          if (w.conditions.temperature === null) {
            throw new Error("weather lookup returned no conditions");
          }
          const today = w.forecast_days[0];
          const tomorrow = w.forecast_days[1];
          const payload: WeatherPayload = {
            location: w.location,
            temperature: w.conditions.temperature,
            unit: w.conditions.unit,
            description: w.conditions.description,
            feelsLike: w.conditions.feels_like ?? null,
            high: w.conditions.high ?? today?.high ?? null,
            low: w.conditions.low ?? today?.low ?? null,
            humidity: w.conditions.humidity_percent ?? null,
            precipitationChance:
              w.conditions.precipitation_chance ?? today?.precipitation_chance ?? null,
            wind: w.conditions.wind ?? null,
            sunrise: w.conditions.sunrise ?? null,
            sunset: w.conditions.sunset ?? null,
            tomorrowSummary: tomorrow?.summary ?? null,
            tomorrowHigh: tomorrow?.high ?? null,
            tomorrowLow: tomorrow?.low ?? null,
            uvIndex: w.conditions.uv_index ?? null,
            uvDescription: w.conditions.uv_description ?? null,
            airQualityIndex: w.conditions.air_quality_index ?? null,
            airQualityDescription: w.conditions.air_quality_description ?? null,
            forecast: (w.forecast_days ?? []).slice(0, 7).map((d) => ({
              date: d.date ?? null,
              summary: d.summary ?? null,
              high: d.high ?? null,
              low: d.low ?? null,
              precipitationChance: d.precipitation_chance ?? null,
            })),
            alerts: w.alerts ?? [],
          };
          const now = new Date();
          await db
            .insert(schema.weatherCache)
            .values({ id: cacheId, payload: JSON.stringify(payload), fetchedAt: now })
            .onConflictDoUpdate({
              target: schema.weatherCache.id,
              set: { payload: JSON.stringify(payload), fetchedAt: now },
            });
          return { ...payload, fetchedAt: now.toISOString(), stale: false };
        } catch {
          if (cached && cachedPayload) {
            return {
              ...cachedPayload,
              fetchedAt: cached.fetchedAt.toISOString(),
              stale: true,
            };
          }
          return null;
        }
      };
      const [toronto, destination] = await Promise.all([
        loadCity(1, "Toronto weather today"),
        loadCity(2, "Destination City weather today"),
      ]);
      return { weather: toronto, destination };
    },
  }),

  getFx: defineAction({
    description:
      "Returns the latest CAD→CNY exchange rate from open.er-api.com (ExchangeRate-API free endpoint, no key), cached for 6 hours in fx_cache; on refresh failure returns the stale cached rate flagged stale, or null when no rate has ever been fetched.",
    request: z.object({}),
    response: z.object({ fx: fxShape.nullable() }),
    handler: async (ctx): Promise<{ fx: z.infer<typeof fxShape> | null }> => {
      const db = ctx.db<typeof schema>();
      const cachedRows = await db
        .select()
        .from(schema.fxCache)
        .where(eq(schema.fxCache.id, 1))
        .limit(1);
      const cached = cachedRows[0];
      let cachedPayload: FxPayload | null = null;
      if (cached) {
        try {
          const parsed = JSON.parse(cached.payload) as FxPayload;
          if (typeof parsed.rate === "number" && parsed.rate > 0) {
            cachedPayload = parsed;
          }
        } catch {
          cachedPayload = null;
        }
      }
      if (
        cached &&
        cachedPayload &&
        Date.now() - cached.fetchedAt.getTime() < FX_TTL_MS
      ) {
        return {
          fx: {
            ...cachedPayload,
            fetchedAt: cached.fetchedAt.toISOString(),
            stale: false,
          },
        };
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        let data: unknown;
        try {
          const res = await fetch(FX_URL, {
            signal: controller.signal,
            headers: { "user-agent": "TinaOpsBoard/1.0 (fx check)" },
          });
          if (!res.ok) throw new Error(`fx fetch ${res.status}`);
          data = await res.json();
        } finally {
          clearTimeout(timer);
        }
        const rec =
          typeof data === "object" && data !== null
            ? (data as Record<string, unknown>)
            : null;
        const rates =
          typeof rec?.rates === "object" && rec.rates !== null
            ? (rec.rates as Record<string, unknown>)
            : null;
        const rate = typeof rates?.CNY === "number" ? rates.CNY : null;
        if (!rec || rec.result !== "success" || rate === null || rate <= 0) {
          throw new Error("fx payload missing CNY rate");
        }
        const updatedUtc =
          typeof rec.time_last_update_utc === "string"
            ? rec.time_last_update_utc
            : null;
        const payload: FxPayload = {
          rate,
          inverse: 1 / rate,
          sourceDate: updatedUtc
            ? (() => {
                const d = new Date(updatedUtc);
                return Number.isNaN(d.getTime())
                  ? null
                  : d.toISOString().slice(0, 10);
              })()
            : null,
          sourceUpdatedUtc: updatedUtc,
        };
        const now = new Date();
        await db
          .insert(schema.fxCache)
          .values({ id: 1, payload: JSON.stringify(payload), fetchedAt: now })
          .onConflictDoUpdate({
            target: schema.fxCache.id,
            set: { payload: JSON.stringify(payload), fetchedAt: now },
          });
        return { fx: { ...payload, fetchedAt: now.toISOString(), stale: false } };
      } catch {
        if (cached && cachedPayload) {
          return {
            fx: {
              ...cachedPayload,
              fetchedAt: cached.fetchedAt.toISOString(),
              stale: true,
            },
          };
        }
        return { fx: null };
      }
    },
  }),

  getSpotify: defineAction({
    description:
      "Returns the user's live Spotify state (connection, now-playing track/artist, active device and volume, all devices) read through the Spotify connector.",
    request: z.object({}),
    response: z.object({
      spotify: z
        .object({
          connected: z.boolean(),
          isPlaying: z.boolean(),
          trackName: z.string().nullable(),
          artistName: z.string().nullable(),
          contextName: z.string().nullable(),
          progressMs: z.number().nullable(),
          durationMs: z.number().nullable(),
          deviceName: z.string().nullable(),
          deviceId: z.string().nullable(),
          volumePercent: z.number().nullable(),
          devices: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              type: z.string(),
              isActive: z.boolean(),
              volumePercent: z.number().nullable(),
            }),
          ),
        })
        .nullable(),
    }),
    privileged: [privileged.spotifyState],
    handler: async (ctx) => {
      try {
        const spotify = await ctx.executePrivileged(privileged.spotifyState, {});
        return { spotify };
      } catch {
        return { spotify: null };
      }
    },
  }),

  spotifyControl: defineAction({
    description:
      "Controls the user's Spotify playback (pause, resume, skip, previous, or set volume) through the Spotify connector and returns the refreshed playback state.",
    request: z.object({
      command: z.enum(["pause", "resume", "skip", "previous", "setVolume"]),
      volumePercent: z.number().int().min(0).max(100).nullable().default(null),
      deviceId: z.string().nullable().default(null),
    }),
    response: z.object({ ok: z.boolean() }),
    privileged: [privileged.spotifyControl],
    handler: async (ctx, args): Promise<{ ok: boolean }> => {
      try {
        return await ctx.executePrivileged(privileged.spotifyControl, {
          command: args.command,
          volumePercent: args.volumePercent,
          deviceId: args.deviceId,
        });
      } catch {
        return { ok: false };
      }
    },
  }),

  getBoardStamp: defineAction({
    description:
      "Returns the board's change stamp only: the board_meta row's updated_at (bumped by touchMeta on every mutating action), ISO-serialized, or null when no meta row exists yet. The client polls this every 25 s while visible and refetches board data only when the stamp moves — read-only, no item queries.",
    request: z.object({}),
    response: z.object({ updatedAt: z.string().nullable() }),
    handler: async (
      ctx,
    ): Promise<{ updatedAt: string | null }> => {
      const db = ctx.db<typeof schema>();
      const meta = await db
        .select({ updatedAt: schema.boardMeta.updatedAt })
        .from(schema.boardMeta)
        .where(eq(schema.boardMeta.id, 1))
        .limit(1);
      return { updatedAt: meta[0]?.updatedAt.toISOString() ?? null };
    },
  }),

  getBoard: defineAction({
    description:
      "Returns all open board items grouped by section (including the v1.9.0 jason/money/growth pages), plus this Toronto week's cleared jason rows for the 待拍板 page's 本周已清 strip, and the board's last-updated timestamp.",
    request: z.object({}),
    response: z.object({
      decisions: z.array(itemShape),
      today: z.array(itemShape),
      deadlines: z.array(itemShape),
      lanes: z.array(itemShape),
      china: z.array(itemShape),
      // v1.9.0 pages: 待拍板 (waiting-on-decision), CFO (money in/out),
      // 增长 (growth). jasonCleared = jason rows closed inside the
      // current Toronto week (Mon 00:00 Toronto → now).
      jasonOpen: z.array(itemShape),
      jasonCleared: z.array(itemShape),
      money: z.array(itemShape),
      growth: z.array(itemShape),
      // v2.5: Tina Control Panel 的「该整理了」清单 (section "panel").
      panel: z.array(itemShape),
      updatedAt: z.string().nullable(),
      tinaStatus: z.string(),
      doneToday: z.array(z.string()),
      doneHistory: doneHistoryShape,
      lastVerdict: z
        .object({
          itemId: z.number(),
          title: z.string(),
          verdict: verdictEnum,
          at: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(isNull(schema.items.closedAt))
        .orderBy(asc(schema.items.sort), asc(schema.items.id));
      const meta = await db
        .select()
        .from(schema.boardMeta)
        .where(eq(schema.boardMeta.id, 1))
        .limit(1);
      const items = rows.map(toItem);
      const metaRow = meta[0];
      let lastVerdict: {
        itemId: number;
        title: string;
        verdict: "yes" | "no";
        at: string;
      } | null = null;
      if (
        metaRow?.lastVerdictItemId != null &&
        metaRow.lastVerdictAt != null &&
        (metaRow.lastVerdict === "yes" || metaRow.lastVerdict === "no")
      ) {
        const answered = await db
          .select({ title: schema.items.title })
          .from(schema.items)
          .where(eq(schema.items.id, metaRow.lastVerdictItemId))
          .limit(1);
        if (answered[0]) {
          lastVerdict = {
            itemId: metaRow.lastVerdictItemId,
            title: answered[0].title,
            verdict: metaRow.lastVerdict,
            at: metaRow.lastVerdictAt.toISOString(),
          };
        }
      }
      // A done list stamped with a past date is presented under its
      // own day in history, never as today's (read-side normalization;
      // the stored row is repaired by the next done write / archive).
      const todayKey = torontoDateKey(new Date());
      const doneState = rollStaleDone(doneStateFromMeta(metaRow), todayKey);
      // Today's archive bucket holds the same day's completions: the
      // archive action may run mid-day (it moves the whole list into
      // the bucket and clears done_today), but those items were still
      // completed TODAY — they display in 今日已完成 for the whole day
      // and only become history at day rollover. So the response folds
      // the bucket back into doneToday (bucket items first — they were
      // completed before anything still on the live list) and drops
      // the bucket from the history response, which keeps page 4 from
      // counting them twice when it merges the two.
      const todayBucket = doneState.history.find((b) => b.date === todayKey);
      const doneTodayMerged = todayBucket
        ? [
            ...todayBucket.items,
            ...doneState.doneToday.filter(
              (i) => !todayBucket.items.includes(i),
            ),
          ]
        : doneState.doneToday;
      const doneHistoryOut = doneState.history.filter(
        (b) => b.date !== todayKey,
      );
      // Every due list renders in pure chronological order — dueDate
      // ascending, soonest first — regardless of the stored sort
      // values; undated items keep their stored order at the end.
      // One comparator serves deadlines, the 待拍板 (jason) list
      // (dueDate = the day the ask was raised, so chronological =
      // longest-wait first, the same order the page's drag sort
      // produces) and the money list (dueDate = the due date), so no
      // feed can drift back into stored order.
      const byDueDate = (
        a: (typeof items)[number],
        b: (typeof items)[number],
      ) => {
        if (a.dueDate && b.dueDate) {
          return a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.id - b.id;
        }
        if (a.dueDate) return -1;
        if (b.dueDate) return 1;
        return a.sort - b.sort || a.id - b.id;
      };
      const deadlines = items
        .filter((i) => i.section === "deadlines")
        .sort(byDueDate);
      // v1.9.0 — 待拍板 page: open jason rows are already in the main
      // (open-only) query; the feed hands them over chronologically
      // by ask date and the page sorts them by drag days itself
      // (the same order).
      // Cleared rows need a second look: jason rows closed inside the
      // current Toronto week (Monday 00:00 Toronto → now) form the
      // 本周已清 strip, newest closure first. Week membership is
      // decided by comparing Toronto date keys, so no UTC-offset math
      // can leak a Sunday-evening closure into the wrong week.
      const mondayKey = (() => {
        const today = new Date(`${todayKey}T12:00:00Z`);
        const offset = (today.getUTCDay() + 6) % 7; // days since Monday
        today.setUTCDate(today.getUTCDate() - offset);
        return today.toISOString().slice(0, 10);
      })();
      const jasonAll = await db
        .select()
        .from(schema.items)
        .where(eq(schema.items.section, "jason"));
      const jasonCleared = jasonAll
        .filter(
          (r) =>
            r.closedAt !== null && torontoDateKey(r.closedAt) >= mondayKey,
        )
        .sort(
          (a, b) =>
            (b.closedAt?.getTime() ?? 0) - (a.closedAt?.getTime() ?? 0),
        )
        .map(toItem);
      return {
        decisions: items.filter((i) => i.section === "decisions"),
        today: items.filter((i) => i.section === "today"),
        deadlines,
        lanes: items.filter((i) => i.section === "lanes"),
        china: items.filter((i) => i.section === "china"),
        jasonOpen: items.filter((i) => i.section === "jason").sort(byDueDate),
        jasonCleared,
        money: items.filter((i) => i.section === "money").sort(byDueDate),
        growth: items.filter((i) => i.section === "growth"),
        panel: items.filter((i) => i.section === "panel"),
        updatedAt: metaRow ? metaRow.updatedAt.toISOString() : null,
        tinaStatus: metaRow?.tinaStatus || "待命，随时喊我",
        doneToday: doneTodayMerged,
        doneHistory: doneHistoryOut,
        lastVerdict,
      };
    },
  }),

  updateBoardPulse: defineAction({
    description:
      "Updates Tina's one-line live status line and/or today's completed-items list shown on the board; omitted fields are left unchanged. Passing doneToday REPLACES the whole list and stamps it with today's Toronto date — to log a single completion without resending the list, use appendDoneToday instead. A stale list stamped with a past date is first filed into history under its own date, never silently kept or dropped.",
    request: z.object({
      tinaStatus: z.string().min(1).optional(),
      doneToday: z.array(z.string()).optional(),
    }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const todayKey = torontoDateKey(now);
      const state = rollStaleDone(
        doneStateFromMeta(await loadMetaRow(ctx)),
        todayKey,
      );
      if (args.doneToday !== undefined) {
        state.doneToday = args.doneToday;
        state.doneDate = todayKey;
      }
      const fields: {
        tinaStatus?: string;
        doneToday: string;
        doneDate: string;
        doneHistory: string;
      } = {
        doneToday: JSON.stringify(state.doneToday),
        doneDate: state.doneDate,
        doneHistory: JSON.stringify(state.history),
      };
      if (args.tinaStatus !== undefined) fields.tinaStatus = args.tinaStatus;
      await db
        .insert(schema.boardMeta)
        .values({ id: 1, updatedAt: now, ...fields })
        .onConflictDoUpdate({
          target: schema.boardMeta.id,
          set: { updatedAt: now, ...fields },
        });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  appendDoneToday: defineAction({
    description:
      "Appends one or more completed-item lines to today's done list — the write-back path for logging a completion the moment it happens, without resending the whole list. Entries already on the list are skipped. A stale list stamped with a past date is first filed into history under its own date. Returns today's full list after the append and how many entries were actually added.",
    request: z.object({ entries: z.array(z.string().min(1)).min(1) }),
    response: z.object({ doneToday: z.array(z.string()), added: z.number() }),
    handler: async (
      ctx,
      args,
    ): Promise<{ doneToday: string[]; added: number }> => {
      const todayKey = torontoDateKey(new Date());
      const state = rollStaleDone(
        doneStateFromMeta(await loadMetaRow(ctx)),
        todayKey,
      );
      // Dedupe against today's archive bucket too: an entry archived
      // earlier today is already done today and must not land twice.
      const bucketItems =
        state.history.find((b) => b.date === todayKey)?.items ?? [];
      let added = 0;
      for (const entry of args.entries) {
        const line = entry.trim();
        if (
          line &&
          !state.doneToday.includes(line) &&
          !bucketItems.includes(line)
        ) {
          state.doneToday.push(line);
          added += 1;
        }
      }
      state.doneDate = todayKey;
      await saveDoneState(ctx, state);
      ctx.invalidateQueries();
      return { doneToday: state.doneToday, added };
    },
  }),

  archiveDoneToday: defineAction({
    description:
      "Archives the current done-today list into the done-history bucket for the list's own stamped Toronto date (merging into that date's bucket if one already exists), clears done-today, and drops history buckets older than 7 days (today plus the 6 previous days are kept). The nightly reset runs at 00:07 — already the next day — so the bucket follows the list's date stamp, not the run time; unstamped lists file under today. Returns the archived count and the history after pruning.",
    request: z.object({}),
    response: z.object({
      archived: z.number(),
      history: doneHistoryShape,
    }),
    handler: async (ctx): Promise<{ archived: number; history: DoneHistory }> => {
      const todayKey = torontoDateKey(new Date());
      const state = doneStateFromMeta(await loadMetaRow(ctx));
      const archived = state.doneToday.length;
      const history = rollIntoHistory(
        { ...state, doneDate: state.doneDate || todayKey },
        todayKey,
      );
      await saveDoneState(ctx, { doneToday: [], doneDate: todayKey, history });
      ctx.invalidateQueries();
      return { archived, history };
    },
  }),

  addItem: defineAction({
    description:
      "Adds one item to a board section (decisions, today, deadlines, lanes, china, jason, money, growth, or panel) and returns its id. Feed conventions for the v1.9.0 pages: jason rows carry the ask date in dueDate and an optional hard date as an ISO date in status; money rows use lane \"ar\"/\"ap\", the due date in dueDate, and (since v1.9.2) the CAD amount as a number in `amount`; growth rows group by lane (\"founding\"/\"funnel\"/\"outreach\") with the feed's value string in status. Panel rows (v2.5 Tina Control Panel cleanup list) use lane \"cleanup\" and carry Tina's suggested action in status: \"close\" | \"delete\" | \"keep\".",
    request: z.object({
      section: sectionEnum,
      title: z.string().min(1),
      detail: z.string().default(""),
      lane: z.string().default(""),
      status: z.string().default(""),
      // v1.9.2: numeric amount, money rows only; null/absent elsewhere.
      amount: z.number().nullable().default(null),
      dueDate: z.string().nullable().default(null),
      sort: z.number().int().default(0),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const result = await db
        .insert(schema.items)
        .values({
          section: args.section,
          title: args.title,
          detail: args.detail,
          lane: args.lane,
          status: args.status,
          amount: args.amount,
          dueDate: args.dueDate,
          sort: args.sort,
        })
        .returning({ id: schema.items.id });
      const inserted = result[0];
      if (!inserted) throw new Error("addItem: insert returned no rows");
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  updateItem: defineAction({
    description:
      "Updates fields of one existing board item by id; omitted fields are left unchanged.",
    request: z.object({
      id: z.number().int().positive(),
      section: sectionEnum.optional(),
      title: z.string().min(1).optional(),
      detail: z.string().optional(),
      lane: z.string().optional(),
      status: z.string().optional(),
      // v1.9.2: numeric amount (null clears it); omitted = unchanged.
      amount: z.number().nullable().optional(),
      dueDate: z.string().nullable().optional(),
      sort: z.number().int().optional(),
    }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      const { id, ...fields } = args;
      await db
        .update(schema.items)
        .set({ ...fields, updatedAt: new Date() })
        .where(eq(schema.items.id, id));
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  applyV172BoardUpdates: defineAction({
    description:
      "One-time v1.7.2 board data update: marks today item 47 (15:30 QB 浏览器下午场) as blocked with its deferral note, and refreshes the Foxuma lane item 17 to the 0.369-live / 0.370-in-build wording. Each write is guarded by the item's current text, so re-running it after the board has moved on changes nothing. Returns the ids actually updated.",
    request: z.object({}),
    response: z.object({ updated: z.array(z.number()) }),
    handler: async (ctx): Promise<{ updated: number[] }> => {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(isNull(schema.items.closedAt));
      const byId = new Map(rows.map((r) => [r.id, r]));
      const updated: number[] = [];
      const now = new Date();

      const item47 = byId.get(47);
      if (
        item47 &&
        item47.section === "today" &&
        item47.title.includes("15:30") &&
        item47.status !== "blocked"
      ) {
        await db
          .update(schema.items)
          .set({
            status: "blocked",
            detail: "验证码未取得 · 残单顺延明天",
            updatedAt: now,
          })
          .where(eq(schema.items.id, 47));
        updated.push(47);
      }

      const item17 = byId.get(17);
      if (
        item17 &&
        item17.section === "lanes" &&
        item17.title.includes("0.368")
      ) {
        await db
          .update(schema.items)
          .set({
            title: "Foxuma 队列定版推进（0.369 已上线 · 0.370 在建）",
            detail:
              "0.364–0.368 连上五版：通知清扫 + Trash purge、工资条修复、员工档案结构、lead 生命周期、Files UX。0.369 已上线，0.370 在建（Q3-B 分拣免确认）。Q2 发票补链至 70 条。后排：测试账号隐藏 → 邮箱证明 + 退订 → 分享同事 → Settings 大合并",
            updatedAt: now,
          })
          .where(eq(schema.items.id, 17));
        updated.push(17);
      }

      if (updated.length > 0) {
        await touchMeta(ctx);
        ctx.invalidateQueries();
      }
      return { updated };
    },
  }),

  applyV180DoneBackfill: defineAction({
    description:
      "One-time v1.8.0 safety net for the 2026-11-13 done-today gap: that morning's completions (the 09:30 QB special trip, PO 261108) were first recorded only in board prose. Each is appended to done_today ONLY if no existing entry — on the live list or in today's archive bucket — already covers it (matched by its TVH amount / 261108 marker); the QB entry is composed from the today item's own current text and the 261108 entry from Tina's status line, so re-running changes nothing once the board has moved on. Returns the entries added.",
    request: z.object({}),
    response: z.object({ added: z.array(z.string()) }),
    handler: async (ctx): Promise<{ added: string[] }> => {
      const db = ctx.db<typeof schema>();
      const todayKey = torontoDateKey(new Date());
      const metaRow = await loadMetaRow(ctx);
      const state = rollStaleDone(doneStateFromMeta(metaRow), todayKey);
      // Everything already credited with today's completions: the live
      // list plus today's archive bucket (getBoard presents them as
      // one list, so coverage is checked against the union).
      const covered = [
        ...state.doneToday,
        ...(state.history.find((b) => b.date === todayKey)?.items ?? []),
      ];
      const isCovered = (marker: string) =>
        covered.some((entry) => entry.includes(marker));
      const added: string[] = [];
      const rows = await db
        .select()
        .from(schema.items)
        .where(isNull(schema.items.closedAt));
      const qbItem = rows.find(
        (r) =>
          r.section === "today" &&
          r.title.includes("09:30") &&
          `${r.title} ${r.detail}`.includes("提前办完"),
      );
      if (qbItem && !isCovered("TVH")) {
        const name = qbItem.title.replace(/^\d{1,2}:\d{2}\s*/, "").trim();
        const entry = (
          qbItem.detail ? `${name} · ${qbItem.detail}` : `${name}已办完`
        ).slice(0, 140);
        state.doneToday.push(entry);
        added.push(entry);
      }
      if (
        (metaRow?.tinaStatus ?? "").includes("261108 已办完") &&
        !isCovered("261108")
      ) {
        const entry = "261108 已办完";
        state.doneToday.push(entry);
        added.push(entry);
      }
      if (added.length > 0) {
        state.doneDate = todayKey;
        await saveDoneState(ctx, state);
        ctx.invalidateQueries();
      }
      return { added };
    },
  }),

  applyV190GrowthSeed: defineAction({
    description:
      "One-time v1.9.0 seed for the 增长 page: inserts the single verified Founding fact (10 seats total, org 1 Newood holds 1, 9 remaining) as a growth row in lane \"founding\". Guarded — if any growth row already exists it changes nothing, so the Foxuma room's live feed always wins over the seed. Returns how many rows were seeded.",
    request: z.object({}),
    response: z.object({ seeded: z.number() }),
    handler: async (ctx): Promise<{ seeded: number }> => {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.items.id })
        .from(schema.items)
        .where(eq(schema.items.section, "growth"))
        .limit(1);
      if (existing.length > 0) return { seeded: 0 };
      await db.insert(schema.items).values({
        section: "growth",
        lane: "founding",
        title: "Founding 名额",
        detail: "共 10 个名额 · org 1（Newood）已占 1",
        status: "余 9",
        dueDate: null,
        sort: 0,
      });
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { seeded: 1 };
    },
  }),

  toggleChinaDone: defineAction({
    description:
      "Toggles one 'china' (page 3 回国待办) item between done and open by setting its status to \"done\" or clearing it; the row stays on the list either way.",
    request: z.object({
      id: z.number().int().positive(),
      done: z.boolean(),
    }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.items)
        .set({ status: args.done ? "done" : "", updatedAt: new Date() })
        .where(eq(schema.items.id, args.id));
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  closeItem: defineAction({
    description:
      "Closes one board item by id so it no longer appears on the board (soft close — the row is kept). Optional `kind` (\"done\" = marked complete, \"delete\" = deleted) is stamped onto the row's closed_kind so the two stay distinguishable afterwards; callers that pass no kind (lanes, decisions) leave closed_kind untouched, exactly as before.",
    request: z.object({
      id: z.number().int().positive(),
      kind: z.enum(["done", "delete"]).optional(),
    }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .update(schema.items)
        .set({
          closedAt: now,
          updatedAt: now,
          ...(args.kind !== undefined ? { closedKind: args.kind } : {}),
        })
        .where(eq(schema.items.id, args.id));
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  reopenItem: defineAction({
    description:
      "Reopens one previously closed board item by id: clears closed_at and closed_kind so the row returns to its section's open list with its fields exactly as they were. The restore path behind the board's 最近关闭 list (deadlines + jason rows).",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.items)
        .set({ closedAt: null, closedKind: null, updatedAt: new Date() })
        .where(eq(schema.items.id, args.id));
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getRecentlyClosed: defineAction({
    description:
      "Returns the most recently closed deadlines + jason items (newest closure first, up to `limit`), each carrying its closedAt stamp and closedKind (\"done\" / \"delete\" / null), for the board's 最近关闭 restore list. Other sections' closures are not listed — their close paths have their own surfaces (decisions verdicts, lanes).",
    request: z.object({
      limit: z.number().int().positive().max(50).default(20),
    }),
    response: z.object({ items: z.array(itemShape) }),
    handler: async (
      ctx,
      args,
    ): Promise<{ items: z.infer<typeof itemShape>[] }> => {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.items)
        .where(
          and(
            inArray(schema.items.section, ["deadlines", "jason"]),
            isNotNull(schema.items.closedAt),
          ),
        )
        .orderBy(desc(schema.items.closedAt))
        .limit(args.limit);
      return { items: rows.map(toItem) };
    },
  }),

  answerDecision: defineAction({
    description:
      "Records Mark's yes/no answer on a 'decisions' item from the board UI, closes the item, and notes it as the board's latest verdict.",
    request: z.object({
      id: z.number().int().positive(),
      verdict: verdictEnum,
    }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .update(schema.items)
        .set({ verdict: args.verdict, closedAt: now, updatedAt: now })
        .where(eq(schema.items.id, args.id));
      await touchMeta(ctx, { itemId: args.id, verdict: args.verdict });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  undoDecision: defineAction({
    description:
      "Undoes Mark's verdict on a decision item: clears the verdict, reopens the item on the board, and clears the board's latest-verdict note if it pointed at this item.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .update(schema.items)
        .set({ verdict: "", closedAt: null, updatedAt: now })
        .where(eq(schema.items.id, args.id));
      const meta = await db
        .select()
        .from(schema.boardMeta)
        .where(eq(schema.boardMeta.id, 1))
        .limit(1);
      if (meta[0]?.lastVerdictItemId === args.id) {
        await db
          .update(schema.boardMeta)
          .set({ lastVerdictItemId: null, lastVerdict: "", lastVerdictAt: null })
          .where(eq(schema.boardMeta.id, 1));
      }
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getLastVerdict: defineAction({
    description:
      "Returns the most recent decision Mark answered on the board (item id, title, verdict, and when), or null if he has not answered any yet.",
    request: z.object({}),
    response: z.object({
      verdict: z
        .object({
          itemId: z.number(),
          title: z.string(),
          verdict: verdictEnum,
          at: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const meta = await db
        .select()
        .from(schema.boardMeta)
        .where(eq(schema.boardMeta.id, 1))
        .limit(1);
      const metaRow = meta[0];
      const itemId = metaRow?.lastVerdictItemId ?? null;
      const at = metaRow?.lastVerdictAt ?? null;
      const lv = metaRow?.lastVerdict ?? "";
      if (itemId == null || at == null || (lv !== "yes" && lv !== "no")) {
        return { verdict: null };
      }
      const answered = await db
        .select({ title: schema.items.title })
        .from(schema.items)
        .where(eq(schema.items.id, itemId))
        .limit(1);
      if (!answered[0]) return { verdict: null };
      const verdictValue: "yes" | "no" = lv === "yes" ? "yes" : "no";
      return {
        verdict: {
          itemId,
          title: answered[0].title,
          verdict: verdictValue,
          at: at.toISOString(),
        },
      };
    },
  }),

  replaceTodaySchedule: defineAction({
    description:
      "Replaces the whole 'today' section with the given list of timed items, closing the previous ones.",
    request: z.object({
      items: z.array(
        z.object({
          title: z.string().min(1),
          detail: z.string().default(""),
          status: z.string().default(""),
        }),
      ),
    }),
    response: z.object({ count: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .update(schema.items)
        .set({ closedAt: now, updatedAt: now })
        .where(eq(schema.items.section, "today"));
      for (const [index, item] of args.items.entries()) {
        await db.insert(schema.items).values({
          section: "today",
          title: item.title,
          detail: item.detail,
          status: item.status,
          sort: index,
        });
      }
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { count: args.items.length };
    },
  }),

  seedBoard: defineAction({
    description:
      "One-time import of demo items so a fresh board shows its layout; a no-op if the board already has items. Replace the demo seeds with your own.",
    request: z.object({}),
    response: z.object({ seeded: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.items.id })
        .from(schema.items)
        .limit(1);
      if (existing.length > 0) return { seeded: 0 };

      type Seed = {
        section: z.infer<typeof sectionEnum>;
        title: string;
        detail?: string;
        lane?: string;
        status?: string;
        dueDate?: string;
      };
      const seeds: Seed[] = [
        // Decisions waiting on you (demo data)
        {
          section: "decisions",
          title: "Approve the new website launch",
          detail: "Demo item — your Muse replaces these seeds with your real work.",
        },
        {
          section: "decisions",
          title: "Pick the Q1 marketing budget",
          detail: "Demo item",
        },
        // Today's schedule (demo data)
        { section: "today", title: "09:00 Morning checks", detail: "Inbox + calendar", status: "Done" },
        { section: "today", title: "10:30 Team meeting notes", status: "In progress" },
        { section: "today", title: "14:00 Afternoon status probe" },
        { section: "today", title: "17:30 Evening briefing" },
        // Deadlines within 14 days (demo data)
        { section: "deadlines", title: "Quarterly tax filing", detail: "Accountant prepares", dueDate: "2026-12-15" },
        { section: "deadlines", title: "Backup restore drill", detail: "Assistant runs it", dueDate: "2026-12-20" },
        { section: "deadlines", title: "Certificate renewal", dueDate: "2026-12-31" },
        // Open items by lane (demo data)
        { section: "lanes", lane: "Bookkeeping", title: "Match this week's bank feed", detail: "Demo item" },
        { section: "lanes", lane: "Product", title: "Next release train queued", detail: "Demo item" },
        { section: "lanes", lane: "Outreach", title: "Supplier quote — waiting for reply", status: "Waiting" },
        // Waiting-on-decision page (demo data; dueDate = the day the ask was raised)
        { section: "jason", title: "Quote approval for the demo kitchen job", detail: "Demo item — waiting on the decision-maker.", dueDate: "2026-12-01" },
        { section: "jason", title: "Confirm the delivery-date change", detail: "Demo item", dueDate: "2026-12-05" },
        // CFO page (demo data; status = the amount as a plain decimal string)
        { section: "money", lane: "ar", title: "INV-1001 · Maple & Grain", detail: "Demo receivable", status: "1250.00", dueDate: "2026-12-20" },
        { section: "money", lane: "ar", title: "INV-1002 · Demo Customer", detail: "Demo receivable", status: "480.00", dueDate: "2026-12-22" },
        { section: "money", lane: "ap", title: "Payroll remittance", detail: "Demo payable", status: "860.00", dueDate: "2026-12-15" },
        // Growth founding demo row lives in applyV190GrowthSeed — no growth
        // rows here, so that guarded seed can still land its demo row.
        // Trip page checklist (demo data)
        { section: "china", title: "Book the airport transfer", detail: "Demo item" },
        { section: "china", title: "Get a travel eSIM", detail: "Demo item" },
        { section: "china", title: "Pack gifts for family", detail: "Demo item" },
        // Tina Control Panel 「该整理了」 cleanup suggestions (demo data)
        {
          section: "panel",
          lane: "cleanup",
          status: "close",
          title: "Close the finished vendor-comparison thread",
          detail: "Demo item — every cleanup row carries a suggested action; the owner applies it with one tap.",
        },
        {
          section: "panel",
          lane: "cleanup",
          status: "delete",
          title: "Delete the superseded onboarding draft (v1)",
          detail: "Demo item — replaced by the current checklist; keeping both only invites the wrong one to be read.",
        },
        {
          section: "panel",
          lane: "cleanup",
          status: "keep",
          title: "Keep the 2024 tax working folder",
          detail: "Demo item — retention rule: financial records stay seven years.",
        },
      ];

      for (const [index, seed] of seeds.entries()) {
        await db.insert(schema.items).values({
          section: seed.section,
          title: seed.title,
          detail: seed.detail ?? "",
          lane: seed.lane ?? "",
          status: seed.status ?? "",
          dueDate: seed.dueDate ?? null,
          sort: index,
        });
      }
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { seeded: seeds.length };
    },
  }),

  getPrograms: defineAction({
    description:
      "Returns the v2.0 程序 (programs) registry for the status page — the full hard-coded catalogue with each entry's category and the control actions its category allows — plus every program's latest verified state (status / Toronto-rendered verified-at instant / evidence, all written only by reportProgramResult), any pending control requests, the proxy group's 默认自启 preference, and the audit trail (newest 30 entries). Programs never verified return a null state and must render as 未核验.",
    request: z.object({}),
    response: z.object({
      programs: z.array(programShape),
      audit: z.array(programAuditShape),
      proxyAutostart: z.boolean(),
      proxyPending: z
        .object({ action: z.string(), requestedAt: z.string() })
        .nullable(),
    }),
    handler: async (
      ctx,
    ): Promise<{
      programs: z.infer<typeof programShape>[];
      audit: z.infer<typeof programAuditShape>[];
      proxyAutostart: boolean;
      proxyPending: { action: string; requestedAt: string } | null;
    }> => {
      const db = ctx.db<typeof schema>();
      const [states, pending, auditRows, prefsRows] = await Promise.all([
        db.select().from(schema.programState),
        db
          .select()
          .from(schema.programRequests)
          .where(eq(schema.programRequests.status, "pending"))
          .orderBy(asc(schema.programRequests.requestedAt)),
        db
          .select()
          .from(schema.programAudit)
          .orderBy(desc(schema.programAudit.id))
          .limit(30),
        db
          .select()
          .from(schema.programPrefs)
          .where(eq(schema.programPrefs.id, 1))
          .limit(1),
      ]);
      const stateById = new Map(states.map((s) => [s.programId, s]));
      const pendingById = new Map<string, (typeof pending)[number]>();
      for (const req of pending) {
        if (!pendingById.has(req.programId)) pendingById.set(req.programId, req);
      }
      const audit = auditRows.map((row) => ({
        id: row.id,
        programId: row.programId,
        programName: programNameOf(row.programId),
        kind: row.kind,
        action: row.action,
        text: row.text,
        at: row.at.toISOString(),
      }));
      const auditByProgram = new Map<string, (typeof audit)[number]>();
      for (const entry of audit) {
        if (!auditByProgram.has(entry.programId)) {
          auditByProgram.set(entry.programId, entry);
        }
      }
      return {
        programs: PROGRAM_REGISTRY.map((def) => {
          const state = stateById.get(def.id);
          const req = pendingById.get(def.id);
          const last = auditByProgram.get(def.id);
          return {
            ...def,
            state: state
              ? {
                  status: state.status === "down" ? "down" : "up",
                  verifiedAt: state.verifiedAt
                    ? state.verifiedAt.toISOString()
                    : null,
                  evidence: state.evidence,
                }
              : null,
            pending: req
              ? {
                  action: req.action,
                  requestedAt: req.requestedAt.toISOString(),
                }
              : null,
            lastAudit: last
              ? { text: last.text, at: last.at }
              : null,
          };
        }),
        audit,
        proxyAutostart: prefsRows[0]?.proxyAutostart ?? true,
        proxyPending: (() => {
          const req = pending.find((r) => r.programId === PROXY_GROUP_ID);
          return req
            ? {
                action: req.action,
                requestedAt: req.requestedAt.toISOString(),
              }
            : null;
        })(),
      };
    },
  }),

  requestProgramControl: defineAction({
    description:
      "Registers a control request for one program in the v2.0 程序区. The board runtime cannot reach the tailnet machines, so this does NOT execute anything: it files a pending request (programId, action, request time) and appends a 登记 audit row; Tina's lane executes over SSH and reports back via reportProgramResult, and only that report may change the program's displayed state. The action is validated against the hard-coded registry — categories that render no buttons (readonly / info / status-only devices) reject every action, always-on programs accept only restart/run, devices only restart, and autostart-toggle is accepted only for the proxy group. A second request for a program that already has one pending is refused.",
    request: z.object({
      programId: z.string().min(1),
      action: programActionEnum,
    }),
    response: z.object({ ok: z.boolean(), reason: z.string() }),
    handler: async (
      ctx,
      args,
    ): Promise<{ ok: boolean; reason: string }> => {
      const db = ctx.db<typeof schema>();
      const allowed = allowedProgramActions(args.programId);
      if (!allowed.includes(args.action)) {
        return {
          ok: false,
          reason: `action ${args.action} is not allowed for program ${args.programId}`,
        };
      }
      const mine = await db
        .select()
        .from(schema.programRequests)
        .where(eq(schema.programRequests.programId, args.programId));
      if (mine.some((r) => r.status === "pending")) {
        return {
          ok: false,
          reason: "a request is already pending for this program",
        };
      }
      const now = new Date();
      await db.insert(schema.programRequests).values({
        programId: args.programId,
        action: args.action,
        status: "pending",
        requestedAt: now,
      });
      await db.insert(schema.programAudit).values({
        programId: args.programId,
        kind: "request",
        action: args.action,
        text: `登记${programActionLabel(args.action)}请求 · 待 Tina 经 SSH 执行`,
        at: now,
      });
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true, reason: "" };
    },
  }),

  reportProgramResult: defineAction({
    description:
      "Reports the real outcome of a program control request (or a fresh verification) after Tina's lane executed it over SSH: closes the program's pending request, writes the verified state (up/down + one-line evidence + verification instant) that the board then displays, appends a 回写 audit row, and — for the proxy group's autostart-toggle — stores the new 默认自启 preference when `autostart` is provided. This is the ONLY write path for a program's displayed state.",
    request: z.object({
      programId: z.string().min(1),
      outcome: z.enum(["done", "failed"]),
      status: z.enum(["up", "down"]),
      evidence: z.string().default(""),
      action: programActionEnum.nullable().default(null),
      autostart: z.boolean().nullable().default(null),
    }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      if (!PROGRAM_BY_ID.has(args.programId) && args.programId !== PROXY_GROUP_ID) {
        throw new Error(`unknown programId: ${args.programId}`);
      }
      const now = new Date();
      const pendingRows = await db
        .select()
        .from(schema.programRequests)
        .where(eq(schema.programRequests.programId, args.programId));
      const pending = pendingRows
        .filter((r) => r.status === "pending")
        .sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime())[0];
      const action = args.action ?? pending?.action ?? "verify";
      if (pending) {
        await db
          .update(schema.programRequests)
          .set({ status: "closed", closedAt: now })
          .where(eq(schema.programRequests.id, pending.id));
      }
      await db
        .insert(schema.programState)
        .values({
          programId: args.programId,
          status: args.status,
          evidence: args.evidence,
          verifiedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.programState.programId,
          set: {
            status: args.status,
            evidence: args.evidence,
            verifiedAt: now,
          },
        });
      if (args.programId === PROXY_GROUP_ID && args.autostart !== null) {
        await db
          .insert(schema.programPrefs)
          .values({ id: 1, proxyAutostart: args.autostart })
          .onConflictDoUpdate({
            target: schema.programPrefs.id,
            set: { proxyAutostart: args.autostart },
          });
      }
      await db.insert(schema.programAudit).values({
        programId: args.programId,
        kind: "result",
        action,
        text:
          args.outcome === "done"
            ? `回写：${programActionLabel(action)}已执行 · 核验${args.status === "up" ? "在跑" : "不在"}${args.evidence ? ` · ${args.evidence}` : ""}`
            : `回写：${programActionLabel(action)}执行失败 · 核验${args.status === "up" ? "在跑" : "不在"}${args.evidence ? ` · ${args.evidence}` : ""}`,
        at: now,
      });
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getControlPanel: defineAction({
    description:
      "Returns the Tina Control Panel page's data: the latest weekly snapshot Tina filed via reportControlPanel (headline metrics with health verdicts, system-file / space / skill / service lists, AI-seat costs, mail check) with its report instant and week key, plus the trend series for the headline quantities (memoryMd / memoryTotal / cron / projects) built from every stored weekly snapshot, oldest first. Snapshot is null until the first report lands — the page renders its 尚未同步 state, never invented numbers.",
    request: z.object({}),
    response: controlPanelResponse,
    handler: async (
      ctx,
    ): Promise<z.infer<typeof controlPanelResponse>> => {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.controlSnapshots)
        .orderBy(asc(schema.controlSnapshots.reportedAt));
      const parsed: {
        payload: ControlSnapshotPayload;
        reportedAt: string;
        weekKey: string;
      }[] = [];
      for (const row of rows) {
        try {
          const result = controlSnapshotPayload.safeParse(
            JSON.parse(row.payload),
          );
          if (result.success) {
            parsed.push({
              payload: result.data,
              reportedAt: row.reportedAt.toISOString(),
              weekKey: row.weekKey,
            });
          }
        } catch {
          // A corrupt snapshot row is skipped, never rendered.
        }
      }
      const trends = CONTROL_TREND_KEYS.map((key) => ({
        key,
        points: parsed.flatMap((snap) => {
          const metric = snap.payload.metrics.find((m) => m.key === key);
          return metric
            ? [{ weekKey: snap.weekKey, value: metric.value }]
            : [];
        }),
      })).filter((t) => t.points.length > 0);
      return { snapshot: parsed[parsed.length - 1] ?? null, trends };
    },
  }),

  reportControlPanel: defineAction({
    description:
      "Files Tina's weekly Control Panel snapshot (called from the Monday digest and on demand). The snapshot REPLACES any existing row for the same Toronto week (weekKey defaults to the current week's Monday), so the table keeps one row per week and the rows form the trend series. Every number is Tina-measured; the page adds no estimates of its own.",
    request: z.object({
      snapshot: controlSnapshotPayload,
      weekKey: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
    }),
    response: z.object({ ok: z.literal(true), weekKey: z.string() }),
    handler: async (
      ctx,
      args,
    ): Promise<{ ok: true; weekKey: string }> => {
      const db = ctx.db<typeof schema>();
      const weekKey = args.weekKey ?? torontoMondayKey(new Date());
      await db
        .delete(schema.controlSnapshots)
        .where(eq(schema.controlSnapshots.weekKey, weekKey));
      await db.insert(schema.controlSnapshots).values({
        weekKey,
        payload: JSON.stringify(args.snapshot),
        reportedAt: new Date(),
      });
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { ok: true, weekKey };
    },
  }),

  applyV250ControlPanelSeed: defineAction({
    description:
      "One-time v2.5 seed for the Tina Control Panel page: files the first snapshot (Tina's 2026-11-17 22:43 Toronto measurements — MEMORY.md 61,847 bytes, memory store 34 MB / 193 md files, 74 enabled cron jobs, 96 skills, 7 spaces, 81 tracked items, ~50 connectors, 77 GB workspace) and the first three cleanup-list rows. Guarded: a no-op when any snapshot or panel row already exists, so re-running it never overwrites a newer report or Mark's verdicts.",
    request: z.object({}),
    response: z.object({ seeded: z.boolean() }),
    handler: async (ctx): Promise<{ seeded: boolean }> => {
      const db = ctx.db<typeof schema>();
      const existingSnapshots = await db
        .select({ id: schema.controlSnapshots.id })
        .from(schema.controlSnapshots)
        .limit(1);
      const existingPanel = await db
        .select({ id: schema.items.id })
        .from(schema.items)
        .where(eq(schema.items.section, "panel"))
        .limit(1);
      if (existingSnapshots.length > 0 || existingPanel.length > 0) {
        return { seeded: false };
      }
      const payload: ControlSnapshotPayload = {
        metrics: [
          { key: "memoryMd", label: "MEMORY.md", value: 61847, display: "61,847 字节", health: "ok", note: "80 KB 是瘦身线 · 2026-10-25、11-09 瘦过两次" },
          { key: "memoryTotal", label: "记忆库总量", value: 34, display: "34 MB", health: "ok", note: "193 个 md · 日记 57 篇 · 人物档 128 个 · 群组档 3 个" },
          { key: "cron", label: "定时任务", value: 74, display: "74 个启用中", health: "ok", note: "cron.status 实测" },
          { key: "skills", label: "Skill", value: 96, display: "96", health: "ok", note: "系统 58 + 自定义 38" },
          { key: "spaces", label: "Space", value: 7, display: "7", health: "ok", note: "含 OpsDeck 本身" },
          { key: "projects", label: "在跟项目", value: 81, display: "81", health: "ok", note: "目标工作区共 139 个" },
          { key: "connectors", label: "连接器", value: 50, display: "约 50", health: "ok", note: "自定义 10 + 系统约 40 在册" },
          { key: "workspace", label: "工作区总量", value: 77, display: "77 GB", health: "ok", note: "" },
        ],
        cronFailures7d: null,
        memoryFiles: [
          { name: "MEMORY.md", detail: "61,847 字节", health: "ok" },
          { name: "USER.md", detail: "用户档案", health: "ok" },
          { name: "TOOLS.md", detail: "本机设备与工具注记", health: "ok" },
          { name: "memory/ 日记", detail: "57 篇", health: "ok" },
          { name: "memory/people/ 人物档", detail: "128 个", health: "ok" },
          { name: "memory/groups/ 群组档", detail: "3 个", health: "ok" },
        ],
        spaces: [
          { name: "OpsDeck", detail: "tina-ops-board · 本页所在", health: "ok" },
          { name: "其余 6 个 Space", detail: "总数 7 · Tina 实测在册", health: "ok" },
        ],
        skills: [
          { name: "系统 Skill", detail: "58 个", health: "ok" },
          { name: "自定义 Skill", detail: "38 个", health: "ok" },
        ],
        services: [
          { name: "自定义连接器", detail: "10 个在册", health: "ok" },
          { name: "系统连接器", detail: "约 40 个在册", health: "ok" },
        ],
        costs: [],
        mail: null,
      };
      await db.insert(schema.controlSnapshots).values({
        weekKey: "2026-11-16",
        payload: JSON.stringify(payload),
        reportedAt: new Date("2026-11-18T03:43:00Z"),
      });
      const cleanupRows = [
        {
          title: "MEMORY.md 接近瘦身线，先盯着",
          detail:
            "现 61,847 字节，80 KB 是瘦身线（2026-10-25、11-09 已瘦过两次）。到线前再瘦一轮即可，现在不用动。",
          status: "keep",
          sort: 1,
        },
        {
          title: "FoxShare 已关停，整组还挂在册",
          detail:
            "2026-11-16 Mark 拍板暂时不用、服务器已关——属已结束还开着的一类。保留可一键重开（状态页有组开关），不用删。",
          status: "keep",
          sort: 2,
        },
        {
          title: "目标工作区 139 个，在跟的只有 81 个",
          detail:
            "差额里若有已结束的项目，关掉它的 tracked item 减负。具体名单由 Tina 在下期快照逐个点名。",
          status: "close",
          sort: 3,
        },
      ];
      for (const row of cleanupRows) {
        await db.insert(schema.items).values({
          section: "panel",
          lane: "cleanup",
          title: row.title,
          detail: row.detail,
          status: row.status,
          sort: row.sort,
        });
      }
      await touchMeta(ctx);
      ctx.invalidateQueries();
      return { seeded: true };
    },
  }),

  applyV260RemoveRedmiPrograms: defineAction({
    description:
      "One-time cleanup (Mark's direct order, 2026-11-19): the four Redmi programs (wechat-redmi, douyin-redmi, gdrive-redmi, dev-redmi) were removed from PROGRAM_REGISTRY, so this deletes their leftover stored rows — program_state, program_requests and program_audit entries for exactly those four ids — leaving no residue. Every other program's state, requests and audit rows are untouched, and the action is idempotent: re-running it after the rows are gone deletes nothing.",
    request: z.object({}),
    response: z.object({
      stateRemoved: z.number(),
      requestsRemoved: z.number(),
      auditRemoved: z.number(),
    }),
    handler: async (
      ctx,
    ): Promise<{
      stateRemoved: number;
      requestsRemoved: number;
      auditRemoved: number;
    }> => {
      const db = ctx.db<typeof schema>();
      const removedIds = [
        "wechat-redmi",
        "douyin-redmi",
        "gdrive-redmi",
        "dev-redmi",
      ];
      const stateRows = await db
        .delete(schema.programState)
        .where(inArray(schema.programState.programId, removedIds))
        .returning({ programId: schema.programState.programId });
      const requestRows = await db
        .delete(schema.programRequests)
        .where(inArray(schema.programRequests.programId, removedIds))
        .returning({ id: schema.programRequests.id });
      const auditRows = await db
        .delete(schema.programAudit)
        .where(inArray(schema.programAudit.programId, removedIds))
        .returning({ id: schema.programAudit.id });
      if (
        stateRows.length > 0 ||
        requestRows.length > 0 ||
        auditRows.length > 0
      ) {
        ctx.invalidateQueries();
      }
      return {
        stateRemoved: stateRows.length,
        requestsRemoved: requestRows.length,
        auditRemoved: auditRows.length,
      };
    },
  }),
} satisfies ActionsModule;
