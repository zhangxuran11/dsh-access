/**
 * 自签 X.509 证书生成（零依赖）。
 *
 * 目标机器上不保证有 openssl（Windows 默认没有），也不允许引入 npm 依赖：
 * 这里只用 node:crypto 生成 RSA 密钥与签名，用 Buffer 手工拼 DER。
 *
 * 只服务一个用途：首次启动时为局域网 HTTPS 监听生成一张自签叶证书，
 * SAN 覆盖本机候选地址，SHA-256 指纹交给二维码做人工核对。
 *
 * 没有全局状态，两个导出都是纯函数式的：同样的 options 生成密钥不同，
 * 除此之外不做任何缓存或隐藏状态。
 */

import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'

/** 用到的 OID。 */
const OID = {
  commonName: '2.5.4.3', // id-at-commonName
  sha256WithRSAEncryption: '1.2.840.113549.1.1.11',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  serverAuth: '1.3.6.1.5.5.7.3.1', // id-kp-serverAuth
}

const DEFAULT_COMMON_NAME = 'dsh-access.local'
const DEFAULT_DAYS = 365
const DEFAULT_KEY_SIZE = 2048
/** notBefore 回退 5 分钟，容忍两端时钟漂移。 */
const CLOCK_SKEW_MS = 5 * 60 * 1000
/** notAfter = notBefore + days，按固定 24h 计。 */
const DAY_MS = 24 * 60 * 60 * 1000

// —— DER 基础编码 ——

/**
 * 长度字段：短格式 / 0x81 / 0x82。
 * 叶证书只有几百字节，不需要 0x83，越界直接报错而不是静默截断。
 */
function derLength(length) {
  if (length < 0x80) return Buffer.from([length])
  if (length < 0x100) return Buffer.from([0x81, length])
  if (length < 0x10000) return Buffer.from([0x82, length >> 8, length & 0xff])
  throw new RangeError(`DER length ${length} exceeds 65535, out of scope for a leaf certificate`)
}

/** 通用 TLV：tag + length + value。 */
function der(tag, value) {
  return Buffer.concat([Buffer.from([tag]), derLength(value.length), value])
}

/** SEQUENCE */
function derSequence(...items) {
  return der(0x30, Buffer.concat(items))
}

/** SET */
function derSet(...items) {
  return der(0x31, Buffer.concat(items))
}

/** OCTET STRING */
function derOctetString(value) {
  return der(0x04, value)
}

/** BOOLEAN TRUE，DER 只允许 0xff。 */
function derBooleanTrue() {
  return der(0x01, Buffer.from([0xff]))
}

/** UTF8String */
function derUtf8String(text) {
  return der(0x0c, Buffer.from(text, 'utf8'))
}

/** NULL */
function derNull() {
  return der(0x05, Buffer.alloc(0))
}

/** BIT STRING：首字节是未用位数。 */
function derBitString(bytes, unusedBits = 0) {
  return der(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]))
}

/** 非负 INTEGER：内容最高位为 1 时补一个 0x00 前缀，避免被读成负数。 */
function derPositiveInteger(bytes) {
  const body = bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes
  return der(0x02, body)
}

/** 从 JS 整数编码 INTEGER（只用于 version 这类小值）。 */
function derSmallInteger(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`INTEGER must be a non-negative integer, got ${value}`)
  }
  const bytes = []
  let rest = value
  do {
    bytes.unshift(rest & 0xff)
    rest = Math.floor(rest / 256)
  } while (rest > 0)
  return derPositiveInteger(Buffer.from(bytes))
}

/** 点分 OID → OBJECT IDENTIFIER：首字节 40*arc0+arc1，其余 arc 用 base-128 大端。 */
function derOid(dotted) {
  const arcs = dotted.split('.').map(Number)
  if (arcs.length < 2 || arcs.some((arc) => !Number.isInteger(arc) || arc < 0)) {
    throw new TypeError(`invalid OID: ${dotted}`)
  }
  const body = [40 * arcs[0] + arcs[1]]
  for (const arc of arcs.slice(2)) {
    const chunk = [arc & 0x7f]
    let rest = Math.floor(arc / 128)
    while (rest > 0) {
      chunk.unshift((rest & 0x7f) | 0x80)
      rest = Math.floor(rest / 128)
    }
    body.push(...chunk)
  }
  return der(0x06, Buffer.from(body))
}

const pad2 = (value) => String(value).padStart(2, '0')

/**
 * Time：UTC、秒精度、Z 结尾。
 * 1950–2049 用 UTCTime（YYMMDDHHMMSSZ），其余用 GeneralizedTime（YYYY…Z）。
 */
function derTime(date) {
  const year = date.getUTCFullYear()
  const tail =
    `${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  if (year >= 1950 && year < 2050) {
    return der(0x17, Buffer.from(`${pad2(year % 100)}${tail}`, 'ascii'))
  }
  return der(0x18, Buffer.from(`${String(year).padStart(4, '0')}${tail}`, 'ascii'))
}

// —— 名字与 SAN ——

/** Name ::= RDNSequence，只放一个 CN。 */
function derName(commonName) {
  return derSequence(derSet(derSequence(derOid(OID.commonName), derUtf8String(commonName))))
}

/** 点分 IPv4 → 4 字节；非法返回 null。 */
function ipv4Bytes(text) {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const bytes = Buffer.alloc(4)
  for (let i = 0; i < 4; i += 1) {
    if (!/^\d{1,3}$/.test(parts[i])) return null
    const value = Number(parts[i])
    if (value > 255) return null
    bytes[i] = value
  }
  return bytes
}

/** IPv6 字面量 → 16 字节；非法返回 null。支持 :: 压缩与内嵌 IPv4。 */
function ipv6Bytes(input) {
  let text = input
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  if (text.includes('.')) {
    // 末尾内嵌 IPv4：::ffff:192.168.1.9 → ::ffff:c0a8:109
    const lastColon = text.lastIndexOf(':')
    if (lastColon === -1) return null
    const v4 = ipv4Bytes(text.slice(lastColon + 1))
    if (!v4) return null
    const high = ((v4[0] << 8) | v4[1]).toString(16)
    const low = ((v4[2] << 8) | v4[3]).toString(16)
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const parseGroups = (part) => (part === '' ? [] : part.split(':'))
  const head = parseGroups(halves[0])
  const rest = halves.length === 2 ? parseGroups(halves[1]) : []
  const explicit = head.length + rest.length
  if (halves.length === 1 && explicit !== 8) return null
  if (explicit > 8) return null
  const fill = halves.length === 2 ? 8 - explicit : 0
  const groups = [...head, ...new Array(fill).fill('0'), ...rest]
  if (groups.length !== 8) return null
  const bytes = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(groups[i])) return null
    bytes.writeUInt16BE(Number.parseInt(groups[i], 16), i * 2)
  }
  return bytes
}

/** IP 字面量 → 4/16 字节；不是 IP 返回 null。方括号与 zone id 允许出现。 */
function ipLiteralBytes(text) {
  const bare = text.replace(/^\[/, '').replace(/\]$/, '')
  const version = isIP(bare)
  if (version === 4) return ipv4Bytes(bare)
  if (version === 6) return ipv6Bytes(bare)
  return null
}

/**
 * GeneralName：IP 字面量进 iPAddress [7]（IMPLICIT OCTET STRING，0x87），
 * 其余进 dNSName [2]（IMPLICIT IA5String，0x82）。
 */
function derGeneralName(text) {
  const ip = ipLiteralBytes(text)
  if (ip) return der(0x87, ip)
  const ascii = domainToASCII(text)
  if (ascii === '') throw new TypeError(`invalid DNS name for subjectAltName: ${text}`)
  return der(0x82, Buffer.from(ascii, 'ascii'))
}

/**
 * 每个 Extension 是 SEQUENCE { OID, BOOLEAN critical(可选), OCTET STRING extnValue }，
 * extnValue 内部再是一段完整 DER。
 */
function derExtension(oid, value, critical) {
  return derSequence(
    derOid(oid),
    ...(critical ? [derBooleanTrue()] : []),
    derOctetString(value),
  )
}

// —— 对外接口 ——

/**
 * 生成一张自签叶证书。
 *
 * @param {object} [options]
 * @param {string} [options.commonName='dsh-access.local']
 * @param {string[]} [options.sans] 缺省为 [CN, localhost, 127.0.0.1, ::1]
 * @param {number} [options.days=365]
 * @param {number} [options.keySize=2048]
 * @returns {{ certPem: string, keyPem: string, fingerprint256: string,
 *   notBefore: Date, notAfter: Date, sans: string[] }}
 */
export function createSelfSignedCertificate(options = {}) {
  const {
    commonName = DEFAULT_COMMON_NAME,
    sans,
    days = DEFAULT_DAYS,
    keySize = DEFAULT_KEY_SIZE,
  } = options

  if (typeof commonName !== 'string' || commonName.trim() === '') {
    throw new TypeError('commonName must be a non-empty string')
  }
  if (!Number.isFinite(days) || days <= 0) {
    throw new RangeError(`days must be a positive number, got ${days}`)
  }
  if (!Number.isInteger(keySize) || keySize < 1024) {
    throw new RangeError(`keySize must be an integer >= 1024, got ${keySize}`)
  }

  const subjectAltNames = normalizeSans(sans, commonName)

  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: keySize,
    publicExponent: 0x10001,
  })

  // 16 字节随机序列号，最高位清零避免负数；全零时退化成 1。
  const serial = randomBytes(16)
  serial[0] &= 0x7f
  if (serial[0] === 0) serial[0] = 1

  // TBS 与外层必须逐字节相同的 AlgorithmIdentifier。
  const signatureAlgorithm = derSequence(derOid(OID.sha256WithRSAEncryption), derNull())

  const notBefore = new Date(Date.now() - CLOCK_SKEW_MS)
  const notAfter = new Date(notBefore.getTime() + days * DAY_MS)

  // keyUsage：digitalSignature(bit0) + keyEncipherment(bit2) → 0b10100000，剩 5 位未用。
  const keyUsage = derBitString(Buffer.from([0xa0]), 5)

  const extensions = derSequence(
    // basicConstraints：CA:FALSE 是缺省值，所以内容为空 SEQUENCE。
    derExtension(OID.basicConstraints, derSequence(), true),
    derExtension(OID.keyUsage, keyUsage, true),
    derExtension(OID.extKeyUsage, derSequence(derOid(OID.serverAuth)), false),
    derExtension(OID.subjectAltName, derSequence(...subjectAltNames.map(derGeneralName)), false),
  )

  const subjectPublicKeyInfo = publicKey.export({ type: 'spki', format: 'der' })

  // TBSCertificate。SPKI 导出结果本身已是完整 SEQUENCE，原样拼入，不再套一层。
  const tbsCertificate = derSequence(
    der(0xa0, derSmallInteger(2)), // version [0] EXPLICIT v3
    derPositiveInteger(serial),
    signatureAlgorithm,
    derName(commonName),
    derSequence(derTime(notBefore), derTime(notAfter)),
    derName(commonName),
    subjectPublicKeyInfo,
    der(0xa3, extensions), // extensions [3] EXPLICIT
  )

  const signatureBytes = sign('sha256', tbsCertificate, privateKey)
  const certificateDer = derSequence(
    tbsCertificate,
    signatureAlgorithm,
    derBitString(signatureBytes, 0),
  )

  return {
    certPem: derToPem('CERTIFICATE', certificateDer),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fingerprint256: sha256Fingerprint(certificateDer),
    notBefore,
    notAfter,
    sans: subjectAltNames,
  }
}

/**
 * 回读证书里的 SAN 条目，格式与 Node 的 X509Certificate#subjectAltName 一致，
 * 例如 ['DNS:dsh-access.local', 'IP Address:192.168.1.9']。
 * 供测试与首启自检比对用；证书没有 SAN 时返回空数组。
 *
 * @param {string} certPem
 * @returns {string[]}
 */
export function certificateSans(certPem) {
  const { subjectAltName } = new X509Certificate(certPem)
  if (!subjectAltName) return []
  return subjectAltName
    .split(/,\s*/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

// —— 内部小工具 ——

/** 去空白、去重（大小写不敏感）、保持传入顺序；缺省值保底 CN 与回环地址。 */
function normalizeSans(sans, commonName) {
  const list = Array.isArray(sans) && sans.length > 0
    ? sans
    : [commonName, 'localhost', '127.0.0.1', '::1']
  const seen = new Set()
  const result = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const value = raw.trim()
    if (value === '') continue
    const dedupeKey = value.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    result.push(value)
  }
  if (result.length === 0) result.push(commonName)
  return result
}

/** DER → PEM，64 列折行。 */
function derToPem(label, derBytes) {
  const base64 = derBytes.toString('base64')
  const lines = []
  for (let i = 0; i < base64.length; i += 64) lines.push(base64.slice(i, i + 64))
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

/** SHA-256 over DER，输出 "AA:BB:…" 大写十六进制。 */
function sha256Fingerprint(derBytes) {
  const hex = createHash('sha256').update(derBytes).digest('hex')
  return hex.toUpperCase().match(/../g).join(':')
}
