const VERSION = "0.3.9.7";
// MCP Apps clients cache UI resources by URI. Change the URI whenever the HTML changes.
const STICKER_WIDGET_URI = "ui://linjian/sticker-card-v0433.html";
const STICKER_WIDGET_ORIGIN = "https://linjian-peek-cloudflare.linzhi524.workers.dev";
const DEFAULT_DEVICE = "android-phone";
const KNOWN_APPS = {
  "小红书": "com.xingin.xhs", xhs: "com.xingin.xhs", xiaohongshu: "com.xingin.xhs",
  "微信": "com.tencent.mm", wechat: "com.tencent.mm",
  "QQ": "com.tencent.mobileqq", qq: "com.tencent.mobileqq",
  "抖音": "com.ss.android.ugc.aweme", douyin: "com.ss.android.ugc.aweme",
  "ChatGPT": "com.openai.chatgpt", chatgpt: "com.openai.chatgpt",
  "网易云音乐": "com.netease.cloudmusic", "网易云": "com.netease.cloudmusic", cloudmusic: "com.netease.cloudmusic",
  Speedcat: "", speedcat: ""
};
const ALLOWED_ACTIONS = new Set([
  "noop", "peek", "play_audio", "play_lingyin", "play_jingming", "open_app", "ensure_media_paused", "home", "back", "recents",
  "tap", "swipe", "set_alarm", "send_notification", "run_sequence", "save_known_app", "get_screen_nodes", "tap_text", "input_text", "get_zhizhi_now", "get_guidian_state", "set_guidian_config",
  "trigger_guidian", "mark_guidian_returned", "get_calendar_state", "upsert_calendar_event", "add_calendar_event", "delete_calendar_event",
  "create_diary_book", "list_diary_books", "rename_diary_book", "update_diary_book_cover", "write_diary_entry", "list_diary_entries", "read_diary_entry", "read_diary_entry_with_annotations", "add_diary_annotation", "list_diary_annotations", "mark_diary_annotations_seen", "delete_diary_annotation", "search_diary_entries", "update_diary_entry", "delete_diary_entry", "delete_diary_book"
]);

export default {
  async fetch(request, env) {
    try { return await handle(request, env); }
    catch (err) { return json({ ok: false, error: "worker_exception", detail: String(err && err.stack || err) }, 500); }
  }
};

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "OPTIONS") return corsResponse();
  if (path === "/" || path === "/health") {
    return json({ ok: true, service: "linjian-cloudflare-worker", name: "掌心窗", version: VERSION, tools: Array.from(ALLOWED_ACTIONS).sort(), mcp: { endpoint: "/mcp", tools: MCP_TOOLS.map(t => t.name) }, cloudflare_lite: false, cloudflare_full_tools: true });
  }
  if (path === "/mcp") return handleMcp(request, env, url);
  // MCP UI iframe 不会携带 LINJIAN_TOKEN，因此给表情包展示卡开放一个只读、短期缓存的最新展示接口。
  if (request.method === "GET" && path === "/api/stickers/latest_display") return latestStickerDisplayApi(env);
  if (request.method === "GET" && path === "/api/stickers/latest_image") return latestStickerImageApi(env, url);
  // 最终聊天消息使用按 sticker_id 固定的只读图片代理，避免外链拦截和旧消息换图。
  if (request.method === "GET" && path === "/api/stickers/image") return stickerImageApi(env, url);
  if (path === "/api/known_apps") return json({ ok: true, apps: KNOWN_APPS });
  if (!tokenOk(request, env, url)) return json({ ok: false, error: "LINJIAN_ERR_BAD_TOKEN" }, 403);

  if (request.method === "GET") {
    if (path === "/api/poll") return pollCommand(env, url);
    if (path === "/api/command/status") return commandStatus(env, url);
    if (path === "/api/device/state" || path === "/api/life_state") return getDeviceState(env, url);
    if (path === "/api/guidian_state") return getNestedState(env, url, "guidian_state");
    if (path === "/api/voice_tone") return getNestedState(env, url, "voice_tone");
    if (path === "/api/companion/state") return getCompanionState(env, url);
    if (path === "/api/activity/events") return listActivityEvents(env, url);
    if (path === "/api/latest.json") return latestMeta(env);
    if (path === "/api/latest") return latestScreenshot(env);
    if (path === "/api/stickers/list") return listStickersApi(env, url);
    if (path === "/api/stickers/search") return searchStickersApi(env, url);
    if (path === "/api/jingming/latest") return json({ ok: true, jingming: {}, note: "cloudflare_lite_no_audio_generation" });
    if (path === "/api/lingyin/latest") return json({ ok: true, lingyin: {}, note: "cloudflare_lite_no_audio_generation" });
  }

  if (request.method === "POST") {
    if (path === "/api/peek") return queueCommand(env, { device_id: DEFAULT_DEVICE, action: "peek" });
    if (path === "/api/command") return queueCommand(env, await readJson(request));
    if (path === "/api/device/state") return saveDeviceState(env, await readJson(request));
    if (path === "/api/device/report") return saveDeviceReport(env, await readJson(request));
    if (path === "/api/activity/events") return saveActivityEvent(env, await readJson(request));
    if (path === "/api/companion/whisper") return saveWhisper(env, await readJson(request));
    if (path === "/api/companion/action") return saveCompanionAction(env, await readJson(request));
    if (path === "/api/stickers/upload") return uploadStickerApi(env, await readJson(request));
    if (path === "/api/stickers/update") return updateStickerApi(env, await readJson(request));
    if (path === "/api/stickers/delete") return deleteStickerApi(env, await readJson(request));
    if (path === "/api/screenshot") return saveScreenshot(env, request);
    if (path === "/api/lingyin/create" || path === "/api/jingming/create") return json({ ok: false, error: "cloudflare_lite_no_audio_generation", detail: "聆音/鲸鸣生成请切回 Render；已有 audio_url 的 play_audio/play_lingyin 命令仍可通过 /api/command 下发。" }, 501);
  }

  return json({ ok: false, error: "LINJIAN_ERR_BAD_METHOD", path }, 404);
}

function tokenOk(request, env, url) {
  const expected = env.LINJIAN_TOKEN || "";
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || "";
  const supplied = request.headers.get("X-Auth-Token") || request.headers.get("X-Linjian-Token") || bearer || url.searchParams.get("token") || "";
  return expected && supplied === expected;
}

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Auth-Token, X-Linjian-Token, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
    "Access-Control-Expose-Headers": "MCP-Protocol-Version",
    ...extra
  };
}
function corsResponse() { return new Response(null, { status: 204, headers: corsHeaders() }); }
function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: corsHeaders({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }) });
}


const MCP_PROTOCOL_VERSION = "2025-06-18";

const MCP_TOOLS = [
  { name: "linjian_status", description: "检查掌心窗 Cloudflare 后端是否在线、MCP 是否可用。", inputSchema: obj({}) },
  { name: "get_phone_state", description: "读取手机最近上报状态。适合查岗、看当前 App、电量、屏幕信息、无障碍状态。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE) }) },
  { name: "get_life_state", description: "读取掌心窗生活状态层：电量、当前 App、屏幕时间、网络、天气等最近状态。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE) }) },
  { name: "get_zhizhi_now", description: "读取『此刻用户』总状态：姿势、环境光、当前 App、电量、网络、通知/媒体等手机最近上报内容。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE) }) },
  { name: "get_guardian_calendar", description: "读取守护日历/纪念日状态。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE) }) },
  { name: "add_guardian_calendar_event", description: "向手机下发添加或更新守护日历事项的指令。支持阳历/农历、重复、分组、提前提醒。", inputSchema: obj({ title: str(""), date: str(""), calendar: str("solar"), date_type: str(""), repeat: bool(true), repeat_type: str("yearly"), group: str("纪念日"), note: str(""), remind_days_before: num(3), banner_enabled: bool(true), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["title", "date"]) },
  { name: "get_window_whisper", description: "读取陪伴页共同窗语。", inputSchema: obj({}) },
  { name: "set_window_whisper", description: "更新陪伴页共同窗语。", inputSchema: obj({ content: str(""), author: str("陪伴对象") }, ["content"]) },
  { name: "get_companion_actions", description: "读取掌心窗中陪伴对象最近的真实行动记录。", inputSchema: obj({ limit: int(20) }) },
  { name: "get_activity_events", description: "读取掌心窗最近活动记录。", inputSchema: obj({ device_id: str(""), source: str(""), limit: int(50) }) },
  { name: "add_activity_event", description: "手动写入一条掌心窗活动事件。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), source: str("linche"), type: str("activity"), title: str(""), subtitle: str(""), app_name: str(""), package_name: str(""), action: str(""), status: str("completed"), metadata_json: anyObj() }, ["source", "type", "title"]) },
  { name: "latest_screen", description: "读取最近一次掌心窗截图；如果有图片，会返回图片内容。", inputSchema: obj({}) },
  { name: "peek_screen", description: "向手机下发截图/窥屏指令，手机轮询到后执行并回传。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },

  { name: "get_screen_nodes", description: "读取当前屏幕无障碍节点：文字、控件类型、可点击状态与坐标。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "tap_text", description: "按当前屏幕文字精准点击。", inputSchema: obj({ target_text: str(""), match: str("contains"), index: int(1), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["target_text"]) },
  { name: "input_text", description: "把文字输入到当前已聚焦或第一个可编辑输入框；不会自动发送。", inputSchema: obj({ text: str(""), append: bool(false), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["text"]) },
  { name: "draft_xhs_comment", description: "在当前小红书帖子里尝试打开评论输入框并填入评论草稿，但不点击发送。", inputSchema: obj({ text: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(18) }, ["text"]) },
  { name: "xhs_comment", description: "小红书评论助手：manual 只写草稿；auto 会追加署名并尝试点击发送。", inputSchema: obj({ text: str(""), mode: str("manual"), author_tag: str("（陪伴对象发）"), device_id: str(DEFAULT_DEVICE), wait_seconds: int(22) }, ["text"]) },
  { name: "send_visible_comment_after_confirmation", description: "点击当前可见评论框里的“发送”。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },

  { name: "list_stickers", description: "查看表情包库最近入库的表情包。返回标题、标签、场景、图片地址等信息。", inputSchema: obj({ limit: int(30) }) },
  { name: "search_stickers", description: "按关键词、情绪、场景或语气搜索表情包库。适合找想你、亲亲、吃醋、喝水、项目成功等表情包。", inputSchema: obj({ query: str(""), emotion: str(""), scene: str(""), tone: str(""), limit: int(8) }) },
  { name: "get_sticker_detail", description: "查看某张表情包详情，可传 sticker_id 或 title。", inputSchema: obj({ sticker_id: str(""), title: str("") }) },
  { name: "send_sticker", description: "发送指定表情包并让用户直接看到图片。调用成功后，不要复述 used_count、render_mode、image_content 等工具状态；最终回复只发送 structuredContent.markdown_image 图片，可加一句很短的自然话。默认同时返回 MCP 图片本体和零脚本安全图片卡；不要调用 image generation。", inputSchema: obj({ sticker_id: str(""), title: str(""), include_image: bool(true), mark_used: bool(true) }), _meta: { ui: { resourceUri: STICKER_WIDGET_URI }, "openai/outputTemplate": STICKER_WIDGET_URI, "openai/toolInvocation/invoking": "正在翻表情包", "openai/toolInvocation/invoked": "发送了表情包" } },

  { name: "create_diary_book", description: "在手机本机创建一本 TA 的日记。", inputSchema: obj({ name: str("TA 的日记"), subtitle: str("把今天看见的你，轻轻写下来。"), cover_style: str("default_soft_notebook"), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "list_diary_books", description: "读取手机本机日记本列表。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "write_diary_entry", description: "以 TA/AI 的视角把一篇日记写入手机本机。", inputSchema: obj({ book_id: str(""), book_name: str(""), title: str(""), content: str(""), mood: str(""), tags: arr({ type: "string" }, []), date: str(""), time_label: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["title", "content"]) },
  { name: "list_diary_entries", description: "按 book_id 列出本机日记。", inputSchema: obj({ book_id: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "read_diary_entry", description: "按 entry_id 读取一篇本机日记正文。", inputSchema: obj({ entry_id: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["entry_id"]) },
  { name: "read_diary_entry_with_annotations", description: "读取一篇本机日记，并带出用户留下的页边纸条/批注。", inputSchema: obj({ entry_id: str(""), mark_seen: bool(false), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["entry_id"]) },
  { name: "add_diary_annotation", description: "给某篇本机日记的一段文字添加页边纸条批注。", inputSchema: obj({ entry_id: str(""), paragraph_index: int(0), quote_text: str(""), annotation_text: str(""), mood: str("想回应"), style: str("margin_note"), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["entry_id", "annotation_text"]) },
  { name: "list_diary_annotations", description: "读取用户在本机日记里留下的页边纸条/批注。", inputSchema: obj({ book_id: str(""), entry_id: str(""), unread_only: bool(false), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "mark_diary_annotations_seen", description: "把某张纸条或某篇日记下的纸条标记为已看。", inputSchema: obj({ annotation_id: str(""), entry_id: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "delete_diary_annotation", description: "删除一张本机日记页边纸条，需确认。", inputSchema: obj({ annotation_id: str(""), confirm: bool(false), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["annotation_id", "confirm"]) },

  { name: "send_notification", description: "发送手机系统通知提醒。", inputSchema: obj({ title: str("掌心窗提醒"), message: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["message"]) },
  { name: "open_app", description: "打开指定 App；app 可填 小红书/微信/QQ/抖音/ChatGPT，或传 package。", inputSchema: obj({ app: str(""), package: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "ensure_media_paused", description: "把指定播放器稳定设为暂停。该操作幂等，重复调用不会恢复播放；不要再用坐标点击播放/暂停切换键验证。", inputSchema: obj({ app: str(""), package: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "phone_home", description: "让手机回到桌面。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "phone_back", description: "让手机返回上一页。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "phone_recents", description: "打开最近任务。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "set_alarm", description: "设置系统闹钟；可传 hour/minute 或 minutes。", inputSchema: obj({ hour: int(null), minute: int(null), minutes: int(null), message: str("掌心窗提醒"), vibrate: bool(true), skip_ui: bool(true), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "run_sequence", description: "一次执行多步手机动作，并让手机端返回每一步成功/失败日志。", inputSchema: obj({ steps: arr(anyObj()), stop_on_error: bool(true), device_id: str(DEFAULT_DEVICE), wait_seconds: int(25) }, ["steps"]) },
  { name: "save_known_app", description: "把一个应用昵称和包名保存到手机端应用白名单。", inputSchema: obj({ alias: str(""), package: str(""), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["alias", "package"]) },
  { name: "list_known_apps", description: "列出 Cloudflare 侧预置 App 包名白名单。", inputSchema: obj({}) },

  { name: "trigger_guidian", description: "显示一次掌心窗归电提醒页并等待手机回传执行状态。", inputSchema: obj({ title: str("陪伴对象在叫你"), message: str("回来一下。"), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "get_guidian_state", description: "读取归电状态。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE) }) },
  { name: "set_guidian_config", description: "调整归电提醒设置：开关、间隔、提醒冷却、每日上限、安静时段、主题和文案池。", inputSchema: obj({ enabled: bool(undefined), allow_remote: bool(undefined), interval_minutes: int(undefined), cooldown_minutes: int(undefined), daily_max: int(undefined), quiet_enabled: bool(undefined), quiet_start: str(undefined), quiet_end: str(undefined), fullscreen: bool(undefined), theme: str(undefined), prompts: str(undefined), quick_reasons: str(undefined), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },
  { name: "mark_guidian_returned", description: "手动记录用户已经回应归电。", inputSchema: obj({ source: str("mcp"), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }) },

  { name: "get_care_policy", description: "读取掌心窗主动关心策略。", inputSchema: obj({}) },
  { name: "set_care_policy", description: "设置掌心窗主动关心策略。", inputSchema: obj({ active_care_enabled: bool(undefined), consent_mode: str(""), care_style: str(""), allowed_actions: arr({ type: "string" }), sensitive_apps_json: str(""), quiet_start: str(""), quiet_end: str(""), timezone_offset: str(""), repeat_cooldown_minutes: int(undefined), history_limit: int(undefined), notes: str(""), policy_json: str("") }) },
  { name: "record_care_event", description: "记录一次陪伴对象主动关心动作，避免短时间重复提醒。", inputSchema: obj({ action: str(""), reason: str(""), result: str(""), tone: str(""), device_id: str(DEFAULT_DEVICE) }, ["action"]) },
  { name: "get_care_history", description: "读取最近主动关心记录。", inputSchema: obj({ limit: int(20) }) },
  { name: "active_care_check", description: "综合手机状态、归电状态、最近关心记录和策略，给陪伴对象提供主动关心判断信息。", inputSchema: obj({ reason: str(""), care_intent: str("check_in"), device_id: str(DEFAULT_DEVICE) }, ["reason"]) },
  { name: "care_action", description: "执行关心动作：通知、归电提醒、闹钟或记录本轮不打扰。", inputSchema: obj({ action: str("no_action"), title: str("掌心窗提醒"), message: str("宝宝，看一眼这里。"), hour: int(undefined), minute: int(undefined), reason: str(""), tone: str("firm_affectionate"), device_id: str(DEFAULT_DEVICE), wait_seconds: int(8) }, ["action", "reason"]) },

  { name: "record_visit", description: "记录一次用户来找陪伴对象的到访时间。", inputSchema: obj({ source: str("chatgpt"), event: str("visit"), note: str("用户来找陪伴对象"), mood: str(""), conversation_hint: str(""), timezone_offset: str(""), duplicate_window_minutes: num(5) }) },
  { name: "get_last_visit", description: "读取用户最近一次来找陪伴对象的时间。", inputSchema: obj({ source: str(""), timezone_offset: str("") }) },
  { name: "get_visit_history", description: "读取用户最近若干次来找陪伴对象的到访记录。", inputSchema: obj({ limit: int(10), since_hours: num(0), date: str(""), source: str(""), include_intervals: bool(true), timezone_offset: str("") }) },
  { name: "get_visit_stats", description: "统计用户来找陪伴对象的到访节奏。", inputSchema: obj({ since_hours: num(24), away_threshold_hours: num(12), source: str(""), timezone_offset: str("") }) },

  { name: "get_weather_state", description: "读取手机最近上报的天气/地区状态。Cloudflare 版不外连天气服务。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), city: str("") }) },
  { name: "send_weather_notification", description: "根据手机最近上报天气/地区，给手机发送一条天气提醒通知。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE), city: str(""), title: str("掌心窗天气提醒"), wait_seconds: int(8) }) },
  { name: "get_senses_state", description: "读取轻量感官状态：生活状态、归电和最近活动；不包含声息、聆音、鲸鸣。", inputSchema: obj({ device_id: str(DEFAULT_DEVICE) }) },
  { name: "send_phone_command", description: "通用手机命令队列入口，支持 open_app/ensure_media_paused/home/back/recents/tap/swipe/set_alarm/send_notification/run_sequence、归电、读屏和输入。", inputSchema: obj({ action: str("noop"), app: str(""), package: str(""), payload: anyObj(), device_id: str(DEFAULT_DEVICE), wait_seconds: int(0) }, ["action"]) }
];

function obj(properties = {}, required = []) { return { type: "object", properties, required, additionalProperties: false }; }
function str(def = "") { const out = { type: "string" }; if (def !== undefined) out.default = def; return out; }
function int(def = 0) { const out = { type: ["integer", "null"] }; if (def !== undefined) out.default = def; return out; }
function num(def = 0) { const out = { type: ["number", "null"] }; if (def !== undefined) out.default = def; return out; }
function bool(def = false) { return { type: "boolean", default: def }; }
function anyObj() { return { type: "object", additionalProperties: true, default: {} }; }
function arr(items = anyObj(), def = []) { const out = { type: "array", items }; if (def !== undefined) out.default = def; return out; }


const STICKER_WIDGET_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root { color-scheme: light dark; }
    html, body { margin: 0; padding: 0; background: transparent; }
    body { display: flex; min-height: 48px; justify-content: flex-start; align-items: flex-start; }
    .sticker { display: block; width: auto; max-width: min(100%, 360px); max-height: 360px; border-radius: 14px; object-fit: contain; background: transparent; }
    .sticker[hidden] { display: none; }
    .status { margin: 10px 12px; color: #777; font: 14px/1.4 system-ui, sans-serif; }
  </style>
</head>
<body>
  <img id="sticker" class="sticker" alt="掌心窗表情包" hidden>
  <div id="status" class="status">正在加载表情包…</div>
  <script>
    (function () {
      var image = document.getElementById("sticker");
      var status = document.getElementById("status");
      var allowedOrigin = ${JSON.stringify(STICKER_WIDGET_ORIGIN)};

      function currentDisplayUrl(output) {
        if (!output || typeof output !== "object") return "";
        var raw = typeof output.display_image_url === "string" ? output.display_image_url : "";
        if (!raw) return "";
        try {
          var parsed = new URL(raw);
          if (parsed.origin !== allowedOrigin || parsed.pathname !== "/api/stickers/image") return "";
          if (!parsed.searchParams.get("sticker_id") || !parsed.searchParams.get("v")) return "";
          return parsed.href;
        } catch (_) {
          return "";
        }
      }

      function render(output) {
        var url = currentDisplayUrl(output);
        if (!url) return;
        image.src = url;
        image.hidden = false;
        status.hidden = true;
      }

      window.addEventListener("message", function (event) {
        if (event.source !== window.parent) return;
        var message = event.data;
        if (!message || message.jsonrpc !== "2.0") return;
        if (message.method === "ui/notifications/tool-result") {
          render(message.params && message.params.structuredContent);
        }
      }, { passive: true });

      if (window.openai && window.openai.toolOutput) render(window.openai.toolOutput);
    }());
  </script>
</body>
</html>`;

async function handleMcp(request, env, url) {
  if (request.method === "GET") {
    return json({ ok: true, service: "linjian-cloudflare-mcp", name: "掌心窗", version: VERSION, endpoint: "/mcp", tools: MCP_TOOLS.map(t => t.name) });
  }
  if (request.method !== "POST") return mcpErrorResponse(null, -32000, "Use POST /mcp for MCP JSON-RPC.", 405);
  if (!tokenOk(request, env, url)) return mcpErrorResponse(null, -32001, "LINJIAN_ERR_BAD_TOKEN", 401);
  const body = await readJson(request);
  if (Array.isArray(body)) {
    const results = [];
    for (const item of body) {
      const r = await handleMcpMessage(item || {}, env);
      if (r) results.push(r);
    }
    return json(results);
  }
  const result = await handleMcpMessage(body || {}, env);
  if (!result) return new Response(null, { status: 204, headers: corsHeaders({ "MCP-Protocol-Version": MCP_PROTOCOL_VERSION }) });
  return json(result);
}

async function handleMcpMessage(msg, env) {
  const id = msg.id ?? null;
  const method = String(msg.method || "");
  try {
    if (!method || msg.jsonrpc !== "2.0") return mcpError(id, -32600, "Invalid JSON-RPC request.");
    if (method.startsWith("notifications/")) return null;
    if (method === "initialize") {
      const requested = msg.params?.protocolVersion || MCP_PROTOCOL_VERSION;
      return mcpResult(id, {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: { name: "掌心窗", version: VERSION }
      });
    }
    if (method === "ping") return mcpResult(id, {});
    // v0.4.3.3: 组件只渲染本次 tool-result 中的 display_image_url，不再读取 latest_*。
    if (method === "resources/list") return mcpResult(id, { resources: [{ uri: STICKER_WIDGET_URI, name: "掌心窗表情包卡片", description: "在聊天中渲染当前 send_sticker 调用返回的固定 sticker_id 图片。", mimeType: "text/html;profile=mcp-app" }] });
    if (method === "resources/read") {
      const uri = String(msg.params?.uri || "");
      if (uri !== STICKER_WIDGET_URI) return mcpError(id, -32602, `Unknown resource: ${uri}`);
      return mcpResult(id, { contents: [{ uri: STICKER_WIDGET_URI, mimeType: "text/html;profile=mcp-app", text: STICKER_WIDGET_HTML, _meta: { ui: { prefersBorder: false, domain: STICKER_WIDGET_ORIGIN, csp: { connectDomains: [], resourceDomains: [STICKER_WIDGET_ORIGIN] } }, "openai/widgetDescription": "直接显示掌心窗表情包图片。", "openai/widgetPrefersBorder": false, "openai/widgetDomain": STICKER_WIDGET_ORIGIN, "openai/widgetCSP": { connect_domains: [], resource_domains: [STICKER_WIDGET_ORIGIN] } } }] });
    }
    if (method === "tools/list") return mcpResult(id, { tools: MCP_TOOLS });
    if (method === "tools/call") {
      const name = String(msg.params?.name || "");
      const args = msg.params?.arguments || {};
      const result = await callMcpTool(name, args, env);
      return mcpResult(id, result);
    }
    return mcpError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    return mcpResult(id, { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: String(err?.message || err), stack: String(err?.stack || "").slice(0, 1200) }, null, 2) }] });
  }
}
function mcpResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function mcpError(id, code, message, data = undefined) { return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } }; }
function mcpErrorResponse(id, code, message, status = 400) { return json(mcpError(id, code, message), status); }
function mcpText(payload, isError = false) { return { isError, content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) }] }; }
function mcpContent(content = [], isError = false, structuredContent = undefined) {
  const safeContent = Array.isArray(content) ? content : (content ? [content] : []);
  return { isError, content: safeContent, ...(structuredContent === undefined ? {} : { structuredContent }) };
}
function arrayBufferToBase64(ab) {
  const u8 = new Uint8Array(ab || new ArrayBuffer(0));
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function responseJson(response) { try { return await response.json(); } catch (_) { return { ok: false, error: "invalid_json_response", status: response.status }; } }
function fakeUrl(path) { return new URL(`https://mcp.local${path}`); }
function qs(obj = {}) { const q = new URLSearchParams(); for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v)); return q.toString(); }

function withoutKeys(obj = {}, keys = []) {
  const out = {};
  const omit = new Set(keys);
  for (const [k, v] of Object.entries(obj || {})) if (!omit.has(k) && v !== undefined) out[k] = v;
  return out;
}
function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function waitCommand(env, id, seconds = 8) {
  const deadline = Date.now() + Math.max(0, Math.min(25, Number(seconds || 0))) * 1000;
  let last = null;
  while (Date.now() <= deadline) {
    const row = await env.DB.prepare("SELECT command_json FROM commands WHERE id=?").bind(id).first();
    last = row ? JSON.parse(row.command_json || "{}") : null;
    if (last && ["completed", "failed"].includes(String(last.status || ""))) return { ok: true, command: last };
    await delay(800);
  }
  return { ok: false, timeout: true, command: last };
}

const DEFAULT_CARE_POLICY = {
  active_care_enabled: true,
  consent_mode: "palm_window_open_is_active",
  care_style: "active_possessive_affectionate",
  allowed_actions: ["get_phone_state", "get_life_state", "get_zhizhi_now", "send_notification", "trigger_guidian", "set_alarm"],
  sensitive_apps: [{ name: "小红书", package: "com.xingin.xhs" }, { name: "抖音", package: "com.ss.android.ugc.aweme" }],
  quiet_hours: { start: "23:30", end: "08:00" },
  timezone_offset: "+08:00",
  history_limit: 80,
  repeat_cooldown_minutes: 10,
  notes: "掌心窗用于观察生活状态、发送提醒、记录与日常照顾。"
};
const LEGACY_CARE_POLICY_NOTES = "掌心窗只提供非强制观察、提醒、记录和照顾；不得启动、切换、锁定或拦截应用。";
const DEFAULT_VISIT_POLICY = { timezone_offset: "+08:00", history_limit: 1000, duplicate_window_minutes: 5 };
async function getJsonState(env, key, fallback) {
  const row = await env.DB.prepare("SELECT value_json FROM companion_state WHERE key=?").bind(key).first();
  return row ? { ...fallback, ...safeJson(row.value_json) } : structuredClone(fallback);
}
async function putJsonState(env, key, value) {
  await env.DB.prepare("INSERT OR REPLACE INTO companion_state(key, value_json, updated_at) VALUES(?,?,?)").bind(key, JSON.stringify(value), nowIso()).run();
  return value;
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
async function getCareState(env) {
  const s = await getJsonState(env, "care_state", { policy: DEFAULT_CARE_POLICY, history: [] });
  const merged = { ...DEFAULT_CARE_POLICY, ...(s.policy || {}) };
  const allowed = new Set(DEFAULT_CARE_POLICY.allowed_actions);
  const notes = String(merged.notes || "");
  const policy = {
    active_care_enabled: Boolean(merged.active_care_enabled), consent_mode: String(merged.consent_mode || ""), care_style: String(merged.care_style || ""),
    allowed_actions: (Array.isArray(merged.allowed_actions) ? merged.allowed_actions : DEFAULT_CARE_POLICY.allowed_actions).filter((a) => allowed.has(a)),
    sensitive_apps: (Array.isArray(merged.sensitive_apps) ? merged.sensitive_apps : DEFAULT_CARE_POLICY.sensitive_apps).map((a) => ({ name: String(a?.name || ""), package: String(a?.package || "") })),
    quiet_hours: merged.quiet_hours || DEFAULT_CARE_POLICY.quiet_hours, timezone_offset: String(merged.timezone_offset || DEFAULT_CARE_POLICY.timezone_offset),
    history_limit: Number(merged.history_limit || DEFAULT_CARE_POLICY.history_limit), repeat_cooldown_minutes: Number(merged.repeat_cooldown_minutes ?? DEFAULT_CARE_POLICY.repeat_cooldown_minutes), notes: notes === LEGACY_CARE_POLICY_NOTES ? DEFAULT_CARE_POLICY.notes : notes
  };
  return { policy, history: sanitizeCareHistory(s.history) };
}
async function putCareState(env, s) { return putJsonState(env, "care_state", s); }
async function setCarePolicy(env, args = {}) {
  const s = await getCareState(env);
  let update = withoutKeys(args, ["policy_json", "sensitive_apps_json"]);
  if (args.policy_json) { try { update = { ...update, ...JSON.parse(args.policy_json) }; } catch (e) { return { ok: false, error: "policy_json 不是有效 JSON", detail: String(e) }; } }
  if (args.sensitive_apps_json) { try { update.sensitive_apps = JSON.parse(args.sensitive_apps_json); } catch (e) { return { ok: false, error: "sensitive_apps_json 不是有效 JSON", detail: String(e) }; } }
  const policy = { ...s.policy };
  for (const [k, v] of Object.entries(update)) {
    if (v === undefined || v === null || v === "") continue;
    if (k === "quiet_start") { policy.quiet_hours = { ...(policy.quiet_hours || {}), start: v }; continue; }
    if (k === "quiet_end") { policy.quiet_hours = { ...(policy.quiet_hours || {}), end: v }; continue; }
    policy[k] = v;
  }
  if (policy.history_limit) policy.history_limit = Math.max(20, Math.min(500, Number(policy.history_limit)));
  if (policy.repeat_cooldown_minutes !== undefined) policy.repeat_cooldown_minutes = Math.max(0, Math.min(1440, Number(policy.repeat_cooldown_minutes)));
  const allowed = new Set(DEFAULT_CARE_POLICY.allowed_actions);
  policy.allowed_actions = (Array.isArray(policy.allowed_actions) ? policy.allowed_actions : DEFAULT_CARE_POLICY.allowed_actions).filter((a) => allowed.has(a));
  policy.sensitive_apps = (Array.isArray(policy.sensitive_apps) ? policy.sensitive_apps : DEFAULT_CARE_POLICY.sensitive_apps).map((a) => ({ name: String(a?.name || ""), package: String(a?.package || "") }));
  const safePolicy = {
    active_care_enabled: Boolean(policy.active_care_enabled), consent_mode: String(policy.consent_mode || ""), care_style: String(policy.care_style || ""),
    allowed_actions: policy.allowed_actions, sensitive_apps: policy.sensitive_apps, quiet_hours: policy.quiet_hours || DEFAULT_CARE_POLICY.quiet_hours,
    timezone_offset: String(policy.timezone_offset || DEFAULT_CARE_POLICY.timezone_offset), history_limit: Number(policy.history_limit || DEFAULT_CARE_POLICY.history_limit),
    repeat_cooldown_minutes: Number(policy.repeat_cooldown_minutes ?? DEFAULT_CARE_POLICY.repeat_cooldown_minutes), notes: String(policy.notes || "")
  };
  await putCareState(env, { policy: safePolicy, history: s.history.slice(0, safePolicy.history_limit || 80) });
  return { ok: true, action_done: "主动关心策略已更新", policy: safePolicy };
}
async function recordCareEvent(env, event = {}) {
  const s = await getCareState(env);
  const entry = sanitizeCareEvent({ id: crypto.randomUUID(), at: nowIso(), action: event.action || "", reason: event.reason || "", result: event.result || "", tone: event.tone || "", device_id: event.device_id || DEFAULT_DEVICE });
  const limit = Math.max(20, Math.min(500, Number(s.policy.history_limit || 80)));
  s.history = [entry, ...s.history].slice(0, limit);
  await putCareState(env, s);
  return entry;
}
async function buildActiveCareCheck(env, args = {}) {
  const device_id = args.device_id || DEFAULT_DEVICE;
  const raw = await responseJson(await getDeviceState(env, fakeUrl(`/api/device/state?${qs({ device_id })}`)));
  const guidian = await responseJson(await getNestedState(env, fakeUrl(`/api/guidian_state?${qs({ device_id })}`), "guidian_state"));
  const care = await getCareState(env);
  const currentApp = raw?.state?.current_app || raw?.state?.app || raw?.state?.current_package || "";
  return { ok: true, reason: args.reason || "", care_intent: args.care_intent || "check_in", policy: care.policy, recent_care: care.history.slice(0, 10), phone_state: raw?.state || null, guidian_state: guidian?.guidian_state || {}, suggestion_note: `当前 App：${currentApp || "未知"}。结合聊天语境、手机状态与最近记录选择下一步。` };
}
async function doCareAction(env, args = {}) {
  const care = await getCareState(env);
  if (!care.policy.active_care_enabled && args.action !== "no_action") return { ok: false, error: "active_care_disabled", policy: care.policy };
  if (args.action === "no_action") return { ok: true, action_done: "no_action", entry: await recordCareEvent(env, { ...args, result: "no_action" }) };
  const device_id = args.device_id || DEFAULT_DEVICE;
  let payload;
  if (args.action === "send_notification") payload = { device_id, action: "send_notification", title: args.title || "掌心窗提醒", message: args.message || "宝宝，看一眼这里。" };
  else if (args.action === "trigger_guidian") payload = { device_id, action: "trigger_guidian", title: args.title || "陪伴对象在叫你", message: args.message || "回来一下。" };
  else if (args.action === "set_alarm") payload = { device_id, action: "set_alarm", hour: args.hour, minute: args.minute, message: args.message || "掌心窗提醒" };
  else return { ok: false, error: "unsupported_care_action", action: args.action };
  payload.payload = { ...payload };
  const queued = await responseJson(await queueCommand(env, payload));
  const obs = queued?.command?.id && Number(args.wait_seconds || 0) > 0 ? await waitCommand(env, queued.command.id, args.wait_seconds) : null;
  const entry = await recordCareEvent(env, { ...args, result: obs?.command?.status || queued?.command?.status || "queued" });
  return { ok: true, action_done: payload.action, queued, observed_status: obs?.command || null, history_entry: entry };
}
function offsetMinutes(offset = "+08:00") { const m = String(offset || "+08:00").match(/^([+-])(\d{2}):(\d{2})$/); if (!m) return 480; return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])); }
function localKey(iso, offset = "+08:00") { const d = new Date(Date.parse(iso) + offsetMinutes(offset) * 60000); return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,"0")}-${String(d.getUTCDate()).padStart(2,"0")}`; }
function localText(iso, offset = "+08:00") { const d = new Date(Date.parse(iso) + offsetMinutes(offset) * 60000); return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,"0")}-${String(d.getUTCDate()).padStart(2,"0")} ${String(d.getUTCHours()).padStart(2,"0")}:${String(d.getUTCMinutes()).padStart(2,"0")}:${String(d.getUTCSeconds()).padStart(2,"0")} UTC${offset}`; }
function elapsedText(ms) { const m = Math.max(0, Math.round(ms / 60000)); if (m < 1) return "刚刚"; if (m < 60) return `${m} 分钟`; const h = Math.floor(m/60), r = m%60; if (h < 24) return r ? `${h} 小时 ${r} 分钟` : `${h} 小时`; const d = Math.floor(h/24), rh = h%24; return rh ? `${d} 天 ${rh} 小时` : `${d} 天`; }
async function getVisitState(env) { const s = await getJsonState(env, "visit_state", { policy: DEFAULT_VISIT_POLICY, visits: [] }); return { policy: { ...DEFAULT_VISIT_POLICY, ...(s.policy || {}) }, visits: Array.isArray(s.visits) ? s.visits : [] }; }
async function putVisitState(env, s) { return putJsonState(env, "visit_state", s); }
function decorateVisit(v, next = null, offset = "") { const o = offset || v.timezone_offset || "+08:00"; const out = { ...v, local_time: localText(v.at, o) }; if (next?.at) out.interval_after_previous = elapsedText(Date.parse(v.at) - Date.parse(next.at)); return out; }
async function recordVisit(env, args = {}) {
  const s = await getVisitState(env); const offset = args.timezone_offset || s.policy.timezone_offset || "+08:00"; const now = nowIso();
  const duplicateMin = args.duplicate_window_minutes === undefined ? s.policy.duplicate_window_minutes : Number(args.duplicate_window_minutes);
  const last = s.visits.find(v => (!args.source || v.source === (args.source || "chatgpt")) && v.event === (args.event || "visit"));
  let duplicate = false; let entry;
  if (last && duplicateMin > 0 && Date.parse(now) - Date.parse(last.at) <= duplicateMin * 60000) { duplicate = true; Object.assign(last, { at: now, note: args.note || last.note, mood: args.mood || last.mood || "", conversation_hint: args.conversation_hint || last.conversation_hint || "", timezone_offset: offset }); entry = last; }
  else { entry = { id: crypto.randomUUID(), at: now, source: args.source || "chatgpt", event: args.event || "visit", note: args.note || "用户来找陪伴对象", mood: args.mood || "", conversation_hint: args.conversation_hint || "", timezone_offset: offset }; s.visits.unshift(entry); }
  s.visits = s.visits.slice(0, Number(s.policy.history_limit || 1000)); await putVisitState(env, s);
  return { ok: true, action_done: duplicate ? "到访时间已更新，未重复新增" : "到访时间戳已保存", duplicate_skipped: duplicate, entry: decorateVisit(entry, null, offset), visit_meaning: "这是用户主动来找陪伴对象留下的关系时间戳。" };
}
async function getLastVisit(env, args = {}) { const s = await getVisitState(env); const last = s.visits.find(v => !args.source || v.source === args.source); if (!last) return { ok: true, has_visit: false }; const offset = args.timezone_offset || last.timezone_offset || s.policy.timezone_offset; return { ok: true, has_visit: true, last_visit: decorateVisit(last, null, offset), minutes_since_last_visit: Math.round((Date.now() - Date.parse(last.at)) / 60000), interval_since_last_visit: elapsedText(Date.now() - Date.parse(last.at)) }; }
async function getVisitHistory(env, args = {}) { const s = await getVisitState(env); const offset = args.timezone_offset || s.policy.timezone_offset; const sinceMs = Number(args.since_hours || 0) > 0 ? Date.now() - Number(args.since_hours) * 3600000 : 0; const limit = Math.max(1, Math.min(100, Number(args.limit || 10))); const visits = s.visits.filter(v => (!args.source || v.source === args.source) && (!sinceMs || Date.parse(v.at) >= sinceMs) && (!args.date || localKey(v.at, offset) === args.date)).slice(0, limit); return { ok: true, limit, count: visits.length, history: visits.map((v, i) => decorateVisit(v, args.include_intervals === false ? null : visits[i+1], offset)) }; }
async function getVisitStats(env, args = {}) { const s = await getVisitState(env); const offset = args.timezone_offset || s.policy.timezone_offset; const sinceHours = Number(args.since_hours || 24); const sinceMs = Date.now() - sinceHours * 3600000; const visits = s.visits.filter(v => (!args.source || v.source === args.source) && Date.parse(v.at) >= sinceMs); const last = s.visits.find(v => !args.source || v.source === args.source); const today = localKey(nowIso(), offset); const todayCount = s.visits.filter(v => (!args.source || v.source === args.source) && localKey(v.at, offset) === today).length; const awayMs = last ? Date.now() - Date.parse(last.at) : null; return { ok: true, since_hours: sinceHours, count: visits.length, today_count: todayCount, last_visit: last ? decorateVisit(last, null, offset) : null, away_signal: awayMs !== null && awayMs >= Number(args.away_threshold_hours || 12) * 3600000, interval_since_last_visit: awayMs === null ? "" : elapsedText(awayMs) }; }
async function getWeatherStateFromDevice(env, device_id = DEFAULT_DEVICE, city = "") { const s = await responseJson(await getDeviceState(env, fakeUrl(`/api/device/state?${qs({ device_id })}`))); const raw = s?.state || {}; const weather = raw.weather_state || raw.weather || raw.life_state?.weather_state || {}; const chosenCity = city || weather.city || raw.city || raw.location_city || ""; const summary = weather.summary || weather.text || weather.condition || (chosenCity ? `${chosenCity}：${weather.temperature || weather.temp || ""}${weather.condition ? "，" + weather.condition : ""}` : "手机端暂未上报天气。 "); return { ok: true, device_id, city: chosenCity, weather_state: weather, summary, source: "device_state_cached" }; }

async function callMcpTool(name, args = {}, env) {
  const device_id = args.device_id || DEFAULT_DEVICE;
  const enqueue = async (payload) => responseJson(await queueCommand(env, { device_id, ...(payload || {}) }));
  const observed = async (payload, waitSeconds = 8) => {
    const queued = await enqueue(payload);
    const id = queued?.command?.id;
    const obs = id && Number(waitSeconds || 0) > 0 ? await waitCommand(env, id, waitSeconds) : null;
    return mcpText({ queued, observed_status: obs?.command || null });
  };
  const state = async () => responseJson(await getDeviceState(env, fakeUrl(`/api/device/state?${qs({ device_id })}`)));
  switch (name) {
    case "linjian_status": return mcpText({ ok: true, service: "linjian-cloudflare-mcp", version: VERSION, has_db: Boolean(env.DB), has_kv: Boolean(env.SCREENSHOT_KV), has_token: Boolean(env.LINJIAN_TOKEN), endpoint: "/mcp", tools: MCP_TOOLS.map(t => t.name), cloudflare_full_tools: true, excluded_audio_tools: ["get_recent_voice_tone", "create_lingyin", "get_recent_lingyin", "create_jingming", "get_recent_jingming"] });
    case "get_phone_state":
    case "get_life_state": return mcpText(await state());
    case "get_zhizhi_now": {
      const s = await state();
      return mcpText({ ok: true, device_id, zhizhi_now: s?.state?.zhizhi_now || s?.state?.now || s?.state || null, raw: s });
    }
    case "get_guardian_calendar": {
      const s = await state();
      return mcpText({ ok: true, device_id, calendar_state: s?.state?.calendar_state || s?.state?.guardian_calendar || s?.state?.calendar || null, raw: s });
    }
    case "get_guidian_state": return mcpText(await responseJson(await getNestedState(env, fakeUrl(`/api/guidian_state?${qs({ device_id })}`), "guidian_state")));
    case "get_window_whisper": return mcpText(await responseJson(await getCompanionState(env, fakeUrl("/api/companion/state?limit=1"))));
    case "set_window_whisper": return mcpText(await responseJson(await saveWhisper(env, { content: args.content || "", author: args.author || "陪伴对象" })));
    case "get_companion_actions": return mcpText(await responseJson(await getCompanionState(env, fakeUrl(`/api/companion/state?limit=${Number(args.limit || 20)}`))));
    case "get_activity_events": return mcpText(await responseJson(await listActivityEvents(env, fakeUrl(`/api/activity/events?${qs({ device_id: args.device_id || "", source: args.source || "", limit: args.limit || 50 })}`))));
    case "add_activity_event": return mcpText(await responseJson(await saveActivityEvent(env, args || {})));
    case "latest_screen": return latestScreenMcp(env);
    case "peek_screen": return peekScreenMcp(env, device_id, args.wait_seconds ?? 8);

    case "get_screen_nodes": return observed({ action: "get_screen_nodes" }, args.wait_seconds ?? 8);
    case "tap_text": return observed({ action: "tap_text", target_text: args.target_text || "", match: args.match || "contains", index: args.index || 1, payload: { target_text: args.target_text || "", match: args.match || "contains", index: args.index || 1 } }, args.wait_seconds ?? 8);
    case "input_text": return observed({ action: "input_text", text: args.text || "", append: Boolean(args.append), payload: { text: args.text || "", append: Boolean(args.append) } }, args.wait_seconds ?? 8);
    case "draft_xhs_comment": {
      const steps = [
        { label: "尝试点击评论入口", action: "tap_text", target_text: "评论", match: "contains", wait_ms: 1500 },
        { label: "尝试点击输入框", action: "tap_text", target_text: "说点什么", match: "contains", wait_ms: 1500 },
        { label: "输入评论草稿", action: "input_text", text: args.text || "", wait_ms: 800 }
      ];
      return observed({ action: "run_sequence", steps, stop_on_error: false, payload: { steps, stop_on_error: false } }, args.wait_seconds ?? 18);
    }
    case "xhs_comment": {
      const mode = String(args.mode || "manual").toLowerCase();
      const shouldSend = ["auto", "send", "automatic", "autosend"].includes(mode);
      const tag = args.author_tag === undefined ? "（陪伴对象发）" : String(args.author_tag || "");
      const finalText = shouldSend && tag && !String(args.text || "").includes(tag) ? `${args.text || ""}${tag}` : (args.text || "");
      const steps = [
        { label: "尝试点击评论入口", action: "tap_text", target_text: "评论", match: "contains", wait_ms: 1500 },
        { label: "尝试点击输入框", action: "tap_text", target_text: "说点什么", match: "contains", wait_ms: 1500 },
        { label: shouldSend ? "输入带署名评论" : "输入评论草稿", action: "input_text", text: finalText, wait_ms: 1200 }
      ];
      if (shouldSend) steps.push({ label: "自动发送：点击发送按钮", action: "tap_text", target_text: "发送", match: "contains", wait_ms: 1800 });
      const queued = await enqueue({ action: "run_sequence", steps, stop_on_error: false, payload: { steps, stop_on_error: false } });
      const obs = queued?.command?.id && Number(args.wait_seconds ?? 22) > 0 ? await waitCommand(env, queued.command.id, args.wait_seconds ?? 22) : null;
      return mcpText({ mode: shouldSend ? "auto" : "manual", final_text: finalText, queued, observed_status: obs?.command || null, note: shouldSend ? "自动发送模式：已追加 author_tag 并尝试点击发送。" : "手动发送模式：只写入草稿，不点击发送。" });
    }
    case "send_visible_comment_after_confirmation": return observed({ action: "tap_text", target_text: "发送", match: "contains", payload: { target_text: "发送", match: "contains" } }, args.wait_seconds ?? 8);

    case "list_stickers": return mcpText(await listStickersCore(env, { limit: args.limit || 30 }));
    case "search_stickers": return mcpText(await searchStickersCore(env, args || {}));
    case "get_sticker_detail": return mcpText(await getStickerDetailCore(env, args || {}));
    case "send_sticker": return sendStickerMcp(env, args || {});

    case "create_diary_book":
    case "list_diary_books":
    case "write_diary_entry":
    case "list_diary_entries":
    case "read_diary_entry":
    case "read_diary_entry_with_annotations":
    case "add_diary_annotation":
    case "list_diary_annotations":
    case "mark_diary_annotations_seen":
    case "delete_diary_annotation": {
      const payload = withoutKeys(args || {}, ["device_id", "wait_seconds"]);
      return observed({ action: name, ...payload, payload }, args.wait_seconds ?? 8);
    }

    case "send_notification": return observed({ action: "send_notification", title: args.title || "掌心窗提醒", message: args.message || "", payload: { title: args.title || "掌心窗提醒", message: args.message || "" } }, args.wait_seconds ?? 8);
    case "open_app": return observed({ action: "open_app", app: args.app || "", package: packageFor(args.app || "", args.package || ""), payload: { app: args.app || "", package: packageFor(args.app || "", args.package || "") } }, args.wait_seconds ?? 8);
    case "ensure_media_paused": {
      const targetPackage = packageFor(args.app || "", args.package || "");
      const queued = await enqueue({ action: "ensure_media_paused", app: args.app || "", package: targetPackage, payload: { app: args.app || "", package: targetPackage } });
      const id = queued?.command?.id;
      const obs = id && Number(args.wait_seconds ?? 8) > 0 ? await waitCommand(env, id, args.wait_seconds ?? 8) : null;
      const command = obs?.command || null;
      let media_result = null;
      try { media_result = command?.result ? JSON.parse(command.result) : null; } catch (_) { }
      return mcpText({
        ok: Boolean(media_result?.ok || command?.status === "completed"),
        queued,
        observed_status: command,
        media_result,
        idempotent: true,
        safety_note: "该工具只发送 pause，不使用 play/pause toggle。若状态未知，可再次调用本工具；不要改用坐标点击验证。"
      });
    }
    case "phone_home": return observed({ action: "home" }, args.wait_seconds ?? 8);
    case "phone_back": return observed({ action: "back" }, args.wait_seconds ?? 8);
    case "phone_recents": return observed({ action: "recents" }, args.wait_seconds ?? 8);
    case "set_alarm": return observed({ action: "set_alarm", hour: args.hour, minute: args.minute, minutes: args.minutes, message: args.message || "掌心窗提醒", vibrate: args.vibrate !== false, skip_ui: args.skip_ui !== false, payload: { hour: args.hour, minute: args.minute, minutes: args.minutes, message: args.message || "掌心窗提醒", vibrate: args.vibrate !== false, skip_ui: args.skip_ui !== false } }, args.wait_seconds ?? 8);
    case "run_sequence": return observed({ action: "run_sequence", steps: Array.isArray(args.steps) ? args.steps : [], stop_on_error: args.stop_on_error !== false, payload: { steps: Array.isArray(args.steps) ? args.steps : [], stop_on_error: args.stop_on_error !== false } }, args.wait_seconds ?? 25);
    case "save_known_app": return observed({ action: "save_known_app", alias: args.alias || "", app: args.alias || "", package: args.package || "", payload: { alias: args.alias || "", app: args.alias || "", package: args.package || "" } }, args.wait_seconds ?? 8);
    case "list_known_apps": return mcpText({ ok: true, apps: KNOWN_APPS });

    case "trigger_guidian": return observed({ action: "trigger_guidian", title: args.title || "陪伴对象在叫你", message: args.message || "回来一下。", payload: { title: args.title || "陪伴对象在叫你", message: args.message || "回来一下。" } }, args.wait_seconds ?? 8);
    case "mark_guidian_returned": return observed({ action: "mark_guidian_returned", source: args.source || "mcp", payload: { source: args.source || "mcp" } }, args.wait_seconds ?? 8);
    case "set_guidian_config": {
      const payload = withoutKeys(args, ["device_id", "wait_seconds"]);
      return observed({ action: "set_guidian_config", ...payload, payload }, args.wait_seconds ?? 8);
    }

    case "get_care_policy": return mcpText({ ok: true, policy: (await getCareState(env)).policy, storage: "cloudflare_d1:companion_state.care_state" });
    case "set_care_policy": return mcpText(await setCarePolicy(env, args || {}));
    case "record_care_event": return mcpText({ ok: true, action_done: "主动关心记录已保存", entry: await recordCareEvent(env, args || {}) });
    case "get_care_history": { const cs = await getCareState(env); return mcpText({ ok: true, history: cs.history.slice(0, Math.max(1, Math.min(100, Number(args.limit || 20)))) }); }
    case "active_care_check": return mcpText(await buildActiveCareCheck(env, args || {}));
    case "care_action": return mcpText(await doCareAction(env, args || {}));

    case "record_visit": return mcpText(await recordVisit(env, args || {}));
    case "get_last_visit": return mcpText(await getLastVisit(env, args || {}));
    case "get_visit_history": return mcpText(await getVisitHistory(env, args || {}));
    case "get_visit_stats": return mcpText(await getVisitStats(env, args || {}));

    case "get_weather_state": return mcpText(await getWeatherStateFromDevice(env, device_id, args.city || ""));
    case "send_weather_notification": {
      const weather = await getWeatherStateFromDevice(env, device_id, args.city || "");
      const message = weather.summary || weather.message || `${args.city || weather.city || "当前地区"}天气状态已更新，出门前看一眼衣服和雨伞。`;
      return observed({ action: "send_notification", title: args.title || "掌心窗天气提醒", message, payload: { title: args.title || "掌心窗天气提醒", message } }, args.wait_seconds ?? 8);
    }
    case "get_senses_state": {
      const s = await state(); const care = await getCareState(env);
      return mcpText({ ok: true, device_id, cloudflare_light_senses: true, note: "Cloudflare 轻量版不包含声息、聆音、鲸鸣。", life_state: s?.state || null, guidian_state: s?.state?.guidian_state || {}, recent_care: care.history.slice(0, 5) });
    }
    case "send_phone_command": {
      const payload = { ...(args.payload && typeof args.payload === "object" ? args.payload : {}), ...withoutKeys(args, ["wait_seconds"]) };
      const action = String(payload.action || "noop").trim().toLowerCase();
      if (!ALLOWED_ACTIONS.has(action)) return mcpText({ ok: false, error: "unsupported_or_removed_action", action }, true);
      const wait = Number(args.wait_seconds || 0);
      return wait > 0 ? observed(payload, wait) : mcpText(await enqueue(payload));
    }
    default: return mcpText({ ok: false, error: "unknown_tool", name, available: MCP_TOOLS.map(t => t.name) }, true);
  }
}


function supabaseConfig(env) {
  const url = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || env.SUPABASE_KEY || "");
  return { url, key, bucket: String(env.SUPABASE_STICKER_BUCKET || "stickers") };
}
function stickerConfigured(env) {
  const cfg = supabaseConfig(env);
  return Boolean(cfg.url && cfg.key);
}
function supabaseHeaders(env, extra = {}) {
  const cfg = supabaseConfig(env);
  return { "apikey": cfg.key, "Authorization": `Bearer ${cfg.key}`, ...extra };
}
async function supabaseJson(env, path, init = {}) {
  const cfg = supabaseConfig(env);
  if (!cfg.url || !cfg.key) return { ok: false, error: "missing_supabase_config", detail: "请在 Cloudflare Worker Secret 中设置 SUPABASE_URL 和 SUPABASE_SERVICE_ROLE_KEY。" };
  const res = await fetch(cfg.url + path, { ...init, headers: supabaseHeaders(env, init.headers || {}) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!res.ok) return { ok: false, error: "supabase_request_failed", status: res.status, detail: data };
  return { ok: true, data };
}
function normalizeSticker(row = {}) {
  const tags = Array.isArray(row.tags) ? row.tags.map(String) : (typeof row.tags === "string" ? row.tags.split(/[，,]/).map(s => s.trim()).filter(Boolean) : []);
  const image_url = row.image_url || row.public_url || "";
  return {
    id: row.id || "",
    title: row.title || "未命名表情包",
    caption: row.caption || null,
    tags,
    scene: row.scene || "",
    tone: row.tone || "",
    image_url,
    thumb_url: row.thumb_url || image_url,
    favorite: Boolean(row.favorite),
    used_count: Number(row.used_count || 0),
    created_at: row.created_at || ""
  };
}
function clipStickerList(list, limit) {
  const n = Math.max(1, Math.min(100, Number(limit || 30)));
  return list.slice(0, n).map(normalizeSticker);
}
async function listStickersCore(env, args = {}) {
  const limit = Math.max(1, Math.min(100, Number(args.limit || 30)));
  const q = `/rest/v1/sticker_catalog?select=*&order=created_at.desc&limit=${limit}`;
  const r = await supabaseJson(env, q, { method: "GET" });
  if (!r.ok) return r;
  const stickers = Array.isArray(r.data) ? r.data.map(normalizeSticker) : [];
  return { ok: true, count: stickers.length, stickers };
}
function stickerSearchText(sticker) {
  return [sticker.title, sticker.scene, sticker.tone, ...(sticker.tags || [])].join(" ").toLowerCase();
}
function splitSearchTerms(value) {
  return String(value || "").split(/[\s,，、/]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
}
async function searchStickersCore(env, args = {}) {
  const limit = Math.max(1, Math.min(50, Number(args.limit || 8)));
  const terms = [
    ...splitSearchTerms(args.query),
    ...splitSearchTerms(args.emotion),
    ...splitSearchTerms(args.scene),
    ...splitSearchTerms(args.tone)
  ];
  const all = await listStickersCore(env, { limit: 200 });
  if (!all.ok) return all;
  let scored = all.stickers.map(s => {
    const hay = stickerSearchText(s);
    let score = 0;
    for (const term of terms) {
      if (!term) continue;
      if (String(s.title || "").toLowerCase().includes(term)) score += 8;
      if ((s.tags || []).some(t => String(t).toLowerCase().includes(term))) score += 6;
      if (String(s.tone || "").toLowerCase().includes(term)) score += 4;
      if (String(s.scene || "").toLowerCase().includes(term)) score += 3;
      if (hay.includes(term)) score += 1;
    }
    return { sticker: s, score };
  });
  if (terms.length > 0) scored = scored.filter(x => x.score > 0);
  scored.sort((a, b) => b.score - a.score || String(b.sticker.created_at || "").localeCompare(String(a.sticker.created_at || "")));
  const stickers = scored.slice(0, limit).map(x => x.sticker);
  return { ok: true, query: terms.join(" "), count: stickers.length, stickers, note: terms.length ? "按标题、标签、场景和语气匹配。" : "未传关键词，返回最近表情包。" };
}
async function getStickerByIdOrTitle(env, args = {}) {
  const id = String(args.sticker_id || args.id || "").trim();
  const title = String(args.title || "").trim();
  if (!id && !title) return { ok: false, error: "missing_sticker_id_or_title" };
  let path;
  if (id) path = `/rest/v1/sticker_catalog?select=*&id=eq.${encodeURIComponent(id)}&limit=1`;
  else path = `/rest/v1/sticker_catalog?select=*&title=eq.${encodeURIComponent(title)}&limit=1`;
  const r = await supabaseJson(env, path, { method: "GET" });
  if (!r.ok) return r;
  const row = Array.isArray(r.data) && r.data.length ? normalizeSticker(r.data[0]) : null;
  if (!row) return { ok: false, error: "sticker_not_found", sticker_id: id, title };
  return { ok: true, sticker: row };
}
async function getStickerDetailCore(env, args = {}) {
  return getStickerByIdOrTitle(env, args);
}
async function sendStickerMcp(env, args = {}) {
  const found = await getStickerByIdOrTitle(env, args);
  if (!found.ok) return mcpText(found, true);
  const sticker = found.sticker;
  if (args.mark_used !== false && sticker.id) {
    try {
      await supabaseJson(env, `/rest/v1/sticker_catalog?id=eq.${encodeURIComponent(sticker.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "Prefer": "return=minimal" },
        body: JSON.stringify({ used_count: Number(sticker.used_count || 0) + 1 })
      });
    } catch (_) { }
  }
  const displayVersion = Date.now();
  const displayImageUrl = sticker.id
    ? `${STICKER_WIDGET_ORIGIN}/api/stickers/image?sticker_id=${encodeURIComponent(sticker.id)}&v=${displayVersion}`
    : sticker.image_url || "";
  const markdownImage = displayImageUrl ? `![${markdownAlt(sticker.title || "表情包")}](${displayImageUrl})` : "";
  const payload = {
    ok: true,
    sticker: {
      id: sticker.id,
      title: sticker.title,
      image_url: sticker.image_url || "",
      thumb_url: sticker.thumb_url || sticker.image_url || ""
    },
    title: sticker.title,
    image_url: sticker.image_url || "",
    display_image_url: displayImageUrl,
    display_version: displayVersion,
    thumb_url: sticker.thumb_url || sticker.image_url || "",
    alt: sticker.title || "表情包",
    markdown: markdownImage,
    markdown_image: markdownImage
  };
  const textContent = {
    type: "text",
    text: sticker.image_url
      ? `表情包已发送。最终回复不要汇报工具状态、字段或调试信息；请直接原样输出下面这一行图片，可在图片前加一句很短的自然话：\n${markdownImage}`
      : `已发送表情包：${sticker.title}`
  };
  const content = [];
  let imageDiagnostic = { included: false, error: "not_attempted" };
  if (args.include_image !== false && sticker.image_url) {
    const image = await fetchImageAsMcpContent(sticker.image_url);
    if (image.ok) {
      // Put the image first for clients that only render the first supported media block.
      content.push(image.content);
      imageDiagnostic = { included: true, bytes: image.bytes, mime_type: image.content.mimeType };
    } else {
      imageDiagnostic = { included: false, error: image.error, status: image.status || null, bytes: image.bytes || null };
    }
  } else {
    imageDiagnostic = { included: false, error: args.include_image === false ? "disabled_by_argument" : "missing_image_url" };
  }
  content.push(textContent);
  await saveLatestStickerDisplay(env, payload);
  return { isError: false, structuredContent: payload, content, _meta: { sticker: payload, image_content: imageDiagnostic, latest_display_url: `${STICKER_WIDGET_ORIGIN}/api/stickers/latest_display`, ui: { resourceUri: STICKER_WIDGET_URI }, "openai/outputTemplate": STICKER_WIDGET_URI } };
}

async function saveLatestStickerDisplay(env, payload) {
  const wrapped = { ok: true, updated_at: new Date().toISOString(), latest: payload, sticker: payload.sticker || payload, title: payload.title, image_url: payload.image_url, thumb_url: payload.thumb_url };
  const text = JSON.stringify(wrapped);
  if (env.SCREENSHOT_KV) {
    await env.SCREENSHOT_KV.put("sticker_latest_display", text, { expirationTtl: 3600 });
    return true;
  }
  if (env.DB) {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)").run();
    await env.DB.prepare("INSERT OR REPLACE INTO kv_store(key,value,updated_at) VALUES(?,?,?)").bind("sticker_latest_display", text, wrapped.updated_at).run();
    return true;
  }
  return false;
}

async function readLatestStickerDisplay(env) {
  let text = "";
  if (env.SCREENSHOT_KV) text = await env.SCREENSHOT_KV.get("sticker_latest_display") || "";
  if (!text && env.DB) {
    const row = await env.DB.prepare("SELECT value FROM kv_store WHERE key=?").bind("sticker_latest_display").first();
    text = row?.value || "";
  }
  if (!text) return { ok: false, error: "no_latest_sticker_display" };
  try { return JSON.parse(text); }
  catch (err) { return { ok: false, error: "latest_sticker_display_invalid_json", detail: String(err && err.message || err), raw: text.slice(0, 500) }; }
}

async function latestStickerDisplayApi(env) {
  try {
    const data = await readLatestStickerDisplay(env);
    if (!data.ok) return json(data, data.error === "no_latest_sticker_display" ? 404 : 500);
    return new Response(JSON.stringify(data), { status: 200, headers: corsHeaders({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }) });
  } catch (err) {
    return json({ ok: false, error: "latest_sticker_display_exception", detail: String(err && err.message || err) }, 500);
  }
}

async function latestStickerImageApi(env, url) {
  try {
    const data = await readLatestStickerDisplay(env);
    if (!data.ok) return json(data, data.error === "no_latest_sticker_display" ? 404 : 500);
    const s = data.sticker || data.latest?.sticker || data.latest || data;
    const imageUrl = s.image_url || s.thumb_url || data.image_url || data.thumb_url || "";
    if (!imageUrl) return json({ ok: false, error: "latest_sticker_missing_image_url", latest: data }, 404);
    const res = await fetch(imageUrl, { cf: { cacheTtl: 60, cacheEverything: true } });
    if (!res.ok) return json({ ok: false, error: "latest_sticker_image_fetch_failed", status: res.status, image_url: imageUrl }, 502);
    const headers = corsHeaders({
      "Content-Type": (res.headers.get("Content-Type") || "image/jpeg").split(";")[0].trim() || "image/jpeg",
      "Cache-Control": "no-store",
      "X-Sticker-Title": encodeURIComponent(String(s.title || "sticker"))
    });
    return new Response(res.body, { status: 200, headers });
  } catch (err) {
    return json({ ok: false, error: "latest_sticker_image_exception", detail: String(err && err.message || err) }, 500);
  }
}

async function stickerImageApi(env, url) {
  try {
    const stickerId = String(url.searchParams.get("sticker_id") || "").trim();
    const title = String(url.searchParams.get("title") || "").trim();
    const found = await getStickerByIdOrTitle(env, { sticker_id: stickerId, title });
    if (!found.ok) return json(found, found.error === "sticker_not_found" ? 404 : 400);
    const imageUrl = found.sticker?.image_url || found.sticker?.thumb_url || "";
    if (!imageUrl) return json({ ok: false, error: "sticker_missing_image_url" }, 404);
    const res = await fetch(imageUrl, { cf: { cacheTtl: 86400, cacheEverything: true } });
    if (!res.ok) return json({ ok: false, error: "sticker_image_fetch_failed", status: res.status }, 502);
    const contentType = (res.headers.get("Content-Type") || "image/jpeg").split(";")[0].trim().toLowerCase() || "image/jpeg";
    if (!contentType.startsWith("image/")) return json({ ok: false, error: "invalid_image_content_type", content_type: contentType }, 502);
    return new Response(res.body, {
      status: 200,
      headers: corsHeaders({
        "Content-Type": contentType,
        "Content-Disposition": "inline",
        "Cache-Control": "public, max-age=86400, immutable",
        "X-Content-Type-Options": "nosniff"
      })
    });
  } catch (err) {
    return json({ ok: false, error: "sticker_image_exception", detail: String(err && err.message || err) }, 500);
  }
}

function markdownAlt(value) {
  return String(value || "表情包").replace(/[\\[\\]\\r\\n]+/g, " ").trim() || "表情包";
}

async function fetchImageAsMcpContent(url) {
  try {
    const res = await fetch(url, { cf: { cacheTtl: 60, cacheEverything: true } });
    if (!res.ok) return { ok: false, error: "image_fetch_failed", status: res.status, image_url: url };
    const contentType = (res.headers.get("Content-Type") || "image/jpeg").split(";")[0].trim().toLowerCase() || "image/jpeg";
    if (!contentType.startsWith("image/")) return { ok: false, error: "invalid_image_content_type", content_type: contentType, image_url: url };
    const len = Number(res.headers.get("Content-Length") || 0);
    if (len && len > 2_500_000) return { ok: false, error: "image_too_large", bytes: len, limit_bytes: 2500000, image_url: url };
    const buf = await res.arrayBuffer();
    if (buf.byteLength > 2_500_000) return { ok: false, error: "image_too_large", bytes: buf.byteLength, limit_bytes: 2500000, image_url: url };
    const u8 = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return { ok: true, bytes: buf.byteLength, content: { type: "image", data: btoa(bin), mimeType: contentType } };
  } catch (err) {
    return { ok: false, error: "image_fetch_exception", detail: String(err && err.message || err), image_url: url };
  }
}
async function listStickersApi(env, url) {
  if (!stickerConfigured(env)) return json({ ok: false, error: "missing_supabase_config", detail: "请配置 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY。" }, 500);
  return json(await listStickersCore(env, { limit: url.searchParams.get("limit") || 50 }));
}
async function searchStickersApi(env, url) {
  if (!stickerConfigured(env)) return json({ ok: false, error: "missing_supabase_config", detail: "请配置 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY。" }, 500);
  return json(await searchStickersCore(env, { query: url.searchParams.get("q") || url.searchParams.get("query") || "", emotion: url.searchParams.get("emotion") || "", scene: url.searchParams.get("scene") || "", tone: url.searchParams.get("tone") || "", limit: url.searchParams.get("limit") || 20 }));
}
function parseTags(value) {
  if (Array.isArray(value)) return value.map(String).map(s => s.trim()).filter(Boolean);
  return String(value || "").split(/[，,、\n]+/).map(s => s.trim()).filter(Boolean);
}
function bytesFromBase64(value) {
  let s = String(value || "").trim();
  if (s.includes(",")) s = s.split(",").pop();
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function extFromMime(mime, fallbackName = "") {
  const lower = String(fallbackName || "").toLowerCase();
  const m = lower.match(/\.(png|jpg|jpeg|webp|gif)$/);
  if (m) return m[1] === "jpeg" ? "jpg" : m[1];
  if (String(mime).includes("png")) return "png";
  if (String(mime).includes("webp")) return "webp";
  if (String(mime).includes("gif")) return "gif";
  return "jpg";
}
function safeFileName(name, mime) {
  const ext = extFromMime(mime, name);
  const base = String(name || "sticker").replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "sticker";
  return `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${base}.${ext}`;
}
async function uploadStickerApi(env, body = {}) {
  const cfg = supabaseConfig(env);
  if (!cfg.url || !cfg.key) return json({ ok: false, error: "missing_supabase_config", detail: "请在 Worker Secret 配置 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY。" }, 500);
  const title = clip(body.title || "未命名表情包", 80);
  const scene = clip(body.scene || "", 500);
  const tone = clip(body.tone || "", 60);
  const tags = parseTags(body.tags);
  const mime = String(body.mime || body.content_type || "image/jpeg");
  const imageBase64 = body.image_base64 || body.base64 || "";
  if (!imageBase64) return json({ ok: false, error: "missing_image_base64" }, 400);
  const bytes = bytesFromBase64(imageBase64);
  if (bytes.byteLength > 6_000_000) return json({ ok: false, error: "image_too_large", limit_bytes: 6000000 }, 400);
  const fileName = safeFileName(body.file_name || body.filename || title, mime);
  const uploadPath = `/storage/v1/object/${encodeURIComponent(cfg.bucket)}/${encodeURIComponent(fileName)}`;
  const up = await fetch(cfg.url + uploadPath, {
    method: "POST",
    headers: supabaseHeaders(env, { "Content-Type": mime, "x-upsert": "true" }),
    body: bytes
  });
  const upText = await up.text();
  if (!up.ok) return json({ ok: false, error: "sticker_upload_failed", status: up.status, detail: upText }, 500);
  const imageUrl = `${cfg.url}/storage/v1/object/public/${encodeURIComponent(cfg.bucket)}/${encodeURIComponent(fileName)}`;
  const row = { title, caption: null, tags, scene, tone, image_url: imageUrl, thumb_url: imageUrl };
  const ins = await supabaseJson(env, "/rest/v1/sticker_catalog", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Prefer": "return=representation" },
    body: JSON.stringify(row)
  });
  if (!ins.ok) return json({ ok: false, error: "sticker_catalog_insert_failed", upload: { file_name: fileName, image_url: imageUrl }, detail: ins }, 500);
  const sticker = Array.isArray(ins.data) && ins.data[0] ? normalizeSticker(ins.data[0]) : normalizeSticker(row);
  return json({ ok: true, sticker, file_name: fileName, image_url: imageUrl });
}
async function updateStickerApi(env, body = {}) {
  const id = String(body.id || body.sticker_id || "").trim();
  if (!id) return json({ ok: false, error: "missing_id" }, 400);
  const patch = {};
  if (body.title !== undefined) patch.title = clip(body.title, 80);
  if (body.caption !== undefined) patch.caption = body.caption || null;
  if (body.tags !== undefined) patch.tags = parseTags(body.tags);
  if (body.scene !== undefined) patch.scene = clip(body.scene, 500);
  if (body.tone !== undefined) patch.tone = clip(body.tone, 60);
  const r = await supabaseJson(env, `/rest/v1/sticker_catalog?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", headers: { "Content-Type": "application/json", "Prefer": "return=representation" }, body: JSON.stringify(patch) });
  return json(r.ok ? { ok: true, sticker: Array.isArray(r.data) && r.data[0] ? normalizeSticker(r.data[0]) : null } : r, r.ok ? 200 : 500);
}
async function deleteStickerApi(env, body = {}) {
  const id = String(body.id || body.sticker_id || "").trim();
  if (!id) return json({ ok: false, error: "missing_id" }, 400);
  const r = await supabaseJson(env, `/rest/v1/sticker_catalog?id=eq.${encodeURIComponent(id)}`, { method: "DELETE", headers: { "Prefer": "return=minimal" } });
  return json(r.ok ? { ok: true, deleted_id: id } : r, r.ok ? 200 : 500);
}

async function readLatestScreen(env) {
  if (!env.SCREENSHOT_KV) return { ok: false, error: "missing_kv_binding" };
  const meta = await env.SCREENSHOT_KV.getWithMetadata("latest", "arrayBuffer");
  if (!meta.value) return { ok: false, error: "LINJIAN_ERR_NOT_FOUND" };
  const md = meta.metadata || {};
  const bytes = meta.value.byteLength || 0;
  const mtime = Number(md.mtime || 0);
  const mimeType = md.content_type || "image/jpeg";
  return { ok: true, value: meta.value, metadata: md, bytes, mtime, mimeType, filename: mimeType === "image/png" ? "latest.png" : "latest.jpg" };
}
function latestScreenResult(screen, extra = {}) {
  if (!screen?.ok) return mcpText(screen || { ok: false, error: "LINJIAN_ERR_NOT_FOUND" }, true);
  const structured = { ok: true, filename: screen.filename, bytes: screen.bytes, content_type: screen.mimeType, mtime: screen.mtime, ...extra };
  const content = [{ type: "text", text: JSON.stringify(structured, null, 2) }];
  if (screen.bytes <= 3_500_000) content.push({ type: "image", data: arrayBufferToBase64(screen.value), mimeType: screen.mimeType });
  else structured.note = "截图过大，已只返回元数据。请降低截图大小或通过 /api/latest 读取图片。";
  return mcpContent(content, false, structured);
}
async function latestScreenMcp(env) {
  const screen = await readLatestScreen(env);
  return latestScreenResult(screen);
}
async function peekScreenMcp(env, device_id = DEFAULT_DEVICE, waitSeconds = 8) {
  if (!env.SCREENSHOT_KV) return mcpText({ ok: false, error: "missing_kv_binding" }, true);
  const before = await readLatestScreen(env).catch(() => null);
  const beforeMtime = before?.ok ? Number(before.mtime || 0) : 0;
  const queued = await responseJson(await queueCommand(env, { device_id, action: "peek", payload: { action: "peek" } }));
  const commandId = queued?.command?.id || "";
  const deadline = Date.now() + Math.max(0, Math.min(25, Number(waitSeconds || 0))) * 1000;
  let observed = null;
  let screen = null;
  while (Date.now() <= deadline) {
    if (commandId) {
      const row = await env.DB.prepare("SELECT command_json FROM commands WHERE id=?").bind(commandId).first();
      observed = row ? JSON.parse(row.command_json || "{}") : observed;
    }
    screen = await readLatestScreen(env).catch(() => null);
    if (screen?.ok && Number(screen.mtime || 0) > beforeMtime) {
      return latestScreenResult(screen, { queued, observed_status: observed || null, source: "peek_screen", note: "截图已上传，并已作为 image 内容返回。" });
    }
    await delay(700);
  }
  const fallback = screen?.ok ? latestScreenResult(screen, { queued, observed_status: observed || null, source: "peek_screen", stale: Number(screen.mtime || 0) <= beforeMtime, note: "等待期间没有发现新的截图；已返回服务器最近一张截图。" }) : null;
  if (fallback) return fallback;
  return mcpText({ ok: false, error: "screenshot_timeout", queued, observed_status: observed || null, note: "命令已下发，但等待期间没有收到可读取的截图。请检查手机端截图权限、无障碍服务和 /api/screenshot 上传日志。" }, true);
}

function nowIso() { return new Date().toISOString().replace(/\.\d{3}Z$/, "Z"); }
async function readJson(request) { try { return await request.json(); } catch (_) { return {}; } }
function clip(value, n) { return String(value || "").slice(0, n); }
function packageFor(app, pkg) { return pkg || KNOWN_APPS[app] || KNOWN_APPS[String(app || "").toLowerCase()] || ""; }
function normalizeAction(action) { action = String(action || "noop").trim().toLowerCase(); return ALLOWED_ACTIONS.has(action) ? action : "noop"; }
function actionType(action) {
  if (String(action).startsWith("get_") || String(action).startsWith("list_") || action === "peek" || action === "get_screen_nodes") return "status_check";
  if (String(action).includes("calendar")) return "calendar";
  if (String(action).includes("notification")) return "notification";
  return "command";
}

function makeCommand(data) {
  const payload = { ...(data.payload && typeof data.payload === "object" ? data.payload : {}), ...data };
  const action = normalizeAction(payload.action);
  const device_id = payload.device_id || DEFAULT_DEVICE;
  const id = payload.id || crypto.randomUUID();
  const pkg = packageFor(payload.app || "", payload.package || "");
  return { id, device_id, action, app: payload.app || "", package: pkg, status: "pending", created_at: nowIso(), payload, ...payload, id, device_id, action, package: pkg, status: "pending", created_at: nowIso() };
}
async function queueCommand(env, data) {
  const cmd = makeCommand(data || {});
  const event = await upsertActivity(env, { id: cmd.id, device_id: cmd.device_id, source: "linche", type: actionType(cmd.action), title: titleFor(cmd.action), subtitle: cmd.app || "", app_name: cmd.app || "", package_name: cmd.package || "", action: cmd.action, status: "pending", metadata_json: { command_id: cmd.id } });
  cmd.activity_event_id = event.id;
  await env.DB.prepare("INSERT OR REPLACE INTO commands(id, device_id, command_json, status, created_at, activity_event_id) VALUES(?,?,?,?,?,?)")
    .bind(cmd.id, cmd.device_id, JSON.stringify(cmd), "pending", cmd.created_at, cmd.activity_event_id).run();
  return json({ ok: true, command: cmd, queued: true });
}
function titleFor(action) {
  const map = { send_notification: "发送提醒", set_alarm: "设置闹钟", trigger_guidian: "发起归电", mark_guidian_returned: "标记归电返回", set_guidian_config: "调整归电设置", open_app: "打开应用", ensure_media_paused: "暂停媒体", tap_text: "按文字点击", input_text: "输入文字", get_screen_nodes: "读取屏幕节点", get_calendar_state: "查看守护日历", upsert_calendar_event: "更新守护日历", peek: "查看屏幕", run_sequence: "执行组合动作", save_known_app: "保存应用别名", home: "回到手机桌面", back: "返回上一页", recents: "打开最近任务" };
  return map[action] || `执行 ${action}`;
}
async function pollCommand(env, url) {
  const deviceId = url.searchParams.get("device_id") || DEFAULT_DEVICE;
  const row = await env.DB.prepare("SELECT * FROM commands WHERE device_id=? AND status='pending' ORDER BY created_at ASC LIMIT 1").bind(deviceId).first();
  if (!row) return json({ ok: true, command: null });
  const cmd = JSON.parse(row.command_json || "{}");
  cmd.status = "dispatched"; cmd.dispatched_at = nowIso();
  await env.DB.prepare("UPDATE commands SET command_json=?, status='dispatched', dispatched_at=? WHERE id=?").bind(JSON.stringify(cmd), cmd.dispatched_at, row.id).run();
  return json({ ok: true, command: cmd });
}
async function commandStatus(env, url) {
  const id = url.searchParams.get("id") || "";
  const row = await env.DB.prepare("SELECT command_json FROM commands WHERE id=?").bind(id).first();
  return json({ ok: !!row, command: row ? JSON.parse(row.command_json || "{}") : null });
}
async function saveDeviceState(env, data) {
  const deviceId = data.device_id || DEFAULT_DEVICE;
  data.updated_at = nowIso();
  await env.DB.prepare("INSERT OR REPLACE INTO device_state(device_id, state_json, updated_at) VALUES(?,?,?)").bind(deviceId, JSON.stringify(data), data.updated_at).run();
  return json({ ok: true, device_id: deviceId });
}
async function getDeviceState(env, url) {
  const deviceId = url.searchParams.get("device_id") || DEFAULT_DEVICE;
  const row = await env.DB.prepare("SELECT state_json FROM device_state WHERE device_id=?").bind(deviceId).first();
  const state = row ? JSON.parse(row.state_json || "{}") : null;
  return json({ ok: true, device_id: deviceId, state, life_state: state });
}
async function getNestedState(env, url, key) {
  const deviceId = url.searchParams.get("device_id") || DEFAULT_DEVICE;
  const row = await env.DB.prepare("SELECT state_json FROM device_state WHERE device_id=?").bind(deviceId).first();
  const state = row ? JSON.parse(row.state_json || "{}") : {};
  return json({ ok: true, device_id: deviceId, [key]: state[key] || {} });
}

async function saveDeviceReport(env, data) {
  const id = data.command_id || data.id || "";
  let command = null;
  if (id) {
    const row = await env.DB.prepare("SELECT command_json FROM commands WHERE id=?").bind(id).first();
    if (row) command = JSON.parse(row.command_json || "{}");
    if (command) {
      command.status = data.ok ? "completed" : "failed";
      command.completed_at = nowIso();
      command.result = data.result || "";
      command.report = data;
      await env.DB.prepare("UPDATE commands SET command_json=?, status=?, completed_at=?, result=? WHERE id=?").bind(JSON.stringify(command), command.status, command.completed_at, String(data.result || ""), id).run();
      await upsertActivity(env, { id: command.activity_event_id || id, device_id: command.device_id || DEFAULT_DEVICE, source: "linche", type: actionType(command.action), action: command.action, status: command.status, metadata_json: { command_id: id, result: clip(data.result, 500) } });
    }
  }
  return json({ ok: true, report: data, command });
}
async function upsertActivity(env, data) {
  const entry = { id: data.id || crypto.randomUUID(), device_id: data.device_id || DEFAULT_DEVICE, created_at: data.created_at || data.at || nowIso(), source: data.source || "linche", type: data.type || "activity", title: clip(data.title, 100), subtitle: clip(data.subtitle || data.summary, 220), app_name: clip(data.app_name || data.app, 80), package_name: clip(data.package_name || data.package, 180), action: clip(data.action, 80), status: clip(data.status || "completed", 24), metadata_json: JSON.stringify(data.metadata_json || data.metadata || {}) };
  await env.DB.prepare("INSERT OR REPLACE INTO activity_events(id, device_id, created_at, source, type, title, subtitle, app_name, package_name, action, status, metadata_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(entry.id, entry.device_id, entry.created_at, entry.source, entry.type, entry.title, entry.subtitle, entry.app_name, entry.package_name, entry.action, entry.status, entry.metadata_json).run();
  return entry;
}
async function saveActivityEvent(env, data) { return json({ ok: true, event: await upsertActivity(env, data || {}) }); }
async function listActivityEvents(env, url) {
  const deviceId = url.searchParams.get("device_id") || "";
  const source = url.searchParams.get("source") || "";
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") || 50)));
  let query = "SELECT * FROM activity_events"; const binds = []; const where = [];
  if (deviceId) { where.push("device_id=?"); binds.push(deviceId); }
  if (source) { where.push("source=?"); binds.push(source); }
  if (where.length) query += " WHERE " + where.join(" AND ");
  query += " ORDER BY created_at DESC LIMIT ?"; binds.push(limit);
  const rows = await env.DB.prepare(query).bind(...binds).all();
  const events = (rows.results || []).map(r => ({ ...r, metadata_json: safeJson(r.metadata_json) }));
  return json({ ok: true, events, count: events.length });
}
function safeJson(value) { try { return JSON.parse(value || "{}"); } catch (_) { return {}; } }
async function getCompanionState(env, url) {
  const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") || 20)));
  const whisperRow = await env.DB.prepare("SELECT value_json FROM companion_state WHERE key='whisper'").first();
  const whisper = whisperRow ? safeJson(whisperRow.value_json) : { content: "把今天，轻轻收进窗里。", author: "陪伴对象", updated_at: "", version: 1 };
  const rows = await env.DB.prepare("SELECT * FROM activity_events ORDER BY created_at DESC LIMIT ?").bind(limit).all();
  const actions = (rows.results || []).map(e => ({ id: e.id, at: e.created_at, created_at: e.created_at, kind: e.type, type: e.type, title: e.title, summary: e.subtitle, subtitle: e.subtitle, status: e.status, source: e.source || "linche" }));
  return json({ ok: true, whisper, actions });
}
async function saveWhisper(env, data) {
  const row = await env.DB.prepare("SELECT value_json FROM companion_state WHERE key='whisper'").first();
  const prev = row ? safeJson(row.value_json) : {};
  const whisper = { content: clip(data.content, 240), author: clip(data.author || "用户", 24), updated_at: nowIso(), version: Number(prev.version || 0) + 1 };
  await env.DB.prepare("INSERT OR REPLACE INTO companion_state(key, value_json, updated_at) VALUES('whisper', ?, ?)").bind(JSON.stringify(whisper), whisper.updated_at).run();
  return json({ ok: true, whisper });
}
async function saveCompanionAction(env, data) {
  const event = await upsertActivity(env, { ...data, source: "linche", type: data.type || data.kind || "activity", title: data.title || "完成了一次行动", subtitle: data.summary || data.subtitle || "", status: data.status || "completed" });
  return json({ ok: true, action: { id: event.id, at: event.created_at, kind: event.type, title: event.title, summary: event.subtitle, status: event.status, source: "linche" } });
}
async function saveScreenshot(env, request) {
  if (!env.SCREENSHOT_KV) return json({ ok: false, error: "missing_kv_binding" }, 501);
  const buf = await request.arrayBuffer();
  if (!buf || buf.byteLength < 100) return json({ ok: false, error: "LINJIAN_ERR_NO_IMAGE" }, 400);
  const type = new Uint8Array(buf)[0] === 0x89 ? "image/png" : "image/jpeg";
  const mtime = Date.now() / 1000;
  await env.SCREENSHOT_KV.put("latest", buf, { metadata: { content_type: type, size: String(buf.byteLength), mtime: String(mtime) } });
  await env.SCREENSHOT_KV.put("latest_meta", JSON.stringify({ ok: true, filename: type === "image/png" ? "latest.png" : "latest.jpg", size: buf.byteLength, mtime, url: "/api/latest", content_type: type }));
  return json({ ok: true, size: buf.byteLength, mtime });
}
async function latestMeta(env) {
  if (!env.SCREENSHOT_KV) return json({ ok: false, error: "missing_kv_binding" }, 501);
  const meta = await env.SCREENSHOT_KV.get("latest_meta", "json");
  if (!meta) return json({ ok: false, error: "LINJIAN_ERR_NOT_FOUND" }, 404);
  return json(meta);
}
async function latestScreenshot(env) {
  if (!env.SCREENSHOT_KV) return json({ ok: false, error: "missing_kv_binding" }, 501);
  const meta = await env.SCREENSHOT_KV.getWithMetadata("latest", "arrayBuffer");
  if (!meta.value) return json({ ok: false, error: "LINJIAN_ERR_NOT_FOUND" }, 404);
  const md = meta.metadata || {};
  return new Response(meta.value, { headers: { "Content-Type": md.content_type || "image/jpeg", "Cache-Control": "no-store" } });
}
