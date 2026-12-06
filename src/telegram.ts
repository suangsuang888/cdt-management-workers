/**
 * Telegram 机器人命令（BotFather 菜单）。
 *
 * 这个 Workers 版本原来只有「往外发通知」，没有任何接收命令的代码，
 * 所以 /help、/status 发过去石沉大海。这里补上：
 *
 *   - POST /api/telegram 接收 Telegram webhook 的 update（message / callback_query）
 *   - 只认配置的 chat（notify_tg_chat_id 或 TELEGRAM_CHAT_ID），其他 chat
 *     的消息一律静默忽略、不回（白名单就是鉴权）
 *   - /help /status /instances /check /poweron /poweroff /schedule
 *   - 开关机必须「选实例 → 二次确认」才执行，避免误触
 *   - /status 的流量与费用部分直接复用通知的 withTrafficFooter，
 *     口径与现有通知一致（当日/当月流量、配额、实例费用、账户当月账单+明细）
 *
 * Webhook 注册（用 Worker 自己存的 token，token 在 D1 里是加密存的，
 * 只有 Worker 能解密，所以注册必须由 Worker 自己调 setWebhook）：
 *   - 管理端点 POST /api/v1/settings/telegram-webhook（面板登录后调用）
 *   - 定时巡检里的 ensureTelegramWebhook() 做一次性自举：只在从未注册过
 *     时调一次 setWebhook，注册成功后记进设置，以后不再重复调。
 *     想停用就调管理端点的 delete 动作（会记 tg_webhook_disabled=1）。
 *
 * 注意：webhook 地址只能用自定义域名 https://cdt.bing.cc.cd/api/telegram。
 * CDT 账号的 *.workers.dev 全账号报 500（error 1101），不能用。
 */

import type { Env } from "./env";
import * as repo from "./repo";
import * as notify from "./notify";
import * as messages from "./messages";
import * as dns from "./dns";
import {
  keepaliveWindowDetail,
  manualAction,
  reconcileAll,
} from "./shift";
import type { KeepaliveView, ServerView } from "./repo";

/** Telegram webhook 入口（自定义域名，workers.dev 在此账号上不可用）。 */
export const TELEGRAM_WEBHOOK_URL = "https://cdt.bing.cc.cd/api/telegram";

/** 已注册的 webhook 地址（注册成功后记在这里，避免重复调 setWebhook）。 */
const TG_WEBHOOK_URL_KEY = "tg_webhook_url";
/** "1" = 用户主动停用了 webhook（管理端点 delete 动作会记这个）。 */
const TG_WEBHOOK_DISABLED_KEY = "tg_webhook_disabled";

/** 回复用 Asia/Shanghai（或设置里的 timezone）。 */
type Defer = (promise: Promise<unknown>) => void;

interface TgCtx {
  env: Env;
  config: Record<string, string>;
  token: string;
  chatId: string;
  tz: string;
  defer: Defer;
}

// ---------------------------------------------------------------------------
// Telegram update 的最小结构（只取用到的字段，其余忽略）
// ---------------------------------------------------------------------------

type AnyRow = Record<string, unknown>;

const isRow = (v: unknown): v is AnyRow =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const rowOf = (v: unknown): AnyRow => (isRow(v) ? v : {});
const strOf = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : v === null || v === undefined ? fallback : String(v);
const numOf = (v: unknown, fallback = 0): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const esc = (v: unknown): string => messages.escapeHtml(strOf(v));

// ---------------------------------------------------------------------------
// 时间（Asia/Shanghai 显示）
// ---------------------------------------------------------------------------

function fmtDateTime(ts: number, tz: string): string {
  const d = new Date(ts * 1000);
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
      .format(d)
      .replace(/\//g, "-");
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}

function fmtAgo(ts: number): string {
  if (!ts) return "未知";
  const diff = Math.floor(Date.now() / 1000) - ts;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function statusEmoji(status: string): string {
  if (status === "Running") return "🟢";
  if (status === "Stopped") return "⚪";
  if (status === "Starting" || status === "Pending" || status === "Stopping") {
    return "🟡";
  }
  return "❓";
}

function statusText(status: string, stoppedMode: string): string {
  if (status === "Stopped") {
    const m = messages.modeLabel(stoppedMode);
    return m ? `Stopped（${m}）` : "Stopped";
  }
  return status || "Unknown";
}

function regionLabel(regionId: string): string {
  const raw = strOf(regionId).trim();
  if (!raw) return "—";
  return messages.REGION_LABELS[raw] ?? raw;
}

function fmtMoney(value: unknown, currency: string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "—";
  const c = strOf(currency).trim().toUpperCase();
  const sign = messages.CURRENCY_SIGNS[c] ?? (c ? `${c} ` : "");
  return `${sign}${amount.toFixed(2)}`;
}

/** 按钮文字太长会被 Telegram 截断，截一下。 */
function btnLabel(label: string, max = 18): string {
  const t = strOf(label).trim() || "未命名";
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

// ---------------------------------------------------------------------------
// Telegram Bot API（直接调 api.telegram.org，token 只出现在 URL 里，
// 报错时用 notify.safeError 打码，绝不把 token 写进日志或返回）
// ---------------------------------------------------------------------------

async function tgApi(
  ctx: TgCtx,
  method: string,
  payload: Record<string, unknown>,
): Promise<AnyRow> {
  const url = `https://api.telegram.org/bot${ctx.token}/${method}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(notify.HTTP_TIMEOUT_MS),
  });
  const bodyText = await response.text().catch(() => "");
  let parsed: AnyRow = {};
  try {
    parsed = rowOf(JSON.parse(bodyText));
  } catch {
    parsed = {};
  }
  if (!response.ok || parsed["ok"] !== true) {
    const desc = strOf(parsed["description"]) || bodyText.slice(0, 200);
    throw new Error(
      `Telegram ${method} 失败（HTTP ${response.status}）：${desc}`,
    );
  }
  return parsed;
}

/**
 * 发消息 / 编辑消息。HTML 解析失败（400）时退回纯文本再试一次，
 * 与 notify.sendTelegram 的兜底一致。编辑内容没变时 Telegram 会报
 * "message is not modified"，这种情况直接吞掉、不报错。
 */
async function postTgMessage(
  ctx: TgCtx,
  method: "sendMessage" | "editMessageText",
  payload: Record<string, unknown>,
): Promise<AnyRow | null> {
  const html = strOf(payload["text"]);
  try {
    return await tgApi(ctx, method, {
      ...payload,
      text: notify.clip(html, notify.TG_LIMIT),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  } catch (e) {
    const msg = notify.safeError(e, ctx.config);
    if (msg.includes("message is not modified")) return null;
    if (msg.includes("HTTP 400") && payload["parse_mode"] !== undefined) {
      // HTML 解析问题：去掉 parse_mode 用纯文本来一次。
      return await tgApi(ctx, method, {
        ...payload,
        text: notify.stripTags(html),
        parse_mode: undefined,
        disable_web_page_preview: true,
      }).catch((e2) => {
        if (notify.safeError(e2, ctx.config).includes("message is not modified")) {
          return null;
        }
        throw e2;
      });
    }
    throw e;
  }
}

async function sendMessage(
  ctx: TgCtx,
  html: string,
  keyboard?: TgKeyboard,
): Promise<void> {
  const payload: Record<string, unknown> = {
    chat_id: ctx.chatId,
    text: html,
  };
  if (keyboard) payload["reply_markup"] = keyboard;
  await postTgMessage(ctx, "sendMessage", payload);
}

async function editMessage(
  ctx: TgCtx,
  messageId: number,
  html: string,
  keyboard?: TgKeyboard,
): Promise<void> {
  const payload: Record<string, unknown> = {
    chat_id: ctx.chatId,
    message_id: messageId,
    text: html,
  };
  if (keyboard) payload["reply_markup"] = keyboard;
  await postTgMessage(ctx, "editMessageText", payload);
}

async function answerCallback(
  ctx: TgCtx,
  callbackId: string,
  text?: string,
): Promise<void> {
  try {
    await tgApi(ctx, "answerCallbackQuery", {
      callback_query_id: callbackId,
      ...(text ? { text } : {}),
    });
  } catch (e) {
    // 应答失败不影响主流程（只是转圈多转一会儿）。
    console.warn("answerCallbackQuery 失败", notify.safeError(e, ctx.config));
  }
}

// ---------------------------------------------------------------------------
// Inline 键盘
// ---------------------------------------------------------------------------

type TgKeyboard = {
  inline_keyboard: { text: string; callback_data: string }[][];
};

/** 底部导航键盘：每个回复下面都带，点按钮就等于发命令。 */
function menuKeyboard(): TgKeyboard {
  return {
    inline_keyboard: [
      [
        { text: "📊 状态", callback_data: "cmd:status" },
        { text: "🖥 实例", callback_data: "cmd:instances" },
      ],
      [
        { text: "🔄 检测", callback_data: "cmd:check" },
        { text: "⏰ 定时", callback_data: "cmd:schedule" },
      ],
      [
        { text: "▶️ 开机", callback_data: "cmd:poweron" },
        { text: "⏹ 关机", callback_data: "cmd:poweroff" },
      ],
      [{ text: "📋 菜单", callback_data: "cmd:help" }],
    ],
  };
}

// ---------------------------------------------------------------------------
// 回复内容
// ---------------------------------------------------------------------------

function helpText(): string {
  return [
    "🤖 <b>CDT-Management 控制菜单</b>",
    "",
    "直接发命令，或点下面的按钮：",
    "",
    "/status — 查看最近检测状态",
    "/instances — 查看监控实例",
    "/check — 立即执行一轮检测",
    "/poweron — 选择实例开机",
    "/poweroff — 选择实例关机",
    "/schedule — 管理定时开关机",
    "/help — 显示控制菜单",
  ].join("\n");
}

function serverStatusBlock(
  s: ServerView,
  ddnsLine: string,
  tz: string,
): string {
  const emoji = statusEmoji(s.instance_status);
  return [
    `${emoji} <b>${esc(s.label || "未命名")}</b>`,
    `┃ 📦 实例：<code>${esc(s.instance_id || "—")}</code>`,
    `┃ 🌐 ＩＰ：${esc(s.public_ip || "—")}`,
    `┃ 📍 地域：${esc(regionLabel(s.region_id))}`,
    `┃ ☁️ DDNS：${ddnsLine}`,
    `┃ ${emoji} 状态：${esc(statusText(s.instance_status, s.stopped_mode))}`,
    `┃ 🕒 状态更新于：${
      s.status_checked_at
        ? `${fmtDateTime(s.status_checked_at, tz)}（${fmtAgo(s.status_checked_at)}）`
        : "未知"
    }`,
  ].join("\n");
}

/** /status：实例状态 + DDNS + 最近动态，再拼上通知同款「流量与费用」页脚。 */
async function buildStatusMessage(ctx: TgCtx): Promise<string> {
  const servers = await repo.listServers(ctx.env);
  const nowLabel = fmtDateTime(Math.floor(Date.now() / 1000), ctx.tz);
  if (servers.length === 0) {
    return (
      `📊 <b>最近检测状态</b>\n⏰ 更新时间：${nowLabel}\n\n` +
      "还没有监控实例，请先在面板里添加服务器。"
    );
  }
  const books = await dns.recordBooks(ctx.env);
  const ddnsEnabled = ctx.config["ddns_enabled"] === "1";
  const blocks = servers.map((s) => {
    let ddnsLine: string;
    if (!ddnsEnabled) {
      ddnsLine = "⏸ 未启用";
    } else {
      const recs = books.servers[s.id] ?? [];
      ddnsLine = recs.length ? esc(recs.join("、")) : "未绑定";
    }
    return serverStatusBlock(s, ddnsLine, ctx.tz);
  });
  const events = await repo.listEvents(ctx.env, 3);
  const tail = events.length
    ? `\n\n🕘 <b>最近动态</b>\n${events
        .map(
          (e) =>
            `• ${fmtDateTime(e.ts, ctx.tz).slice(5)} ${esc(notify.stripTags(e.title))}`,
        )
        .join("\n")}`
    : "";
  const head =
    `📊 <b>最近检测状态</b>\n⏰ 更新时间：${nowLabel}\n\n` +
    blocks.join("\n\n") +
    tail;
  // 复用通知的流量与费用页脚：当日/当月流量、配额、实例费用、账户账单+明细。
  const base: notify.Message = {
    kind: "status",
    title: "最近检测状态",
    titleHtml: "📊 <b>最近检测状态</b>",
    body: head,
    text: notify.stripTags(head),
  };
  const withFooter = await notify.withTrafficFooter(ctx.env, ctx.config, base);
  return withFooter.body;
}

async function buildInstancesMessage(ctx: TgCtx): Promise<string> {
  const servers = await repo.listServers(ctx.env);
  if (servers.length === 0) {
    return "🖥 <b>监控实例</b>\n\n还没有监控实例，请先在面板里添加服务器。";
  }
  const lines = servers.map((s, i) => {
    const used = s.traffic_used ?? null;
    const quota = s.quota_gb || 200;
    const pct =
      used !== null && quota > 0 ? `${((used / quota) * 100).toFixed(1)}%` : "—";
    return [
      `${i + 1}. ${statusEmoji(s.instance_status)} <b>${esc(s.label || "未命名")}</b>`,
      `   📦 实例：<code>${esc(s.instance_id || "—")}</code>`,
      `   状态：${esc(statusText(s.instance_status, s.stopped_mode))}`,
      `   🌐 ＩＰ：${esc(s.public_ip || "—")}`,
      `   📍 地域：${esc(regionLabel(s.region_id))}`,
      `   📈 流量：${used !== null ? used.toFixed(2) : "—"} / ${quota} GB（${pct}）`,
      `   💰 当月费用：${esc(fmtMoney(s.monthly_cost, s.billing_currency))}`,
    ].join("\n");
  });
  return `🖥 <b>监控实例（${servers.length} 台）</b>\n\n${lines.join("\n\n")}`;
}

async function buildScheduleMessage(ctx: TgCtx): Promise<{
  text: string;
  keyboard: TgKeyboard;
}> {
  const items = await repo.listKeepalives(ctx.env);
  if (items.length === 0) {
    return {
      text: "⏰ <b>定时开关机（保活）</b>\n\n还没有定时开关机任务，请在面板里添加。",
      keyboard: menuKeyboard(),
    };
  }
  const nowTs = Math.floor(Date.now() / 1000);
  const rows: string[] = [];
  const buttons: { text: string; callback_data: string }[][] = [];
  items.forEach((k: KeepaliveView, i: number) => {
    const [inWindow, summary] = keepaliveWindowDetail(k, nowTs, ctx.tz);
    const enabled = k.enabled === 1;
    rows.push(
      [
        `${i + 1}. ${enabled ? "✅" : "⏸"} <b>${esc(k.label || "未命名")}</b> — ${
          enabled ? "已启用" : "已停用"
        }`,
        `   🕒 ${esc(summary || "未设置窗口")}`,
        `   ${inWindow ? "▶️ 当前在窗口内" : "⏸ 当前不在窗口内"}`,
        `   🖥 实例状态：${esc(statusText(k.instance_status, k.stopped_mode))}${
          k.public_ip ? `（${esc(k.public_ip)}）` : ""
        }`,
      ].join("\n"),
    );
    buttons.push([
      {
        text: `${enabled ? "🔴 停用" : "🟢 启用"} ${btnLabel(k.label || `#${k.id}`)}`,
        callback_data: `ka:toggle:${k.id}`,
      },
    ]);
  });
  buttons.push([
    { text: "🔄 刷新", callback_data: "cmd:schedule" },
    { text: "📋 菜单", callback_data: "cmd:help" },
  ]);
  return {
    text:
      `⏰ <b>定时开关机（保活）</b>\n` +
      `⏰ 更新时间：${fmtDateTime(nowTs, ctx.tz)}\n\n${rows.join("\n\n")}`,
    keyboard: { inline_keyboard: buttons },
  };
}

// ---------------------------------------------------------------------------
// /check：先回「正在执行」，检测放后台跑完再追一条结果（reconcile 可能要
// 几十秒，不能让 Telegram 等那么久，否则它会重发 update 导致重复执行）。
// ---------------------------------------------------------------------------

async function runCheck(ctx: TgCtx): Promise<void> {
  try {
    await reconcileAll(ctx.env);
    const servers = await repo.listServers(ctx.env);
    const lines = servers.map(
      (s) =>
        `${statusEmoji(s.instance_status)} ${esc(s.label || "未命名")}：${esc(
          statusText(s.instance_status, s.stopped_mode),
        )}${s.public_ip ? `（${esc(s.public_ip)}）` : ""}`,
    );
    await sendMessage(
      ctx,
      `✅ <b>检测完成</b>\n⏰ ${fmtDateTime(Math.floor(Date.now() / 1000), ctx.tz)}\n\n${
        lines.length ? lines.join("\n") : "当前没有监控实例。"
      }`,
      menuKeyboard(),
    );
  } catch (e) {
    await sendMessage(
      ctx,
      `❌ <b>检测失败</b>\n${esc(notify.safeError(e, ctx.config))}`,
    );
  }
}

// ---------------------------------------------------------------------------
// /poweron / /poweroff：选实例 → 二次确认 → 执行
// ---------------------------------------------------------------------------

type PowerAction = "start" | "stop";

function powerVerb(action: PowerAction): string {
  return action === "start" ? "开机" : "关机";
}

async function buildPowerMenu(
  ctx: TgCtx,
  action: PowerAction,
): Promise<{ text: string; keyboard: TgKeyboard }> {
  const servers = await repo.listServers(ctx.env);
  const verb = powerVerb(action);
  if (servers.length === 0) {
    return {
      text: "还没有监控实例，请先在面板里添加服务器。",
      keyboard: menuKeyboard(),
    };
  }
  const candidates = servers.filter((s) =>
    action === "start"
      ? s.instance_status !== "Running"
      : s.instance_status === "Running",
  );
  if (candidates.length === 0) {
    return {
      text:
        action === "start"
          ? "没有可开机的实例（全部已在运行）。"
          : "没有可关机的实例（全部已停止）。",
      keyboard: menuKeyboard(),
    };
  }
  const key = action === "start" ? "on" : "off";
  const buttons = candidates.map((s) => [
    {
      text: `${btnLabel(s.label)}（${statusText(s.instance_status, s.stopped_mode)}）`,
      callback_data: `pw:${key}:${s.id}`,
    },
  ]);
  buttons.push([{ text: "❌ 取消", callback_data: "pw:cancel" }]);
  return {
    text:
      `${action === "start" ? "▶️" : "⏹"} <b>选择实例${verb}</b>\n\n` +
      "点一台，下面会再让你确认一次才会执行。",
    keyboard: { inline_keyboard: buttons },
  };
}

function powerConfirmText(s: ServerView, action: PowerAction): string {
  const verb = powerVerb(action);
  const lines = [
    `⚠️ <b>确认${verb}</b>`,
    "",
    `🖥 <b>${esc(s.label || "未命名")}</b>`,
    `┃ 📦 实例：<code>${esc(s.instance_id || "—")}</code>`,
    `┃ 🌐 ＩＰ：${esc(s.public_ip || "—")}`,
    `┃ 📍 地域：${esc(regionLabel(s.region_id))}`,
    `┃ 当前状态：${esc(statusText(s.instance_status, s.stopped_mode))}`,
  ];
  if (action === "start") {
    lines.push("┃ 💡 开机后开始按量计费。");
  } else {
    const m = messages.modeLabel(s.stop_mode);
    lines.push(`┃ 💡 关机方式：${esc(m || "默认")}`);
  }
  lines.push("", `确定要${verb}吗？`);
  return lines.join("\n");
}

function powerConfirmKeyboard(action: PowerAction, serverId: number): TgKeyboard {
  const key = action === "start" ? "on_ok" : "off_ok";
  const verb = powerVerb(action);
  return {
    inline_keyboard: [
      [
        { text: `✅ 确认${verb}`, callback_data: `pw:${key}:${serverId}` },
        { text: "❌ 取消", callback_data: "pw:cancel" },
      ],
    ],
  };
}

async function runPowerAction(
  ctx: TgCtx,
  serverId: number,
  action: PowerAction,
): Promise<void> {
  const verb = powerVerb(action);
  const server = await repo.getServer(ctx.env, serverId);
  if (!server) {
    await sendMessage(ctx, "❌ 服务器不存在，可能已被删除。");
    return;
  }
  try {
    const result = await manualAction(ctx.env, serverId, action);
    const target = result.target_status ?? (action === "start" ? "Running" : "Stopped");
    const current = result.instance_status ?? server.instance_status ?? "";
    const lines = [
      result.duplicate
        ? `ℹ️ <b>已有进行中的${verb}任务</b>`
        : `✅ <b>已下发${verb}指令</b>`,
      "",
      `🖥 ${esc(server.label || "未命名")}`,
      `┃ 🎯 目标状态：${esc(target)}`,
      `┃ 📌 当前状态：${esc(current)}`,
      "┃ 下一轮检测会确认结果。",
    ];
    if (result.managed_note) {
      lines.push(
        `┃ ⚠️ 注意：该实例由${esc(result.managed_note)}托管，下一轮同步可能会把它纠正回原状态。`,
      );
    }
    await sendMessage(ctx, lines.join("\n"), menuKeyboard());
  } catch (e) {
    await sendMessage(
      ctx,
      `❌ <b>${verb}失败</b>\n${esc(notify.safeError(e, ctx.config))}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 命令分发（message）
// ---------------------------------------------------------------------------

interface Responder {
  send(html: string, keyboard?: TgKeyboard): Promise<void>;
  edit(html: string, keyboard?: TgKeyboard): Promise<void>;
}

async function dispatchCommand(
  ctx: TgCtx,
  cmd: string,
  r: Responder,
): Promise<void> {
  switch (cmd) {
    case "help":
    case "start":
      await r.edit(helpText(), menuKeyboard());
      return;
    case "status":
      await r.edit(await buildStatusMessage(ctx), menuKeyboard());
      return;
    case "instances":
      await r.edit(await buildInstancesMessage(ctx), menuKeyboard());
      return;
    case "check":
      await r.edit("🔄 <b>正在执行一轮检测</b>，请稍候…");
      ctx.defer(runCheck(ctx));
      return;
    case "poweron": {
      const menu = await buildPowerMenu(ctx, "start");
      await r.edit(menu.text, menu.keyboard);
      return;
    }
    case "poweroff": {
      const menu = await buildPowerMenu(ctx, "stop");
      await r.edit(menu.text, menu.keyboard);
      return;
    }
    case "schedule": {
      const page = await buildScheduleMessage(ctx);
      await r.edit(page.text, page.keyboard);
      return;
    }
    default:
      await r.send(
        `未知命令 <code>/${esc(cmd)}</code>，试试 /help 查看控制菜单。`,
        menuKeyboard(),
      );
  }
}

async function handleMessage(ctx: TgCtx, msg: AnyRow): Promise<void> {
  const chat = rowOf(msg["chat"]);
  if (String(numOf(chat["id"])) !== ctx.chatId) return; // 不是配置的 chat：静默忽略
  const text = strOf(msg["text"]).trim();
  if (!text.startsWith("/")) return; // 非命令文本：不回
  const cmdRaw = text.split(/\s+/)[0] ?? "";
  const cmd = cmdRaw.slice(1).split("@")[0]?.toLowerCase() ?? "";
  if (!cmd) return;
  const r: Responder = {
    send: (html, keyboard) => sendMessage(ctx, html, keyboard),
    // 从消息触发的命令没有可编辑的消息，edit 直接发新消息。
    edit: (html, keyboard) => sendMessage(ctx, html, keyboard),
  };
  try {
    await dispatchCommand(ctx, cmd, r);
  } catch (e) {
    console.error(`telegram 命令 /${cmd} 失败`, notify.safeError(e, ctx.config));
    await sendMessage(ctx, `❌ 命令执行失败：${esc(notify.safeError(e, ctx.config))}`);
  }
}

// ---------------------------------------------------------------------------
// 回调分发（callback_query：inline 键盘）
// ---------------------------------------------------------------------------

async function handleCallback(ctx: TgCtx, cq: AnyRow): Promise<void> {
  const callbackId = strOf(cq["id"]);
  const data = strOf(cq["data"]);
  const fromMsg = rowOf(cq["message"]);
  const chat = rowOf(fromMsg["chat"]);
  const messageId = numOf(fromMsg["message_id"]);
  let answered = false;
  const answer = async (text?: string): Promise<void> => {
    if (answered) return;
    answered = true;
    await answerCallback(ctx, callbackId, text);
  };
  try {
    if (String(numOf(chat["id"])) !== ctx.chatId || !messageId) {
      await answer();
      return;
    }
    const r: Responder = {
      send: (html, keyboard) => sendMessage(ctx, html, keyboard),
      edit: (html, keyboard) => editMessage(ctx, messageId, html, keyboard),
    };
    const parts = data.split(":");
    const kind = parts[0] ?? "";
    if (kind === "cmd") {
      // 菜单按钮：效果等同于发命令（在原消息上改写展示）。
      await answer();
      const cmd = parts[1] ?? "";
      await dispatchCommand(ctx, cmd, r);
      return;
    }
    if (kind === "pw") {
      const step = parts[1] ?? "";
      if (step === "cancel") {
        await answer("已取消");
        await r.edit("已取消。", menuKeyboard());
        return;
      }
      const serverId = Number(parts[2] ?? "");
      if (!Number.isInteger(serverId) || serverId <= 0) {
        await answer("参数不对");
        return;
      }
      if (step === "on" || step === "off") {
        const action: PowerAction = step === "on" ? "start" : "stop";
        const server = await repo.getServer(ctx.env, serverId);
        if (!server) {
          await answer("服务器不存在");
          await r.edit("❌ 服务器不存在，可能已被删除。", menuKeyboard());
          return;
        }
        await answer();
        await r.edit(
          powerConfirmText(server, action),
          powerConfirmKeyboard(action, serverId),
        );
        return;
      }
      if (step === "on_ok" || step === "off_ok") {
        const action: PowerAction = step === "on_ok" ? "start" : "stop";
        const verb = powerVerb(action);
        await answer(`正在${verb}…`);
        await r.edit(`⏳ 已确认${verb}，正在下发指令…`);
        ctx.defer(runPowerAction(ctx, serverId, action));
        return;
      }
      await answer();
      return;
    }
    if (kind === "ka") {
      if (parts[1] === "toggle") {
        const keepaliveId = Number(parts[2] ?? "");
        if (!Number.isInteger(keepaliveId) || keepaliveId <= 0) {
          await answer("参数不对");
          return;
        }
        const item = await repo.getKeepalive(ctx.env, keepaliveId);
        if (!item) {
          await answer("任务不存在");
          return;
        }
        const next = item.enabled !== 1;
        await repo.setKeepaliveEnabled(ctx.env, keepaliveId, next);
        await answer(next ? "已启用" : "已停用");
        const page = await buildScheduleMessage(ctx);
        await r.edit(page.text, page.keyboard);
        return;
      }
      await answer();
      return;
    }
    await answer();
  } catch (e) {
    console.error(
      `telegram 回调 ${data} 失败`,
      notify.safeError(e, ctx.config),
    );
    await answer("执行失败");
  } finally {
    if (!answered) await answer();
  }
}

// ---------------------------------------------------------------------------
// 入口：POST /api/telegram 调这个
// ---------------------------------------------------------------------------

export async function handleTelegramUpdate(
  env: Env,
  update: unknown,
  defer: Defer,
): Promise<void> {
  const config = await repo.getSettings(env);
  const token = notify.telegramToken(env, config);
  const chatId = notify.telegramChatId(env, config);
  if (!token || !chatId) return; // Telegram 没配好：静默忽略
  const ctx: TgCtx = {
    env,
    config,
    token,
    chatId,
    tz: config["timezone"] || "Asia/Shanghai",
    defer,
  };
  const row = isRow(update) ? update : null;
  if (!row) return;
  const cq = rowOf(row["callback_query"]);
  if (Object.keys(cq).length) {
    await handleCallback(ctx, cq);
    return;
  }
  const msg = rowOf(row["message"]);
  if (Object.keys(msg).length) {
    await handleMessage(ctx, msg);
  }
}

// ---------------------------------------------------------------------------
// Webhook 管理（管理端点 + 定时自举共用；token 只在 Worker 内使用）
// ---------------------------------------------------------------------------

async function tgConfig(env: Env): Promise<{
  config: Record<string, string>;
  token: string;
  chatId: string;
}> {
  const config = await repo.getSettings(env);
  return {
    config,
    token: notify.telegramToken(env, config),
    chatId: notify.telegramChatId(env, config),
  };
}

export async function getWebhookInfo(env: Env): Promise<AnyRow> {
  const { config, token } = await tgConfig(env);
  if (!token) throw new Error("Telegram token 未配置");
  const ctx: TgCtx = {
    env,
    config,
    token,
    chatId: "",
    tz: "Asia/Shanghai",
    defer: () => undefined,
  };
  return tgApi(ctx, "getWebhookInfo", {});
}

export async function registerWebhook(env: Env, url: string): Promise<AnyRow> {
  const { config, token } = await tgConfig(env);
  if (!token) throw new Error("Telegram token 未配置");
  const ctx: TgCtx = {
    env,
    config,
    token,
    chatId: "",
    tz: "Asia/Shanghai",
    defer: () => undefined,
  };
  const result = await tgApi(ctx, "setWebhook", {
    url,
    allowed_updates: ["message", "callback_query"],
  });
  await repo.setSettings(env, {
    [TG_WEBHOOK_URL_KEY]: url,
    [TG_WEBHOOK_DISABLED_KEY]: "0",
  });
  return result;
}

export async function deleteWebhook(env: Env): Promise<AnyRow> {
  const { config, token } = await tgConfig(env);
  if (!token) throw new Error("Telegram token 未配置");
  const ctx: TgCtx = {
    env,
    config,
    token,
    chatId: "",
    tz: "Asia/Shanghai",
    defer: () => undefined,
  };
  const result = await tgApi(ctx, "deleteWebhook", { drop_pending_updates: false });
  await repo.setSettings(env, {
    [TG_WEBHOOK_URL_KEY]: "",
    [TG_WEBHOOK_DISABLED_KEY]: "1",
  });
  return result;
}

/**
 * 定时巡检里调一次：Telegram 已启用、且从未注册过 webhook 时，
 * 用 Worker 自己存的 token 把 webhook 注册到自定义域名。
 * 注册成功就记进设置，以后不再重复调；失败只记日志，下分钟再试。
 * 用户主动停用（管理端点 delete）后不再自动注册。
 */
export async function ensureTelegramWebhook(env: Env): Promise<{
  registered: boolean;
  reason: string;
}> {
  if (env.CDT_DRY_RUN === "1") {
    return { registered: false, reason: "dry-run 跳过" };
  }
  const { config, token, chatId } = await tgConfig(env);
  if (config["notify_tg_enabled"] !== "1") {
    return { registered: false, reason: "telegram 未启用" };
  }
  if (!token || !chatId) {
    return { registered: false, reason: "token 或 chat 未配置" };
  }
  if ((await repo.getSetting(env, TG_WEBHOOK_DISABLED_KEY)) === "1") {
    return { registered: false, reason: "用户已停用" };
  }
  const current = await repo.getSetting(env, TG_WEBHOOK_URL_KEY);
  if (current) {
    return { registered: false, reason: `已注册：${current}` };
  }
  try {
    await registerWebhook(env, TELEGRAM_WEBHOOK_URL);
    console.info(`telegram webhook 已注册：${TELEGRAM_WEBHOOK_URL}`);
    return { registered: true, reason: TELEGRAM_WEBHOOK_URL };
  } catch (e) {
    console.warn(
      "telegram webhook 自举注册失败",
      notify.safeError(e, config),
    );
    return { registered: false, reason: `注册失败：${notify.safeError(e, config)}` };
  }
}
