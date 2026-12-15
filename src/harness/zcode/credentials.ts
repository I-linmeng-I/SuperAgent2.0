/**
 * ZCode 账号凭证与 `enc:v2` 加解密桥。
 *
 * ZCode 桌面端把 `~/.zcode/v2/credentials.json` 里的敏感值（jwt / access_token 等）
 * 用 AES-256-GCM 加密成 `enc:v2:<os|env>:<指纹>:<iv>.<tag>.<data>`，密钥存在 OS 凭据管理器：
 * target = `sha256(凭证文件绝对路径).hex + '.ZCode Credential Encryption'`，blob 是 base64url 的 32 字节 key。
 *
 * SuperAgent 作为 headless client，需要应答 ZCode 的反向请求：
 * - `interaction/requestCredentialCipher`：代 ZCode 解密/加密凭证；
 * - `interaction/requestProviderRuntimeHeaders`：给账号 provider 的模型请求注入登录 jwt 与标识头。
 */

import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const CREDENTIAL_PREFIX = 'enc:v2:'

/** 账号订阅模型请求用的标识头（对齐 ZCode 桌面端发出的值）。 */
const ZCODE_RUNTIME_HEADERS: Readonly<Record<string, string>> = {
  'http-referer': 'https://zcode.z.ai',
  'user-agent': 'ZCode/4.2.1',
  'x-zcode-app-version': '4.2.1',
  'x-title': 'Z Code@cli',
}

export function zcodeCredentialsFile(): string {
  return join(homedir(), '.zcode', 'v2', 'credentials.json')
}

export function credentialKeyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 24)
}

/** 纯解密：`key` 显式传入，便于单测。非 `enc:v2:` 前缀原样返回。 */
export function decryptCredentialValue(value: string, key: Buffer): string {
  if (!value.startsWith(CREDENTIAL_PREFIX)) return value
  const parts = value.slice(CREDENTIAL_PREFIX.length).split(':')
  if (parts.length !== 3) throw new Error('bad enc:v2 shape')
  const [, fp, body] = parts
  if (credentialKeyFingerprint(key) !== fp) throw new Error('credential key fingerprint mismatch')
  const [ivB64, tagB64, dataB64] = body!.split('.')
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('bad enc:v2 body')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'))
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]).toString('utf8')
}

/** 纯加密：产出 `enc:v2:os:<指纹>:<iv>.<tag>.<data>`。 */
export function encryptCredentialValue(plain: string, key: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${CREDENTIAL_PREFIX}os:${credentialKeyFingerprint(key)}:${iv.toString('base64url')}.${tag.toString('base64url')}.${data.toString('base64url')}`
}

function buildKeyringScript(target: string): string {
  const escaped = target.replace(/'/g, "''")
  return `
$sig = @"
using System;
using System.Runtime.InteropServices;

public static class CredNative {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
}
"@
Add-Type -TypeDefinition $sig
$ptr = [IntPtr]::Zero
if (-not [CredNative]::CredRead('${escaped}', 1, 0, [ref]$ptr)) {
  $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
  [Console]::Error.WriteLine("CredRead failed err=" + $err)
  exit 1
}
$cred = [System.Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][CredNative+CREDENTIAL])
$bytes = New-Object byte[] $cred.CredentialBlobSize
[System.Runtime.InteropServices.Marshal]::Copy($cred.CredentialBlob, $bytes, 0, [int]$cred.CredentialBlobSize)
[CredNative]::CredFree($ptr)
Write-Output ([System.Text.Encoding]::Unicode.GetString($bytes))
`
}

/**
 * 从 OS 凭据管理器取 enc:v2 主密钥。
 *
 * shortcut: 只实现 Windows 凭据管理器（CredRead）；macOS / Linux 直接返回 undefined（ZCode 凭证桥与账号 provider 注册随之跳过），需要时再补 `security` / secret-tool。
 */
export function readCredentialKey(credFile: string): Buffer | undefined {
  if (process.platform !== 'win32') return undefined
  const abs = resolve(credFile)
  const target = `${createHash('sha256').update(abs).digest('hex')}.ZCode Credential Encryption`
  try {
    const script = buildKeyringScript(target)
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const key = Buffer.from(out.trim(), 'base64url')
    return key.length === 32 ? key : undefined
  } catch {
    return undefined
  }
}

let cachedKey: { file: string; key: Buffer | undefined } | undefined
let cachedCredentials: { file: string; entries: Record<string, string> | undefined } | undefined

function keyFor(credFile: string): Buffer | undefined {
  if (cachedKey?.file === credFile) return cachedKey.key
  const key = readCredentialKey(credFile)
  cachedKey = { file: credFile, key }
  return key
}

function readCredentialEntries(credFile: string): Record<string, string> | undefined {
  if (cachedCredentials?.file === credFile) return cachedCredentials.entries
  let entries: Record<string, string> | undefined
  try {
    const raw = JSON.parse(readFileSync(credFile, 'utf8')) as Record<string, unknown>
    // 兼容平铺与 `credentials` 嵌套两种落盘结构
    const rawEntries = (raw['credentials'] ?? raw) as Record<string, unknown>
    entries = {}
    for (const [name, value] of Object.entries(rawEntries)) {
      if (typeof value === 'string') entries[name] = value
    }
  } catch {
    entries = undefined
  }
  cachedCredentials = { file: credFile, entries }
  return entries
}

/** 读取并解密单个 ZCode 凭证；读不到 / 解不开都返回 undefined。 */
export function readZCodeCredential(name: string): string | undefined {
  const credFile = zcodeCredentialsFile()
  const entries = readCredentialEntries(credFile)
  const raw = entries?.[name]
  if (!raw) return undefined
  const key = keyFor(credFile)
  if (!key) return undefined
  try {
    return decryptCredentialValue(raw, key)
  } catch {
    return undefined
  }
}

/** 代 ZCode 执行一次 cipher 操作；失败抛错，由调用方转成 `{ok:false}` 应答。 */
export function transformZCodeCredential(operation: string, value: string): string {
  const credFile = zcodeCredentialsFile()
  const key = keyFor(credFile)
  if (!key) throw new Error('credential key unavailable')
  if (operation === 'decrypt') return decryptCredentialValue(value, key)
  if (operation === 'encrypt') return encryptCredentialValue(value, key)
  throw new Error(`unsupported credential cipher operation: ${operation}`)
}

/** `interaction/requestProviderRuntimeHeaders` 的 `requestAuth`；拿不到登录 jwt 时返回 undefined。 */
export function zcodeRuntimeAuth(): { apiKey: string; headers: Record<string, string> } | undefined {
  const apiKey = readZCodeCredential('zcodejwttoken')
  if (!apiKey) return undefined
  return { apiKey, headers: { ...ZCODE_RUNTIME_HEADERS } }
}
