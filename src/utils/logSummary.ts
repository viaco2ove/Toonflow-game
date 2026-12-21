/**
 * 日志摘要工具（2026-12-21）。
 *
 * 背景：后端有几处日志把**整份大对象**直接 dump 出来：
 * - 语音预览失败时 dump 整个 AxiosError（含 base64 参考音频，单行近 1MB）；
 * - 编排器每轮 dump 整张角色表 JSON（十几个人就几十 KB）。
 * 经 logger.ts 的 JSON.stringify 落到文件里，一天能撑到几十 MB（实测 79.5MB/天，
 * 其中 64% 是语音预览那两条）。
 *
 * 做法：**默认只打摘要，完整载荷交给开关按需打印**
 * （见 DebugLogUtil.isVerbosePayloadEnabled —— 写 <日志目录>/.verbose_payload 即时生效）。
 * 这样既压住了日志体积，又不会把排障能力一起砍掉。
 *
 * 本模块刻意做成**零依赖纯函数**：既方便单测，也不会引入循环依赖。
 */

/**
 * 估算载荷体积（只算长度，不打印内容）。
 *
 * 用途：日志里只报「请求体多大 / 响应体多大」，而不是把 base64 整段写进日志。
 * 返回 -1 表示无法估算（JSON.stringify 失败）。
 */
export function payloadSize(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.length;
  try {
    const s = JSON.stringify(value);
    return s ? s.length : 0;
  } catch {
    return -1;
  }
}

/** 提取字符串（去掉首尾空白）。 */
function str(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

/**
 * 把错误压成可读摘要（面向 Axios 错误）。
 *
 * 保留排障真正要看的字段：错误码 / HTTP 状态 / statusText / requestId / URL /
 * 请求体与响应体体积；**不保留**原始报文（那正是体积炸弹）。
 *
 * @param isAxiosError 判断是否为 Axios 错误的回调（避免本模块依赖 axios）。
 */
export function summarizeAxiosError(err: unknown, isAxiosError: (e: unknown) => boolean): Record<string, unknown> {
  const axiosErr = isAxiosError(err) ? (err as any) : null;
  const headers = axiosErr?.response?.headers as Record<string, unknown> | undefined;
  return {
    name: err instanceof Error ? err.name : typeof err,
    message: err instanceof Error ? err.message : String(err),
    code: axiosErr?.code || (err as any)?.code || "",
    httpStatus: axiosErr?.response?.status ?? null,
    statusText: axiosErr?.response?.statusText || "",
    method: axiosErr?.config?.method || "",
    url: axiosErr?.config?.url || "",
    requestId: headers?.["x-acs-request-id"] || headers?.["x-request-id"] || "",
    requestBytes: payloadSize(axiosErr?.config?.data),
    responseBytes: payloadSize(axiosErr?.response?.data),
  };
}

/** 角色清单里我们关心的字段（其余字段不进日志）。 */
type RoleLike = { name?: unknown; roleType?: unknown };

/**
 * 角色清单摘要。
 *
 * 用途：编排器每轮都会算一次角色表，原来整份 JSON 进日志（每个角色带 description /
 * 参数卡，十几个人几十 KB，一会话两行 → 一天 10MB）。
 * 摘要只留「数量 + 类型分布 + 名字」，排障时仍然能看清角色构成。
 */
export function summarizeRoleList(roles: RoleLike[] | null | undefined): string {
  const list = Array.isArray(roles) ? roles : [];
  const types: Record<string, number> = {};
  const names: string[] = [];
  for (const role of list) {
    const roleType = str(role?.roleType) || "unknown";
    types[roleType] = (types[roleType] || 0) + 1;
    names.push(`${str(role?.name) || "?"}[${roleType}]`);
  }
  return JSON.stringify({ count: list.length, types, names });
}
