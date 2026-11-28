/**
 * S3 tooling: read an Electron asar archive's JSON header and list/extract files.
 *
 * rg cannot traverse inside app.asar, so this prints the member paths that the
 * spike needs to `read` (the DSH read tool is asar-aware, rg is not).
 *
 * Layout of an asar file: [uint32 = 4][uint32 = header pickle size][uint32 = json
 * size][json][file bytes...]; every file entry carries { offset, size } relative
 * to the end of the header area.
 */
import { openSync, readSync, closeSync, writeFileSync } from 'node:fs'

// The bundled `node.cmd` is Electron's node shim, which patches `fs` so that any
// path containing ".asar" is treated as an archive *member*. Opening the archive
// itself therefore needs the patch off for this process.
process.noAsar = true

const [, , asarPath, mode, ...rest] = process.argv
const fd = openSync(asarPath, 'r')
const head = Buffer.alloc(16)
readSync(fd, head, 0, 16, 0)
const jsonSize = head.readUInt32LE(12)
const jsonBuf = Buffer.alloc(jsonSize)
readSync(fd, jsonBuf, 0, jsonSize, 16)
const header = JSON.parse(jsonBuf.toString('utf8'))
const baseOffset = 16 + jsonSize
const dataOffset = baseOffset + (4 - (baseOffset % 4)) % 4

/** Walk the header tree into flat `path -> entry` pairs. */
function flatten(node, prefix, out) {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const path = prefix === '' ? name : `${prefix}/${name}`
    if (entry.files !== undefined) flatten(entry, path, out)
    else out.push([path, entry])
  }
  return out
}

const entries = flatten(header, '', [])

if (mode === 'list') {
  const filter = rest[0]
  for (const [path] of entries) {
    if (filter === undefined || path.includes(filter)) console.log(path)
  }
} else if (mode === 'extract') {
  const target = rest[0]
  const entry = entries.find(([path]) => path === target)?.[1]
  if (entry === undefined) throw new Error(`not in asar: ${target}`)
  const buf = Buffer.alloc(entry.size)
  readSync(fd, buf, 0, entry.size, dataOffset + Number(entry.offset))
  writeFileSync(rest[1], buf)
  console.log(`extracted ${target} -> ${rest[1]} (${entry.size} bytes)`)
} else {
  throw new Error('usage: asar-list.mjs <asar> list [substring] | extract <member> <out>')
}
closeSync(fd)
