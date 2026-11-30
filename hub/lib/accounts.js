/**
 * 账户与连接 token 存储（零依赖）。
 *
 * 数据文件：`<HUB_DATA_DIR>/accounts.json`
 *
 * ```json
 * {
 *   "accounts": [
 *     {
 *       "id": "acc_...",
 *       "username": "alice",
 *       "salt": "<hex>",
 *       "hash": "<scrypt hex>",
 *       "createdAt": "2026-01-01T00:00:00.000Z",
 *       "tokens": [
 *         { "id": "tok_...", "name": "笔记本", "hash": "<sha256 hex>",
 *           "createdAt": "...", "lastUsedAt": null }
 *       ]
 *     }
 *   ]
 * }
 * ```
 *
 * 安全约定：
 * - 密码用 scrypt(N=16384,r=8,p=1) 派生 32 字节，只存 salt 与 hash。
 * - token 明文只在生成时返回一次；库里只存 sha256 hex。
 * - 写盘先写临时文件再 rename（串行队列），不会留下半个 JSON。
 * - 进程内缓存是全量加载后的内存数组，读路径（鉴权）保持同步；写路径异步排队。
 *
 * `dataDir` 为空时退化为纯内存存储（库的默认行为），便于测试/嵌入；
 * 生产入口 index.js 总会传入 HUB_DATA_DIR。
 */
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { safeEqual } from './protocol.js'

const scryptAsync = promisify(scryptCallback)

export const ACCOUNTS_FILE = 'accounts.json'
export const TOKEN_PREFIX = 'dsh_'
export const TOKEN_NAME_MAX = 64
export const USERNAME_PATTERN = /^[^\s\u0000-\u001f\u007f]{2,32}$/
export const PASSWORD_MIN_LENGTH = 6
export const LAST_USED_WRITE_INTERVAL_MS = 60_000

const SCRYPT_OPTIONS = Object.freeze({
  N: 16_384,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
})
const SCRYPT_KEY_BYTES = 32
/** 未知用户也跑一次 scrypt，避免用响应时间枚举用户名。 */
const DUMMY_SALT = '00112233445566778899aabbccddeeff'
const TOKEN_MAX_LENGTH = 512

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

async function deriveHex(password, salt) {
  const buffer = await scryptAsync(
    String(password ?? ''),
    String(salt),
    SCRYPT_KEY_BYTES,
    SCRYPT_OPTIONS,
  )
  return buffer.toString('hex')
}

function nowIso() {
  return new Date().toISOString()
}

function codedError(code, message) {
  const error = new Error(message ?? code)
  error.code = code
  return error
}

function publicAccount(account) {
  return {
    id: account.id,
    username: account.username,
    createdAt: account.createdAt,
  }
}

function publicToken(token) {
  return {
    id: token.id,
    name: token.name,
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt ?? null,
  }
}

function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 校验从磁盘读到的结构；宁可启动失败也不要拿坏数据静默覆盖。
 * @returns {Array<object>} 账号数组（保持原对象引用）
 */
function parseAccountsFile(text, file) {
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw new Error(`账户文件不是合法 JSON（${file}）: ${error.message}`)
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.accounts)) {
    throw new Error(`账户文件结构非法（${file}）：缺少 accounts 数组`)
  }
  const ids = new Set()
  const usernames = new Set()
  const accounts = data.accounts.map((account, index) => {
    if (!account || typeof account !== 'object') {
      throw new Error(`账户文件结构非法（${file}）：accounts[${index}] 不是对象`)
    }
    if (typeof account.id !== 'string' || !account.id) {
      throw new Error(`账户文件结构非法（${file}）：accounts[${index}].id 缺失`)
    }
    if (typeof account.username !== 'string' || !normalizeUsername(account.username)) {
      throw new Error(`账户文件结构非法（${file}）：accounts[${index}].username 缺失`)
    }
    if (typeof account.salt !== 'string' || typeof account.hash !== 'string') {
      throw new Error(`账户文件结构非法（${file}）：账户 ${account.username} 缺少 salt/hash`)
    }
    if (ids.has(account.id)) throw new Error(`账户文件结构非法（${file}）：重复账户 id ${account.id}`)
    const usernameKey = normalizeUsername(account.username).toLowerCase()
    if (usernames.has(usernameKey)) {
      throw new Error(`账户文件结构非法（${file}）：重复用户名 ${account.username}`)
    }
    ids.add(account.id)
    usernames.add(usernameKey)
    const tokens = Array.isArray(account.tokens) ? account.tokens : []
    return {
      id: account.id,
      username: normalizeUsername(account.username),
      salt: account.salt,
      hash: account.hash,
      createdAt: typeof account.createdAt === 'string' ? account.createdAt : nowIso(),
      tokens: tokens.map((token, tokenIndex) => {
        if (!token || typeof token !== 'object' || typeof token.id !== 'string' || typeof token.hash !== 'string') {
          throw new Error(
            `账户文件结构非法（${file}）：账户 ${account.username} 的 tokens[${tokenIndex}] 缺少 id/hash`,
          )
        }
        return {
          id: token.id,
          name: typeof token.name === 'string' && token.name ? token.name : 'token',
          hash: token.hash,
          createdAt: typeof token.createdAt === 'string' ? token.createdAt : nowIso(),
          lastUsedAt: typeof token.lastUsedAt === 'string' ? token.lastUsedAt : null,
        }
      }),
    }
  })
  return accounts
}

export class AccountStore {
  #file
  #bootstrapUsername
  #bootstrapPassword
  #bootstrapAgentToken
  #registerCode
  #log
  #accounts = []
  #bootstrapAccountId = null
  #initPromise = null
  #writeQueue = Promise.resolve()
  /** 正在创建（scrypt 派生中）的用户名，避免并发注册同名账户。 */
  #pendingUsernames = new Set()
  /** tokenId → 最近一次落盘 lastUsedAt 的时间戳（节流用）。 */
  #lastUsedPersistedAt = new Map()

  constructor({
    dataDir = null,
    file = null,
    bootstrapUsername = 'admin',
    bootstrapPassword = '',
    bootstrapAgentToken = '',
    registerCode = '',
    log = console.log,
  } = {}) {
    this.#file = file ?? (dataDir ? join(dataDir, ACCOUNTS_FILE) : null)
    this.#bootstrapUsername = normalizeUsername(bootstrapUsername) || 'admin'
    this.#bootstrapPassword = String(bootstrapPassword ?? '')
    this.#bootstrapAgentToken = String(bootstrapAgentToken ?? '')
    this.#registerCode = String(registerCode ?? '')
    this.#log = typeof log === 'function' ? log : console.log
  }

  /** 是否落盘（false = 纯内存）。 */
  get persistent() {
    return Boolean(this.#file)
  }

  get file() {
    return this.#file
  }

  get bootstrapUsername() {
    return this.#bootstrapUsername
  }

  get registerCode() {
    return this.#registerCode
  }

  get loaded() {
    return this.#accounts.length > 0 || this.#initPromise !== null
  }

  /** 只初始化一次；后续调用复用同一个 promise。 */
  init() {
    if (!this.#initPromise) this.#initPromise = this.#init()
    return this.#initPromise
  }

  async #init() {
    if (this.#file) {
      let text = null
      try {
        text = await readFile(this.#file, 'utf8')
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw new Error(`读取账户文件失败（${this.#file}）: ${error.message}`)
        }
      }
      if (text !== null) this.#accounts = parseAccountsFile(text, this.#file)
    }

    if (this.#accounts.length === 0) {
      if (!this.#bootstrapPassword) {
        throw new Error('账户文件不存在，且没有配置引导账户密码（HUB_PASSWORD）')
      }
      const account = await this.#buildAccount(this.#bootstrapUsername, this.#bootstrapPassword)
      this.#accounts.push(account)
      this.#bootstrapAccountId = account.id
      await this.#persist()
      this.#log(
        `[accounts] 已创建引导账户 username=${account.username}`
        + (this.#file ? ` file=${this.#file}` : '（纯内存，不落盘）'),
      )
    } else {
      const bootstrap = this.#accounts.find(
        account => account.username.toLowerCase() === this.#bootstrapUsername.toLowerCase(),
      ) ?? this.#accounts[0]
      this.#bootstrapAccountId = bootstrap.id
      this.#log(`[accounts] 已加载 ${this.#accounts.length} 个账户（引导账户 username=${bootstrap.username}）`)
    }

    if (this.#bootstrapAgentToken) {
      this.#log(
        `[accounts] HUB_AGENT_TOKEN 兼容模式：绑定到引导账户 username=`
        + `${this.#bootstrapAccount?.username ?? '?'}（token 不落盘、不打印）`,
      )
    }
  }

  get #bootstrapAccount() {
    return this.#accounts.find(account => account.id === this.#bootstrapAccountId) ?? null
  }

  async #buildAccount(username, password) {
    const salt = randomBytes(16).toString('hex')
    const hash = await deriveHex(password, salt)
    return {
      id: `acc_${randomBytes(9).toString('hex')}`,
      username,
      salt,
      hash,
      createdAt: nowIso(),
      tokens: [],
    }
  }

  #findByUsername(username) {
    const key = normalizeUsername(username).toLowerCase()
    if (!key) return null
    return this.#accounts.find(account => account.username.toLowerCase() === key) ?? null
  }

  #findAccount(accountId) {
    return this.#accounts.find(account => account.id === accountId) ?? null
  }

  /** 公开账户信息（不含 salt/hash/tokens）。 */
  getAccount(accountId) {
    const account = this.#findAccount(accountId)
    return account ? publicAccount(account) : null
  }

  /** 注册用：用户名大小写不敏感地唯一。 */
  async createAccount(username, password) {
    const name = normalizeUsername(username)
    const key = name.toLowerCase()
    if (this.#findByUsername(name) || this.#pendingUsernames.has(key)) {
      throw codedError('duplicate_username', '用户名已存在')
    }
    // scrypt 是异步的；先占位，避免两个并发注册都通过上面的检查。
    this.#pendingUsernames.add(key)
    try {
      const account = await this.#buildAccount(name, password)
      this.#accounts.push(account)
      await this.#persist()
      return publicAccount(account)
    } finally {
      this.#pendingUsernames.delete(key)
    }
  }

  /**
   * 校验用户名 + 密码。
   * @returns 公开账户信息；失败返回 null。
   */
  async verifyPassword(username, password) {
    const account = this.#findByUsername(username)
    if (!account) {
      // 未知用户也做一次等价开销的派生，避免时间侧信道。
      await deriveHex(password, DUMMY_SALT)
      return null
    }
    const expected = Buffer.from(account.hash, 'hex')
    const candidate = Buffer.from(await deriveHex(password, account.salt), 'hex')
    if (candidate.byteLength !== expected.byteLength || !timingSafeEqual(candidate, expected)) {
      return null
    }
    return publicAccount(account)
  }

  /**
   * 按 token 明文找账户（同步，便于 /agent 握手直接用）。
   * - 账户 token：命中库内 sha256，更新 lastUsedAt（落盘节流）。
   * - 兼容 `HUB_AGENT_TOKEN`：常量时间比较，绑定到引导账户，不落盘。
   * @returns {{ accountId: string, tokenId: string|null, legacy: boolean } | null}
   */
  authenticateToken(raw) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > TOKEN_MAX_LENGTH) return null
    const hash = sha256Hex(raw)
    for (const account of this.#accounts) {
      for (const token of account.tokens) {
        if (safeEqual(token.hash, hash)) {
          this.#touchToken(token)
          return { accountId: account.id, tokenId: token.id, legacy: false }
        }
      }
    }
    if (this.#bootstrapAgentToken && safeEqual(raw, this.#bootstrapAgentToken)) {
      const account = this.#bootstrapAccount
      if (!account) return null
      return { accountId: account.id, tokenId: null, legacy: true }
    }
    return null
  }

  #touchToken(token) {
    const now = Date.now()
    token.lastUsedAt = new Date(now).toISOString()
    const last = this.#lastUsedPersistedAt.get(token.id) ?? 0
    if (now - last < LAST_USED_WRITE_INTERVAL_MS) return
    this.#lastUsedPersistedAt.set(token.id, now)
    this.#persist().catch(error => this.#log(`[accounts] 写 lastUsedAt 失败: ${error.message}`))
  }

  listTokens(accountId) {
    const account = this.#findAccount(accountId)
    if (!account) return []
    return account.tokens
      .map(publicToken)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }

  /** 生成 token：明文只在这里返回一次，库里只存 hash。 */
  async createToken(accountId, name) {
    const account = this.#findAccount(accountId)
    if (!account) throw codedError('account_not_found', '账户不存在')
    const token = `${TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`
    const record = {
      id: `tok_${randomBytes(9).toString('hex')}`,
      name: String(name),
      hash: sha256Hex(token),
      createdAt: nowIso(),
      lastUsedAt: null,
    }
    account.tokens.push(record)
    await this.#persist()
    return { token, id: record.id, name: record.name, createdAt: record.createdAt }
  }

  /** 撤销 token；返回是否真的删了一条。 */
  async revokeToken(accountId, tokenId) {
    const account = this.#findAccount(accountId)
    if (!account) return false
    const index = account.tokens.findIndex(token => token.id === tokenId)
    if (index < 0) return false
    account.tokens.splice(index, 1)
    this.#lastUsedPersistedAt.delete(tokenId)
    await this.#persist()
    return true
  }

  /** 等待已排队的写盘完成（测试/关机用）。 */
  flush() {
    return this.#writeQueue
  }

  /** 串行、原子写：临时文件 → rename。失败只拒绝本次调用，队列本身继续可用。 */
  #persist() {
    const snapshot = `${JSON.stringify({ accounts: this.#accounts }, null, 2)}\n`
    const run = async () => {
      if (!this.#file) return
      await mkdir(dirname(this.#file), { recursive: true })
      const temp = `${this.#file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      const handle = await open(temp, 'w', 0o600)
      try {
        await handle.writeFile(snapshot, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      try {
        await rename(temp, this.#file)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    }
    const result = this.#writeQueue.then(run, run)
    // 保持队列永远可继续；单次失败由调用方（或 touchToken 的 catch）处理。
    this.#writeQueue = result.catch(() => {})
    return result
  }
}
