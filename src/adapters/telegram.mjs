// dsh-notifier adapter: telegram
// POST https://api.telegram.org/bot<TOKEN>/sendMessage，纯文本发送（不设 parse_mode，
// 对任意 markdown/普通文本最稳）。配置：botToken（@BotFather 获取，secret）+ chatId。

import { postJson, responseJson, str, num, NotifyError, ERROR_CODES } from './_shared.mjs'

export const type = 'telegram'

const DEFAULT_API_BASE = 'https://api.telegram.org'

/**
 * 构造 Telegram bold entity；Bot API 的 offset/length 以 UTF-16 码元为单位
 * （即 JS string 的索引/length 语义）。越界、非整数或劈开代理对的区间返回 null。
 */
function boldEntityWithin(text, range) {
  if (range === null || typeof range !== 'object') return null
  const { offset, length } = range
  if (!Number.isInteger(offset) || !Number.isInteger(length)) return null
  if (offset < 0 || length <= 0 || offset + length > text.length) return null
  const end = offset + length
  const splitsPair = (index) => index > 0 && index < text.length
    && text.charCodeAt(index - 1) >= 0xD800 && text.charCodeAt(index - 1) <= 0xDBFF
    && text.charCodeAt(index) >= 0xDC00 && text.charCodeAt(index) <= 0xDFFF
  if (splitsPair(offset) || splitsPair(end)) return null
  return { type: 'bold', offset, length }
}

/** 校验并归一化配置；缺失抛中文指引。 */
export function resolve(cfg = {}) {
  const botToken = str(cfg.botToken)
  const chatId = str(cfg.chatId)
  const missing = []
  if (botToken === '') missing.push('botToken（Telegram Bot Token，@BotFather 获取）')
  if (chatId === '') missing.push('chatId（接收者的 chat id，可向 @userinfobot 查询）')
  if (missing.length > 0) {
    throw new NotifyError(`telegram 未配置：${missing.join('、')} 未填写`, ERROR_CODES.NOT_CONFIGURED)
  }
  const apiBase = (str(cfg.apiBase) || DEFAULT_API_BASE).replace(/\/+$/, '')
  return { botToken, chatId, apiBase, timeoutMs: num(cfg.timeoutMs, 10000, 1000, 60000) }
}

/**
 * 发送一条通知到指定 chat。msg.silent（路由覆盖）映射为原生 disable_notification：静默送达不响铃。
 * 可选 format.boldRange 仅通过 entities 加粗（不设置 parse_mode，不解析 Markdown）。
 * @param {object} resolved - resolve() 返回值。
 * @param {object} msg - 归一化消息。
 * @param {{ boldRange?: { offset: number, length: number } }} [format] - UTF-16 码元区间。
 */
export async function send(resolved, msg, format) {
  const url = `${resolved.apiBase}/bot${resolved.botToken}/sendMessage`
  const text = msg.title.length > 0 ? `${msg.title}\n\n${msg.content}` : msg.content
  const bold = boldEntityWithin(text, format?.boldRange)
  const body = {
    chat_id: resolved.chatId,
    text,
    disable_web_page_preview: true,
    ...(bold === null ? {} : { entities: [bold] }),
    ...(msg.silent === true ? { disable_notification: true } : {}),
  }
  const response = await postJson(url, body, { timeoutMs: resolved.timeoutMs, channel: 'telegram' })
  const payload = await responseJson(response, 'telegram', { requireKey: 'ok', successValue: true })
  if (payload?.result === undefined) {
    throw new NotifyError('telegram 返回格式异常：缺少 result', ERROR_CODES.API_ERROR)
  }
}
