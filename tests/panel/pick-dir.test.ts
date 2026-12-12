/**
 * `src/panel/pick-dir.ts` 单测：平台探测、命令拼装、结果解析、错误分类。
 *
 * 全部注入依赖（`hasBinary` / `run`），不真弹系统对话框。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  buildDirPickerSpec,
  detectDirPicker,
  isLoopbackAddress,
  pickDirectory,
  whichSync,
} from '../../src/panel/pick-dir.js'

describe('isLoopbackAddress', () => {
  it('识别 IPv4 回环', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('127.1.2.3')).toBe(true)
  })

  it('识别 IPv6 回环及其映射形式', () => {
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
  })

  it('拒绝非回环与缺失地址', () => {
    expect(isLoopbackAddress('192.168.1.10')).toBe(false)
    expect(isLoopbackAddress('10.0.0.1')).toBe(false)
    expect(isLoopbackAddress(undefined)).toBe(false)
    expect(isLoopbackAddress(null)).toBe(false)
    expect(isLoopbackAddress('')).toBe(false)
  })
})

describe('detectDirPicker', () => {
  it('macOS 恒可用', () => {
    expect(detectDirPicker('darwin', () => false)).toEqual({ available: true, platform: 'macos' })
  })

  it('Windows 恒可用', () => {
    expect(detectDirPicker('win32', () => false)).toEqual({ available: true, platform: 'windows' })
  })

  it('Linux 有 zenity 可用', () => {
    const status = detectDirPicker('linux', (bin) => bin === 'zenity')
    expect(status.available).toBe(true)
    expect(status.platform).toBe('linux')
  })

  it('Linux 有 kdialog 可用', () => {
    const status = detectDirPicker('linux', (bin) => bin === 'kdialog')
    expect(status.available).toBe(true)
    expect(status.platform).toBe('linux')
  })

  it('Linux 两者都没有则不可用并给原因', () => {
    const status = detectDirPicker('linux', () => false)
    expect(status.available).toBe(false)
    expect(status.reason).toBeTruthy()
  })

  it('其它平台不可用', () => {
    const status = detectDirPicker('freebsd', () => true)
    expect(status.available).toBe(false)
    expect(status.reason).toBeTruthy()
  })
})

describe('buildDirPickerSpec', () => {
  it('macOS 用 osascript choose folder', () => {
    const spec = buildDirPickerSpec('darwin')
    expect(spec?.command).toBe('osascript')
    expect(spec?.args.join(' ')).toContain('choose folder')
    expect(spec?.cancelOnNonZero).toBe(true)
  })

  it('macOS 带初始目录时转义双引号并写进脚本', () => {
    const spec = buildDirPickerSpec('darwin', '/tmp/a"b')
    expect(spec?.args.join(' ')).toContain('default location')
    expect(spec?.args.join(' ')).toContain('a\\"b')
  })

  it('Windows 用 powershell 现代文件浏览器（OpenFileDialog 选文件夹）', () => {
    const spec = buildDirPickerSpec('win32')
    expect(spec?.command).toBe('powershell')
    expect(spec?.args).toContain('-STA')
    const script = spec?.args.join(' ')
    // 用户要的是「高级」那个：OpenFileDialog 形态（面包屑 / 侧栏 / 搜索），不是老的树
    expect(script).toContain('OpenFileDialog')
    expect(script).not.toContain('FolderBrowserDialog')
    expect(spec?.cancelOnNonZero).toBe(false)
  })

  it('Windows 脚本以 base64 回传，中文路径不经过控制台代码页', () => {
    const spec = buildDirPickerSpec('win32')
    expect(spec?.args.join(' ')).toContain('ToBase64String')
    expect(spec?.args.join(' ')).not.toContain('Out.Write($d.SelectedPath)')

    const picked = 'D:\\test_output\\1_PDFsam_w450（Ωk）'
    const encoded = Buffer.from(picked, 'utf8').toString('base64')
    expect(spec?.decodeStdout?.(encoded)).toBe(picked)
    expect(spec?.parse(spec?.decodeStdout?.(encoded) ?? '')).toBe(picked)

    // 取消：脚本输出空串
    expect(spec?.decodeStdout?.('')).toBe('')
    expect(spec?.parse(spec?.decodeStdout?.('') ?? '')).toBeNull()

    // 兜底：万一收到明文（脚本异常），不能被当成 base64 解成垃圾
    expect(spec?.decodeStdout?.('D:\\repo\\')).toBe('D:\\repo\\')
  })

  it('Linux 优先 zenity，缺少时退回 kdialog', () => {
    const zenity = buildDirPickerSpec('linux', undefined, (bin) => bin === 'zenity')
    expect(zenity?.command).toBe('zenity')

    const kdialog = buildDirPickerSpec('linux', undefined, (bin) => bin === 'kdialog')
    expect(kdialog?.command).toBe('kdialog')
  })

  it('Linux 两者都没有则返回 null', () => {
    expect(buildDirPickerSpec('linux', undefined, () => false)).toBeNull()
  })

  it('不支持的平台返回 null', () => {
    expect(buildDirPickerSpec('freebsd', undefined, () => true)).toBeNull()
  })

  it('解析结果去掉首尾空白与尾部分隔符', () => {
    const mac = buildDirPickerSpec('darwin')
    expect(mac?.parse('  /Users/me/repo/\n')).toBe('/Users/me/repo')
    expect(mac?.parse('   ')).toBeNull()
  })

  it('解析时保留根路径', () => {
    const mac = buildDirPickerSpec('darwin')
    expect(mac?.parse('/\n')).toBe('/')
    const win = buildDirPickerSpec('win32')
    expect(win?.parse('C:\\')).toBe('C:\\')
    expect(win?.parse('C:\\repo\\')).toBe('C:\\repo')
  })
})

describe('pickDirectory', () => {
  const macOk = { platform: 'darwin' as NodeJS.Platform, hasBinary: () => true }

  it('选中目录时返回 ok + path', async () => {
    const run = vi.fn(async () => ({ stdout: '/Users/me/repo\n', code: 0 }))
    const result = await pickDirectory({ initialDir: '/Users/me' }, { ...macOk, run })
    expect(result).toEqual({ ok: true, path: '/Users/me/repo' })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('退出码非零视为取消（macOS 用户按取消返回 1）', async () => {
    const run = vi.fn(async () => ({ stdout: '', code: 1 }))
    const result = await pickDirectory({}, { ...macOk, run })
    expect(result).toEqual({ ok: false, cancelled: true })
  })

  it('退出码为 0 但无输出也视为取消', async () => {
    const run = vi.fn(async () => ({ stdout: '  \n', code: 0 }))
    const result = await pickDirectory({}, { ...macOk, run })
    expect(result).toEqual({ ok: false, cancelled: true })
  })

  it('Windows 输出 base64(UTF-8)，中文路径原样还原', async () => {
    const picked = 'D:\\测试目录\\1_PDFsam_w450（Ωk）'
    const run = vi.fn(async () => ({
      stdout: Buffer.from(picked, 'utf8').toString('base64'),
      code: 0,
    }))
    const result = await pickDirectory({}, { platform: 'win32', hasBinary: () => true, run })
    expect(result).toEqual({ ok: true, path: picked })
  })

  it('Windows 取消（空输出）视为取消而不是错误', async () => {
    const run = vi.fn(async () => ({ stdout: '', code: 0 }))
    const result = await pickDirectory({}, { platform: 'win32', hasBinary: () => true, run })
    expect(result).toEqual({ ok: false, cancelled: true })
  })

  it('命令不可用时抛出可读错误', async () => {
    const run = vi.fn(async () => {
      const error = new Error('spawn osascript ENOENT') as Error & { code: string }
      error.code = 'ENOENT'
      throw error
    })
    await expect(pickDirectory({}, { ...macOk, run })).rejects.toThrow(/ENOENT|不可用|失败/)
  })

  it('平台不支持时抛出错误', async () => {
    await expect(
      pickDirectory({}, { platform: 'freebsd', hasBinary: () => true, run: vi.fn() }),
    ).rejects.toThrow()
  })
})

describe('whichSync', () => {
  it('空 PATH 返回 false', () => {
    expect(whichSync('definitely-not-a-binary-xyz', '')).toBe(false)
  })
})
