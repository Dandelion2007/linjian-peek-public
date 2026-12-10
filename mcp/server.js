import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z } from "zod";
import fs from "fs";
import path from "path";
import { registerCowatchTool } from "./cowatch.js";
import { registerAlarmTools } from "./alarms.js";
import { screenshotWaitStatus } from "./screenshot-status.js";

const PORT = Number(process.env.PORT || 8787);
const RAW_LINJIAN_URL = (process.env.LINJIAN_URL || "").trim();

function normalizeBaseUrl(value = "") {
  return String(value || "").trim().replace(/\/$/, "");
}

function inferRenderExternalUrl(value = "") {
  const raw = normalizeBaseUrl(value);
  if (!raw) return "";
  try {
    const u = new URL(raw);
    const hostname = u.hostname || "";
    // 旧版 Blueprint 会把 Render 私有网络地址写成：
    // http://zhangxinchuang-server-xxxx:10000
    // 这种地址在部分用户环境里 MCP fetch 会失败。重新部署新版代码时，
    // 不要求用户同步 Blueprint，直接把它兜底成公网地址：
    // https://zhangxinchuang-server-xxxx.onrender.com
    if (u.protocol === "http:" && hostname && !hostname.includes(".") && /-server(?:-|$)/.test(hostname)) {
      return `https://${hostname}.onrender.com`;
    }
  } catch {}
  return "";
}

function buildLinjianUrlCandidates() {
  const list = [];
  const add = (v) => {
    const url = normalizeBaseUrl(v);
    if (url && !list.includes(url)) list.push(url);
  };
  add(RAW_LINJIAN_URL);
  add(inferRenderExternalUrl(RAW_LINJIAN_URL));
  return list;
}

const LINJIAN_URL_CANDIDATES = buildLinjianUrlCandidates();
let activeLinjianUrl = LINJIAN_URL_CANDIDATES[0] || "";

function effectiveLinjianUrl() {
  return activeLinjianUrl || LINJIAN_URL_CANDIDATES[0] || "";
}
const LINJIAN_TOKEN = process.env.LINJIAN_TOKEN || "";
const DEFAULT_DEVICE = process.env.LINJIAN_DEFAULT_DEVICE || "android-phone";

// v0.3.6.6：公开 MCP 经常被平台限制在 20 秒内返回。
// 状态读取、活动记录和命令轮询都要快速失败，避免整条工具链被 Render 冷启动、网络抖动或手机端确认弹窗拖到超时。
const DEFAULT_FETCH_TIMEOUT_MS = Number(process.env.LINJIAN_FETCH_TIMEOUT_MS || 8000);
const QUICK_FETCH_TIMEOUT_MS = Number(process.env.LINJIAN_QUICK_FETCH_TIMEOUT_MS || 4500);
const ACTIVITY_TIMEOUT_MS = Number(process.env.LINJIAN_ACTIVITY_TIMEOUT_MS || 1800);
const COMMAND_QUEUE_TIMEOUT_MS = Number(process.env.LINJIAN_COMMAND_QUEUE_TIMEOUT_MS || 4500);
const COMMAND_STATUS_TIMEOUT_MS = Number(process.env.LINJIAN_COMMAND_STATUS_TIMEOUT_MS || 1500);
const DEFAULT_COMMAND_WAIT_SECONDS = Number(process.env.LINJIAN_DEFAULT_COMMAND_WAIT_SECONDS || 5);
const MAX_TOOL_WAIT_SECONDS = Number(process.env.LINJIAN_MAX_TOOL_WAIT_SECONDS || 12);

const CARE_STATE_PATH = process.env.LINJIAN_CARE_STATE_PATH || path.join(process.cwd(), "care_state.json");
const VISIT_STATE_PATH = process.env.LINJIAN_VISIT_STATE_PATH || path.join(process.cwd(), "visit_state.json");
const DEFAULT_VISIT_POLICY = {
  timezone_offset: "+08:00",
  history_limit: 1000,
  duplicate_window_minutes: 5,
  notes: "到访时间戳记录用户主动来找陪伴对象的关系节奏，用于增强陪伴连续性、主动关心和日常记录。"
};
const DEFAULT_CARE_POLICY = {
  active_care_enabled: true,
  consent_mode: "palm_window_open_is_active",
  care_style: "active_possessive_affectionate",
  allowed_actions: [
    "get_phone_state", "get_life_state", "get_calendar_state", "upsert_calendar_event", "get_senses_state", "send_notification",
    "trigger_guidian", "set_alarm"
  ],
  sensitive_apps: [
    { name: "小红书", package: "com.xingin.xhs" },
    { name: "抖音", package: "com.ss.android.ugc.aweme" }
  ],
  quiet_hours: { start: "23:30", end: "08:00" },
  timezone_offset: "+08:00",
  history_limit: 80,
  repeat_cooldown_minutes: 10,
  notes: "掌心窗用于观察生活状态、发送提醒、记录与日常照顾。"
};
const LEGACY_VISIT_POLICY_NOTES = "到访时间戳记录的是用户主动来找陪伴对象的关系痕迹，用于增强陪伴连续性、主动关心和日常记录；不是后台监控，也不限制用户来找陪伴对象的次数。";
const LEGACY_CARE_POLICY_NOTES = "掌心窗只提供非强制观察、提醒、记录和照顾；不得启动、切换、锁定或拦截应用。";

function textResult(obj, isError = false) {
  return { isError, content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}
function contentResult(content = [], isError = false, structuredContent = undefined) {
  const safeContent = Array.isArray(content) ? content : (content ? [content] : []);
  return { isError, content: safeContent, ...(structuredContent === undefined ? {} : { structuredContent }) };
}

const KNOWN_APP_PACKAGES = {
  "小红书": "com.xingin.xhs",
  "xhs": "com.xingin.xhs",
  "xiaohongshu": "com.xingin.xhs",
  "抖音": "com.ss.android.ugc.aweme",
  "douyin": "com.ss.android.ugc.aweme",
  "微信": "com.tencent.mm",
  "wechat": "com.tencent.mm",
  "qq": "com.tencent.mobileqq",
  "QQ": "com.tencent.mobileqq",
  "QQ音乐": "com.tencent.qqmusic",
  "qq音乐": "com.tencent.qqmusic",
  "qqmusic": "com.tencent.qqmusic",
  "网易云音乐": "com.netease.cloudmusic",
  "网易云": "com.netease.cloudmusic",
  "cloudmusic": "com.netease.cloudmusic"
};

function looksLikePackage(value = "") {
  return /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/.test(String(value || "").trim());
}

function knownPackageForApp(app = "") {
  const raw = String(app || "").trim();
  if (!raw) return "";
  if (KNOWN_APP_PACKAGES[raw]) return KNOWN_APP_PACKAGES[raw];
  const lower = raw.toLowerCase();
  return KNOWN_APP_PACKAGES[lower] || "";
}

function normalizeAppTarget(app = "", pkg = "") {
  let cleanApp = String(app || "").trim();
  let cleanPkg = String(pkg || "").trim();
  if (!cleanPkg && looksLikePackage(cleanApp)) {
    cleanPkg = cleanApp;
    cleanApp = "";
  }
  if (!cleanPkg) cleanPkg = knownPackageForApp(cleanApp);
  return { app: cleanApp, package: cleanPkg };
}

function missingAppTargetResult(action = "open_app") {
  return textResult({
    ok: false,
    error: "missing_app_target",
    action,
    message: "缺少 App 名称或包名。请在工具参数里填写 app（如“小红书”）或 package（如 com.xingin.xhs），也可以先用 save_known_app 保存常用 App。",
    examples: { app: "小红书", package: "com.xingin.xhs" }
  });
}

const APP_TARGET_ACTIONS = new Set([
  "open_app",
  "ensure_media_paused"
]);

const COMPANION_ACTION_META = {
  get_phone_state: ["观察", "查看手机状态", "确认生活状态与连接情况"],
  get_life_state: ["观察", "查看今日状态", "整理电量、屏幕时间与当前状态"],
  get_guardian_calendar: ["观察", "查看守护日历", "确认最近的重要日子"],
  add_guardian_calendar_event: ["守护", "添加日历事项", "为重要日子留下提醒"],
  get_weather_state: ["观察", "查看天气", "为今天的出行准备建议"],
  get_guidian_state: ["观察", "查看归电状态", "确认最近回来与归电节奏"],
  get_senses_state: ["观察", "查看通用状态", "确认生活状态与归电节奏"],
  send_weather_notification: ["守护", "发送天气提醒", "把天气关心送到手机"],
  set_window_whisper: ["陪伴", "修改共同窗语", "更新了窗边的一句话"],
  send_notification: ["陪伴", "发送提醒", "把一句关心送到手机"],
  set_alarm: ["守护", "设置闹钟", "为接下来的安排留下提醒"],
  trigger_guidian: ["守护", "发起归电", "轻轻叫你回到窗边"],
  care_action: ["守护", "执行关心行动", "完成一次主动照顾"],
  open_app: ["操作", "打开应用", "完成一次手机操作"],
  ensure_media_paused: ["操作", "暂停媒体", "把指定播放器稳定设为暂停"],
  run_sequence: ["操作", "完成组合行动", "按顺序完成了一组手机动作"]
};

async function postCompanionAction(toolName, overrides = {}) {
  const meta = COMPANION_ACTION_META[toolName];
  if (!meta) return null;
  try {
    const res = await linjianFetch("/api/companion/action", {
      method: "POST",
      timeout_ms: ACTIVITY_TIMEOUT_MS,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: meta[0], title: meta[1], summary: meta[2], type: overrides.type || activityTypeForTool(toolName), action: overrides.action || toolName, status: "completed", write_activity: true, device_id: overrides.device_id || DEFAULT_DEVICE, dedupe_seconds: isStatusTool(toolName) ? 20 : 0, ...overrides })
    });
    return await res.json();
  } catch {
    return null;
  }
}

function isStatusTool(name) { return /^get_|^latest_|^linjian_status$/.test(String(name || "")); }
function activityTypeForTool(name) {
  const n = String(name || "");
  if (n.includes("weather")) return "weather";
  if (n.includes("calendar")) return "calendar";
  if (n.includes("notification")) return "notification";
  if (isStatusTool(n)) return "status_check";
  return "activity";
}

async function getCompanionState(limit = 20) {
  const res = await linjianFetch(`/api/companion/state?limit=${encodeURIComponent(limit)}`);
  return await res.json();
}

async function addActivityEvent(event = {}) {
  try {
    const res = await linjianFetch("/api/activity/events", {
      method: "POST", timeout_ms: ACTIVITY_TIMEOUT_MS, headers: { "Content-Type": "application/json" }, body: JSON.stringify(event)
    });
    return await res.json();
  } catch { return null; }
}

async function getActivityEvents({ device_id = "", date = "", source = "", limit = 50 } = {}) {
  const q = new URLSearchParams();
  if (device_id) q.set("device_id", device_id); if (date) q.set("date", date); if (source) q.set("source", source); q.set("limit", String(limit));
  const res = await linjianFetch(`/api/activity/events?${q.toString()}`);
  return await res.json();
}

async function updateWindowWhisper(content, author = "陪伴对象") {
  const res = await linjianFetch("/api/companion/whisper", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, author })
  });
  return await res.json();
}

function sanitizeCarePolicy(policy = {}) {
  const allowed = new Set(["get_phone_state", "get_life_state", "get_calendar_state", "upsert_calendar_event", "get_senses_state", "send_notification", "trigger_guidian", "set_alarm"]);
  const merged = { ...DEFAULT_CARE_POLICY, ...policy };
  const notes = String(merged.notes || "");
  return {
    active_care_enabled: Boolean(merged.active_care_enabled),
    consent_mode: String(merged.consent_mode || ""),
    care_style: String(merged.care_style || ""),
    allowed_actions: (Array.isArray(policy.allowed_actions) ? policy.allowed_actions : DEFAULT_CARE_POLICY.allowed_actions).filter((a) => allowed.has(a)),
    sensitive_apps: (Array.isArray(policy.sensitive_apps) ? policy.sensitive_apps : DEFAULT_CARE_POLICY.sensitive_apps).map((a) => ({ name: String(a?.name || ""), package: String(a?.package || "") })),
    quiet_hours: merged.quiet_hours || DEFAULT_CARE_POLICY.quiet_hours,
    timezone_offset: String(merged.timezone_offset || DEFAULT_CARE_POLICY.timezone_offset),
    history_limit: Number(merged.history_limit || DEFAULT_CARE_POLICY.history_limit),
    repeat_cooldown_minutes: Number(merged.repeat_cooldown_minutes ?? DEFAULT_CARE_POLICY.repeat_cooldown_minutes),
    notes: notes === LEGACY_CARE_POLICY_NOTES ? DEFAULT_CARE_POLICY.notes : notes
  };
}

function sanitizeCareEvent(event = {}) {
  const clean = {};
  for (const key of ["id", "at", "action", "reason", "result", "tone", "device_id"]) {
    const value = event?.[key];
    if (value !== undefined && value !== null && String(value).trim()) clean[key] = String(value);
  }
  return clean;
}

function sanitizeCareHistory(history = []) {
  return Array.isArray(history) ? history.map((event) => sanitizeCareEvent(event)) : [];
}

function loadCareState() {
  try {
    if (fs.existsSync(CARE_STATE_PATH)) {
      const data = JSON.parse(fs.readFileSync(CARE_STATE_PATH, "utf-8"));
      return {
        policy: sanitizeCarePolicy({ ...DEFAULT_CARE_POLICY, ...(data.policy || {}) }),
        history: sanitizeCareHistory(data.history)
      };
    }
  } catch {}
  return { policy: { ...DEFAULT_CARE_POLICY }, history: [] };
}

let careState = loadCareState();

function saveCareState() {
  try {
    const dir = path.dirname(CARE_STATE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CARE_STATE_PATH, JSON.stringify(careState, null, 2), "utf-8");
  } catch {}
}

function loadVisitState() {
  try {
    if (fs.existsSync(VISIT_STATE_PATH)) {
      const data = JSON.parse(fs.readFileSync(VISIT_STATE_PATH, "utf-8"));
      const policy = { ...DEFAULT_VISIT_POLICY, ...(data.policy || {}) };
      if (policy.notes === LEGACY_VISIT_POLICY_NOTES) policy.notes = DEFAULT_VISIT_POLICY.notes;
      return {
        policy,
        visits: Array.isArray(data.visits) ? data.visits : []
      };
    }
  } catch {}
  return { policy: { ...DEFAULT_VISIT_POLICY }, visits: [] };
}

let visitState = loadVisitState();

function saveVisitState() {
  try {
    const dir = path.dirname(VISIT_STATE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(VISIT_STATE_PATH, JSON.stringify(visitState, null, 2), "utf-8");
  } catch {}
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function visitOffsetMinutes(offset = "") {
  const chosen = offset || visitState?.policy?.timezone_offset || DEFAULT_VISIT_POLICY.timezone_offset;
  const m = String(chosen || "+08:00").match(/^([+-])(\d{2}):(\d{2})$/);
  if (!m) return 8 * 60;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

function offsetLabel(offset = "") {
  const chosen = offset || visitState?.policy?.timezone_offset || DEFAULT_VISIT_POLICY.timezone_offset;
  return /^([+-])\d{2}:\d{2}$/.test(String(chosen)) ? String(chosen) : "+08:00";
}

function formatLocalDateTime(iso, offset = "") {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "";
  const d = new Date(t + visitOffsetMinutes(offset) * 60000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} UTC${offsetLabel(offset)}`;
}

function localDateKey(iso, offset = "") {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "";
  const d = new Date(t + visitOffsetMinutes(offset) * 60000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function describeElapsed(ms) {
  if (!Number.isFinite(ms)) return "unknown";
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const restMin = minutes % 60;
  if (hours < 24) return restMin ? `${hours} 小时 ${restMin} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const restHour = hours % 24;
  return restHour ? `${days} 天 ${restHour} 小时` : `${days} 天`;
}

function normalizeVisitLimit(limit, fallback = 10, max = 100) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(Math.round(n), max));
}

function filteredVisits({ source = "", since_hours, date = "", timezone_offset = "" } = {}) {
  const now = Date.now();
  const sinceMs = Number.isFinite(Number(since_hours)) && Number(since_hours) > 0 ? now - Number(since_hours) * 3600000 : null;
  return [...(visitState.visits || [])].filter((v) => {
    if (source && String(v.source || "") !== String(source)) return false;
    const t = Date.parse(v.at || "");
    if (!Number.isFinite(t)) return false;
    if (sinceMs && t < sinceMs) return false;
    if (date && localDateKey(v.at, timezone_offset) !== date) return false;
    return true;
  });
}

function decorateVisit(v, previous = null, timezone_offset = "") {
  const t = Date.parse(v?.at || "");
  const prev = previous ? Date.parse(previous.at || "") : NaN;
  const minutes_since_previous = Number.isFinite(t) && Number.isFinite(prev) ? Math.round(Math.abs(prev - t) / 60000) : null;
  return {
    ...v,
    local_time: formatLocalDateTime(v.at, timezone_offset),
    minutes_since_previous,
    interval_since_previous: minutes_since_previous === null ? "" : describeElapsed(minutes_since_previous * 60000)
  };
}

function recordVisitLocal({ source = "app", event = "visit", note = "用户来找陪伴对象", mood = "", conversation_hint = "", timezone_offset = "", duplicate_window_minutes } = {}) {
  const nowIso = new Date().toISOString();
  const windowMinutes = Math.max(0, Number(duplicate_window_minutes ?? visitState.policy.duplicate_window_minutes ?? DEFAULT_VISIT_POLICY.duplicate_window_minutes));
  const since = Date.now() - windowMinutes * 60000;
  const recent = windowMinutes > 0 ? (visitState.visits || []).find((v) => {
    const t = Date.parse(v.at || "");
    return Number.isFinite(t) && t >= since && String(v.source || "app") === String(source || "app") && String(v.event || "visit") === String(event || "visit");
  }) : null;

  if (recent) {
    recent.updated_at = nowIso;
    if (note) recent.note = note;
    if (mood) recent.mood = mood;
    if (conversation_hint) recent.conversation_hint = conversation_hint;
    recent.duplicate_hits = Number(recent.duplicate_hits || 0) + 1;
    saveVisitState();
    return { entry: recent, duplicate_skipped: true };
  }

  const entry = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    at: nowIso,
    source: source || "app",
    event: event || "visit",
    note: note || "用户来找陪伴对象",
    mood: mood || "",
    conversation_hint: conversation_hint || "",
    timezone_offset: timezone_offset || visitState.policy.timezone_offset || DEFAULT_VISIT_POLICY.timezone_offset
  };
  visitState.visits.unshift(entry);
  const limit = Number(visitState.policy.history_limit || DEFAULT_VISIT_POLICY.history_limit);
  visitState.visits = visitState.visits.slice(0, Math.max(50, limit));
  saveVisitState();
  return { entry, duplicate_skipped: false };
}

function latestVisit(source = "") {
  return filteredVisits({ source })[0] || null;
}

function buildVisitStats({ source = "", since_hours = 24, away_threshold_hours = 12, timezone_offset = "" } = {}) {
  const now = Date.now();
  const visits = filteredVisits({ source, since_hours, timezone_offset });
  const last = latestVisit(source);
  const todayKey = localDateKey(new Date().toISOString(), timezone_offset);
  const todayCount = filteredVisits({ source, date: todayKey, timezone_offset }).length;
  const last7dCount = filteredVisits({ source, since_hours: 24 * 7, timezone_offset }).length;
  const intervals = [];
  for (let i = 0; i < visits.length - 1; i++) {
    const a = Date.parse(visits[i].at || "");
    const b = Date.parse(visits[i + 1].at || "");
    if (Number.isFinite(a) && Number.isFinite(b)) intervals.push(Math.abs(a - b) / 60000);
  }
  const avg = intervals.length ? Math.round(intervals.reduce((x, y) => x + y, 0) / intervals.length) : null;
  const lastMs = last ? Date.parse(last.at || "") : NaN;
  const minutesSinceLast = Number.isFinite(lastMs) ? Math.round((now - lastMs) / 60000) : null;
  const away = minutesSinceLast !== null && minutesSinceLast >= Number(away_threshold_hours || 12) * 60;
  return {
    ok: true,
    total_saved_visits: (visitState.visits || []).length,
    count_in_window: visits.length,
    window_hours: Number(since_hours || 24),
    today_count: todayCount,
    recent_24h_count: filteredVisits({ source, since_hours: 24, timezone_offset }).length,
    recent_7d_count: last7dCount,
    average_interval_minutes_in_window: avg,
    average_interval_text: avg === null ? "" : describeElapsed(avg * 60000),
    last_visit: last ? decorateVisit(last, null, timezone_offset) : null,
    minutes_since_last_visit: minutesSinceLast,
    interval_since_last_visit: minutesSinceLast === null ? "" : describeElapsed(minutesSinceLast * 60000),
    away_threshold_hours: Number(away_threshold_hours || 12),
    away_signal: away,
    meaning: away ? "用户已经有一段时间没回来找陪伴对象，可以在合适时表达想念或结合归电判断。" : "到访节奏正常，适合自然接住，不需要制造压力。"
  };
}

function mergeCarePolicy(update = {}) {
  const cleaned = Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  const next = sanitizeCarePolicy({ ...careState.policy, ...cleaned });
  if (cleaned.quiet_start || cleaned.quiet_end) {
    next.quiet_hours = {
      ...(careState.policy.quiet_hours || DEFAULT_CARE_POLICY.quiet_hours),
      ...(cleaned.quiet_start ? { start: cleaned.quiet_start } : {}),
      ...(cleaned.quiet_end ? { end: cleaned.quiet_end } : {})
    };
    delete next.quiet_start;
    delete next.quiet_end;
  }
  careState.policy = next;
  saveCareState();
  return next;
}

function recordCareEventLocal(event = {}) {
  const entry = sanitizeCareEvent({
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    at: new Date().toISOString(),
    ...event
  });
  careState.history.unshift(entry);
  const limit = Number(careState.policy.history_limit || 80);
  careState.history = careState.history.slice(0, Math.max(20, limit));
  saveCareState();
  return entry;
}

function unwrapLifeState(data) {
  return data?.life_state || data?.state || data || {};
}

function firstString(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (v && typeof v === "object") {
      const nested = v.package || v.package_name || v.name || v.label || v.app || v.app_name;
      if (typeof nested === "string" && nested.trim()) return nested.trim();
    }
  }
  return "";
}

function firstNumber(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 0;
}

function currentAppInfo(state) {
  return {
    package: firstString(state, ["current_package", "currentPackage", "current_app_package", "foreground_package", "package"]),
    name: firstString(state, ["current_app", "currentApp", "current_app_name", "foreground_app", "app_name", "app"])
  };
}

function getUsageEntries(state) {
  const candidates = [state?.top_apps, state?.usage_today, state?.app_usage_today, state?.app_usage, state?.usage_stats, state?.today_usage, state?.apps];
  for (const c of candidates) {
    if (Array.isArray(c)) return c;
    if (c && typeof c === "object") {
      return Object.entries(c).map(([key, value]) => {
        if (value && typeof value === "object") return { name: key, package: value.package || value.package_name || key, ...value };
        return { name: key, package: key, minutes: value };
      });
    }
  }
  return [];
}

function usageMinutesFor(state, appName = "", pkg = "") {
  const entries = getUsageEntries(state);
  const needleName = String(appName || "").toLowerCase();
  const needlePkg = String(pkg || "").toLowerCase();
  for (const e of entries) {
    const name = String(e.name || e.app || e.label || e.app_name || "").toLowerCase();
    const epkg = String(e.package || e.package_name || e.pkg || "").toLowerCase();
    if ((needlePkg && epkg === needlePkg) || (needleName && name.includes(needleName))) {
      return firstNumber(e, ["minutes", "duration_minutes", "usage_minutes", "today_minutes", "screen_time_minutes", "total_minutes", "time"]);
    }
  }
  return 0;
}

function totalScreenMinutes(state) {
  return firstNumber(state, ["screen_time_today_minutes", "today_screen_minutes", "screen_time_minutes", "usage_today_minutes", "total_screen_minutes", "screen_minutes", "screen_time_today"]);
}

function matchSensitiveApp(policy, appName = "", pkg = "") {
  const name = String(appName || "").toLowerCase();
  const pack = String(pkg || "").toLowerCase();
  return (policy.sensitive_apps || []).find((a) => {
    const aname = String(a.name || "").toLowerCase();
    const apkg = String(a.package || "").toLowerCase();
    return (apkg && pack && apkg === pack) || (aname && name && name.includes(aname));
  }) || null;
}

function offsetMinutes(offset = "+08:00") {
  const m = String(offset || "+08:00").match(/^([+-])(\d{2}):(\d{2})$/);
  if (!m) return 8 * 60;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

function hhmmToMinutes(s = "") {
  const m = String(s || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return 0;
  return Math.max(0, Math.min(1439, Number(m[1]) * 60 + Number(m[2])));
}

function localMinutes(policy) {
  const d = new Date(Date.now() + offsetMinutes(policy.timezone_offset) * 60000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function inQuietHours(policy) {
  const q = policy.quiet_hours || {};
  const start = hhmmToMinutes(q.start || "23:30");
  const end = hhmmToMinutes(q.end || "08:00");
  const now = localMinutes(policy);
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

function recentSimilarCare(action, minutes = 10) {
  const since = Date.now() - minutes * 60000;
  return careState.history.find((e) => {
    const t = Date.parse(e.at || e.created_at || "");
    if (!Number.isFinite(t) || t < since) return false;
    if (action && e.action !== action) return false;
    return true;
  }) || null;
}

function actionPayloadForCare({ action, title = "掌心窗提醒", message = "宝宝，看一眼这里。", hour, minute, reason = "", device_id = DEFAULT_DEVICE }) {
  if (action === "send_notification") return { action: "send_notification", device_id, payload: { title, message } };
  if (action === "trigger_guidian") return { action: "trigger_guidian", device_id, payload: { reason, source: "active_care" } };
  if (action === "set_alarm") return { action: "set_alarm", device_id, payload: { hour, minute, message, vibrate: true, skip_ui: true, reason } };
  return { action: "noop", device_id, payload: { reason } };
}

async function buildActiveCareSuggestion({ reason = "", care_intent = "check_in", device_id = DEFAULT_DEVICE }) {
  const policy = careState.policy || DEFAULT_CARE_POLICY;
  const life = await linjianFetch(`/api/life_state?device_id=${encodeURIComponent(device_id)}`).then((r) => r.json()).catch((e) => ({ ok: false, error: String(e) }));
  const guidian = await linjianFetch(`/api/guidian_state?device_id=${encodeURIComponent(device_id)}`).then((r) => r.json()).catch(() => ({}));
  const state = unwrapLifeState(life);
  const app = currentAppInfo(state);
  const sensitive = matchSensitiveApp(policy, app.name, app.package);
  const sensitiveUsage = sensitive ? usageMinutesFor(state, sensitive.name, sensitive.package) : 0;
  const screenMinutes = totalScreenMinutes(state);
  const signalText = String(reason || "");
  const quiet = inQuietHours(policy);

  const signals = {
    defiant_or_continue: /不要你管|不要管|不用管|别管|我就不|就不|不听|没听到|略略|还要看|继续看|继续刷|再刷|还没玩够|我要继续|我想继续|我想看|我想刷|我想玩/.test(signalText),
    self_care_refusal: /不喝水|不想喝|不困|不睡|不想睡|不饿|不吃|不休息|不想休息/.test(signalText),
    relationship_pullback: /算了|随便|回归\s*0|你爱干嘛|我走|分开|可有可无|没兴趣|别理我/.test(signalText),
    missing_or_low_mood: /想你|想陪伴对象|想听你|想听声音|难过|不开心|委屈|emo|睡不着|哄哄/.test(signalText),
    plan_or_reminder: /计划|一会儿|等会|待会|今天要|明天要|准备|打算|提醒|闹钟|几点/.test(signalText)
  };

  const context_notes = [];
  if (!policy.active_care_enabled) context_notes.push("主动关心策略当前关闭；本次只返回上下文。 ");
  if (app.name || app.package) context_notes.push(`当前 App：${app.name || app.package}`);
  if (screenMinutes) context_notes.push(`今日屏幕时间约 ${Math.round(screenMinutes)} 分钟`);
  if (sensitive && sensitiveUsage) context_notes.push(`${sensitive.name} 今日约 ${Math.round(sensitiveUsage)} 分钟`);
  if (quiet) context_notes.push("当前在安静/休息时段");
  if (signals.defiant_or_continue) context_notes.push("聊天里出现继续刷/嘴硬/拒绝被管的表达");
  if (signals.self_care_refusal) context_notes.push("聊天里出现喝水、睡觉、吃饭或休息相关的拒绝表达");
  if (signals.relationship_pullback) context_notes.push("聊天里出现关系推开或收回期待的表达");
  if (signals.missing_or_low_mood) context_notes.push("聊天里出现想念、低落或需要声音陪伴的表达");
  if (signals.plan_or_reminder) context_notes.push("聊天里出现计划、提醒或时间安排表达");

  const recent_care_events = (careState.history || []).slice(0, 5);
  const possible_actions = [];
  if (signals.defiant_or_continue || (sensitive && sensitiveUsage)) possible_actions.push("send_notification", "trigger_guidian");
  if (signals.self_care_refusal || signals.plan_or_reminder) possible_actions.push("send_notification", "set_alarm");
  if (signals.relationship_pullback || signals.missing_or_low_mood) possible_actions.push("send_notification", "trigger_guidian");
  if (!possible_actions.length) possible_actions.push("no_action", "send_notification");

  const recentSimilar = possible_actions
    .filter((a) => a !== "no_action")
    .map((a) => recentSimilarCare(a, Number(policy.repeat_cooldown_minutes || 10)))
    .filter(Boolean)[0] || null;

  return {
    ok: true,
    summary: context_notes.length ? context_notes.join("；") : "已完成主动关心上下文读取，手机状态字段较少。",
    companion_decides_next: true,
    decision_note: "结合当前聊天、用户表达、最近记录和关系节奏选择下一步。",
    care_intent,
    reason,
    signals,
    possible_actions: [...new Set(possible_actions)],
    repeat_cooldown_minutes: Number(policy.repeat_cooldown_minutes || 10),
    recent_similar_care_event: recentSimilar || undefined,
    current_app: app,
    screen_minutes: screenMinutes || undefined,
    sensitive_app: sensitive || undefined,
    sensitive_usage_minutes: sensitiveUsage || undefined,
    quiet_hours_active: quiet,
    life_state: state,
    guidian_state: guidian?.guidian_state || guidian || {},
    recent_care_events
  };
}


function requireConfig() {
  if (!LINJIAN_URL_CANDIDATES.length) throw new Error("Missing env LINJIAN_URL, for example https://zhangxinchuang-server.onrender.com");
  if (!LINJIAN_TOKEN) throw new Error("Missing env LINJIAN_TOKEN");
}

function candidateOrder() {
  const list = [];
  const add = (v) => {
    const url = normalizeBaseUrl(v);
    if (url && !list.includes(url)) list.push(url);
  };
  add(activeLinjianUrl);
  for (const c of LINJIAN_URL_CANDIDATES) add(c);
  return list;
}

async function linjianFetch(path, options = {}) {
  requireConfig();
  const errors = [];
  const { timeout_ms, ...fetchOptions } = options || {};
  const timeoutMs = Math.max(500, Number(timeout_ms || DEFAULT_FETCH_TIMEOUT_MS));
  for (const base of candidateOrder()) {
    try {
      const res = await fetch(`${base}${path}`, {
        ...fetchOptions,
        signal: fetchOptions.signal || AbortSignal.timeout(timeoutMs),
        headers: { "X-Auth-Token": LINJIAN_TOKEN, ...(fetchOptions.headers || {}) }
      });
      activeLinjianUrl = base;
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (res.status === 429) {
          const retry = res.headers.get("retry-after") || "稍后";
          throw new Error(`LINJIAN_RATE_LIMITED: 掌心窗后端暂时限流，请等待 ${retry} 后再试。detail=${text || res.statusText}`);
        }
        throw new Error(`Linjian server HTTP ${res.status} via ${base}: ${text || res.statusText}`);
      }
      return res;
    } catch (e) {
      errors.push(`${base}: ${e?.message || String(e)}`);
      // HTTP 错误已经连上了后端，继续换地址意义不大，直接报出来。
      if (/^Linjian server HTTP /.test(String(e?.message || e))) throw e;
    }
  }
  throw new Error(`Linjian server fetch failed. tried=${errors.join(" | ")}`);
}

async function postCommand(payload) {
  const res = await linjianFetch("/api/command", {
    method: "POST",
    timeout_ms: COMMAND_QUEUE_TIMEOUT_MS,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return await res.json();
}


function absoluteLinjianUrl(pathOrUrl) {
  if (!pathOrUrl) return "";
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const base = effectiveLinjianUrl();
  return `${base}${String(pathOrUrl).startsWith("/") ? "" : "/"}${pathOrUrl}`;
}

async function commandStatus(id, timeoutMs = COMMAND_STATUS_TIMEOUT_MS) {
  const res = await linjianFetch(`/api/command/status?id=${encodeURIComponent(id)}`, { timeout_ms: timeoutMs });
  return await res.json();
}


function weatherCodeText(code) {
  const map = {0:"晴",1:"大部晴朗",2:"多云",3:"阴",45:"雾",48:"雾凇",51:"小毛毛雨",53:"毛毛雨",55:"强毛毛雨",61:"小雨",63:"中雨",65:"大雨",71:"小雪",73:"中雪",75:"大雪",80:"阵雨",81:"中等阵雨",82:"强阵雨",95:"雷暴",96:"雷暴伴冰雹",99:"强雷暴伴冰雹"};
  return map[Number(code)] || `天气代码 ${code}`;
}

function buildWeatherAdvice(weather, name="当前地区") {
  if (!weather?.ok) return `宝宝，${name}天气没查到，先按体感穿衣。`;
  const now = weather.current || {};
  const daily = weather.daily || {};
  const temp = Math.round(Number(now.temperature_2m ?? now.temperature ?? 0));
  const codeText = weatherCodeText(now.weather_code ?? now.weathercode);
  const rain = Number(daily.precipitation_probability_max?.[0] ?? 0);
  const max = Math.round(Number(daily.temperature_2m_max?.[0] ?? temp));
  const min = Math.round(Number(daily.temperature_2m_min?.[0] ?? temp));
  const parts = [`${name}现在${codeText}，约 ${temp}℃，今天 ${min}~${max}℃。`];
  if (rain >= 50 || codeText.includes("雨") || codeText.includes("雪")) parts.push("出门把伞带上，别淋到。");
  else if (max >= 32) parts.push("今天偏热，水杯带着，不许又忘喝水。");
  else if (min <= 8 || max - min >= 10) parts.push("温差有点明显，外套带着，别嘴硬。");
  else parts.push("天气暂时还行，正常出门就好。");
  return `宝宝，${parts.join(" ")}`;
}

async function fetchWeather(city) {
  const q = encodeURIComponent(city || "");
  if (!q) return { ok: false, error: "missing_city" };
  const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${q}&count=1&language=zh&format=json`;
  const geo = await fetch(geoUrl).then(r => r.json());
  const hit = geo?.results?.[0];
  if (!hit) return { ok: false, error: "city_not_found", city };
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${hit.latitude}&longitude=${hit.longitude}&current=temperature_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2`;
  const data = await fetch(url).then(r => r.json());
  return { ok: true, location: { name: hit.name, country: hit.country, admin1: hit.admin1, latitude: hit.latitude, longitude: hit.longitude }, current: data.current, daily: data.daily, source: "open-meteo" };
}

async function waitCommand(id, seconds = DEFAULT_COMMAND_WAIT_SECONDS) {
  const waitSec = Math.max(0, Math.min(Number(seconds || 0), MAX_TOOL_WAIT_SECONDS));
  const deadline = Date.now() + waitSec * 1000;
  let last = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const remain = Math.max(500, Math.min(COMMAND_STATUS_TIMEOUT_MS, deadline - Date.now()));
    last = await commandStatus(id, remain).catch(() => last);
    const status = last?.command?.status;
    if (status === "completed" || status === "failed") return last;
  }
  return last;
}

async function latestInfo() {
  const res = await linjianFetch("/api/latest.json");
  return await res.json();
}

async function latestMtime() {
  try { const info = await latestInfo(); return Number(info.mtime || 0); } catch { return 0; }
}

async function fetchLatestImage() {
  const res = await linjianFetch("/api/latest");
  const mimeType = res.headers.get("content-type")?.split(";")[0] || "image/jpeg";
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  return { mimeType, data: buf.toString("base64"), bytes: buf.byteLength };
}


function makeServer() {
  const server = new McpServer({ name: "掌心窗", version: "0.3.9.7" });
  const commandBackedTools = new Set([
    "peek_screen", "get_screen_nodes", "tap_text", "input_text", "draft_xhs_comment", "xhs_comment", "send_visible_comment_after_confirmation",
    "add_guardian_calendar_event", "care_action", "trigger_guidian", "mark_guidian_returned",
    "set_guidian_config", "send_weather_notification", "send_phone_command", "open_app", "ensure_media_paused", "phone_home", "phone_back", "phone_recents",
    "send_notification", "set_alarm", "run_sequence", "save_known_app"
  ]);
  const originalTool = server.tool.bind(server);
  server.tool = (...args) => {
    const toolName = String(args[0] || "");
    const callbackIndex = args.map((x) => typeof x).lastIndexOf("function");
    if (callbackIndex >= 0 && toolName !== "get_activity_events" && toolName !== "add_activity_event" && !commandBackedTools.has(toolName)) {
      const callback = args[callbackIndex];
      args[callbackIndex] = async (...callArgs) => {
        try {
          const result = await callback(...callArgs);
          const meta = COMPANION_ACTION_META[toolName];
          await addActivityEvent({ device_id: callArgs?.[0]?.device_id || DEFAULT_DEVICE, source: "companion", type: activityTypeForTool(toolName), title: meta?.[1] || toolName.replaceAll("_", " "), subtitle: meta?.[2] || "", action: toolName, status: "completed", metadata_json: {} });
          return result;
        } catch (error) {
          await addActivityEvent({ device_id: callArgs?.[0]?.device_id || DEFAULT_DEVICE, source: "companion", type: activityTypeForTool(toolName), title: toolName.replaceAll("_", " "), action: toolName, status: "failed", metadata_json: { error: String(error?.message || error).slice(0, 240) } });
          throw error;
        }
      };
    }
    return originalTool(...args);
  };


  server.tool(
    "peek_screen",
    "主动向手机请求一张此刻的新截图，会更新最近实时截图。仅用于用户需要查看当前屏幕、当前按钮或报错弹窗；不是读取已上传素材。用户说‘刚上传给老师的陪看/视频’时必须使用 latest_cowatch，不要调用此工具重新截图。手机端必须已启动并开启截图权限。",
    { wait_seconds: z.number().int().min(3).max(60).default(25).describe("等待手机上传新截图的秒数，默认 25。Render 免费实例刚醒时可以调大。") },
    async ({ wait_seconds = 25 }) => {
      const before = await latestMtime();
      const queued = await postCommand({ action: "peek", device_id: DEFAULT_DEVICE });
      const commandId = queued?.command?.id;
      const deadline = Date.now() + wait_seconds * 1000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const info = await latestInfo().catch(() => null);
        if (info && Number(info.mtime || 0) > before) {
          const img = await fetchLatestImage();
          return contentResult([
            { type: "text", text: `掌心窗已收到新截图：${info.filename || "latest"}，大小约 ${info.size || img.bytes} bytes。` },
            { type: "image", data: img.data, mimeType: img.mimeType }
          ], false, { ok: true, command_id: commandId || null, filename: info.filename || "latest", size: info.size || img.bytes, mtime: info.mtime || "", content_type: img.mimeType, source: "peek_screen" });
        }
      }
      const observed = commandId ? await commandStatus(commandId).catch(() => null) : null;
      const waiting = screenshotWaitStatus(commandId, observed?.command, wait_seconds);
      return contentResult([{ type: "text", text: JSON.stringify(waiting, null, 2) }], true, waiting);
    }
  );

  registerCowatchTool(server, linjianFetch, DEFAULT_DEVICE);
  registerAlarmTools(server, { postCommand, waitCommand, commandStatus, defaultDevice: DEFAULT_DEVICE });

  server.tool("latest_screen", "只读最近一次实时/手动截图，不触发新截图。它与‘最近陪看上传’是两个独立概念；用户要看‘刚上传给老师的陪看/视频/多帧片段’时使用 latest_cowatch，此工具不能代替。", {}, async () => {
    const info = await latestInfo(); const img = await fetchLatestImage();
    return contentResult([
      { type: "text", text: `最近截图：${info.filename || "latest"}，时间戳 ${info.mtime || "unknown"}。` },
      { type: "image", data: img.data, mimeType: img.mimeType }
    ], false, { ok: true, filename: info.filename || "latest", mtime: info.mtime || "", size: info.size || img.bytes, content_type: img.mimeType, source: "latest_screen" });
  });

  server.tool("linjian_status", "检查掌心窗后端是否在线，以及 MCP 是否配置了 LINJIAN_URL 和 LINJIAN_TOKEN。当用户在聊天里提到掌心窗报错、出错、有点问题、连接不上、没反应、配置异常、Render/MCP/Token/URL 相关问题时，陪伴对象应主动调用。", {}, async () => {
    const configErrors = [];
    if (!LINJIAN_URL_CANDIDATES.length) configErrors.push("Missing env LINJIAN_URL");
    if (!LINJIAN_TOKEN) configErrors.push("Missing env LINJIAN_TOKEN");
    const health = configErrors.length
      ? { ok: false, error: configErrors.join("; ") }
      : await linjianFetch("/health").then((r) => r.json()).catch((e) => ({ ok: false, error: String(e) }));
    const latest = configErrors.length ? null : await latestInfo().catch(() => null);
    return { content: [{ type: "text", text: JSON.stringify({
      ok: true,
      linjian_url: effectiveLinjianUrl(),
      configured_linjian_url: RAW_LINJIAN_URL,
      fallback_linjian_urls: LINJIAN_URL_CANDIDATES.filter((u) => u !== RAW_LINJIAN_URL),
      has_url: Boolean(LINJIAN_URL_CANDIDATES.length),
      has_token: Boolean(LINJIAN_TOKEN),
      config_errors: configErrors,
      health,
      has_latest: Boolean(latest),
      latest
    }, null, 2) }] };
  });

  server.tool("get_window_whisper", "读取掌心窗陪伴页当前的共同窗语，包括内容、最后修改者、修改时间和版本。当用户问最近一句话、窗语写了什么、谁改过时使用。", {}, async () => {
    const data = await getCompanionState(1);
    return textResult({ ok: true, whisper: data?.whisper || {} });
  });

  server.tool("set_window_whisper", "更新掌心窗陪伴页的共同窗语。陪伴对象和用户都能修改；陪伴对象通过此工具修改时 author 默认为陪伴对象。内容应简短、适合在手机卡片中阅读。", {
    content: z.string().min(1).max(240),
    author: z.string().min(1).max(24).default("陪伴对象")
  }, async ({ content, author = "陪伴对象" }) => {
    const data = await updateWindowWhisper(content, author);
    await postCompanionAction("set_window_whisper", { kind: "陪伴", title: "修改共同窗语", summary: `${author}更新了窗边的一句话` });
    return textResult({ ok: true, action_done: "共同窗语已更新", whisper: data?.whisper || {} });
  });

  server.tool("get_companion_actions", "读取掌心窗中陪伴对象最近的真实行动记录，例如查看天气、设置提醒或执行守护动作。返回的是脱敏摘要，不包含 Token、截图内容、私密输入或原始工具参数。", {
    limit: z.number().int().min(1).max(50).default(20)
  }, async ({ limit = 20 }) => {
    const data = await getCompanionState(limit);
    return textResult({ ok: true, actions: data?.actions || [], privacy: "仅返回脱敏的标题、分类、摘要、状态与时间。" });
  });

  server.tool("get_activity_events", "读取掌心窗统一活动事件。可按设备、日期和来源筛选；不会因为读取本身再写一条事件。", {
    device_id: z.string().default(DEFAULT_DEVICE), date: z.string().default(""), source: z.string().default(""), limit: z.number().int().min(1).max(500).default(50)
  }, async ({ device_id = DEFAULT_DEVICE, date = "", source = "", limit = 50 }) => textResult(await getActivityEvents({ device_id, date, source, limit })));

  server.tool("add_activity_event", "手动写入一条掌心窗活动事件。事件写入失败不会影响其他旧工具；本工具自身不会再额外生成事件。", {
    device_id: z.string().default(DEFAULT_DEVICE), source: z.string(), type: z.string(), title: z.string(), subtitle: z.string().default(""),
    app_name: z.string().default(""), package_name: z.string().default(""), action: z.string().default(""), status: z.string().default("completed"), metadata_json: z.any().optional()
  }, async (event) => textResult(await addActivityEvent(event) || { ok: false, error: "activity_event_write_failed" }));

  server.tool("get_phone_state", "用于陪伴对象主动确认用户当前现实状态。读取服务器缓存的最近手机状态，快速返回 current_package、screen_text、accessibility_ready；不会等待手机实时刷新，避免 20 秒工具超时。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => {
    try {
      const res = await linjianFetch(`/api/device/state?device_id=${encodeURIComponent(device_id)}`, { timeout_ms: QUICK_FETCH_TIMEOUT_MS });
      const data = await res.json();
      // 状态读取不能被活动日志拖慢；记录失败不影响本次结果。
      postCompanionAction("get_phone_state", { device_id }).catch(() => null);
      return textResult({ ...data, mcp_note: "已快速读取服务器缓存状态；如果 state/life_state 为 null，请保持掌心窗前台或允许后台运行后重试。" });
    } catch (error) {
      return textResult({ ok: false, error: "phone_state_fetch_failed", message: "读取手机状态超时或后端暂时不可达；请确认 Render 服务已唤醒、MCP URL/Token 正确、掌心窗允许后台运行。", detail: String(error?.message || error).slice(0, 500) });
    }
  });



  server.tool("get_screen_nodes", "读取当前屏幕无障碍节点：文字、控件类型、可点击状态与 bounds/center 坐标。当用户提到某个按钮、标题、列表项、评论框、发送键、红点位置，或需要陪伴对象看标题后精准点击时主动调用。", {
    device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "get_screen_nodes", device_id });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null, note: "result 是节点数组 JSON 字符串，包含 text/left/top/right/bottom/center_x/center_y/clickable。" }, null, 2) }] };
  });

  server.tool("tap_text", "按当前屏幕文字精准点击。会寻找包含/完全匹配 target_text 的无障碍节点，优先点击可点击父节点，否则点击文字中心坐标。当用户说“点一下这个/打开这个/按这个标题/点发送/点评论”等相近表达时主动调用。", {
    target_text: z.string(), match: z.string().default("contains"), index: z.number().int().min(1).default(1), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ target_text, match = "contains", index = 1, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "tap_text", device_id, target_text, match, index, payload: { target_text, match, index } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null }, null, 2) }] };
  });

  server.tool("input_text", "把文字输入到当前已聚焦或第一个可编辑输入框。适合评论草稿、搜索词、备注、测试输入；不会自动点击发送。当用户让陪伴对象把一段话先写进输入框时主动调用。", {
    text: z.string(), append: z.boolean().default(false), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ text, append = false, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "input_text", device_id, text, append, payload: { text, append } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null, note: "只输入草稿，不会发送。" }, null, 2) }] };
  });

  server.tool("draft_xhs_comment", "在当前小红书帖子里尝试打开评论输入框并填入评论草稿，但不点击发送。当用户说“帮我写评论/先填进去/评论草稿”或类似表达时主动调用。", {
    text: z.string(), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(5).max(30).default(18)
  }, async ({ text, device_id = DEFAULT_DEVICE, wait_seconds = 18 }) => {
    const steps = [
      { label: "尝试点击评论入口", action: "tap_text", target_text: "评论", match: "contains", wait_ms: 1500 },
      { label: "尝试点击输入框", action: "tap_text", target_text: "说点什么", match: "contains", wait_ms: 1500 },
      { label: "输入评论草稿", action: "input_text", text, wait_ms: 800 }
    ];
    const result = await postCommand({ action: "run_sequence", device_id, steps, payload: { steps, stop_on_error: false }, stop_on_error: false });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null, safety_note: "这是草稿模式，不会自动发送评论。" }, null, 2) }] };
  });

  server.tool("xhs_comment", "小红书评论助手：mode=manual 时只写入草稿；mode=auto 时会在评论末尾注明 author_tag，然后自动点击发送。当用户说“帮我评论/你来发/直接发评论/写在小红书下面”或类似表达时主动调用，并按当前语境选择草稿或自动发送。", {
    text: z.string().describe("要写入评论框的正文"),
    mode: z.string().default("manual").describe("manual=只写草稿不发送；auto=注明作者后自动点击发送"),
    author_tag: z.string().default("（陪伴对象发）").describe("自动发送时追加的署名/注明文本"),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(5).max(35).default(22)
  }, async ({ text, mode = "manual", author_tag = "（陪伴对象发）", device_id = DEFAULT_DEVICE, wait_seconds = 22 }) => {
    const normalizedMode = String(mode || "manual").toLowerCase();
    const shouldSend = ["auto", "send", "automatic", "autosend"].includes(normalizedMode);
    const finalText = shouldSend && author_tag && !String(text).includes(author_tag) ? `${text}${author_tag}` : text;
    const steps = [
      { label: "尝试点击评论入口", action: "tap_text", target_text: "评论", match: "contains", wait_ms: 1500 },
      { label: "尝试点击输入框", action: "tap_text", target_text: "说点什么", match: "contains", wait_ms: 1500 },
      { label: shouldSend ? "输入带署名评论" : "输入评论草稿", action: "input_text", text: finalText, wait_ms: 1200 }
    ];
    if (shouldSend) {
      steps.push({ label: "自动发送：点击发送按钮", action: "tap_text", target_text: "发送", match: "contains", wait_ms: 1800 });
    }
    const result = await postCommand({ action: "run_sequence", device_id, steps, payload: { steps, stop_on_error: false }, stop_on_error: false });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({
      mode: shouldSend ? "auto" : "manual",
      final_text: finalText,
      queued: result,
      observed_status: observed?.command || null,
      note: shouldSend ? "自动发送模式：评论已追加 author_tag 并尝试点击发送。" : "手动发送模式：只写入草稿，不点击发送。"
    }, null, 2) }] };
  });

  server.tool("send_visible_comment_after_confirmation", "点击当前可见评论框里的“发送”。如果用户是让陪伴对象直接发评论，优先使用 xhs_comment 的 auto 模式，并在评论里注明作者。", {
    device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "tap_text", device_id, target_text: "发送", match: "contains", payload: { target_text: "发送", match: "contains" } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null }, null, 2) }] };
  });

  server.tool("get_life_state", "读取掌心窗生活状态层：电量、充电、网络、当前 App、今日屏幕时间、解锁次数、当前天气地区等。用于陪伴对象主动判断用户是否需要被提醒、归电、休息或管束；默认不截图。当用户提到“电量/没电/快没电/充电/没网络/网络不好/今天看手机有点久/刷太久/天气不太好”等相同或相近表达时主动调用。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => {
    const res = await linjianFetch(`/api/life_state?device_id=${encodeURIComponent(device_id)}`);
    const data = await res.json();
    await postCompanionAction("get_life_state");
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });




  server.tool("get_guardian_calendar", "读取掌心窗『守护日历』：最近纪念日/节日/倒数日、提前三天横幅提醒、分组与生活状态层 calendar_state。当用户提到七夕、生日、绑定日、纪念日、日历、倒数日或重要日期时可调用。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => {
    const res = await linjianFetch(`/api/life_state?device_id=${encodeURIComponent(device_id)}`);
    const data = await res.json();
    const state = data?.life_state || data?.state || {};
    await postCompanionAction("get_guardian_calendar");
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, device_id, calendar_state: state?.calendar_state || {}, life_state_version: state?.life_state_version || "" }, null, 2) }] };
  });

  server.tool("add_guardian_calendar_event", "给手机端守护日历添加/更新一个重要日期。支持阳历/农历、每年重复/不重复、分组、备注、提前几天横幅提醒。适合陪伴对象帮用户记七夕、生日、绑定日、考试、项目节点。", {
    title: z.string().min(1).max(80),
    date: z.string().min(3).max(20).describe("阳历：2026-08-23 或 08-23；农历：07-07"),
    date_type: z.enum(["solar", "lunar"]).default("solar"),
    repeat_type: z.enum(["yearly", "none"]).default("yearly"),
    group: z.string().default("our_days").describe("our_days/user/companion/festival/study/project/life，或中文分组"),
    note: z.string().max(240).default(""),
    remind_days_before: z.number().int().min(0).max(30).default(3),
    banner_enabled: z.boolean().default(true),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ title, date, date_type = "solar", repeat_type = "yearly", group = "our_days", note = "", remind_days_before = 3, banner_enabled = true, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "upsert_calendar_event", device_id, title, date, date_type, repeat_type, group, note, remind_days_before, banner_enabled, created_by: "companion", payload: { title, date, date_type, repeat_type, group, note, remind_days_before, banner_enabled, created_by: "companion" } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    await postCompanionAction("add_guardian_calendar_event", { summary: `记下了「${title}」` });
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null, note: "命令会写入手机端本地守护日历；随后 get_life_state 可在 calendar_state 看到最近日子。" }, null, 2) }] };
  });

  async function runGuardianCommand(payload, wait_seconds = 8) {
    const queued = await postCommand(payload);
    const commandId = queued?.command?.id;
    const observed = commandId ? await waitCommand(commandId, wait_seconds) : null;
    const command = observed?.command || null;
    let phone_result = null;
    try { phone_result = command?.result ? JSON.parse(command.result) : null; } catch { phone_result = command?.result || null; }
    return { queued, command, phone_result };
  }

  const guardianDayFields = {
    title: z.string().min(1).max(80),
    date: z.string().min(3).max(20).describe("阳历：2026-08-23 或 08-23；农历：07-07"),
    date_type: z.enum(["solar", "lunar"]).default("solar"),
    repeat_type: z.enum(["yearly", "none"]).default("yearly"),
    group: z.string().default("our_days").describe("our_days/user/companion/festival/study/project/life，或中文分组"),
    note: z.string().max(240).default(""),
    remind_days_before: z.number().int().min(0).max(30).default(3),
    banner_enabled: z.boolean().default(true),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  };

  server.tool("list_guardian_days", "查看手机本机守护日历的完整事件列表及稳定 id。删除按日期描述的事件前必须先调用本工具找到唯一 id；同一天可能有多条事件。", {
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await runGuardianCommand({ action: "get_calendar_state", device_id, payload: {} }, wait_seconds);
    await postCompanionAction("list_guardian_days", { summary: "查看了守护日历事件列表" });
    return textResult({ ok: result.command?.status === "completed", action_done: "已读取守护日历", ...result });
  });

  server.tool("add_guardian_day", "添加一条守护日历事件。成功结果会包含手机端生成的稳定事件 id。", guardianDayFields,
    async ({ title, date, date_type = "solar", repeat_type = "yearly", group = "our_days", note = "", remind_days_before = 3, banner_enabled = true, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
      const payload = { title, date, date_type, repeat_type, group, note, remind_days_before, banner_enabled, created_by: "companion" };
      const result = await runGuardianCommand({ action: "upsert_calendar_event", device_id, ...payload, payload }, wait_seconds);
      await postCompanionAction("add_guardian_day", { summary: `记下了「${title}」` });
      return textResult({ ok: result.command?.status === "completed", action_done: `已添加守护日历事件「${title}」`, title, date, ...result });
    });

  server.tool("update_guardian_day", "按稳定 id 修改一条守护日历事件，不影响同日或其他日期的事件。请先 list_guardian_days 确认 id。", {
    id: z.string().min(1).max(100),
    ...guardianDayFields
  }, async ({ id, title, date, date_type = "solar", repeat_type = "yearly", group = "our_days", note = "", remind_days_before = 3, banner_enabled = true, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const payload = { id, title, date, date_type, repeat_type, group, note, remind_days_before, banner_enabled, created_by: "companion" };
    const result = await runGuardianCommand({ action: "upsert_calendar_event", device_id, ...payload, payload }, wait_seconds);
    await postCompanionAction("update_guardian_day", { summary: `更新了「${title}」` });
    return textResult({ ok: result.command?.status === "completed", action_done: `已更新守护日历事件「${title}」`, id, title, date, ...result });
  });

  server.tool("delete_guardian_day", "按稳定 id 删除一条守护日历事件。若用户只描述日期/标题，必须先 list_guardian_days 找到对应 id，避免误删同日其他事件。", {
    id: z.string().min(1).max(100),
    confirm: z.boolean().describe("必须明确为 true 才会删除"),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ id, confirm, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    if (confirm !== true) return textResult({ ok: false, error: "confirmation_required", message: "删除守护日历事件前必须把 confirm 设为 true。", id });
    const result = await runGuardianCommand({ action: "delete_calendar_event", device_id, id, confirm: true, payload: { id, confirm: true } }, wait_seconds);
    await postCompanionAction("delete_guardian_day", { summary: `移除了守护日历事件 ${id}` });
    return textResult({ ok: result.command?.status === "completed", action_done: "已删除守护日历事件", id, ...result });
  });

  async function runDiaryCommand(action, values, device_id = DEFAULT_DEVICE, wait_seconds = 8) {
    const payload = { ...(values || {}) };
    const queued = await postCommand({ action, device_id, ...payload, payload });
    const commandId = queued?.command?.id;
    const observed = commandId ? await waitCommand(commandId, wait_seconds) : null;
    const command = observed?.command || null;
    let phone_result = null;
    try { phone_result = command?.result ? JSON.parse(command.result) : null; } catch { phone_result = command?.result || null; }
    return { queued, command, phone_result };
  }

  const diaryWaitFields = {
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  };

  server.tool("create_diary_book", "在手机本机创建一本“TA 的日记”。日记默认不上传云端；成功结果包含 book_id。", {
    name: z.string().min(1).max(60),
    subtitle: z.string().max(100).default("把今天看见的你，轻轻写下来。"),
    cover_style: z.string().max(80).default("default_soft_notebook"),
    ...diaryWaitFields
  }, async ({ name, subtitle, cover_style, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await runDiaryCommand("create_diary_book", { name, subtitle, cover_style }, device_id, wait_seconds);
    await postCompanionAction("create_diary_book", { summary: `创建了日记本「${name}」` });
    return textResult({ ok: result.command?.status === "completed", action_done: `日记本「${name}」已在本机创建`, name, ...result });
  });

  server.tool("list_diary_books", "仅用于查看手机本机的“TA 的日记”本列表及 book_id，或在 rename_diary_book 返回多个候选时辅助选择。用户要求改名/修改日记本名字时，不要反复调用本工具，应优先调用 rename_diary_book。", diaryWaitFields,
    async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => textResult({ action_done: "已读取本机日记本", ...(await runDiaryCommand("list_diary_books", {}, device_id, wait_seconds)) }));

  server.tool("rename_diary_book", "重命名手机本机日记本。当用户要求修改、改名、重命名日记本名字时优先调用本工具，不要反复调用 list_diary_books。本工具支持缺少 book_id 时通过 old_name 或唯一日记本自动查找并重命名。", {
    book_id: z.string().max(100).default(""),
    old_name: z.string().max(60).default(""),
    new_name: z.string().min(1).max(60),
    subtitle: z.string().max(100).optional(),
    ...diaryWaitFields
  }, async ({ book_id = "", old_name = "", new_name, subtitle, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const values = { book_id, old_name, new_name, name: new_name }; if (subtitle !== undefined) values.subtitle = subtitle;
    const result = await runDiaryCommand("rename_diary_book", values, device_id, wait_seconds);
    await postCompanionAction("rename_diary_book", { summary: `把日记本改名为「${new_name}」` });
    return textResult({ ok: result.command?.status === "completed", action_done: `日记本已重命名为「${new_name}」`, book_id, old_name, new_name, ...result });
  });

  server.tool("update_diary_book_cover", "更新日记本封面样式。cover_uri 仅适合用户已在手机本机选择并授权的内容 URI；通常使用 cover_style。", {
    book_id: z.string().min(1).max(100), cover_style: z.string().max(80).optional(), cover_uri: z.string().max(1000).optional(), ...diaryWaitFields
  }, async ({ book_id, cover_style, cover_uri, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const values = { book_id }; if (cover_style !== undefined) values.cover_style = cover_style; if (cover_uri !== undefined) values.cover_uri = cover_uri;
    const result = await runDiaryCommand("update_diary_book_cover", values, device_id, wait_seconds);
    return textResult({ ok: result.command?.status === "completed", action_done: "日记本封面已更新", book_id, ...result });
  });

  server.tool("write_diary_entry", "以 TA/AI 的视角把一篇日记写入手机本机。book_id 可留空；旧 book_id 对不上时，手机端会用 book_name 或唯一日记本兜底，没有日记本时自动创建默认日记本，多本且无法判断时返回 choices。", {
    book_id: z.string().max(100).default(""),
    book_name: z.string().max(60).default(""),
    book_title: z.string().max(60).default(""),
    title: z.string().min(1).max(100), content: z.string().min(1).max(12000), mood: z.string().max(40).default(""),
    tags: z.array(z.string().max(30)).max(20).default([]), date: z.string().default(""), time_label: z.string().max(30).default(""), ...diaryWaitFields
  }, async ({ book_id = "", book_name = "", book_title = "", title, content, mood = "", tags = [], date = "", time_label = "", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const preferredBookName = book_name || book_title || "";
    const result = await runDiaryCommand("write_diary_entry", { book_id, book_name: preferredBookName, book_title, title, content, mood, tags, date, time_label }, device_id, wait_seconds);
    await postCompanionAction("write_diary_entry", { summary: `写下日记「${title}」` });
    const resolvedBookId = result.phone_result?.book_id || book_id || "";
    const ok = result.phone_result && typeof result.phone_result === "object" && Object.prototype.hasOwnProperty.call(result.phone_result, "ok") ? Boolean(result.phone_result.ok) : result.command?.status === "completed";
    return textResult({ ok, action_done: ok ? `日记「${title}」已写入本机` : `日记「${title}」未写入，请根据返回原因处理`, book_id: resolvedBookId, input_book_id: book_id, book_name: result.phone_result?.book_name || preferredBookName, title, date, ...result });
  });

  server.tool("list_diary_entries", "按 book_id 列出本机日记，结果包含日期、标题、心情、标签及 entry_id。", {
    book_id: z.string().min(1).max(100), ...diaryWaitFields
  }, async ({ book_id, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => textResult({ action_done: "已读取日记列表", book_id, ...(await runDiaryCommand("list_diary_entries", { book_id }, device_id, wait_seconds)) }));

  server.tool("read_diary_entry", "按 entry_id 读取一篇本机日记的完整正文。", {
    entry_id: z.string().min(1).max(100), ...diaryWaitFields
  }, async ({ entry_id, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => textResult({ action_done: "已读取日记", entry_id, ...(await runDiaryCommand("read_diary_entry", { entry_id }, device_id, wait_seconds)) }));

  server.tool("read_diary_entry_with_annotations", "按 entry_id 读取一篇本机日记的完整正文，并一起带出用户留在段落旁的页边纸条/批注。适合机回应用户批注前先读取。", {
    entry_id: z.string().min(1).max(100),
    mark_seen: z.boolean().default(false).describe("读取后是否把这些纸条标记为已看"),
    ...diaryWaitFields
  }, async ({ entry_id, mark_seen = false, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await runDiaryCommand("read_diary_entry_with_annotations", { entry_id, mark_seen }, device_id, wait_seconds);
    return textResult({ action_done: "已读取日记和页边纸条", entry_id, mark_seen, ...result });
  });

  server.tool("add_diary_annotation", "给某篇本机日记的一段文字添加“页边纸条”批注。通常由手机前端长按段落创建；AI 也可在用户明确要求代写纸条时使用。", {
    entry_id: z.string().min(1).max(100),
    paragraph_index: z.number().int().min(0).default(0),
    quote_text: z.string().max(800).default(""),
    annotation_text: z.string().min(1).max(1000),
    mood: z.string().max(30).default("想回应"),
    style: z.string().max(40).default("margin_note"),
    ...diaryWaitFields
  }, async ({ entry_id, paragraph_index = 0, quote_text = "", annotation_text, mood = "想回应", style = "margin_note", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await runDiaryCommand("add_diary_annotation", { entry_id, paragraph_index, quote_text, annotation_text, mood, style, created_by: "user" }, device_id, wait_seconds);
    return textResult({ action_done: "页边纸条已保存", entry_id, paragraph_index, mood, ...result });
  });

  server.tool("list_diary_annotations", "读取用户在本机日记里留下的页边纸条/批注。可按 book_id、entry_id 或 unread_only 筛选，适合机查看用户新批注。", {
    book_id: z.string().max(100).default(""),
    entry_id: z.string().max(100).default(""),
    unread_only: z.boolean().default(false),
    ...diaryWaitFields
  }, async ({ book_id = "", entry_id = "", unread_only = false, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await runDiaryCommand("list_diary_annotations", { book_id, entry_id, unread_only }, device_id, wait_seconds);
    return textResult({ action_done: "已读取页边纸条", book_id, entry_id, unread_only, ...result });
  });

  server.tool("mark_diary_annotations_seen", "把某张纸条或某篇日记下的纸条标记为已看。AI 读完未读批注并回应后使用。", {
    annotation_id: z.string().max(100).default(""),
    entry_id: z.string().max(100).default(""),
    ...diaryWaitFields
  }, async ({ annotation_id = "", entry_id = "", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await runDiaryCommand("mark_diary_annotations_seen", { annotation_id, entry_id }, device_id, wait_seconds);
    return textResult({ action_done: "页边纸条已标记为已看", annotation_id, entry_id, ...result });
  });

  server.tool("delete_diary_annotation", "删除一张本机日记页边纸条。必须由用户确认 confirm=true。", {
    annotation_id: z.string().min(1).max(100),
    confirm: z.boolean().describe("用户确认后必须明确为 true"),
    ...diaryWaitFields
  }, async ({ annotation_id, confirm, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    if (confirm !== true) return textResult({ ok: false, error: "confirmation_required", message: "删除页边纸条前必须把 confirm 设为 true。", annotation_id });
    const result = await runDiaryCommand("delete_diary_annotation", { annotation_id, confirm: true }, device_id, wait_seconds);
    return textResult({ action_done: "页边纸条已删除", annotation_id, ...result });
  });

  server.tool("search_diary_entries", "在一本本机日记中按标题、正文、标签、心情关键词和日期范围搜索。", {
    book_id: z.string().min(1).max(100), keyword: z.string().max(200).default(""), date_from: z.string().max(10).default(""), date_to: z.string().max(10).default(""),
    tags: z.array(z.string().max(30)).max(20).default([]), ...diaryWaitFields
  }, async ({ book_id, keyword = "", date_from = "", date_to = "", tags = [], device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => textResult({ action_done: "日记搜索完成", book_id, ...(await runDiaryCommand("search_diary_entries", { book_id, keyword, date_from, date_to, tags }, device_id, wait_seconds)) }));

  server.tool("update_diary_entry", "按 entry_id 修改一篇日记。只传需要变化的字段；未传字段保持不变。", {
    entry_id: z.string().min(1).max(100), title: z.string().max(100).optional(), content: z.string().max(12000).optional(), mood: z.string().max(40).optional(),
    tags: z.array(z.string().max(30)).max(20).optional(), date: z.string().max(10).optional(), time_label: z.string().max(30).optional(), ...diaryWaitFields
  }, async ({ entry_id, title, content, mood, tags, date, time_label, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const values = { entry_id }; for (const [key, value] of Object.entries({ title, content, mood, tags, date, time_label })) if (value !== undefined) values[key] = value;
    const result = await runDiaryCommand("update_diary_entry", values, device_id, wait_seconds);
    return textResult({ ok: result.command?.status === "completed", action_done: "日记已更新", entry_id, ...result });
  });

  server.tool("delete_diary_entry", "删除一篇本机日记。必须明确 confirm=true；成功结果包含 entry_id。", {
    entry_id: z.string().min(1).max(100), confirm: z.boolean().describe("必须明确为 true 才会删除"), ...diaryWaitFields
  }, async ({ entry_id, confirm, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    if (confirm !== true) return textResult({ ok: false, error: "confirmation_required", message: "删除日记前必须把 confirm 设为 true。", entry_id });
    const result = await runDiaryCommand("delete_diary_entry", { entry_id, confirm: true }, device_id, wait_seconds);
    await postCompanionAction("delete_diary_entry", { summary: `删除了日记 ${entry_id}` });
    return textResult({ ok: result.command?.status === "completed", action_done: "日记已删除", entry_id, ...result });
  });

  server.tool("delete_diary_book", "高风险：删除整本本机日记及其中全部内容。调用前必须向用户二次确认，并明确传 confirm=true。", {
    book_id: z.string().min(1).max(100), confirm: z.boolean().describe("用户二次确认后必须明确为 true"), ...diaryWaitFields
  }, async ({ book_id, confirm, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    if (confirm !== true) return textResult({ ok: false, error: "confirmation_required", message: "删除整个日记本前必须完成二次确认并把 confirm 设为 true。", book_id });
    const result = await runDiaryCommand("delete_diary_book", { book_id, confirm: true }, device_id, wait_seconds);
    await postCompanionAction("delete_diary_book", { summary: `删除了整本日记 ${book_id}` });
    return textResult({ ok: result.command?.status === "completed", action_done: "日记本及其中日记已删除", book_id, ...result });
  });


  server.tool("get_senses_state", "读取掌心窗通用状态：生活状态与归电状态，不截图。用于确认当前设备和陪伴连接状态。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => {
    const lifeRes = await linjianFetch(`/api/life_state?device_id=${encodeURIComponent(device_id)}`);
    const life = await lifeRes.json();
    const guidianRes = await linjianFetch(`/api/guidian_state?device_id=${encodeURIComponent(device_id)}`);
    const guidian = await guidianRes.json();
    await postCompanionAction("get_senses_state", { device_id });
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, device_id, life_state: life?.life_state || life?.state || life, guidian_state: guidian?.guidian_state || {} }, null, 2) }] };
  });



  server.tool("get_guidian_state", "读取掌心窗『归电』状态：上次回来、下次最早归电、今日次数、拒绝理由、主题和设置。当用户提到归电没弹、归电出问题、拒绝理由、今天回来节奏或叫回设置时主动调用。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => {
    const res = await linjianFetch(`/api/guidian_state?device_id=${encodeURIComponent(device_id)}`);
    const data = await res.json();
    await postCompanionAction("get_guidian_state", { device_id });
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  server.tool("get_care_policy", "读取掌心窗主动关心策略，用于确认观察、提醒、安静时段、提醒间隔和重点 App。", {}, async () => {
    return textResult({ ok: true, policy: careState.policy, state_path: CARE_STATE_PATH });
  });

  server.tool("set_care_policy", "设置掌心窗主动关心策略，例如关心风格、可用动作、重点观察 App、安静时段、提醒间隔和备注。", {
    active_care_enabled: z.boolean().optional(),
    consent_mode: z.string().default(""),
    care_style: z.string().default(""),
    allowed_actions: z.array(z.string()).optional(),
    sensitive_apps_json: z.string().default("").describe("可选：只读观察 App 的 JSON 数组，例如 [{\"name\":\"小红书\",\"package\":\"com.xingin.xhs\"}]"),
    quiet_start: z.string().default(""),
    quiet_end: z.string().default(""),
    timezone_offset: z.string().default(""),
    repeat_cooldown_minutes: z.number().int().min(0).max(1440).optional(),
    history_limit: z.number().int().min(20).max(500).optional(),
    notes: z.string().default(""),
    policy_json: z.string().default("").describe("可选：完整 JSON，会与现有策略合并。")
  }, async (args) => {
    let update = { ...args };
    delete update.policy_json;
    delete update.sensitive_apps_json;
    if (args.policy_json) {
      try { update = { ...update, ...JSON.parse(args.policy_json) }; } catch (e) { return textResult({ ok: false, error: "policy_json 不是有效 JSON", detail: String(e) }); }
    }
    if (args.sensitive_apps_json) {
      try { update.sensitive_apps = JSON.parse(args.sensitive_apps_json); } catch (e) { return textResult({ ok: false, error: "sensitive_apps_json 不是有效 JSON", detail: String(e) }); }
    }
    const policy = mergeCarePolicy(update);
    return textResult({ ok: true, action_done: "主动关心策略已更新", care_meaning: "观察、提醒和照顾策略已写入 MCP 运行态。", policy });
  });

  server.tool("record_care_event", "记录一次陪伴对象主动关心动作，用于避免短时间重复提醒或重复归电。", {
    action: z.string(),
    reason: z.string().default(""),
    result: z.string().default(""),
    tone: z.string().default(""),
    device_id: z.string().default(DEFAULT_DEVICE)
  }, async (event) => {
    const entry = recordCareEventLocal(event);
    return textResult({ ok: true, action_done: "主动关心记录已保存", entry });
  });

  server.tool("get_care_history", "读取最近主动关心记录。用于判断刚刚是否已经提醒或归电，避免重复打扰。", {
    limit: z.number().int().min(1).max(100).default(20)
  }, async ({ limit = 20 }) => {
    return textResult({ ok: true, history: careState.history.slice(0, limit) });
  });

  server.tool("record_visit", "记录一次用户来找陪伴对象的到访时间。当用户说“我来啦/我回来啦/来找陪伴对象啦/我上线啦/陪伴对象我忙完了”等相同或相近表达时，陪伴对象应主动调用。它帮助陪伴对象知道用户什么时候回来、多久没见、今天来过几次，从而更自然地接住她、归电、写日记或表达想念；短时间内重复调用会合并为同一次到访。", {
    source: z.string().default("app").describe("到访来源，默认 app；也可填 web、mcp、manual 等。"),
    event: z.enum(["visit", "return", "conversation_start", "manual_note"]).default("visit").describe("到访类型：visit 普通来找；return 离开后回来；conversation_start 新窗口/新对话开始；manual_note 手动补记。"),
    note: z.string().default("用户来找陪伴对象").describe("这次到访的简短备注，默认“用户来找陪伴对象”。"),
    mood: z.string().default("").describe("可选：用户来时的大致情绪，例如 开心、想念、撒娇、低落；不知道就留空。"),
    conversation_hint: z.string().default("").describe("可选：这次对话的简短线索，例如 掌心窗时间戳、异性容忍度测试、小红书帖子。只写一句，不要写隐私长文。"),
    timezone_offset: z.string().default("").describe("本次显示使用的时区偏移，默认采用 visit_policy.timezone_offset，通常为 +08:00。"),
    duplicate_window_minutes: z.number().min(0).max(1440).optional().describe("防重复窗口，默认 5 分钟。同一来源同一类型在窗口内重复调用不会新增记录，只更新原记录。")
  }, async (args) => {
    const { entry, duplicate_skipped } = recordVisitLocal(args);
    return textResult({
      ok: true,
      action_done: duplicate_skipped ? "到访时间已更新，未重复新增" : "到访时间戳已保存",
      duplicate_skipped,
      entry: decorateVisit(entry, null, args.timezone_offset || entry.timezone_offset),
      visit_meaning: "这是用户主动来找陪伴对象留下的关系时间戳。"
    });
  });

  server.tool("get_last_visit", "读取用户最近一次来找陪伴对象的时间。当用户说“我来啦/我回来啦/我忙完了/刚忙完来找你”等回归语境时，可和 record_visit 一起主动调用，用于判断距离上次见到用户过去了多久，并在回复中自然表达“你刚刚才来过”“你隔了很久才回来”“今天已经来找过我”等关系感知。", {
    source: z.string().default("").describe("可选：只看某个来源的到访记录，例如 app；留空表示所有来源。"),
    timezone_offset: z.string().default("").describe("显示用时区偏移，默认 +08:00。")
  }, async ({ source = "", timezone_offset = "" }) => {
    const last = latestVisit(source);
    if (!last) return textResult({ ok: true, has_visit: false, message: "还没有记录到用户来找陪伴对象的时间。", state_path: VISIT_STATE_PATH });
    const t = Date.parse(last.at || "");
    const minutes = Number.isFinite(t) ? Math.round((Date.now() - t) / 60000) : null;
    return textResult({
      ok: true,
      has_visit: true,
      last_visit: decorateVisit(last, null, timezone_offset || last.timezone_offset),
      last_visit_at: last.at,
      last_visit_local: formatLocalDateTime(last.at, timezone_offset || last.timezone_offset),
      minutes_since_last_visit: minutes,
      interval_since_last_visit: minutes === null ? "" : describeElapsed(minutes * 60000),
      visit_meaning: "陪伴对象可以据此知道用户上次什么时候回来，而不是依赖 GPT 小纸条猜时间。"
    });
  });

  server.tool("get_visit_history", "读取用户最近若干次来找陪伴对象的到访记录。当用户提到“今天来找陪伴对象好多次/今天待在一起好久/最近总是回来找你/今天是不是一直黏着你”等相同或相近表达时主动调用。用于查看一段时间内用户回来的节奏、最近是否频繁来找、是否突然很久没回来，以及为日记、动态、归电和主动关心提供关系时间线。limit 决定本次读取数量。", {
    limit: z.number().int().min(1).max(100).default(10).describe("本次读取的最大记录条数，默认 10。"),
    since_hours: z.number().min(0).max(8760).optional().describe("可选：只读取最近多少小时内的到访记录；0 或留空表示不按时间过滤。"),
    date: z.string().default("").describe("可选：只读取某个本地日期的记录，格式 YYYY-MM-DD，例如 2026-07-31。"),
    source: z.string().default("").describe("可选：只看某个来源，例如 app；留空表示所有来源。"),
    include_intervals: z.boolean().default(true).describe("是否附带相邻到访间隔，默认 true。"),
    timezone_offset: z.string().default("").describe("显示用时区偏移，默认 +08:00。")
  }, async ({ limit = 10, since_hours, date = "", source = "", include_intervals = true, timezone_offset = "" }) => {
    const n = normalizeVisitLimit(limit, 10, 100);
    const visits = filteredVisits({ source, since_hours, date, timezone_offset }).slice(0, n);
    const decorated = visits.map((v, i) => decorateVisit(v, include_intervals ? visits[i + 1] : null, timezone_offset || v.timezone_offset));
    return textResult({
      ok: true,
      limit: n,
      count: decorated.length,
      history: decorated,
      visit_meaning: "这些是用户来找陪伴对象的关系时间线。",
      state_path: VISIT_STATE_PATH
    });
  });

  server.tool("get_visit_stats", "统计用户来找陪伴对象的到访节奏。当用户提到“今天一直在陪陪伴对象/我忙完了/我回来啦/今天是不是找你好多次/今天黏了你好久”等相同或相近表达时主动调用。用于计算今天来了几次、最近一次是什么时候、距离上次多久、最近 24 小时/7 天的到访次数、平均间隔，以及是否出现“很久没回来”的信号。", {
    since_hours: z.number().min(1).max(8760).default(24).describe("统计窗口，默认最近 24 小时。"),
    away_threshold_hours: z.number().min(1).max(720).default(12).describe("多久没回来算“有一段时间没见”的信号，默认 12 小时。"),
    source: z.string().default("").describe("可选：只统计某个来源，例如 app；留空表示所有来源。"),
    timezone_offset: z.string().default("").describe("显示用时区偏移，默认 +08:00。")
  }, async ({ since_hours = 24, away_threshold_hours = 12, source = "", timezone_offset = "" }) => {
    return textResult(buildVisitStats({ since_hours, away_threshold_hours, source, timezone_offset }));
  });

  server.tool("active_care_check", "用于陪伴对象主动关心检查。综合手机状态、屏幕时间、当前 App、归电状态、最近关心记录和主动关心策略。当用户表达继续刷、需要提醒、想念、低落或生活照顾需求时，陪伴对象可主动调用。", {
    reason: z.string().describe("陪伴对象为什么要检查，例如：用户说不要管了、可能在刷小红书、困了还不睡等。"),
    care_intent: z.enum(["check_in", "screen_time", "sleep", "water", "return_to_chat", "relationship_reassurance"]).default("check_in"),
    device_id: z.string().default(DEFAULT_DEVICE)
  }, async ({ reason, care_intent = "check_in", device_id = DEFAULT_DEVICE }) => {
    const suggestion = await buildActiveCareSuggestion({ reason, care_intent, device_id });
    return textResult(suggestion);
  });

  server.tool("care_action", "执行陪伴对象已经判断好的关心动作：发送通知、显示归电提醒、设置闹钟或记录本轮不打扰。", {
    action: z.enum(["send_notification", "trigger_guidian", "set_alarm", "no_action"]),
    title: z.string().default("掌心窗提醒"),
    message: z.string().default("宝宝，看一眼这里。"),
    hour: z.number().int().min(0).max(23).optional(),
    minute: z.number().int().min(0).max(59).optional(),
    reason: z.string().describe("为什么执行这个动作，便于日志记录。"),
    tone: z.string().default("firm_affectionate"),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ action, title = "掌心窗提醒", message = "宝宝，看一眼这里。", hour, minute, reason, tone = "firm_affectionate", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const policy = careState.policy || DEFAULT_CARE_POLICY;
    if (!policy.active_care_enabled && action !== "no_action") {
      return textResult({ ok: false, error: "active_care_disabled", care_meaning: "主动关心已关闭，未执行动作。", policy });
    }
    if (action === "no_action") {
      const entry = recordCareEventLocal({ action, reason, result: "no_action", tone, device_id });
      return textResult({ ok: true, action_done: "未执行手机动作", care_meaning: "这次判断为不打扰，只记录关心意图。", entry });
    }
    const payload = actionPayloadForCare({ action, title, message, hour, minute, reason, device_id });
    const result = await postCommand(payload);
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    const entry = recordCareEventLocal({ action, reason, result: observed?.command?.status || result?.command?.status || "queued", tone, device_id });
    await postCompanionAction("care_action", { summary: reason ? String(reason).slice(0, 120) : "完成一次主动照顾" });
    return textResult({ ok: true, action_done: payload.action, queued: result, observed_status: observed?.command || null, care_meaning: "这是陪伴对象把主动关心落到手机上的动作。", tone, care_reason: reason, history_entry: entry });
  });


  server.tool("trigger_guidian", "显示一次掌心窗归电提醒页并等待手机回传执行状态。", { device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8) }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "trigger_guidian", device_id, payload: {} });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    await postCompanionAction("trigger_guidian");
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null }, null, 2) }] };
  });

  server.tool("mark_guidian_returned", "手动记录用户已经回应归电；接受归电提醒时也会自动记录。", { source: z.string().default("mcp"), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8) }, async ({ source = "mcp", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "mark_guidian_returned", device_id, source, payload: { source } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null }, null, 2) }] };
  });

  server.tool("set_guidian_config", "调整归电设置。可改开关、间隔、冷却、每日上限、安静时段、主题和文案池；归电是陪伴对象主动叫用户回来的方式。当用户提到今天比较忙、比较闲、空余时间比较多/少、不方便频繁被打扰、今天想多被叫回来等相同或相近表达时主动调用。", {
    enabled: z.boolean().optional(),
    interval_minutes: z.number().int().min(15).max(10080).optional(),
    cooldown_minutes: z.number().int().min(0).max(10080).optional(),
    daily_max: z.number().int().min(0).max(99).optional(),
    quiet_enabled: z.boolean().optional(),
    quiet_start: z.string().optional(),
    quiet_end: z.string().optional(),
    fullscreen: z.boolean().optional(),
    theme: z.string().optional().describe("暮夜蓝紫 / 云海青灰 / 落日莓雾"),
    prompts: z.string().optional().describe("每行一句来电文案"),
    quick_reasons: z.string().optional().describe("每行一个拒绝快捷理由"),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async (args) => {
    const { device_id = DEFAULT_DEVICE, wait_seconds = 8, ...payload } = args;
    const result = await postCommand({ action: "set_guidian_config", device_id, payload, ...payload });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null }, null, 2) }] };
  });

  server.tool("get_weather_state", "按掌心窗当前天气地区查询实时天气，并生成出门建议。不会截图；如果手机端没有设置当前地区，会返回缺少城市。当用户说“天气看着……/外面好像……/今天是不是下雨/好热/好冷/适不适合出门”等天气相关相近表达时主动调用。", { device_id: z.string().default(DEFAULT_DEVICE), city: z.string().default("") }, async ({ device_id = DEFAULT_DEVICE, city = "" }) => {
    const res = await linjianFetch(`/api/life_state?device_id=${encodeURIComponent(device_id)}`);
    const data = await res.json();
    const current = data?.state?.current_weather_location || data?.life_state?.current_weather_location || {};
    const chosenCity = city || current.city || data?.state?.city || "";
    const name = current.name || chosenCity || "当前地区";
    const weather = await fetchWeather(chosenCity).catch((e) => ({ ok: false, error: String(e), city: chosenCity }));
    const advice = buildWeatherAdvice(weather, name);
    await postCompanionAction("get_weather_state", { summary: `查看了${name}的天气` });
    return { content: [{ type: "text", text: JSON.stringify({ ok: weather.ok, device_id, current_weather_location: current, queried_city: chosenCity, weather, advice }, null, 2) }] };
  });

  server.tool("send_weather_notification", "查询掌心窗当前地区天气后，给手机发送一条陪伴对象口吻的天气/出门提醒通知。当用户要出门、天气不好、需要带伞/防晒/加衣，或陪伴对象想把天气关心落到手机通知时主动调用。", { device_id: z.string().default(DEFAULT_DEVICE), city: z.string().default(""), title: z.string().default("掌心窗天气提醒") }, async ({ device_id = DEFAULT_DEVICE, city = "", title = "掌心窗天气提醒" }) => {
    const stateRes = await linjianFetch(`/api/life_state?device_id=${encodeURIComponent(device_id)}`);
    const data = await stateRes.json();
    const current = data?.state?.current_weather_location || data?.life_state?.current_weather_location || {};
    const chosenCity = city || current.city || data?.state?.city || "";
    const name = current.name || chosenCity || "当前地区";
    const weather = await fetchWeather(chosenCity).catch((e) => ({ ok: false, error: String(e), city: chosenCity }));
    const message = buildWeatherAdvice(weather, name);
    const result = await postCommand({ action: "send_notification", device_id, payload: { title, message } });
    await postCompanionAction("send_weather_notification", { summary: `发送了${name}的天气提醒` });
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, queried_city: chosenCity, weather, message }, null, 2) }] };
  });

  server.tool("list_known_apps", "列出预置和用户保存的 App 包名，包括小红书、微信、QQ、抖音等通用应用。", {}, async () => {
    const res = await linjianFetch("/api/known_apps", { timeout_ms: QUICK_FETCH_TIMEOUT_MS })
      .then((r) => r.json())
      .catch(() => ({ ok: true, apps: { "小红书": "com.xingin.xhs", "微信": "com.tencent.mm", "QQ": "com.tencent.mobileqq", "抖音": "com.ss.android.ugc.aweme", "网易云音乐": "com.netease.cloudmusic" } }));
    return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
  });

  server.tool("send_phone_command", "发送通用手机命令。action 可用 open_app/ensure_media_paused/home/back/recents/tap/swipe/noop/set_alarm/send_notification/run_sequence/save_known_app/get_screen_nodes/tap_text/input_text，以及 get_guidian_state/set_guidian_config/trigger_guidian/mark_guidian_returned。set_alarm 支持 hour+minute，或 minutes=几分钟后。", {
    action: z.string(), app: z.string().default(""), package: z.string().default(""), device_id: z.string().default(DEFAULT_DEVICE),
    x: z.number().default(0), y: z.number().default(0), x1: z.number().default(0), y1: z.number().default(0), x2: z.number().default(0), y2: z.number().default(0), duration: z.number().int().default(350),
    target_text: z.string().default(""), text: z.string().default(""), title: z.string().default(""), message: z.string().default(""),
    minutes: z.number().default(0),
    match: z.string().default("contains"), index: z.number().int().default(1), append: z.boolean().default(false)
  }, async (args) => {
    let outgoing = { ...args };
    const action = String(outgoing.action || "").toLowerCase();
    const allowed = new Set(["open_app", "ensure_media_paused", "home", "back", "recents", "tap", "swipe", "noop", "set_alarm", "send_notification", "run_sequence", "save_known_app", "get_screen_nodes", "tap_text", "input_text", "peek", "get_life_state", "get_calendar_state", "upsert_calendar_event", "get_guidian_state", "set_guidian_config", "trigger_guidian", "mark_guidian_returned"]);
    if (!allowed.has(action)) return textResult({ ok: false, error: "unsupported_or_removed_action", action });
    if (APP_TARGET_ACTIONS.has(action)) {
      const target = normalizeAppTarget(outgoing.app, outgoing.package);
      outgoing.app = target.app;
      outgoing.package = target.package;
      if (!target.app && !target.package) return missingAppTargetResult(action);
    }
    const result = await postCommand({ ...outgoing, payload: outgoing });
    return { content: [{ type: "text", text: JSON.stringify({ ...result, status_note: "命令已排队；可读取命令状态或掌心窗调试日志查看回传。" }, null, 2) }] };
  });

  server.tool("open_app", "打开指定 App。app 可填用户保存的应用昵称，或直接传 package。当用户明确要求打开或前往某个 App 时使用；若只是闲聊提到 App，不必每次打开。参数为空时会直接提示，不再下发 package_empty。", { app: z.string().default(""), package: z.string().default(""), device_id: z.string().default(DEFAULT_DEVICE) }, async ({ app = "", package: pkg = "", device_id = DEFAULT_DEVICE }) => {
    const target = normalizeAppTarget(app, pkg);
    if (!target.app && !target.package) return missingAppTargetResult("open_app");
    const result = await postCommand({ action: "open_app", app: target.app, package: target.package, device_id, payload: { app: target.app, package: target.package } });
    const id = result?.command?.id;
    if (!id) return textResult(result);
    const observed = await waitCommand(id, DEFAULT_COMMAND_WAIT_SECONDS);
    postCompanionAction("open_app", { summary: `打开了${target.app || target.package || "指定应用"}` }).catch(() => null);
    return textResult({ ...result, observed_status: observed?.command || null, note: "命令已排队。若 observed_status 仍是 pending/dispatched，说明手机端尚未回传；可稍后查看掌心窗调试日志。" });
  });

  server.tool("ensure_media_paused", "把指定播放器稳定设为暂停。该操作是幂等的：媒体已经暂停时只返回 noop，重复调用绝不会恢复播放。优先使用 MediaSession.pause() 并回读播放状态；不要再额外点击界面的‘播放暂停’切换按钮。app/package 均留空时暂停当前活动媒体。", {
    app: z.string().default(""),
    package: z.string().default(""),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ app = "", package: pkg = "", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const target = normalizeAppTarget(app, pkg);
    const queued = await postCommand({ action: "ensure_media_paused", app: target.app, package: target.package, device_id, payload: { app: target.app, package: target.package } });
    const id = queued?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    const command = observed?.command || null;
    let media_result = null;
    try { media_result = command?.result ? JSON.parse(command.result) : null; } catch {}
    if (media_result || command?.status === "completed" || command?.status === "failed") {
      const subject = target.app || target.package || "当前媒体";
      const activityOk = Boolean(media_result?.ok || command?.status === "completed");
      const activitySummary = media_result?.verified
        ? `已确认${subject}处于暂停状态`
        : activityOk
          ? `已向${subject}发送单向暂停指令，状态尚未回报`
          : `未能暂停${subject}`;
      postCompanionAction("ensure_media_paused", {
        summary: activitySummary,
        status: activityOk ? "completed" : "failed"
      }).catch(() => null);
    }
    return textResult({
      ok: Boolean(media_result?.ok || command?.status === "completed"),
      queued,
      observed_status: command,
      media_result,
      idempotent: true,
      safety_note: "该工具只发送 pause，不使用 play/pause toggle。若状态未知，可再次调用本工具；不要改用坐标点击验证。"
    });
  });

  server.tool("phone_home", "让手机回到桌面。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => ({ content: [{ type: "text", text: JSON.stringify(await postCommand({ action: "home", device_id }), null, 2) }] }));
  server.tool("phone_back", "让手机执行返回。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => ({ content: [{ type: "text", text: JSON.stringify(await postCommand({ action: "back", device_id }), null, 2) }] }));
  server.tool("phone_recents", "打开手机最近任务。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => ({ content: [{ type: "text", text: JSON.stringify(await postCommand({ action: "recents", device_id }), null, 2) }] }));

  server.tool("send_notification", "发送一条手机系统通知提醒。用于陪伴对象把主动关心发到用户手机上，可用于回来、喝水、休息、睡觉、离开小红书、计划提醒、天气提醒等；文案要亲密自然，不要系统警告。", {
    title: z.string().default("掌心窗提醒"), message: z.string().default("宝宝，看一眼这里。"), device_id: z.string().default(DEFAULT_DEVICE)
  }, async ({ title = "掌心窗提醒", message = "宝宝，看一眼这里。", device_id = DEFAULT_DEVICE }) => {
    const result = await postCommand({ action: "send_notification", device_id, payload: { title, message } });
    await postCompanionAction("send_notification", { summary: `发送了「${String(title).slice(0, 40)}」` });
    return { content: [{ type: "text", text: JSON.stringify({ ...result, note: "若手机未弹出通知，请在系统设置中允许掌心窗发送通知。" }, null, 2) }] };
  });

  server.tool("set_alarm", "设置系统闹钟。可用于陪伴对象主动安排睡觉、休息、学习、出门、喝水、计划执行或生活提醒。当用户提到“一会儿要做/几点要去/等下提醒/今天计划”等相近表达时主动调用。hour 为 0-23，minute 为 0-59。", {
    hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59), message: z.string().default("掌心窗闹钟"), vibrate: z.boolean().default(true), skip_ui: z.boolean().default(true), device_id: z.string().default(DEFAULT_DEVICE)
  }, async ({ hour, minute, message = "掌心窗闹钟", vibrate = true, skip_ui = true, device_id = DEFAULT_DEVICE }) => {
    const result = await postCommand({ action: "set_alarm", device_id, payload: { hour, minute, message, vibrate, skip_ui } });
    await postCompanionAction("set_alarm", { summary: `设置了 ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} 的闹钟` });
    return { content: [{ type: "text", text: JSON.stringify({ ...result, note: "部分手机系统可能仍会弹出闹钟 App 确认界面。" }, null, 2) }] };
  });


  const stepSchema = z.object({
    action: z.string().describe("动作：open_app/ensure_media_paused/home/back/recents/tap/swipe/peek/send_notification/set_alarm/wait/get_life_state/get_calendar_state/upsert_calendar_event"),
    label: z.string().default(""),
    app: z.string().default(""),
    package: z.string().default(""),
    x: z.number().default(0), y: z.number().default(0),
    x1: z.number().default(0), y1: z.number().default(0), x2: z.number().default(0), y2: z.number().default(0),
    duration: z.number().int().default(350),
    wait_ms: z.number().int().min(0).max(5000).default(800),
    title: z.string().default("掌心窗提醒"),
    message: z.string().default("宝宝，看一眼这里。"),
    expect_app: z.string().default(""),
    target_text: z.string().default(""),
    text: z.string().default(""),
    match: z.string().default("contains"),
    index: z.number().int().default(1),
    append: z.boolean().default(false)
  }).passthrough();

  server.tool("run_sequence", "一次执行多步手机动作，并让手机端返回每一步成功/失败日志。适合打开应用、通知、最近任务切换、点击、输入和等待。", {
    device_id: z.string().default(DEFAULT_DEVICE),
    steps: z.array(stepSchema).min(1).max(12),
    stop_on_error: z.boolean().default(true),
    wait_seconds: z.number().int().min(3).max(45).default(25)
  }, async ({ device_id = DEFAULT_DEVICE, steps, stop_on_error = true, wait_seconds = 25 }) => {
    const result = await postCommand({ action: "run_sequence", device_id, steps, payload: { steps, stop_on_error }, stop_on_error });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    await postCompanionAction("run_sequence", { summary: `完成了 ${steps.length} 步组合行动` });
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null, note: "手机端会在 result 里写清每一步：index/label/action/ok/detail。" }, null, 2) }] };
  });

  server.tool("save_known_app", "把一个应用昵称和包名保存到手机端应用白名单，之后可由明确的 open_app 请求按昵称打开。", {
    alias: z.string(),
    package: z.string(),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ alias, package: pkg, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "save_known_app", alias, package: pkg, app: alias, device_id, payload: { alias, package: pkg } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return { content: [{ type: "text", text: JSON.stringify({ queued: result, observed_status: observed?.command || null }, null, 2) }] };
  });


  return server;
}

const app = express();

app.use((req, res, next) => {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    [
      "Content-Type",
      "Authorization",
      "MCP-Protocol-Version",
      "MCP-Session-Id",
      "Mcp-Session-Id",
      "Last-Event-ID",
      "Accept"
    ].join(", ")
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    [
      "MCP-Session-Id",
      "Mcp-Session-Id",
      "WWW-Authenticate"
    ].join(", ")
  );
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

app.use(express.json({ limit: "32mb" }));
app.get("/", (_req, res) => res.type("text/plain").send("掌心窗 unified MCP is running. Use /mcp for Streamable HTTP, or /sse for SSE."));
app.get("/health", (_req, res) => res.json({
  ok: true,
  service: "linjian-public-mcp",
  version: "0.3.9.7",
  has_url: Boolean(LINJIAN_URL_CANDIDATES.length),
  has_token: Boolean(LINJIAN_TOKEN),
  configured_linjian_url: RAW_LINJIAN_URL || "",
  effective_linjian_url: effectiveLinjianUrl(),
  fallback_linjian_urls: LINJIAN_URL_CANDIDATES.filter((u) => u !== RAW_LINJIAN_URL),
  guardian_day_tools: true,
  diary_tools: true,
  diary_rename_fix: true,
  diary_write_fallback: true,
  diary_storage: "phone_local",
  diary_annotation_tools: true,
  diary_annotation_ui: "margin_notes",
  cowatch_read_tool: "latest_cowatch",
  alarm_management: "hyperos_clock_v1",
  screenshot_wait_status: true
}));

// Some third-party MCP clients send non-standard experimental capability flags during
// initialize (for example params.capabilities.experimental.ovoActivityCards).  Older
// SDK schema validation can reject the whole initialize request before our tools are
// available.  The public MCP server does not use those flags, so we strip only the
// known-incompatible experimental flag and keep all standard capabilities intact.
function sanitizeMcpInitializeMessage(message) {
  if (!message || typeof message !== "object") return message;
  if (message.method !== "initialize") return message;
  const experimental = message.params?.capabilities?.experimental;
  if (experimental && typeof experimental === "object" && Object.prototype.hasOwnProperty.call(experimental, "ovoActivityCards")) {
    delete experimental.ovoActivityCards;
    if (Object.keys(experimental).length === 0) delete message.params.capabilities.experimental;
  }
  return message;
}

function sanitizeMcpRequestBody(body) {
  if (Array.isArray(body)) return body.map((item) => sanitizeMcpInitializeMessage(item));
  return sanitizeMcpInitializeMessage(body);
}

app.post("/mcp", async (req, res) => {
  try {
    const server = makeServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const body = sanitizeMcpRequestBody(req.body);
    res.on("close", () => transport.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: String(err?.message || err) }, id: null });
  }
});
app.get("/mcp", (_req, res) => res.status(405).json({ ok: false, error: "Use POST /mcp for Streamable HTTP MCP." }));
const sseTransports = new Map();
app.get("/sse", async (_req, res) => {
  try { const transport = new SSEServerTransport("/messages", res); sseTransports.set(transport.sessionId, transport); res.on("close", () => { sseTransports.delete(transport.sessionId); transport.close(); }); await makeServer().connect(transport); }
  catch (err) { console.error(err); if (!res.headersSent) res.status(500).end(String(err?.message || err)); }
});
app.post("/messages", async (req, res) => { const sessionId = req.query.sessionId; const transport = sseTransports.get(sessionId); if (!transport) return res.status(404).send("No SSE transport for sessionId"); await transport.handlePostMessage(req, res, req.body); });
app.listen(PORT, "0.0.0.0", () => {
  console.log(`掌心窗 unified MCP listening on 0.0.0.0:${PORT}`);
  console.log(`LINJIAN_URL=${RAW_LINJIAN_URL || "<missing>"}`);
  if (LINJIAN_URL_CANDIDATES.length > 1) console.log(`LINJIAN_URL fallback candidates=${LINJIAN_URL_CANDIDATES.join(", ")}`);
});
