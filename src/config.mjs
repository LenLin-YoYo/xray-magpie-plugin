// 插件选项规范化。所有选项都来自 magpie 的 plugins.json（页面通过
// magpie.options.set 写入），环境变量只作为「选项未设置」时的兜底。

export const DEFAULTS = {
  configPath: "/usr/local/etc/xray/config.json",
  serviceName: "xray.service",
  xrayBin: "/usr/local/bin/xray",
  publicHost: "",
  tunnelUrlEndpoint: "",
  logLines: 20,
  subscriptionBase: "",
  subscriptionPort: 18080,
}

const SERVICE_RE = /^[A-Za-z0-9_.@-]+$/

function str(v) {
  return v === undefined || v === null ? "" : String(v).trim()
}

function pick(raw, key, envKey, env) {
  if (Object.prototype.hasOwnProperty.call(raw, key)) return raw[key]
  if (env && env[envKey] !== undefined && env[envKey] !== "") return env[envKey]
  return DEFAULTS[key]
}

function cleanHost(v) {
  let s = str(v)
  if (!s) return ""
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
  s = s.split("/")[0].trim()
  return s
}

function cleanBaseUrl(v) {
  let s = str(v)
  if (!s) return ""
  if (!/^https?:\/\//i.test(s)) throw new Error("subscriptionBase 必须以 http:// 或 https:// 开头（留空则关闭）")
  s = s.replace(/\/+$/, "")
  try {
    const u = new URL(s)
    if (!u.host) throw new Error("缺少主机名")
  } catch (e) {
    throw new Error(`subscriptionBase 无效：${(e && e.message) || e}`)
  }
  if (s.includes("\0")) throw new Error("subscriptionBase 含有非法字符")
  return s
}

export function normalizeConfig(raw = {}, env = process.env) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}

  const configPath = str(pick(r, "configPath", "XRAY_CONFIG_PATH", env))
  if (!configPath) throw new Error("configPath 不能为空")
  if (!configPath.startsWith("/")) throw new Error("configPath 必须是绝对路径")
  if (configPath.includes("\0")) throw new Error("configPath 含有非法字符")

  const serviceName = str(pick(r, "serviceName", "XRAY_SERVICE_NAME", env))
  if (!serviceName) throw new Error("serviceName 不能为空")
  if (!SERVICE_RE.test(serviceName)) {
    throw new Error("serviceName 只能包含字母、数字、点、下划线、@、-（例如 xray.service）")
  }

  const xrayBin = str(pick(r, "xrayBin", "XRAY_BIN", env))
  if (!xrayBin) throw new Error("xrayBin 不能为空")
  if (xrayBin.includes("\0")) throw new Error("xrayBin 含有非法字符")

  const publicHost = cleanHost(pick(r, "publicHost", "XRAY_PUBLIC_HOST", env))

  const tunnelUrlEndpoint = str(pick(r, "tunnelUrlEndpoint", "XRAY_TUNNEL_URL_ENDPOINT", env))
  if (tunnelUrlEndpoint && !/^https?:\/\//i.test(tunnelUrlEndpoint)) {
    throw new Error("tunnelUrlEndpoint 必须以 http:// 或 https:// 开头（留空则关闭）")
  }

  const rawLines = Number(pick(r, "logLines", "XRAY_LOG_LINES", env))
  const logLines = Number.isFinite(rawLines) ? Math.min(100, Math.max(0, Math.trunc(rawLines))) : DEFAULTS.logLines

  const subscriptionBase = cleanBaseUrl(pick(r, "subscriptionBase", "XRAY_SUBSCRIPTION_BASE", env))
  const rawSubPort = Number(pick(r, "subscriptionPort", "XRAY_SUBSCRIPTION_PORT", env))
  const subscriptionPort =
    Number.isFinite(rawSubPort) && rawSubPort >= 1 && rawSubPort <= 65535
      ? Math.trunc(rawSubPort)
      : DEFAULTS.subscriptionPort

  return {
    configPath,
    serviceName,
    xrayBin,
    publicHost,
    tunnelUrlEndpoint,
    logLines,
    subscriptionBase,
    subscriptionPort,
  }
}
