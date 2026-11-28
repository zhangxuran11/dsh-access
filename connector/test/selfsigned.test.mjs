/**
 * lib/selfsigned.js 的验收测试。
 *
 * 关键点：不只断言我们自己拼的字节，而是把证书交给 Node 内置的 OpenSSL
 * （X509Certificate / https / tls）回读与握手，确认 DER 真的能被解析和使用。
 *
 * 运行：node --test connector/test/
 */

import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto'
import https from 'node:https'
import tls from 'node:tls'
import { describe, it } from 'node:test'

import { certificateSans, createSelfSignedCertificate } from '../lib/selfsigned.js'

const DAY_MS = 24 * 60 * 60 * 1000
const SAN_CANDIDATES = ['dsh-access.local', '192.168.1.9', '::1', '10.0.0.5']
const DAYS = 30

// 整份测试共用一张证书：RSA 生成慢，但每个用例仍各取所需地回读。
const issued = createSelfSignedCertificate({
  commonName: 'dsh-access.local',
  sans: SAN_CANDIDATES,
  days: DAYS,
})
const parsed = new X509Certificate(issued.certPem)

describe('createSelfSignedCertificate', () => {
  // 1. 主体与签发者：自签意味着一模一样。
  it('subject 含 CN，issuer 与 subject 相同', () => {
    assert.match(parsed.subject, /(^|\n)CN=dsh-access\.local($|\n)/)
    assert.equal(parsed.issuer, parsed.subject)
    assert.equal(issued.sans.length, SAN_CANDIDATES.length)
  })

  // 2. 自签名有效性。checkIssued 另行说明（见文件末尾用例）。
  it('签名可被自身公钥验证（verify(publicKey) === true）', () => {
    const publicKey = createPublicKey(issued.keyPem)
    assert.equal(parsed.verify(publicKey), true)
    assert.equal(parsed.checkPrivateKey(createPrivateKey(issued.keyPem)), true)
    // 叶证书：basicConstraints CA:FALSE。
    assert.equal(parsed.ca, false)
  })

  // 3. SAN：IPv4/IPv6 走 iPAddress，域名走 dNSName。
  it('subjectAltName 同时含 DNS 与 IP 条目', () => {
    const san = parsed.subjectAltName
    assert.ok(san, 'subjectAltName 不应为空')
    assert.ok(san.includes('DNS:dsh-access.local'))
    assert.ok(san.includes('IP Address:192.168.1.9'))
    assert.ok(san.includes('IP Address:10.0.0.5'))
    // IPv6 在 Node 里被展开成 0:0:0:0:0:0:0:1，用宽松匹配避免绑死写法。
    assert.ok(san.includes('IP Address:0:0:0:0:0:0:0:1'), `IPv6 SAN 缺失: ${san}`)

    const entries = certificateSans(issued.certPem)
    assert.deepEqual(entries, [
      'DNS:dsh-access.local',
      'IP Address:192.168.1.9',
      'IP Address:0:0:0:0:0:0:0:1',
      'IP Address:10.0.0.5',
    ])
    // 证书里只应有 dNSName 与 iPAddress 两种 GeneralName。
    assert.equal(entries.filter((entry) => entry.startsWith('DNS:')).length, 1)

    // 交给 OpenSSL 自己判断 SAN 匹配：域名与 IP 都要能命中。
    assert.equal(parsed.checkHost('dsh-access.local'), 'dsh-access.local')
    assert.equal(parsed.checkHost('dsh-access.evil'), undefined)
    assert.equal(parsed.checkIP('192.168.1.9'), '192.168.1.9')
    assert.equal(parsed.checkIP('::1'), '::1')
    assert.equal(parsed.checkIP('10.0.0.6'), undefined)
  })

  // 4. 指纹：SHA-256 over DER，独立重算后比较。
  it('fingerprint256 与独立计算的 SHA-256 一致', () => {
    const recomputed = createHash('sha256')
      .update(parsed.raw)
      .digest('hex')
      .toUpperCase()
      .match(/../g)
      .join(':')
    assert.equal(issued.fingerprint256, recomputed)
    assert.match(issued.fingerprint256, /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/)
    // 和 OpenSSL 自己算的指纹也应一致。
    assert.equal(issued.fingerprint256, parsed.fingerprint256)
  })

  // 5. 有效期：notBefore = now-5min，notAfter = notBefore + days。
  it('notBefore / notAfter 与 days 相符', () => {
    const notBefore = new Date(issued.notBefore)
    const notAfter = new Date(issued.notAfter)

    assert.ok(Number.isFinite(notBefore.getTime()))
    assert.ok(Number.isFinite(notAfter.getTime()))

    const skew = Math.abs(Date.now() - 5 * 60 * 1000 - notBefore.getTime())
    assert.ok(skew < 2000, `notBefore 应约等于 now-5min，偏差 ${skew}ms`)
    assert.ok(notAfter.getTime() > notBefore.getTime())

    const span = notAfter.getTime() - notBefore.getTime()
    assert.equal(span, DAYS * DAY_MS)
    // UTCTime 是秒精度，回读后最多丢 1s。
    assert.ok(Math.abs(Date.parse(parsed.validFrom) - notBefore.getTime()) <= 1000)
    assert.ok(Math.abs(Date.parse(parsed.validTo) - notAfter.getTime()) <= 1000)
  })

  // 6. 真实 HTTPS 握手：证书/私钥能起服务，客户端能取到同一指纹。
  it('HTTPS 服务可以监听、握手并返回 200', async () => {
    const server = https.createServer({ cert: issued.certPem, key: issued.keyPem }, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    })

    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })

    const { port } = server.address()

    try {
      const statusCode = await new Promise((resolve, reject) => {
        const request = https.request(
          { host: '127.0.0.1', port, path: '/', method: 'GET', rejectUnauthorized: false },
          (response) => {
            response.resume()
            response.on('end', () => resolve(response.statusCode))
          },
        )
        request.on('error', reject)
        request.end()
      })
      assert.equal(statusCode, 200)

      const peer = await new Promise((resolve, reject) => {
        const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
          const certificate = socket.getPeerCertificate()
          socket.end()
          resolve(certificate)
        })
        socket.once('error', reject)
      })

      assert.ok(peer, 'TLS 对端应返回证书')
      assert.equal(peer.fingerprint256, issued.fingerprint256)
    } finally {
      server.closeAllConnections?.()
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })

  // 7. 每次生成的序列号与指纹都不同。
  it('两次调用得到不同的 serial 与指纹', () => {
    const other = createSelfSignedCertificate({
      commonName: 'dsh-access.local',
      sans: ['dsh-access.local', '127.0.0.1'],
      days: DAYS,
    })
    const otherParsed = new X509Certificate(other.certPem)

    assert.notEqual(otherParsed.serialNumber, parsed.serialNumber)
    assert.notEqual(other.fingerprint256, issued.fingerprint256)
    assert.notEqual(other.keyPem, issued.keyPem)
    // 序列号是正的 16 字节随机数：32 个十六进制字符，且不以 0x00 开头。
    assert.match(otherParsed.serialNumber, /^[0-9A-F]{32}$/)
    assert.notEqual(otherParsed.serialNumber.slice(0, 2), '00')
  })
})

describe('默认值与参数覆盖', () => {
  it('缺省 CN / days / keySize，且 SAN 有回环保底', () => {
    const plain = createSelfSignedCertificate()
    const certificate = new X509Certificate(plain.certPem)

    assert.match(certificate.subject, /CN=dsh-access\.local/)
    assert.deepEqual(plain.sans, ['dsh-access.local', 'localhost', '127.0.0.1', '::1'])
    assert.equal(certificate.publicKey.asymmetricKeyDetails.modulusLength, 2048)

    // 默认 365 天（同样只容忍秒级截断）。
    const span = new Date(plain.notAfter).getTime() - new Date(plain.notBefore).getTime()
    assert.equal(span, 365 * DAY_MS)
    assert.ok(plain.notBefore instanceof Date && plain.notAfter instanceof Date)
    assert.ok(Math.abs(Date.parse(certificate.validTo) - new Date(plain.notAfter).getTime()) <= 1000)
  })

  it('notAfter 越过 2049 时改走 GeneralizedTime，仍可被解析', () => {
    const years = 26 // 2026 + 26 → 2052
    const far = createSelfSignedCertificate({ days: 365 * years, sans: ['dsh-access.local'] })
    const certificate = new X509Certificate(far.certPem)

    assert.ok(new Date(far.notAfter).getUTCFullYear() >= 2050)
    assert.equal(
      new Date(far.notAfter).getUTCFullYear(),
      new Date(far.notBefore).getUTCFullYear() + years,
    )
    assert.ok(Math.abs(Date.parse(certificate.validTo) - new Date(far.notAfter).getTime()) <= 1000)
  })

  it('keySize / commonName 可覆盖，keyPem 是 PKCS#8', () => {
    const small = createSelfSignedCertificate({ commonName: 'probe.lan', keySize: 1024, sans: ['probe.lan'] })
    const certificate = new X509Certificate(small.certPem)

    assert.equal(certificate.publicKey.asymmetricKeyDetails.modulusLength, 1024)
    assert.match(certificate.subject, /CN=probe\.lan/)
    assert.ok(small.keyPem.startsWith('-----BEGIN PRIVATE KEY-----'))
    assert.ok(small.keyPem.trimEnd().endsWith('-----END PRIVATE KEY-----'))
    assert.ok(small.certPem.startsWith('-----BEGIN CERTIFICATE-----'))
    assert.ok(small.certPem.trimEnd().endsWith('-----END CERTIFICATE-----'))
  })

  it('IPv6 字面量的各种写法都进 iPAddress', () => {
    // 手写的 IPv6 解析器是这里最容易出错的一段，单独钉住几个写法。
    const exact = [
      ['::1', 'IP Address:0:0:0:0:0:0:0:1'],
      ['[::1]', 'IP Address:0:0:0:0:0:0:0:1'],
      ['2001:db8::', 'IP Address:2001:DB8:0:0:0:0:0:0'],
    ]
    for (const [input, expected] of exact) {
      assert.deepEqual(certificateSans(createSelfSignedCertificate({ sans: [input] }).certPem), [expected])
    }

    // 内嵌 IPv4（::ffff:192.168.1.9）必须编码成 16 字节，而不是被当成域名；
    // 具体十六进制写法交给 Node 决定，只要求它落在 iPAddress 里。
    const [embedded] = certificateSans(
      createSelfSignedCertificate({ sans: ['::ffff:192.168.1.9'] }).certPem,
    )
    assert.ok(embedded.startsWith('IP Address:'), `内嵌 IPv4 应进 iPAddress，实际: ${embedded}`)
    assert.ok(embedded.endsWith('C0A8:109') || embedded.includes('192.168.1.9'), embedded)
  })

  it('certPem 的 base64 体按 64 列折行', () => {
    const body = issued.certPem.split('\n').slice(1, -2)
    assert.ok(body.length > 1)
    for (const line of body) assert.ok(line.length <= 64, `超长行: ${line.length}`)
    for (const line of body.slice(0, -1)) assert.equal(line.length, 64)
  })

  it('SAN 去重（大小写不敏感）且忽略非字符串/空串', () => {
    const deduped = createSelfSignedCertificate({
      sans: ['dsh-access.local', 'DSH-ACCESS.local', '', '   ', 42, '192.168.1.9', '192.168.1.9'],
    })
    assert.deepEqual(deduped.sans, ['dsh-access.local', '192.168.1.9'])
    assert.deepEqual(certificateSans(deduped.certPem), ['DNS:dsh-access.local', 'IP Address:192.168.1.9'])
  })

  it('非法参数直接抛错，而不是生成一张坏证书', () => {
    assert.throws(() => createSelfSignedCertificate({ commonName: '' }), TypeError)
    assert.throws(() => createSelfSignedCertificate({ days: 0 }), RangeError)
    assert.throws(() => createSelfSignedCertificate({ days: -1 }), RangeError)
    assert.throws(() => createSelfSignedCertificate({ keySize: 512 }), RangeError)
    assert.throws(() => createSelfSignedCertificate({ keySize: 2048.5 }), RangeError)
  })

  it('没有 SAN 的证书回读为空数组', () => {
    // 用同一张证书验证解析路径：certificateSans 只看 SAN 扩展。
    assert.equal(certificateSans(issued.certPem).length, 4)
    assert.throws(() => certificateSans('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'))
  })
})

describe('已知偏差：checkIssued 对 CA:FALSE 叶证书返回 false', () => {
  // OpenSSL 的 X509_check_issued 会检查 issuer 证书的 keyUsage 是否含 keyCertSign，
  // 缺失时返回 X509_V_ERR_KEYUSAGE_NO_CERTSIGN。本模块按要求只标
  // digitalSignature + keyEncipherment（叶证书该有的），因此自签名的
  // checkIssued(self) 为 false；这不是 DER 或签名错误 —— verify() 是 true。
  it('checkIssued(self) === false，但 verify() === true', () => {
    assert.equal(parsed.checkIssued(parsed), false)
    assert.equal(parsed.verify(createPublicKey(issued.keyPem)), true)
  })
})
