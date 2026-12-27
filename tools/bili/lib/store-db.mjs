// store-db：把 JSON 账本读写切到「库为主、文件为镜像」。
// 2026-10-27 加：解决两台各自写、整份覆盖丢历史的问题。
// 拿不到库时**静默退回文件**——宁可短暂不一致，也不能让命令崩掉。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const HOME = process.env.USERPROFILE || process.env.HOME || '.'
const CLIENT = os.platform() === 'linux' ? '/root/.dsh/store.mjs' : path.join(HOME, '.dsh', 'store.mjs')

function run(args) {
  if (!fs.existsSync(CLIENT)) return null
  return execFileSync(process.execPath, [CLIENT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
    timeout: 15000,
  })
}

/** 从库里取一个键；没有就返回 null（调用方回退文件）。 */
export function kvGet(key) {
  try {
    return run(['get', key])
  } catch {
    return null
  }
}

/** 写回库（失败返回 false）。 */
export function kvSet(key, value) {
  try {
    return run(['set', key, value]) !== null
  } catch {
    return false
  }
}

/**
 * 读 JSON 账本：先库，后文件。
 * @returns {{ data: any, source: 'db'|'file'|'default' }}
 */
export function readJsonLedger(key, file, fallback) {
  const fromDb = kvGet(key)
  if (fromDb !== null) {
    try { return { data: JSON.parse(fromDb), source: 'db' } } catch { /* 库里的坏了 → 退回文件 */ }
  }
  try {
    return { data: JSON.parse(fs.readFileSync(file, 'utf8')), source: 'file' }
  } catch {
    return { data: fallback, source: 'default' }
  }
}

/** 双写：库 + 文件。库失败不抛。 */
export function writeJsonLedger(key, file, data) {
  const text = JSON.stringify(data, null, 2) + '\n'
  const okDb = kvSet(key, text)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  } catch { /* 文件写失败也不影响库 */ }
  return okDb
}
