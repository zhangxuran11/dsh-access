/**
 * hub 连接的持久化配置与 token 凭证缝。
 *
 * 配置只保存「连哪里、用什么名字」：host / port / name / savedAt。token 默认
 * 走 `ctx.get('credentials')`（键 `DSH_ACCESS_AGENT_TOKEN`），不进配置文件。
 * 凭证服务不可用或写入失败时**显式降级**为把 token 明文写进同一个 JSON，并
 * 标 `tokenInFile: true`、打警告日志——绝不静默把秘密落到磁盘。
 *
 * 所有读写都容错：文件不存在、JSON 损坏或关键字段缺失一律当作「未配置」，
 * 不向插件加载路径抛错。
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 配置文件名。 */
export const HUB_CONFIG_FILENAME = 'dsh-access.hub.json'
/** 凭证缝里的 token 键名。 */
export const AGENT_TOKEN_REF = 'DSH_ACCESS_AGENT_TOKEN'
/** 未指定 name 时使用的默认主机名（与 agent-link 的默认一致）。 */
export const DEFAULT_HUB_NAME = 'dsh-access-host'

/**
 * 解析配置文件路径：优先插件拿到的 profile 目录，其次 `$DSH_PROFILE_DIR`，
 * 最后退回 `~/.dsh`。
 *
 * `DSH_PROFILE_DIR` 是启动器给 shell 工具设置的，Host 进程可能继承到别的值
 * （例如在 desktop 里再启动一个 web profile 时），所以运行中的插件必须优先用
 * `profileContext.dir`。
 * @param env - 读取环境变量的映射，测试可注入。
 * @param profileDir - 当前 profile 目录（来自 profileContext），可省略。
 * @returns 绝对路径。
 */
export function resolveHubConfigPath(env = process.env, profileDir = '') {
  const fromService = typeof profileDir === 'string' ? profileDir.trim() : ''
  const fromEnv = typeof env?.DSH_PROFILE_DIR === 'string' ? env.DSH_PROFILE_DIR.trim() : ''
  const dir = fromService !== '' ? fromService : fromEnv
  return dir
    ? join(dir, HUB_CONFIG_FILENAME)
    : join(homedir(), '.dsh', HUB_CONFIG_FILENAME)
}

/**
 * 把磁盘上的原始 JSON 规整成可用的配置；不合法时返回 null。
 * 只有 host + port 是重连必需的，name / savedAt 缺失按默认值处理。
 * `secure` 是可选的显式传输开关：true → wss，false → ws；缺省时由
 * agent-link 按端口推断（443 → wss），避免只靠端口猜。
 * token 只在 `tokenInFile === true` 时承认，避免误用来源不明的字段。
 * @param raw - 解析后的 JSON 值。
 * @returns {null | {host: string, port: number, name: string|undefined, savedAt: string|undefined, secure?: boolean, token?: string, tokenInFile?: true}}
 */
export function normalizeHubConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const host = typeof raw.host === 'string' ? raw.host.trim() : ''
  const port = raw.port
  if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) return null

  const config = {
    host,
    port,
    name: typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : undefined,
    savedAt: typeof raw.savedAt === 'string' && raw.savedAt !== '' ? raw.savedAt : undefined,
  }
  if (typeof raw.secure === 'boolean') config.secure = raw.secure
  if (raw.tokenInFile === true && typeof raw.token === 'string' && raw.token !== '') {
    config.token = raw.token
    config.tokenInFile = true
  }
  return config
}

/**
 * 读配置。文件不存在 / 读失败 / JSON 损坏 / 字段缺失都返回 null。
 * @param options.path - 覆盖默认路径（测试用）。
 * @param options.log - 警告日志出口。
 * @returns 规整后的配置或 null。
 */
export async function readHubConfig({ path, profileDir, log } = {}) {
  const file = path ?? resolveHubConfigPath(process.env, profileDir)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      log?.warn?.(`[dsh-access] 读取 hub 配置失败（按未配置处理）: ${error?.message ?? error}`)
    }
    return null
  }

  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    log?.warn?.(`[dsh-access] hub 配置损坏（按未配置处理）: ${error?.message ?? error}`)
    return null
  }

  const config = normalizeHubConfig(raw)
  if (!config) {
    log?.warn?.('[dsh-access] hub 配置缺少有效的 host/port（按未配置处理）')
    return null
  }
  return config
}

/**
 * 原子写配置（先写同目录临时文件再 rename）。目录不存在则创建。
 * @param config - 至少含 host / port；name 缺省补默认名。
 * @param options.path - 覆盖默认路径（测试用）。
 * @returns 实际落盘的文档（含新 savedAt；降级时含 token）。
 */
export async function writeHubConfig(config, { path, profileDir } = {}) {
  const file = path ?? resolveHubConfigPath(process.env, profileDir)
  const normalized = normalizeHubConfig({
    ...config,
    name: config?.name ?? DEFAULT_HUB_NAME,
    savedAt: new Date().toISOString(),
  })
  if (!normalized) throw new Error('hub 配置缺少有效的 host/port')

  const document = {
    host: normalized.host,
    port: normalized.port,
    name: normalized.name ?? DEFAULT_HUB_NAME,
    savedAt: normalized.savedAt,
  }
  if (typeof normalized.secure === 'boolean') document.secure = normalized.secure
  if (normalized.tokenInFile) {
    document.token = normalized.token
    document.tokenInFile = true
  }

  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
  return document
}

/**
 * 删除配置文件；文件本来就不存在时视为成功。
 * @param options.path - 覆盖默认路径（测试用）。
 * @param options.log - 警告日志出口。
 */
export async function deleteHubConfig({ path, profileDir, log } = {}) {
  const file = path ?? resolveHubConfigPath(process.env, profileDir)
  try {
    await unlink(file)
    return { removed: true }
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed: false }
    log?.warn?.(`[dsh-access] 删除 hub 配置失败: ${error?.message ?? error}`)
    throw error
  }
}

/** 取凭证服务；不可用时返回 null，绝不抛错。 */
function credentialStore(ctx) {
  try {
    const store = ctx?.get?.('credentials')
    return store && typeof store.resolve === 'function' ? store : null
  } catch {
    return null
  }
}

/** 凭证服务是否可用（供启动流程决定要不要等它挂载）。 */
export function credentialsAvailable(ctx) {
  return credentialStore(ctx) !== null
}

/**
 * 读 token：优先凭证服务，其次 `tokenInFile` 的文件降级。
 * @param ctx - 插件上下文。
 * @param config - 已读出的配置。
 * @param options.log - 警告日志出口。
 * @returns {{token: string, source: 'credentials'|'file'} | undefined}
 */
export async function resolveHubToken(ctx, config, { log = console } = {}) {
  const store = credentialStore(ctx)
  if (store) {
    try {
      const hit = await store.resolve(AGENT_TOKEN_REF)
      if (typeof hit?.value === 'string' && hit.value !== '') {
        return { token: hit.value, source: 'credentials' }
      }
    } catch (error) {
      log?.warn?.(`[dsh-access] 读取凭证 ${AGENT_TOKEN_REF} 失败: ${error?.message ?? error}`)
    }
  }

  if (config?.tokenInFile === true && typeof config.token === 'string' && config.token !== '') {
    log?.warn?.(
      `[dsh-access] 使用配置文件里的 ${AGENT_TOKEN_REF}（凭证服务不可用或未保存 token，属于降级存储）`,
    )
    return { token: config.token, source: 'file' }
  }
  return undefined
}

/**
 * 保存 token：先试凭证服务；不可用或写入失败时降级为让调用方写进配置文件。
 * 返回的 `tokenInFile` 必须传给 {@link writeHubConfig}，否则降级就白降了。
 * @param ctx - 插件上下文。
 * @param token - 非空 token；空值不保存。
 * @param options.log - 警告日志出口。
 * @returns {{stored: boolean, tokenInFile: boolean, source: 'credentials'|'file'|'none'}}
 */
export async function storeHubToken(ctx, token, { log = console } = {}) {
  if (typeof token !== 'string' || token === '') {
    return { stored: false, tokenInFile: false, source: 'none' }
  }

  const store = credentialStore(ctx)
  if (store && typeof store.set === 'function') {
    try {
      await store.set(AGENT_TOKEN_REF, token)
      return { stored: true, tokenInFile: false, source: 'credentials' }
    } catch (error) {
      log?.warn?.(
        `[dsh-access] 写入凭证 ${AGENT_TOKEN_REF} 失败，降级为写入 hub 配置文件（token 将明文落盘）: ${error?.message ?? error}`,
      )
      return { stored: true, tokenInFile: true, source: 'file' }
    }
  }

  log?.warn?.(
    `[dsh-access] 凭证服务不可用，降级为写入 hub 配置文件（${AGENT_TOKEN_REF} 将明文落盘）`,
  )
  return { stored: true, tokenInFile: true, source: 'file' }
}

/**
 * 清除凭证服务里的 token。凭证服务不可用时不报警（token 本来就在文件里，
 * 由 {@link deleteHubConfig} 一并删除）；可用但删除失败则明确告警。
 * @param ctx - 插件上下文。
 * @param options.log - 警告日志出口。
 * @returns {{cleared: boolean, reason?: string}}
 */
export async function clearHubToken(ctx, { log = console } = {}) {
  const store = credentialStore(ctx)
  if (!store || typeof store.unset !== 'function') {
    return { cleared: false, reason: 'credentials-unavailable' }
  }
  try {
    await store.unset(AGENT_TOKEN_REF)
    return { cleared: true }
  } catch (error) {
    log?.warn?.(`[dsh-access] 删除凭证 ${AGENT_TOKEN_REF} 失败: ${error?.message ?? error}`)
    return { cleared: false, reason: 'unset-failed' }
  }
}

/**
 * `forget` 语义：删除配置文件（含降级 token）并清除凭证缝 token。
 * @param ctx - 插件上下文。
 * @param options.path - 覆盖默认路径（测试用）。
 * @param options.log - 警告日志出口。
 * @returns {{configRemoved: boolean, tokenCleared: boolean}}
 */
export async function forgetHubConfig(ctx, { path, profileDir, log = console } = {}) {
  // 先读一次：降级 token 在配置文件里，删掉文件也算把它清掉了。
  const saved = await readHubConfig({ path, profileDir, log })
  const token = await clearHubToken(ctx, { log })
  const config = await deleteHubConfig({ path, profileDir, log })
  return {
    configRemoved: config.removed,
    tokenCleared: token.cleared || (config.removed && saved?.tokenInFile === true),
  }
}
